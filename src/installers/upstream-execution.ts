import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import type { GitHubInstallationMethod } from "../discovery/github/installation-methods.js";
import type { GitHubPackagePlan } from "./github-install-plan.js";
import { runManagedNpmProcess } from "./managed-npm.js";

export interface UpstreamOperation {
  methodId: string;
  command: string;
  args: string[];
  cwd: string;
  environmentNames: string[];
}

export interface UpstreamProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export class UpstreamExecutionError extends Error {
  constructor(
    message: string,
    readonly result: UpstreamProcessResult,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "UpstreamExecutionError";
  }
}

export class UnsupportedUpstreamOperationError extends Error {}

export function planUpstreamOperation(
  method: GitHubInstallationMethod,
  plan: GitHubPackagePlan,
  command: string,
  cwd: string,
): UpstreamOperation {
  const words = method.command.split(/\s+/);
  const normalize = (value: string) =>
    value.toLowerCase().replace(/[-_.]+/g, "-");
  const flags = words.slice(3);
  if (
    !plan.publishedWheel ||
    plan.type !== "python" ||
    method.kind !== "upstream-cli" ||
    method.source.commitSha !== plan.commitSha ||
    words[0] !== "uvx" ||
    !words[1] ||
    normalize(words[1]) !== normalize(plan.identifier) ||
    normalize(words[1]) !== normalize(plan.entryPoint) ||
    !["setup", "install-server"].includes(words[2] ?? "") ||
    !flags.includes("--no-client-config") ||
    (words[2] === "setup" && !flags.includes("--server-only")) ||
    flags.some(
      (flag) =>
        !["--no-client-config", "--server-only", "--skip-addon"].includes(flag),
    ) ||
    new Set(flags).size !== flags.length
  )
    throw new UnsupportedUpstreamOperationError(
      "Upstream execution is unsupported: choose a documented server-only uvx command with --no-client-config; setup also requires --server-only. Use the managed installation instead.",
    );
  return {
    methodId: method.id,
    command,
    args: words.slice(2),
    cwd,
    environmentNames: [
      "PATH",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
      "TMP",
      "TEMP",
      "TMPDIR",
      "PYTHONNOUSERSITE",
      ...(process.platform === "win32"
        ? ["SystemRoot", "WINDIR", "PATHEXT", "ComSpec"]
        : []),
    ],
  };
}

export async function executeUpstreamOperation(
  operation: UpstreamOperation,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    outputLimit?: number;
  } = {},
): Promise<UpstreamProcessResult> {
  const home = join(operation.cwd, ".upstream-home");
  await mkdir(home, { recursive: true });
  const info = await lstat(home);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !(await realpath(home)).startsWith(`${await realpath(operation.cwd)}${sep}`)
  )
    throw new Error(
      "The upstream working environment is not a safe directory.",
    );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "appdata"),
    LOCALAPPDATA: join(home, "localappdata"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    TMP: home,
    TEMP: home,
    TMPDIR: home,
    PYTHONNOUSERSITE: "1",
  };
  for (const key of ["SystemRoot", "WINDIR", "PATHEXT", "ComSpec"])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const limit = options.outputLimit ?? 64 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1024 * 1024)
    throw new Error("The upstream output limit is invalid.");
  const captured = {
    stdout: [] as Buffer[],
    stderr: [] as Buffer[],
    stdoutBytes: 0,
    stderrBytes: 0,
    exitCode: null as number | null,
    signal: null as NodeJS.Signals | null,
  };
  const capture = (stream: "stdout" | "stderr", data: Buffer): void => {
    const key = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
    const remaining = Math.max(0, limit - captured[key]);
    captured[key] += data.length;
    if (remaining) captured[stream].push(data.subarray(0, remaining));
  };
  const result = (): UpstreamProcessResult => ({
    exitCode: captured.exitCode,
    signal: captured.signal,
    stdout: Buffer.concat(captured.stdout).toString("utf8"),
    stderr: Buffer.concat(captured.stderr).toString("utf8"),
    stdoutBytes: captured.stdoutBytes,
    stderrBytes: captured.stderrBytes,
    stdoutTruncated: captured.stdoutBytes > limit,
    stderrTruncated: captured.stderrBytes > limit,
  });
  try {
    await runManagedNpmProcess(
      operation.command,
      operation.args,
      options.timeoutMs ?? 180_000,
      {
        cwd: operation.cwd,
        env,
        label: "upstream operation",
        timeoutMessage:
          "The upstream operation timed out; its process tree was terminated, but external changes remain unverified.",
        ...(options.signal ? { signal: options.signal } : {}),
        capture: {
          stdout: (data) => capture("stdout", data),
          stderr: (data) => capture("stderr", data),
          exit: (code, signal) => {
            captured.exitCode = code;
            captured.signal = signal;
          },
        },
      },
    );
  } catch (error) {
    throw new UpstreamExecutionError(
      error instanceof Error ? error.message : "The upstream operation failed.",
      result(),
      { cause: error },
    );
  }
  return result();
}
