import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

function denyChildProcess() {
  throw new Error("Test fixture blocked child process execution.");
}

for (const name of [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]) {
  childProcess[name] = denyChildProcess;
}
syncBuiltinESMExports();
