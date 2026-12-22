import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import { parsePatch } from "@deepseek-ai/dsh-fs-patch";
import {
  SubprocessExecutableNotFoundError,
  subprocessSpawnFailure,
} from "@deepseek-ai/dsh-subprocess";
import { afterEach, describe, expect, it } from "vitest";
import RustExecClientService, {
  RustExecClient,
  resolveDefaultAgentBin,
} from "../src/exec-client.ts";
import RemoteRustFileSystem from "../src/exec-fs.ts";
import RemoteRustSubprocessRuntime from "../src/exec-subprocess.ts";

const agentAvailable = process.platform === "linux" && existsSync(resolveDefaultAgentBin());
const describeIfAgent = agentAvailable ? describe : describe.skip;

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => {});
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function mountCordisStack(cwd: string, sameHostFs = true): Promise<Context> {
  const ctx = new Context();
  const cFiber = ctx.plugin(RustExecClientService, { autoSpawn: true });
  const fsFiber = ctx.plugin(RemoteRustFileSystem, { cwd, sameHostFs });
  const subFiber = ctx.plugin(RemoteRustSubprocessRuntime);
  await Promise.all([cFiber.await(), fsFiber.await(), subFiber.await()]);
  cleanups.push(async () => {
    await subFiber.dispose();
    await fsFiber.dispose();
    await cFiber.dispose();
  });
  return ctx;
}

describeIfAgent("dsh-rust-optimize exec plane end-to-end parity", () => {
  it("implements DSH FileSystem semantics: resolve, lstat, guarded write, edit, CRLF, patch, binary rejection, stream, sandbox fence, host mapping, move, delete", async () => {
    const dir = await makeTempDir("dsh-rust-exec-fs-");
    const ctx = await mountCordisStack(dir, true);

    const target = await ctx.fs.resolve("hello.txt");
    expect(ctx.fs.contains(await ctx.fs.resolve("."), target)).toBe(true);
    expect(ctx.fs.fileUrl(target)).toMatch(/^file:\/\//);
    expect(ctx.fs.processPathFromHostPath("/tmp/foo")).toBe("/tmp/foo");
    expect(ctx.fs.processPathFromHostPath("relative.txt")).toBeUndefined();
    expect(await ctx.fs.stat(target)).toBeUndefined();

    // Sandbox read-only fence rejects writes with FS_SANDBOX_DENIED
    await expect(
      ctx.fs.writeText(target, "blocked", undefined, undefined, {
        mode: "read-only",
        workspaceRoot: dir,
      }),
    ).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });

    const created = await ctx.fs.writeText(target, "line1\r\nline2\r\nline3\r\n", {
      kind: "createIfAbsent",
    });
    expect(created.operation).toBe("create");
    expect(created.before).toBeNull();
    expect(created.after).toBe("line1\nline2\nline3\n");

    await expect(
      ctx.fs.writeText(target, "dup", { kind: "createIfAbsent" }),
    ).rejects.toMatchObject({ code: "FS_NOT_OBSERVED" });

    await expect(
      ctx.fs.editText(
        target,
        { oldString: "missing", newString: "x", replaceAll: false },
        { version: created.version },
      ),
    ).rejects.toMatchObject({ code: "FS_EDIT_NOT_FOUND" });

    const edited = await ctx.fs.editText(
      target,
      { oldString: "line2", newString: "LINE_TWO", replaceAll: false },
      { version: created.version },
    );
    expect(edited.before).toBe("line1\nline2\nline3\n");
    expect(edited.after).toBe("line1\nLINE_TWO\nline3\n");
    expect(await readFile(join(dir, "hello.txt"), "utf8")).toBe("line1\r\nLINE_TWO\r\nline3\r\n");

    await expect(
      ctx.fs.editText(
        target,
        { oldString: "LINE_TWO", newString: "x", replaceAll: false },
        { version: created.version },
      ),
    ).rejects.toMatchObject({ code: "FS_STALE_VERSION" });

    const ops = parsePatch(
      "*** Begin Patch\n*** Update File: hello.txt\n@@\n line1\n-LINE_TWO\n+line_2_patched\n line3\n*** End Patch",
    );
    expect(ops).toHaveLength(1);
    const updateOp = ops[0];
    if (updateOp?.kind !== "update") throw new Error("expected update patch op");
    const patched = await ctx.fs.patchText(target, updateOp.hunks, { version: edited.version });
    expect(patched.after).toBe("line1\nline_2_patched\nline3\n");

    let streamed = "";
    for await (const chunk of await ctx.fs.streamText(target)) {
      streamed += chunk;
    }
    expect(streamed).toBe("line1\r\nline_2_patched\r\nline3\r\n");

    const range = await ctx.fs.readByteRange(target, { offset: 0, length: 5 });
    expect(Buffer.from(range).toString("utf8")).toBe("line1");
    await expect(ctx.fs.readBytes(target, undefined, 4)).rejects.toMatchObject({
      code: "FS_TOO_LARGE",
    });

    const binTarget = await ctx.fs.resolve("bin.dat");
    await ctx.fs.writeBytes(binTarget, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await expect(ctx.fs.readText(binTarget)).rejects.toMatchObject({ code: "FS_NOT_TEXT" });

    await symlink(join(dir, "hello.txt"), join(dir, "link.txt"));
    expect((await ctx.fs.lstat("link.txt", { cwd: dir }))?.type).toBe("symlink");
    expect((await ctx.fs.listDir(await ctx.fs.resolve("."))).map((e) => e.name)).toEqual([
      "bin.dat",
      "hello.txt",
      "link.txt",
    ]);

    const dstTarget = await ctx.fs.resolve("moved.txt");
    const moved = await ctx.fs.moveFile(target, dstTarget, {
      expectedSource: { version: patched.version },
      expectedDestination: { kind: "createIfAbsent" },
    });
    expect(moved.sourceDeleted).toBe(true);
    expect(await ctx.fs.stat(target)).toBeUndefined();

    const deleted = await ctx.fs.deleteFile(dstTarget, { version: moved.destination.version });
    expect(deleted.before).toBe("line1\nline_2_patched\nline3\n");
    expect(new FsError("x", "FS_NOT_FOUND").code).toBe("FS_NOT_FOUND");
  });

  it("implements DSH SubprocessRuntime: resolveExecutable, piped stdio, bounded in-container collect + spill, and process-group teardown", async () => {
    const dir = await makeTempDir("dsh-rust-exec-proc-");
    const ctx = await mountCordisStack(dir);

    const shPath = await ctx.subprocess.resolveExecutable("sh");
    expect(shPath.startsWith("/")).toBe(true);
    await expect(
      ctx.subprocess.resolveExecutable("definitely-nonexistent-dsh-bin-9999"),
    ).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError);

    const piped = ctx.subprocess.spawn({
      argv: [shPath, "-c", "cat; echo DONE"],
      cwd: dir,
      graceMs: 1000,
      stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    });
    const chunks: Buffer[] = [];
    piped.stdout!.on("data", (c: Buffer) => chunks.push(c));
    piped.stdin!.end("hello from pipe\n");
    expect(await piped.done).toEqual({ exitCode: 0, signal: null });
    expect(Buffer.concat(chunks).toString("utf8")).toBe("hello from pipe\nDONE\n");

    const big = ctx.subprocess.spawn({
      argv: [
        shPath,
        "-c",
        "head -c 2000000 /dev/zero | tr '\\0' 'A'; printf 'TAIL_MARKER_XYZ'",
      ],
      cwd: dir,
      graceMs: 2000,
      stdio: {
        stdin: "ignore",
        stdout: { maxBytes: 4096, spill: { maxBytes: 4 * 1024 * 1024 } },
        stderr: { maxBytes: 1024 },
      },
    });
    expect((await big.done).exitCode).toBe(0);
    const collected = big.collected.stdout!.readFrom(0);
    expect(collected.lossy).toBe(true);
    expect(collected.nextOffset).toBe(2_000_015);
    expect(Buffer.byteLength(collected.text, "utf8")).toBe(4096);
    expect(collected.text.endsWith("TAIL_MARKER_XYZ")).toBe(true);
    expect(collected.spillPath).toBeDefined();
    expect((await readFile(collected.spillPath!, "utf8")).length).toBe(2_000_015);

    const sleeper = ctx.subprocess.spawn({
      argv: [shPath, "-c", "sleep 30 & sleep 30"],
      cwd: dir,
      graceMs: 300,
      stdio: { stdin: "ignore", stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
    });
    await new Promise((r) => setTimeout(r, 120));
    sleeper.terminate();
    const sleeperOutcome = await sleeper.done;
    expect(sleeperOutcome.exitCode).toBeNull();
    expect(await sleeper.waitForExit()).toBe(true);

    const bad = ctx.subprocess.spawn({
      argv: ["/nonexistent/dsh-missing-bin-xyz"],
      cwd: dir,
      graceMs: 500,
      stdio: { stdin: "ignore", stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
    });
    let caught: unknown;
    try {
      await bad.done;
    } catch (err) {
      caught = err;
    }
    expect(subprocessSpawnFailure(caught, "/nonexistent/dsh-missing-bin-xyz")).toMatchObject({
      code: "SUBPROCESS_SPAWN_NOT_FOUND",
    });
  });

  it("implements real Linux PTY via spawnTerminal: persistent state, resize, inspectForeground/Activity, SIGINT, and terminate", async () => {
    const dir = await makeTempDir("dsh-rust-exec-pty-");
    const ctx = await mountCordisStack(dir);

    const envInfo = await ctx.subprocess.terminalEnvironment();
    expect(envInfo.platform).toBe("posix");
    expect(envInfo.defaultShell).toBeTruthy();

    const pty = await ctx.subprocess.spawnTerminal({
      argv: ["/bin/bash", "--norc", "--noprofile"],
      cwd: dir,
      rows: 24,
      cols: 100,
      terminalType: "xterm-256color",
      graceMs: 500,
    });

    let out = "";
    pty.output.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });

    const waitForText = async (needle: string, timeoutMs = 4000) => {
      const start = Date.now();
      while (!out.includes(needle)) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`timed out waiting for ${JSON.stringify(needle)}; got:\n${out}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    await pty.write("export DSH_TEST_VAR=rust_exec_ok\n");
    await pty.write("echo VAL:$DSH_TEST_VAR\n");
    await waitForText("VAL:rust_exec_ok");

    await pty.resize(132, 42);
    await pty.write("stty size\n");
    await waitForText("42 132");

    await new Promise((r) => setTimeout(r, 120));
    expect((await pty.inspectForeground())?.processGroupId).toBeGreaterThan(0);
    expect(["idle", "busy"]).toContain((await pty.inspectActivity()).state);

    await pty.write("sleep 30; echo AFTER_SLEEP\n");
    await new Promise((r) => setTimeout(r, 150));
    expect((await pty.inspectActivity()).state).toBe("busy");
    expect(await pty.signalForeground("SIGINT")).toBeGreaterThan(0);
    await pty.write("echo RECOVERED_OK\n");
    await waitForText("RECOVERED_OK");

    await pty.terminate();
    const outcome = await pty.done;
    expect(outcome.exitCode !== null || outcome.signal !== null).toBe(true);
  });

  it("authenticates TCP connections with bearer token and rejects unauthorized clients", async () => {
    const bin = resolveDefaultAgentBin();
    const secret = "test-rl-secret-token-42";
    const proc = spawn(bin, ["--tcp", "127.0.0.1:0", "--token", secret], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(async () => {
      proc.kill("SIGKILL");
    });

    const endpoint = await new Promise<string>((res, rej) => {
      const rl = createInterface({ input: proc.stdout! });
      rl.on("line", (line) => {
        if (line.startsWith("READY ")) res(line.slice("READY ".length).trim());
      });
      proc.once("exit", () => rej(new Error("agent exited early")));
    });

    const badClient = new RustExecClient({ endpoint, token: "wrong-token" });
    await expect(badClient.connect()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await badClient.close();

    const goodClient = new RustExecClient({ endpoint, token: secret });
    const hello = await goodClient.connect();
    expect(hello.protocol).toBe("dsh-rust-exec:v1");
    expect(hello.pid).toBe(proc.pid);
    await goodClient.close();
  });

  it("handles rapid fast-exiting subprocess bursts and immediate-exit PTYs without dropping exit events", async () => {
    const dir = await makeTempDir("dsh-rust-exec-burst-");
    const ctx = await mountCordisStack(dir);
    const shPath = await ctx.subprocess.resolveExecutable("sh");

    // 60 concurrent fast piped commands: forces Response + proc.chunk + proc.streamEnd + proc.exit
    // into the same socket data chunk before readyHandle.then() microtasks run.
    const pipeRuns = Array.from({ length: 60 }, (_, i) =>
      (async () => {
        const handle = ctx.subprocess.spawn({
          argv: [shPath, "-c", `printf 'pipe-${i}'`],
          cwd: dir,
          graceMs: 1000,
          stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
        });
        const chunks: Buffer[] = [];
        handle.stdout!.on("data", (c: Buffer) => chunks.push(c));
        const outcome = await handle.done;
        expect(outcome).toEqual({ exitCode: 0, signal: null });
        expect(Buffer.concat(chunks).toString("utf8")).toBe(`pipe-${i}`);
      })(),
    );

    // 60 concurrent fast collected commands (matching rg / git rev-parse patterns).
    const collectRuns = Array.from({ length: 60 }, (_, i) =>
      (async () => {
        const handle = ctx.subprocess.spawn({
          argv: [shPath, "-c", `printf 'collect-${i}'`],
          cwd: dir,
          graceMs: 1000,
          stdio: {
            stdin: "ignore",
            stdout: { maxBytes: 4096 },
            stderr: { maxBytes: 4096 },
          },
        });
        const outcome = await handle.done;
        expect(outcome).toEqual({ exitCode: 0, signal: null });
        expect(handle.collected.stdout!.readFrom(0).text).toBe(`collect-${i}`);
      })(),
    );

    // 10 fast non-zero exits (e.g. git rev-parse in a non-git directory exiting 128 in <1ms).
    const failRuns = Array.from({ length: 10 }, () =>
      (async () => {
        const handle = ctx.subprocess.spawn({
          argv: [shPath, "-c", "exit 128"],
          cwd: dir,
          graceMs: 1000,
          stdio: {
            stdin: "ignore",
            stdout: { maxBytes: 1024 },
            stderr: { maxBytes: 1024 },
          },
        });
        expect(await handle.done).toEqual({ exitCode: 128, signal: null });
      })(),
    );

    await Promise.all([...pipeRuns, ...collectRuns, ...failRuns]);

    // Immediate-exit PTYs: pty.output + pty.exit can arrive in the same frame as pty.spawn Response.
    const ptyRuns = Array.from({ length: 5 }, (_, i) =>
      (async () => {
        const pty = await ctx.subprocess.spawnTerminal({
          argv: [shPath, "-c", `printf 'FAST_PTY_${i}\\n'`],
          cwd: dir,
          rows: 24,
          cols: 80,
          terminalType: "xterm-256color",
          graceMs: 500,
        });
        let out = "";
        const drained = new Promise<void>((res) => {
          pty.output.on("data", (c: Buffer) => {
            out += c.toString("utf8");
          });
          pty.output.once("end", res);
        });
        const [outcome] = await Promise.all([pty.done, drained]);
        expect(outcome).toEqual({ exitCode: 0, signal: null });
        expect(out).toContain(`FAST_PTY_${i}`);
      })(),
    );
    await Promise.all(ptyRuns);
  }, 15_000);
});
