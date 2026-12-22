import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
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
copyFileSync(join(agentDir, "target", "release", exe), join(binDir, exe));
console.log(`[dsh-rust-optimize] built ${join(binDir, exe)}`);
