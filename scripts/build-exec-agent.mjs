import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const agentDir = join(root, "exec-agent");
const binDir = join(root, "bin");

execFileSync("cargo", ["build", "--release"], {
  cwd: agentDir,
  stdio: "inherit",
});

mkdirSync(binDir, { recursive: true });
const exe = process.platform === "win32" ? "dsh-exec-agent.exe" : "dsh-exec-agent";
const src = join(agentDir, "target", "release", exe);
const dst = join(binDir, exe);
// Copy to a sibling temp file and atomically rename so rebuilding while a live
// dsh-exec-agent daemon is running never fails with ETXTBSY on Linux.
const tmp = join(binDir, `.${exe}.tmp-${process.pid}-${Date.now()}`);
try {
  copyFileSync(src, tmp);
  if (process.platform !== "win32") chmodSync(tmp, 0o755);
  renameSync(tmp, dst);
} catch (error) {
  rmSync(tmp, { force: true });
  throw error;
}
console.log(`[dsh-rust-optimize] built ${dst}`);
