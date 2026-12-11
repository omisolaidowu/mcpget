import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const spawn = childProcess.spawn;
const root = resolve(process.env.MCPGET_OFFLINE_ROOT);
const wheel = resolve(process.env.MCPGET_OFFLINE_WHEEL);
const npmFixture = fileURLToPath(new URL("./offline-npm.mjs", import.meta.url));

function insideRoot(path) {
  const result = relative(root, resolve(path));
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
      prefix < 0 ||
      !insideRoot(args[prefix + 1]) ||
      separator < 0 ||
      args.slice(separator + 1).join(" ") !== "fixture-npm@1.0.0"
    )
      throw new Error("Offline fixture rejected the npm invocation.");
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
