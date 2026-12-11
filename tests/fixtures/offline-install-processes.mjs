import childProcess from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const spawn = childProcess.spawn;
const root = realpathSync.native(resolve(process.env.MCPGET_OFFLINE_ROOT));
const wheel = resolve(process.env.MCPGET_OFFLINE_WHEEL);
const npmFixture = fileURLToPath(new URL("./offline-npm.mjs", import.meta.url));
let npmStarted = false;

function insideRoot(path) {
  const absolute = resolve(path);
  let actual;
  try {
    actual = realpathSync.native(absolute);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    try {
      lstatSync(absolute);
      return false;
    } catch (missing) {
      if (missing.code !== "ENOENT") throw missing;
    }
    actual = join(realpathSync.native(dirname(absolute)), basename(absolute));
  }
  const result = relative(root, actual);
  return result !== "" && !result.startsWith("..") && !isAbsolute(result);
}

childProcess.spawn = (command, args, options) => {
  const separator = args.indexOf("--");
  const prefix = args.indexOf("--prefix");
  const npm =
    command === "npm" ||
    (command === process.execPath && args[0]?.endsWith("npm-cli.js"));
  if (npm) {
    if (
      npmStarted ||
      prefix < 0 ||
      !insideRoot(args[prefix + 1]) ||
      separator < 0 ||
      args.slice(separator + 1).join(" ") !== "fixture-npm@1.0.0"
    )
      throw new Error("Offline fixture rejected the npm invocation.");
    npmStarted = true;
    return spawn(process.execPath, [npmFixture, args[prefix + 1]], options);
  }
  if (command === "uv") {
    if (args[0] === "venv" && insideRoot(args[1]))
      return spawn(command, args, options);
    const python = args.indexOf("--python");
    if (
      args[0] === "pip" &&
      args[1] === "install" &&
      python >= 0 &&
      insideRoot(args[python + 1]) &&
      separator >= 0 &&
      args.slice(separator + 1).join(" ") === "fixture-python==1.0.0" &&
      insideRoot(wheel)
    )
      return spawn(
        command,
        [...args.slice(0, separator), "--no-index", "--no-deps", "--", wheel],
        options,
      );
    throw new Error("Offline fixture rejected the uv invocation.");
  }
  if (
    (command === process.execPath &&
      args.length === 1 &&
      insideRoot(args[0]) &&
      args[0].endsWith("server.js")) ||
    (insideRoot(command) && args.length === 0)
  )
    return spawn(command, args, options);
  throw new Error("Offline fixture rejected an unexpected child process.");
};

for (const name of [
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
])
  childProcess[name] = () => {
    throw new Error("Offline fixture rejected an unexpected child process.");
  };
syncBuiltinESMExports();
