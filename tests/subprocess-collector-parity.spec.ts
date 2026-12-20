import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it } from "vitest";
import { createNativeOutputCollector, isNativeLoaded } from "../src/native.ts";
import {
  NativeCollectedStreamAdapter,
  apply as applySubprocessOptimize,
  spawnWithNativeCollector,
} from "../src/subprocess.ts";

const OUTER_NATIVE_AVAILABLE = isNativeLoaded();
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Rust NativeOutputCollector & subprocess wrapper parity", () => {
  it("preserves exact bounded tail, readFrom, lossy detection, snapshot, and spill lifecycle", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const spillDir = await mkdtemp(join(tmpdir(), "dsh-ropt-spill-"));
    tempDirs.push(spillDir);

    const errors: Array<{ error: Error; label: string }> = [];
    const native = createNativeOutputCollector(16, "stdout", spillDir, 1024 * 1024);
    expect(native).toBeDefined();
    const adapter = new NativeCollectedStreamAdapter(native!, "stdout", (error, label) => {
      errors.push({ error, label });
    });

    // Under cap: no spill created
    adapter.push(Buffer.from("0123456789"));
    const r1 = adapter.readFrom(0);
    expect(r1).toEqual({ text: "0123456789", nextOffset: 10, lossy: false });
    expect(Object.hasOwn(r1, "spillPath")).toBe(false);

    // Overflow cap: creates spill file containing full stream (prior + new), keeps exact 16-byte tail
    adapter.push(Buffer.from("abcdefghij"));
    const r2 = adapter.readFrom(10);
    expect(r2.text).toBe("abcdefghij");
    expect(r2.nextOffset).toBe(20);
    expect(r2.lossy).toBe(false);
    expect(r2.spillPath).toBeDefined();

    // Lossy read when fromByte < windowStart (20 - 16 = 4)
    const rLossy = adapter.readFrom(1);
    expect(rLossy.lossy).toBe(true);
    expect(rLossy.text).toBe("456789abcdefghij");
    expect(rLossy.nextOffset).toBe(20);

    const snap = adapter.snapshot();
    expect(snap.totalBytes).toBe(20);
    expect(snap.bytes.toString("utf8")).toBe("456789abcdefghij");

    await adapter.sealAsync();
    const final = adapter.finalize();
    expect(final.truncated).toBe(true);
    expect(final.text).toBe("456789abcdefghij");
    expect(final.spillPath).toBeDefined();
    expect(errors).toEqual([]);

    const spilledContent = await readFile(final.spillPath!, "utf8");
    expect(spilledContent).toBe("0123456789abcdefghij");
    if (process.platform !== "win32") {
      const st = await stat(final.spillPath!);
      expect(st.mode & 0o777).toBe(0o600);
    }
  });

  it("discards and unlinks spill file once total exceeds spillMaxBytes", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const spillDir = await mkdtemp(join(tmpdir(), "dsh-ropt-spill-cap-"));
    tempDirs.push(spillDir);

    const native = createNativeOutputCollector(8, "stdout", spillDir, 24);
    const adapter = new NativeCollectedStreamAdapter(native!, "stdout");

    adapter.push(Buffer.from("0123456789abcdef")); // 16 bytes -> spills
    const mid = adapter.readFrom(0);
    expect(mid.spillPath).toBeDefined();
    const createdPath = mid.spillPath!;

    // Push past spillMaxBytes (24) -> discards & unlinks
    adapter.push(Buffer.from("0123456789abcdef")); // 32 bytes > 24
    await adapter.sealAsync();
    const final = adapter.finalize();
    expect(final.truncated).toBe(true);
    expect(final.text).toBe("89abcdef");
    expect(final.spillPath).toBeUndefined();
    expect(Object.hasOwn(final, "spillPath")).toBe(false);
    await expect(stat(createdPath)).rejects.toThrow();
  });

  it("reports background spill open failure once while keeping in-memory tail intact", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const errors: string[] = [];
    const native = createNativeOutputCollector(
      8,
      "stderr",
      "/nonexistent/dsh-ropt-missing-spill-dir",
      1024,
    );
    const adapter = new NativeCollectedStreamAdapter(native!, "stderr", (err, label) => {
      errors.push(`${label}:${err.message}`);
    });

    adapter.push(Buffer.from("0123456789abcdef"));
    await adapter.sealAsync();
    const final = adapter.finalize();
    expect(final.text).toBe("89abcdef");
    expect(final.truncated).toBe(true);
    expect(final.spillPath).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^stderr:/);
  });

  it("wraps real child-process spawn streams non-intrusively and handles multi-MB stdout floods", async () => {
    const spillDir = await mkdtemp(join(tmpdir(), "dsh-ropt-spawn-"));
    tempDirs.push(spillDir);

    const origSpawn = (spec: {
      argv: readonly string[];
      stdio: { stdout: unknown; stderr: unknown };
    }) => {
      const child = spawn(spec.argv[0]!, spec.argv.slice(1) as string[], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (spec.stdio.stdout !== "pipe") child.stdout.resume();
      if (spec.stdio.stderr !== "pipe") child.stderr.resume();
      const stdoutClosed = new Promise<void>((r) => child.stdout.once("close", () => r()));
      const stderrClosed = new Promise<void>((r) => child.stderr.once("close", () => r()));
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        child.once("exit", async (exitCode, signal) => {
          await Promise.all([stdoutClosed, stderrClosed]);
          resolve({ exitCode, signal });
        });
      });
      return {
        stdout: spec.stdio.stdout === "pipe" ? child.stdout : undefined,
        stderr: spec.stdio.stderr === "pipe" ? child.stderr : undefined,
        collected: {},
        done,
        terminate: () => child.kill(),
        waitForExit: async () => true,
      };
    };

    // Emit 2 MiB of stdout + short stderr
    const script =
      "const chunk = 'A'.repeat(65536); for (let i = 0; i < 32; i++) process.stdout.write(chunk); process.stdout.write('TAIL_END'); process.stderr.write('err-line');";
    const handle = spawnWithNativeCollector(
      origSpawn as never,
      {
        argv: [process.execPath, "-e", script],
        stdio: {
          stdin: "ignore",
          stdout: { maxBytes: 4096, spill: { maxBytes: 8 * 1024 * 1024 } },
          stderr: { maxBytes: 4096 },
        },
        graceMs: 3000,
      },
      spillDir,
      () => {},
    );

    const outcome = await handle.done;
    expect(outcome.exitCode).toBe(0);

    if (OUTER_NATIVE_AVAILABLE) {
      expect(handle.stdout).toBeUndefined();
      expect(handle.stderr).toBeUndefined();
      const outFinal = handle.collected.stdout!.finalize();
      expect(outFinal.truncated).toBe(true);
      expect(outFinal.text.endsWith("TAIL_END")).toBe(true);
      expect(Buffer.byteLength(outFinal.text, "utf8")).toBe(4096);
      expect(outFinal.spillPath).toBeDefined();
      const fullSpill = await readFile(outFinal.spillPath!, "utf8");
      expect(fullSpill.length).toBe(32 * 65536 + "TAIL_END".length);
      expect(fullSpill.endsWith("TAIL_END")).toBe(true);

      const errFinal = handle.collected.stderr!.finalize();
      expect(errFinal.truncated).toBe(false);
      expect(errFinal.text).toBe("err-line");
      expect(errFinal.spillPath).toBeUndefined();
    }
  });

  it("Cordis plugin cleanly hooks and restores ctx.subprocess.spawn on dispose", async () => {
    const ctx = new Context();
    let origCalled = 0;
    const svc = {
      spawn(_spec: unknown) {
        origCalled += 1;
        return {
          collected: {},
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate() {},
          waitForExit: async () => true,
        };
      },
    };
    const origFn = svc.spawn;
    ctx.provide("subprocess" as never, svc);
    const fork = ctx.plugin(applySubprocessOptimize);
    await fork.await();

    expect(svc.spawn).not.toBe(origFn);
    // Plain pipe/inherit passes through untouched
    svc.spawn({
      argv: ["echo"],
      stdio: { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
      graceMs: 1000,
    });
    expect(origCalled).toBe(1);

    await fork.dispose();
    expect(svc.spawn).toBe(origFn);
  });
});
