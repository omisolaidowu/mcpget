import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve,
  sep,
  win32 as importPathWin32,
  posix as importPathPosix,
} from "node:path";
import type { RegistryInputRequirement } from "../models/server-candidate.js";
import { parseGitHubRepository } from "../discovery/github/repository-resolver.js";
import {
  downloadPublishedPythonWheel,
  isPublishedPythonWheel,
  type PublishedPythonWheel,
} from "../discovery/pypi-release.js";
import type { GitHubPackagePlan } from "./github-install-plan.js";
import { getClientAdaptersForContext } from "./adapters.js";
import { renameWithRetry, withFileLock } from "./file-lock.js";

export interface ManagedNpmResult {
  directory: string;
  packageIdentifier: string;
  installedVersion: string;
  command: string;
  args: string[];
  reused: boolean;
  lifecycleScriptsEnabled: boolean;
  documentedRequirements?: RegistryInputRequirement[];
}
export interface ManagedNpmOptions {
  installRoot?: string;
  allowLifecycleScripts?: boolean;
  signal?: AbortSignal;
  runInstaller?: (
    directory: string,
    reference: string,
    timeoutMs: number,
  ) => Promise<void>;
}

export function managedGitHubLaunch(
  plan: GitHubPackagePlan,
  directory: string,
): { command: string; args: string[] } {
  validateGitHubPackagePlan(plan);
  if (plan.type === "npm")
    return {
      command: process.execPath,
      args: [
        join(
          directory,
          "node_modules",
          ...plan.identifier.split("/"),
          ...plan.entryTarget!.split("/"),
        ),
      ],
    };
  return {
    command: join(
      directory,
      "venv",
      process.platform === "win32" ? "Scripts" : "bin",
      `${plan.entryPoint}${process.platform === "win32" ? ".exe" : ""}`,
    ),
    args: [],
  };
}

export class ManagedNpmCancelledError extends Error {
  constructor(readonly signal: NodeJS.Signals | "ABORT") {
    super("Managed npm installation was cancelled.");
    this.name = "ManagedNpmCancelledError";
  }
}

export class ManagedNpmTerminationError extends Error {
  constructor(options?: ErrorOptions, detail?: string) {
    super(
      `${detail ? `${detail} ` : ""}MCPGet could not confirm that the process tree terminated. The incomplete managed directory was preserved and installation stopped for safety.`,
      options,
    );
    this.name = "ManagedNpmTerminationError";
  }
}
interface PackageMetadata {
  name?: unknown;
  version?: unknown;
  bin?: unknown;
}
export interface ManagedServerAssociation {
  serverIdentifier: string;
  serverName: string;
  clients: string[];
  configurationEntries: string[];
  verificationStatus: string;
  lastVerifiedAt?: string;
  [key: string]: unknown;
}

export interface ManagedMetadata {
  schemaVersion: 1;
  packageIdentifier: string;
  requestedVersion?: string;
  installedVersion: string;
  installationType:
    "npm" | "python" | "github-npm" | "github-python" | "github-pypi";
  python?: { entryPoint: string; entryTarget: string };
  github?: {
    repositoryUrl: string;
    commitSha: string;
    entryPoint: string;
    entryTarget?: string;
    publishedWheel?: PublishedPythonWheel;
  };
  installationLocation: string;
  installedAt: string;
  lifecycleScriptsEnabled?: boolean;
  servers: ManagedServerAssociation[];
  [key: string]: unknown;
}

export interface ManagedPackageInspection {
  directory: string;
  status: "valid" | "metadata_missing" | "metadata_invalid";
  packageIdentifier?: string;
  installedVersion?: string;
  servers?: ManagedServerAssociation[];
}

export interface ManagedInstallRootOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  mcpgetDataDir?: string;
  localAppData?: string;
  xdgDataHome?: string;
}

export function managedInstallRoot(
  options: ManagedInstallRootOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const mcpgetDataDir = options.mcpgetDataDir ?? env.MCPGET_DATA_DIR;
  const home = options.home ?? homedir();
  const joinPath =
    platform === "win32" ? importPathWin32.join : importPathPosix.join;

  if (mcpgetDataDir) return joinPath(mcpgetDataDir, "installations");
  if (platform === "win32")
    return joinPath(
      options.localAppData ??
        env.LOCALAPPDATA ??
        joinPath(home, "AppData", "Local"),
      "MCPGet",
      "installations",
    );
  return joinPath(
    options.xdgDataHome ??
      env.XDG_DATA_HOME ??
      joinPath(home, ".local", "share"),
    "mcpget",
    "installations",
  );
}
export function managedInstallPath(
  identifier: string,
  requestedVersion?: string,
  root = managedInstallRoot(),
): string {
  return join(resolve(root), managedInstallKey(identifier, requestedVersion));
}

export function managedPythonInstallPath(
  identifier: string,
  requestedVersion?: string,
  root = managedInstallRoot(),
): string {
  if (
    !/^[a-z0-9][a-z0-9._-]*$/i.test(identifier) ||
    (requestedVersion !== undefined && !isSafeVersion(requestedVersion))
  )
    throw new Error("The Python package identifier or version is invalid.");
  return join(
    resolve(root),
    managedInstallKey(identifier, requestedVersion, undefined, "python"),
  );
}

function managedInstallKey(
  identifier: string,
  requestedVersion?: string,
  github?: ManagedMetadata["github"],
  installationType: ManagedMetadata["installationType"] = "npm",
): string {
  const reference = `${identifier}${requestedVersion ? `@${requestedVersion}` : ""}`;
  return createHash("sha256")
    .update(
      github
        ? `${installationType}|${github.repositoryUrl.toLowerCase()}|${github.commitSha}|${identifier}|${github.entryPoint}${github.publishedWheel ? `|${github.publishedWheel.version}|${github.publishedWheel.sha256}` : ""}`
        : `${installationType}|${reference}`,
    )
    .digest("hex")
    .slice(0, 24);
}

export async function readManagedPackageMetadata(
  directory: string,
): Promise<ManagedMetadata | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(directory, "mcpget-installation.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(
      "Managed package metadata is malformed; it was left unchanged.",
    );
  }
  if (!(await isRealManagedDirectory(directory)))
    throw new Error(
      "Managed package metadata is invalid because its path is not a real directory.",
    );
  if (
    !isManagedMetadata(value) ||
    value.installationLocation !== resolve(directory) ||
    basename(resolve(directory)) !==
      managedInstallKey(
        value.packageIdentifier,
        value.requestedVersion,
        value.github,
        value.installationType,
      )
  ) {
    throw new Error(
      "Managed package metadata is invalid or unsupported; it was left unchanged.",
    );
  }
  return value;
}

export async function inspectManagedPackages(
  installRoot = managedInstallRoot(),
): Promise<ManagedPackageInspection[]> {
  let entries;
  try {
    entries = await readdir(installRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const packages: ManagedPackageInspection[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = resolve(installRoot, entry.name);
    const metadata = await readManagedPackageMetadata(directory).catch(
      (error: unknown) => {
        if (
          error instanceof Error &&
          /metadata is malformed|metadata is invalid/i.test(error.message)
        ) {
          return null;
        }
        throw error;
      },
    );
    if (metadata === null) {
      packages.push({ directory, status: "metadata_invalid" });
    } else if (!metadata) {
      packages.push({ directory, status: "metadata_missing" });
    } else {
      packages.push({
        directory,
        status: "valid",
        packageIdentifier: metadata.packageIdentifier,
        installedVersion: metadata.installedVersion,
        servers: metadata.servers,
      });
    }
  }
  return packages;
}

export async function findManagedNpm(
  identifier: string,
  requestedVersion?: string,
  installRoot = managedInstallRoot(),
): Promise<ManagedNpmResult | undefined> {
  const directory = managedInstallPath(
    identifier,
    requestedVersion,
    installRoot,
  );
  const metadata = await readManagedPackageMetadata(directory);
  if (!metadata) return undefined;
  if (metadata.packageIdentifier !== identifier)
    throw new Error(
      "Managed package metadata does not match the requested package.",
    );
  let resolvedPackage: { version: string; bin: string };
  try {
    resolvedPackage = await resolveInstalledPackage(directory, identifier);
  } catch {
    throw new Error(
      "Managed package metadata exists, but its installed files are incomplete or invalid.",
    );
  }
  return {
    directory,
    packageIdentifier: identifier,
    installedVersion: resolvedPackage.version,
    command: process.execPath,
    args: [resolvedPackage.bin],
    reused: true,
    lifecycleScriptsEnabled: metadata.lifecycleScriptsEnabled === true,
    documentedRequirements: await readDocumentedRequirements(
      directory,
      identifier,
    ),
  };
}

export async function installManagedNpm(
  identifier: string,
  requestedVersion?: string,
  timeoutMs = 180_000,
  options: ManagedNpmOptions = {},
): Promise<ManagedNpmResult> {
  validateNpmPackageIdentifier(identifier);
  if (
    requestedVersion &&
    !/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(requestedVersion)
  ) {
    throw new Error("The npm package version contains unsupported characters.");
  }
  const reference = `${identifier}${requestedVersion ? `@${requestedVersion}` : ""}`;
  const root = options.installRoot ?? managedInstallRoot();
  const directory = managedInstallPath(identifier, requestedVersion, root);
  const metadataPath = join(directory, "mcpget-installation.json");
  return withFileLock(
    directory,
    async () => {
      const existing = await findManagedNpm(identifier, requestedVersion, root);
      if (existing) {
        const requestedLifecyclePolicy = options.allowLifecycleScripts === true;
        if (existing.lifecycleScriptsEnabled !== requestedLifecyclePolicy) {
          throw new Error(
            `Existing managed npm installation was created with package installation scripts ${existing.lifecycleScriptsEnabled ? "allowed" : "not allowed"}. Remove and reinstall it explicitly to change this choice.`,
          );
        }
        return existing;
      }
      await isRealManagedDirectory(directory);
      let existingContents: string[] = [];
      try {
        existingContents = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (existingContents.length) {
        throw new Error(
          "Managed package directory contains files but has no valid MCPGet metadata; inspect it before reinstalling.",
        );
      }
      await mkdir(directory, { recursive: true });
      try {
        await (
          options.runInstaller ??
          ((target, ref, timeout) => {
            const [command, args] = npmInvocation(
              target,
              ref,
              options.allowLifecycleScripts === true,
            );
            return runManagedNpmProcess(command, args, timeout, {
              ...(options.signal ? { signal: options.signal } : {}),
            });
          })
        )(directory, reference, timeoutMs);
        const installed = await resolveInstalledPackage(directory, identifier);
        const metadata: ManagedMetadata = {
          schemaVersion: 1,
          packageIdentifier: identifier,
          ...(requestedVersion ? { requestedVersion } : {}),
          installedVersion: installed.version,
          installationType: "npm",
          installationLocation: directory,
          installedAt: new Date().toISOString(),
          servers: [],
          lifecycleScriptsEnabled: options.allowLifecycleScripts === true,
        };
        await writeManagedMetadata(metadataPath, metadata);
        return {
          directory,
          packageIdentifier: identifier,
          installedVersion: installed.version,
          command: process.execPath,
          args: [installed.bin],
          reused: false,
          lifecycleScriptsEnabled: options.allowLifecycleScripts === true,
          documentedRequirements: await readDocumentedRequirements(
            directory,
            identifier,
          ),
        };
      } catch (error) {
        if (!(error instanceof ManagedNpmTerminationError)) {
          try {
            await rm(directory, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 100,
            });
          } catch (cleanupError) {
            throw new Error(
              "Managed npm installation failed and its incomplete directory could not be removed; inspect it before retrying.",
              { cause: cleanupError },
            );
          }
        }
        throw error;
      }
    },
    { timeoutMs: timeoutMs + 30_000 },
  );
}

export async function installManagedPython(
  identifier: string,
  requestedVersion?: string,
  timeoutMs = 180_000,
  options: {
    installRoot?: string;
    runInstaller?: (directory: string, reference: string) => Promise<void>;
  } = {},
): Promise<ManagedNpmResult> {
  const directory = managedPythonInstallPath(
    identifier,
    requestedVersion,
    options.installRoot,
  );
  const reference = requestedVersion
    ? `${identifier}==${requestedVersion}`
    : identifier;
  return withFileLock(
    directory,
    async () => {
      const metadata = await readManagedPackageMetadata(directory);
      if (metadata) {
        if (
          metadata.installationType !== "python" ||
          metadata.packageIdentifier !== identifier ||
          metadata.requestedVersion !== requestedVersion ||
          !metadata.python
        )
          throw new Error(
            "Managed Python package metadata does not match the requested source.",
          );
        const installed = await resolveGitHubInstalledPackage(directory, {
          type: "python",
          identifier,
          ...metadata.python,
        });
        if (installed.version !== metadata.installedVersion)
          throw new Error(
            "The managed Python package version no longer matches its metadata.",
          );
        return {
          directory,
          packageIdentifier: identifier,
          installedVersion: installed.version,
          command: installed.command,
          args: installed.args,
          reused: true,
          lifecycleScriptsEnabled: false,
        };
      }
      await isRealManagedDirectory(directory);
      let existing: string[] = [];
      try {
        existing = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (existing.length)
        throw new Error(
          "The managed Python directory is not empty and has no valid metadata; inspect it before retrying.",
        );
      await mkdir(directory, { recursive: true });
      try {
        await (
          options.runInstaller ??
          (async (target: string, packageReference: string) => {
            const venv = join(target, "venv");
            const python = join(
              venv,
              process.platform === "win32" ? "Scripts" : "bin",
              process.platform === "win32" ? "python.exe" : "python",
            );
            const env = isolatedInstallerEnvironment(target);
            await runManagedNpmProcess(
              "uv",
              ["venv", venv, "--no-python-downloads"],
              timeoutMs,
              { env, cwd: target, label: "uv" },
            );
            await runManagedNpmProcess(
              "uv",
              [
                "pip",
                "install",
                "--python",
                python,
                "--no-python-downloads",
                "--no-config",
                "--default-index",
                "https://pypi.org/simple",
                "--",
                packageReference,
              ],
              timeoutMs,
              { env, cwd: target, label: "uv" },
            );
          })
        )(directory, reference);
        const python = await discoverPythonEntryPoint(directory, identifier);
        const installed = await resolveGitHubInstalledPackage(directory, {
          type: "python",
          identifier,
          ...python,
        });
        if (requestedVersion && installed.version !== requestedVersion)
          throw new Error(
            "The installed Python package version differs from the requested version.",
          );
        await writeManagedMetadata(
          join(directory, "mcpget-installation.json"),
          {
            schemaVersion: 1,
            packageIdentifier: identifier,
            ...(requestedVersion ? { requestedVersion } : {}),
            installedVersion: installed.version,
            installationType: "python",
            python,
            installationLocation: directory,
            installedAt: new Date().toISOString(),
            lifecycleScriptsEnabled: false,
            servers: [],
          },
        );
        return {
          directory,
          packageIdentifier: identifier,
          installedVersion: installed.version,
          command: installed.command,
          args: installed.args,
          reused: false,
          lifecycleScriptsEnabled: false,
        };
      } catch (error) {
        if (!(error instanceof ManagedNpmTerminationError)) {
          try {
            await rm(directory, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 100,
            });
          } catch (cleanupError) {
            throw new Error(
              "The incomplete managed Python directory could not be removed; inspect it before retrying.",
              { cause: cleanupError },
            );
          }
        }
        throw error;
      }
    },
    { timeoutMs: timeoutMs * 2 + 30_000 },
  );
}

export interface ManagedGitHubOptions {
  installRoot?: string;
  allowLifecycleScripts?: boolean;
  allowRepositoryBuild?: boolean;
  allowUnlockedDependencies?: boolean;
  runInstaller?: (directory: string, plan: GitHubPackagePlan) => Promise<void>;
}

export function managedGitHubInstallPath(
  plan: GitHubPackagePlan,
  root = managedInstallRoot(),
): string {
  const github = validateGitHubPackagePlan(plan);
  return join(
    resolve(root),
    managedInstallKey(
      plan.identifier,
      undefined,
      github,
      plan.type === "npm"
        ? "github-npm"
        : plan.publishedWheel
          ? "github-pypi"
          : "github-python",
    ),
  );
}

export async function installManagedGitHub(
  plan: GitHubPackagePlan,
  timeoutMs = 180_000,
  options: ManagedGitHubOptions = {},
): Promise<ManagedNpmResult> {
  const github = validateGitHubPackagePlan(plan);
  if (
    plan.type === "python" &&
    !plan.publishedWheel &&
    options.allowRepositoryBuild !== true
  )
    throw new Error(
      "Python source builds require explicit repository-build approval.",
    );
  if (plan.publishedWheel && options.allowUnlockedDependencies !== true)
    throw new Error(
      "The PyPI route requires explicit approval for unlocked dependencies.",
    );
  if (plan.type === "python" && options.allowLifecycleScripts)
    throw new Error(
      "npm lifecycle-script approval cannot be used for Python packages.",
    );
  const root = options.installRoot ?? managedInstallRoot();
  const directory = managedGitHubInstallPath(plan, root);
  const installationType =
    plan.type === "npm"
      ? "github-npm"
      : plan.publishedWheel
        ? "github-pypi"
        : "github-python";
  return withFileLock(
    directory,
    async () => {
      const metadata = await readManagedPackageMetadata(directory);
      if (metadata) {
        if (
          metadata.installationType !== installationType ||
          metadata.packageIdentifier !== plan.identifier ||
          JSON.stringify(metadata.github) !== JSON.stringify(github)
        )
          throw new Error(
            "Managed GitHub package metadata does not match the requested source.",
          );
        if (
          metadata.lifecycleScriptsEnabled !==
          (options.allowLifecycleScripts === true)
        )
          throw new Error(
            "The existing package was installed with a different lifecycle-script policy.",
          );
        if (plan.publishedWheel)
          await verifyStoredWheel(directory, plan.publishedWheel);
        const installed = await resolveGitHubInstalledPackage(directory, plan);
        if (plan.declaredVersion && plan.declaredVersion !== installed.version)
          throw new Error(
            "The installed package version differs from the inspected manifest.",
          );
        if (installed.version !== metadata.installedVersion)
          throw new Error(
            "The managed GitHub package version no longer matches its metadata.",
          );
        return {
          directory,
          packageIdentifier: plan.identifier,
          installedVersion: installed.version,
          command: installed.command,
          args: installed.args,
          reused: true,
          lifecycleScriptsEnabled: metadata.lifecycleScriptsEnabled === true,
        };
      }
      await isRealManagedDirectory(directory);
      let existing: string[] = [];
      try {
        existing = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (existing.length)
        throw new Error(
          `The managed GitHub directory is not empty and has no valid metadata: ${directory}. It was left unchanged; inspect it before retrying.`,
        );
      await mkdir(directory, { recursive: true });
      try {
        await (
          options.runInstaller ??
          ((target, source) =>
            runGitHubInstaller(
              target,
              source,
              timeoutMs,
              options.allowLifecycleScripts === true,
            ))
        )(directory, plan);
        const installed = await resolveGitHubInstalledPackage(directory, plan);
        if (plan.declaredVersion && plan.declaredVersion !== installed.version)
          throw new Error(
            "The installed package version differs from the inspected manifest.",
          );
        const managed: ManagedMetadata = {
          schemaVersion: 1,
          packageIdentifier: plan.identifier,
          installedVersion: installed.version,
          installationType,
          installationLocation: directory,
          installedAt: new Date().toISOString(),
          lifecycleScriptsEnabled: options.allowLifecycleScripts === true,
          github,
          servers: [],
        };
        await writeManagedMetadata(
          join(directory, "mcpget-installation.json"),
          managed,
        );
        return {
          directory,
          packageIdentifier: plan.identifier,
          installedVersion: installed.version,
          command: installed.command,
          args: installed.args,
          reused: false,
          lifecycleScriptsEnabled: options.allowLifecycleScripts === true,
        };
      } catch (error) {
        if (!(error instanceof ManagedNpmTerminationError)) {
          try {
            await rm(directory, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 100,
            });
          } catch (cleanupError) {
            throw new Error(
              "The incomplete managed GitHub directory could not be removed; inspect it before retrying.",
              { cause: cleanupError },
            );
          }
        }
        throw error;
      }
    },
    { timeoutMs: timeoutMs * 2 + 30_000 },
  );
}

function validateGitHubPackagePlan(
  plan: GitHubPackagePlan,
): NonNullable<ManagedMetadata["github"]> {
  const github = {
    repositoryUrl: plan.repositoryUrl,
    commitSha: plan.commitSha,
    entryPoint: plan.entryPoint,
    ...(plan.entryTarget ? { entryTarget: plan.entryTarget } : {}),
    ...(plan.publishedWheel ? { publishedWheel: plan.publishedWheel } : {}),
  };
  if (
    !isGitHubMetadata(github) ||
    (plan.type !== "npm" && plan.type !== "python") ||
    (plan.publishedWheel !== undefined &&
      (plan.type !== "python" ||
        !isPublishedPythonWheel(plan.publishedWheel) ||
        normalizePythonName(plan.identifier) !==
          normalizePythonName(plan.publishedWheel.name) ||
        plan.declaredVersion !== plan.publishedWheel.version)) ||
    !plan.entryTarget ||
    (plan.type === "npm" &&
      (!isSafeNpmIdentifier(plan.identifier) ||
        !isSafeNpmTarget(plan.entryTarget))) ||
    (plan.type === "python" &&
      (!/^[a-z0-9][a-z0-9._-]*$/i.test(plan.identifier) ||
        !/^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_.]*$/.test(
          plan.entryTarget,
        )))
  )
    throw new Error("The GitHub package source or executable is invalid.");
  return github;
}

async function runGitHubInstaller(
  directory: string,
  plan: GitHubPackagePlan,
  timeoutMs: number,
  allowLifecycleScripts: boolean,
): Promise<void> {
  const env = isolatedInstallerEnvironment(directory);
  if (plan.publishedWheel)
    await downloadPublishedPythonWheel(
      plan.publishedWheel,
      join(directory, plan.publishedWheel.filename),
    );
  for (const invocation of gitHubInstallInvocations(
    directory,
    plan,
    allowLifecycleScripts,
  ))
    await runManagedNpmProcess(invocation.command, invocation.args, timeoutMs, {
      env,
      cwd: directory,
      label: invocation.label,
    });
}

export function gitHubInstallInvocations(
  directory: string,
  plan: GitHubPackagePlan,
  allowLifecycleScripts: boolean,
): Array<{ command: string; args: string[]; label: string }> {
  validateGitHubPackagePlan(plan);
  const identity = parseGitHubRepository(plan.repositoryUrl);
  if (plan.type === "npm") {
    const archive = `https://codeload.github.com/${identity.owner}/${identity.name}/tar.gz/${plan.commitSha}`;
    const args = [
      "install",
      "--prefix",
      directory,
      "--no-audit",
      "--no-fund",
      "--package-lock=true",
      allowLifecycleScripts ? "--foreground-scripts" : "--ignore-scripts",
      "--",
      archive,
    ];
    const command = process.platform === "win32" ? process.execPath : "npm";
    const actualArgs =
      process.platform === "win32"
        ? [
            join(
              dirname(process.execPath),
              "node_modules",
              "npm",
              "bin",
              "npm-cli.js",
            ),
            ...args,
          ]
        : args;
    return [{ command, args: actualArgs, label: "npm" }];
  }
  const venv = join(directory, "venv");
  const python = join(
    venv,
    process.platform === "win32" ? "Scripts" : "bin",
    process.platform === "win32" ? "python.exe" : "python",
  );
  return [
    {
      command: "uv",
      args: [
        "venv",
        venv,
        ...(plan.publishedWheel?.requiresPython
          ? ["--python", plan.publishedWheel.requiresPython]
          : []),
        "--no-python-downloads",
      ],
      label: "uv",
    },
    {
      command: "uv",
      args: [
        "pip",
        "install",
        "--python",
        python,
        "--no-python-downloads",
        ...(plan.publishedWheel
          ? [
              "--no-config",
              "--only-binary",
              ":all:",
              "--default-index",
              "https://pypi.org/simple",
            ]
          : []),
        "--",
        plan.publishedWheel
          ? join(directory, plan.publishedWheel.filename)
          : `git+${plan.repositoryUrl}@${plan.commitSha}`,
      ],
      label: "uv",
    },
  ];
}

async function verifyStoredWheel(
  directory: string,
  wheel: PublishedPythonWheel,
): Promise<void> {
  const path = join(directory, wheel.filename);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 20_000_000)
    throw new Error("The stored PyPI wheel is not a safe regular file.");
  if (
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex") !== wheel.sha256
  )
    throw new Error(
      "The stored PyPI wheel no longer matches its recorded hash.",
    );
}

function isolatedInstallerEnvironment(directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: directory,
    USERPROFILE: directory,
    TMP: directory,
    TEMP: directory,
    TMPDIR: directory,
    XDG_CACHE_HOME: join(directory, ".cache"),
    UV_CACHE_DIR: join(directory, ".uv-cache"),
    UV_PYTHON_DOWNLOADS: "never",
    UV_LINK_MODE: "copy",
    npm_config_cache: join(directory, ".npm-cache"),
    npm_config_userconfig: join(directory, ".npmrc"),
    npm_config_update_notifier: "false",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    PYTHONNOUSERSITE: "1",
  };
  for (const key of ["SystemRoot", "WINDIR", "PATHEXT", "ComSpec"])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

async function resolveGitHubInstalledPackage(
  directory: string,
  plan: Pick<
    GitHubPackagePlan,
    "type" | "identifier" | "entryPoint" | "entryTarget"
  >,
): Promise<{ version: string; command: string; args: string[] }> {
  if (plan.type === "npm") {
    const installed = await resolveInstalledPackage(
      directory,
      plan.identifier,
      plan.entryPoint,
      plan.entryTarget,
    );
    return {
      version: installed.version,
      command: process.execPath,
      args: [installed.bin],
    };
  }
  const venv = await safePythonVenv(directory);
  const executable = join(
    venv,
    process.platform === "win32" ? "Scripts" : "bin",
    `${plan.entryPoint}${process.platform === "win32" ? ".exe" : ""}`,
  );
  const realVenv = await realpath(venv);
  const realExecutable = await realpath(executable);
  if (!realExecutable.startsWith(`${realVenv}${sep}`))
    throw new Error(
      "The Python executable resolves outside its managed environment.",
    );
  if (
    !samePath(
      realExecutable,
      join(
        realVenv,
        process.platform === "win32" ? "Scripts" : "bin",
        `${plan.entryPoint}${process.platform === "win32" ? ".exe" : ""}`,
      ),
    )
  )
    throw new Error(
      "The Python executable differs from the planned configuration path.",
    );
  await access(realExecutable);
  const siteDirectories =
    process.platform === "win32"
      ? [join(venv, "Lib", "site-packages")]
      : (await readdir(join(venv, "lib")))
          .filter((name) => /^python\d+\.\d+$/.test(name))
          .map((name) => join(venv, "lib", name, "site-packages"));
  const normalized = normalizePythonName(plan.identifier);
  const found: string[] = [];
  for (const site of siteDirectories) {
    for (const name of await readdir(site)) {
      if (!name.endsWith(".dist-info")) continue;
      const distribution = name.slice(0, -".dist-info".length);
      const separator = distribution.lastIndexOf("-");
      if (
        separator < 1 ||
        normalizePythonName(distribution.slice(0, separator)) !== normalized
      )
        continue;
      const metadataPath = join(site, name, "METADATA");
      const actualMetadataPath = await realpath(metadataPath);
      if (!actualMetadataPath.startsWith(`${await realpath(venv)}${sep}`))
        throw new Error(
          "Python package metadata resolves outside its managed environment.",
        );
      if ((await stat(actualMetadataPath)).size > 1_000_000)
        throw new Error(
          "Installed Python package metadata exceeds the safety limit.",
        );
      const content = await readFile(actualMetadataPath, "utf8");
      const packageName = /^Name:\s*(\S+)\s*$/im.exec(content)?.[1];
      const version = /^Version:\s*(\S+)\s*$/im.exec(content)?.[1];
      const entriesPath = await realpath(join(site, name, "entry_points.txt"));
      if (
        !entriesPath.startsWith(`${await realpath(venv)}${sep}`) ||
        (await stat(entriesPath)).size > 1_000_000
      )
        throw new Error(
          "Python entry-point metadata is unsafe or exceeds the size limit.",
        );
      const entries = await readFile(entriesPath, "utf8");
      if (
        packageName &&
        normalizePythonName(packageName) === normalized &&
        version &&
        isSafeVersion(version) &&
        pythonEntryPointMatches(entries, plan.entryPoint, plan.entryTarget!)
      )
        found.push(version);
    }
  }
  if (found.length !== 1)
    throw new Error(
      "The installed Python package identity or version could not be verified.",
    );
  return { version: found[0]!, command: realExecutable, args: [] };
}

async function discoverPythonEntryPoint(
  directory: string,
  identifier: string,
): Promise<{ entryPoint: string; entryTarget: string }> {
  const venv = await safePythonVenv(directory);
  const venvReal = await realpath(venv);
  const siteDirectories =
    process.platform === "win32"
      ? [join(venv, "Lib", "site-packages")]
      : (await readdir(join(venv, "lib")))
          .filter((name) => /^python\d+\.\d+$/.test(name))
          .map((name) => join(venv, "lib", name, "site-packages"));
  const matches: Array<{ entryPoint: string; entryTarget: string }> = [];
  let distributions = 0;
  for (const site of siteDirectories) {
    for (const name of await readdir(site)) {
      if (!name.endsWith(".dist-info")) continue;
      const distribution = name.slice(0, -".dist-info".length);
      const separator = distribution.lastIndexOf("-");
      if (
        separator < 1 ||
        normalizePythonName(distribution.slice(0, separator)) !==
          normalizePythonName(identifier)
      )
        continue;
      distributions++;
      const metadataPath = await realpath(join(site, name, "METADATA"));
      const entriesPath = await realpath(join(site, name, "entry_points.txt"));
      for (const file of [metadataPath, entriesPath])
        if (
          !file.startsWith(`${venvReal}${sep}`) ||
          (await stat(file)).size > 1_000_000
        )
          throw new Error(
            "Python package metadata is unsafe or exceeds the size limit.",
          );
      const metadata = await readFile(metadataPath, "utf8");
      const packageName = /^Name:\s*(\S+)\s*$/im.exec(metadata)?.[1];
      if (
        !packageName ||
        normalizePythonName(packageName) !== normalizePythonName(identifier)
      )
        throw new Error(
          "The installed Python package identity could not be verified.",
        );
      let section = "";
      for (const line of (await readFile(entriesPath, "utf8")).split(/\r?\n/)) {
        const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
        if (header) section = header[1]!.trim();
        else if (section === "console_scripts") {
          const entry =
            /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*([A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(
              line,
            );
          if (entry)
            matches.push({ entryPoint: entry[1]!, entryTarget: entry[2]! });
        }
      }
    }
  }
  if (distributions !== 1)
    throw new Error(
      "The installed Python package identity could not be verified.",
    );
  const named = matches.filter(
    (entry) =>
      normalizePythonName(entry.entryPoint) === normalizePythonName(identifier),
  );
  if (named.length === 1) return named[0]!;
  if (matches.length === 1) return matches[0]!;
  throw new Error(
    "The Python package does not declare one unambiguous console entry point.",
  );
}

async function safePythonVenv(directory: string): Promise<string> {
  const venv = join(directory, "venv");
  const info = await lstat(venv);
  const root = await realpath(directory);
  const actual = await realpath(venv);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !actual.startsWith(`${root}${sep}`)
  )
    throw new Error("The Python environment is outside its managed directory.");
  return venv;
}

function normalizePythonName(value: string): string {
  return value.toLowerCase().replace(/[-_.]+/g, "-");
}

function pythonEntryPointMatches(
  contents: string,
  name: string,
  target: string,
): boolean {
  let section = "";
  for (const line of contents.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) section = header[1]!.trim();
    else if (section === "console_scripts") {
      const entry = /^\s*([^=\s]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (entry?.[1] === name && entry[2] === target) return true;
    }
  }
  return false;
}

function samePath(left: string, right: string): boolean {
  const first = resolve(left);
  const second = resolve(right);
  return process.platform === "win32"
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

export async function updateManagedMetadata(
  result: ManagedNpmResult,
  server: {
    serverIdentifier: string;
    serverName: string;
    client: string;
    configurationEntry: string;
    verificationStatus: string;
    lastVerifiedAt?: string;
  },
): Promise<void> {
  await withFileLock(result.directory, async () => {
    const path = join(result.directory, "mcpget-installation.json");
    const metadata = await readManagedPackageMetadata(result.directory);
    if (!metadata)
      throw new Error(
        "Managed package metadata is missing; association was not written.",
      );
    metadata.lifecycleScriptsEnabled = result.lifecycleScriptsEnabled;
    let item = metadata.servers.find(
      (value) => value.serverIdentifier === server.serverIdentifier,
    );
    if (!item) {
      item = {
        serverIdentifier: server.serverIdentifier,
        serverName: server.serverName,
        clients: [],
        configurationEntries: [],
        verificationStatus: server.verificationStatus,
      };
      metadata.servers.push(item);
    }
    if (!item.clients.includes(server.client)) item.clients.push(server.client);
    if (!item.configurationEntries.includes(server.configurationEntry))
      item.configurationEntries.push(server.configurationEntry);
    item.verificationStatus = server.verificationStatus;
    if (server.lastVerifiedAt) item.lastVerifiedAt = server.lastVerifiedAt;
    await writeManagedMetadata(path, metadata);
  });
}

export async function releaseManagedAssociation(
  installationPath: string,
  serverIdentifier: string,
  client: string | readonly string[],
  configurationEntry?: string,
  installRoot = managedInstallRoot(),
  adapters?: Awaited<ReturnType<typeof getClientAdaptersForContext>>,
): Promise<boolean> {
  const relevantAdapters = adapters ?? (await getClientAdaptersForContext());
  const root = resolve(installRoot);
  const target = resolve(installationPath);
  if (target !== root && !target.startsWith(`${root}${sep}`))
    throw new Error(
      "Refusing to remove a path outside MCPGet's managed installation directory.",
    );
  return withFileLock(target, async () => {
    const metadataPath = join(target, "mcpget-installation.json");
    const metadata = await readManagedPackageMetadata(target);
    if (!metadata) {
      if (await isRealManagedDirectory(target))
        throw new Error(
          "Managed files remain without ownership metadata; cleanup requires inspection.",
        );
      return false;
    }
    const item = metadata.servers.find(
      (value) => value.serverIdentifier === serverIdentifier,
    );
    if (!item) {
      if (
        !metadata.servers.length &&
        !(await hasManagedPackageReference(target, relevantAdapters))
      )
        throw new Error(
          "The managed association is absent but unreferenced files remain; retry recovery.",
        );
      return false;
    }
    await removeManagedClientAssociations(
      item,
      target,
      client,
      configurationEntry,
      relevantAdapters,
    );
    if (!item.clients.length && !item.configurationEntries.length)
      metadata.servers = metadata.servers.filter((value) => value !== item);
    if (metadata.servers.length) {
      await writeManagedMetadata(metadataPath, metadata);
      return false;
    }
    if (await hasManagedPackageReference(target, relevantAdapters)) {
      await writeManagedMetadata(metadataPath, metadata);
      return false;
    }
    await writeManagedMetadata(metadataPath, metadata);
    await removeManagedPackage(target, metadata);
    return true;
  });
}

export async function detachManagedAssociation(
  installationPath: string,
  serverIdentifier: string,
  client: string | readonly string[],
  configurationEntry: string | undefined,
  installRoot = managedInstallRoot(),
  adapters?: Awaited<ReturnType<typeof getClientAdaptersForContext>>,
): Promise<boolean> {
  const relevantAdapters = adapters ?? (await getClientAdaptersForContext());
  const root = resolve(installRoot);
  const target = resolve(installationPath);
  if (target !== root && !target.startsWith(`${root}${sep}`))
    throw new Error(
      "Refusing to update a path outside MCPGet's managed installation directory.",
    );
  return withFileLock(target, async () => {
    if (!(await isRealManagedDirectory(target))) return false;
    const metadataPath = join(target, "mcpget-installation.json");
    const metadata = await readManagedPackageMetadata(target);
    if (!metadata) return false;
    const item = metadata.servers.find(
      (value) => value.serverIdentifier === serverIdentifier,
    );
    if (!item) return false;
    await removeManagedClientAssociations(
      item,
      target,
      client,
      configurationEntry,
      relevantAdapters,
    );
    if (!item.clients.length && !item.configurationEntries.length)
      metadata.servers = metadata.servers.filter((value) => value !== item);
    await writeManagedMetadata(metadataPath, metadata);
    return true;
  });
}

async function removeManagedClientAssociations(
  item: ManagedServerAssociation,
  target: string,
  client: string | readonly string[],
  configurationEntry: string | undefined,
  adapters: Awaited<ReturnType<typeof getClientAdaptersForContext>>,
): Promise<void> {
  const removedClients = new Set(
    typeof client === "string" ? [client] : client,
  );
  const stillReferencedBy = new Set<string>();
  if (configurationEntry) {
    for (const adapter of adapters) {
      if (!item.clients.includes(adapter.id)) continue;
      try {
        await access(adapter.configPath());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const entry = (await adapter.read())[configurationEntry];
      if (
        entry &&
        configurationTextReferencesPath(JSON.stringify(entry), target)
      )
        stillReferencedBy.add(adapter.id);
    }
    const uninspectedClients = item.clients.some(
      (itemClient) =>
        !removedClients.has(itemClient) &&
        !adapters.some((adapter) => adapter.id === itemClient),
    );
    if (!uninspectedClients && stillReferencedBy.size === 0)
      item.configurationEntries = item.configurationEntries.filter(
        (value) => value !== configurationEntry,
      );
  }
  item.clients = item.clients.filter(
    (value) => !removedClients.has(value) || stillReferencedBy.has(value),
  );
}

export async function cleanupOrphanedManagedPackage(
  directory: string,
  installRoot = managedInstallRoot(),
  adapters?: Awaited<ReturnType<typeof getClientAdaptersForContext>>,
): Promise<boolean> {
  const relevantAdapters = adapters ?? (await getClientAdaptersForContext());
  const root = resolve(installRoot);
  const target = resolve(directory);
  if (target !== root && !target.startsWith(`${root}${sep}`))
    throw new Error(
      "Refusing to remove a path outside MCPGet's managed installation directory.",
    );
  return withFileLock(target, async () => {
    if (!(await isRealManagedDirectory(target))) return false;
    const metadata = await readManagedPackageMetadata(target);
    if (!metadata || metadata.servers.length) return false;
    if (await hasManagedPackageReference(target, relevantAdapters))
      return false;
    await removeManagedPackage(target, metadata);
    return true;
  });
}

async function removeManagedPackage(
  directory: string,
  metadata: ManagedMetadata,
): Promise<void> {
  if (
    process.platform === "win32" &&
    metadata.installationType !== "npm" &&
    metadata.installationType !== "github-npm"
  ) {
    const entryPoint =
      metadata.python?.entryPoint ?? metadata.github?.entryPoint;
    if (!entryPoint)
      throw new Error("The managed Python executable cannot be identified.");
    let venv: string | undefined;
    let realVenv: string | undefined;
    try {
      venv = await safePythonVenv(directory);
      realVenv = await realpath(venv);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (venv && realVenv)
      for (const name of [`${entryPoint}.exe`, "python.exe"]) {
        const executable = join(venv, "Scripts", name);
        let actual: string;
        try {
          actual = await realpath(executable);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (!samePath(actual, join(realVenv, "Scripts", name)))
          throw new Error("The managed Python executable path is redirected.");
        for (let attempt = 0; ; attempt++) {
          try {
            const handle = await open(actual, "r+");
            await handle.close();
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (
              !["EBUSY", "EPERM", "EACCES"].includes(code ?? "") ||
              attempt === 5
            )
              throw new Error(
                "The managed Python executable is in use or cannot be checked. Close the client/server and retry recovery.",
                { cause: error },
              );
            await delay(100 * (attempt + 1));
          }
        }
      }
  }
  const metadataPath = join(directory, "mcpget-installation.json");
  for (const name of await readdir(directory)) {
    if (name === "mcpget-installation.json") continue;
    await rm(join(directory, name), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
  await rm(metadataPath, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rmdir(directory);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          process.platform !== "win32" ||
          !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code ?? "") ||
          attempt === 5
        )
          throw error;
        await delay(100 * (attempt + 1));
      }
    }
  } catch (error) {
    try {
      if (await isRealManagedDirectory(directory))
        await writeManagedMetadata(metadataPath, metadata);
    } catch (restoreError) {
      throw new Error(
        "Managed package cleanup failed and its ownership metadata could not be restored; inspect the installation and recovery journal.",
        { cause: restoreError },
      );
    }
    throw error;
  }
}

export async function hasManagedPackageReference(
  packageDirectory: string,
  adapters?: Awaited<ReturnType<typeof getClientAdaptersForContext>>,
): Promise<boolean> {
  const relevantAdapters = adapters ?? (await getClientAdaptersForContext());
  const root = resolve(packageDirectory);
  for (const adapter of relevantAdapters) {
    let configurationText: string;
    try {
      await access(adapter.configPath());
      configurationText = await readFile(adapter.configPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (configurationTextReferencesPath(configurationText, root)) return true;
    const entries = await adapter.read();
    for (const entry of Object.values(entries)) {
      const candidates = [entry.command, ...(entry.args ?? [])].filter(
        (value): value is string => typeof value === "string",
      );
      if (
        candidates.some((candidate) => {
          const resolved = resolve(candidate);
          return resolved === root || resolved.startsWith(`${root}${sep}`);
        })
      )
        return true;
    }
  }
  return false;
}

function configurationTextReferencesPath(
  configurationText: string,
  root: string,
): boolean {
  const rawPathForms = [
    root,
    root.replace(/\\/g, "/"),
    root.replace(/\\/g, "\\\\"),
    JSON.stringify(root).slice(1, -1),
  ];
  const comparedConfiguration =
    process.platform === "win32"
      ? configurationText.toLowerCase()
      : configurationText;
  return rawPathForms.some((form) =>
    comparedConfiguration.includes(
      process.platform === "win32" ? form.toLowerCase() : form,
    ),
  );
}

async function isRealManagedDirectory(directory: string): Promise<boolean> {
  try {
    const stats = await lstat(directory);
    if (!stats.isDirectory() || stats.isSymbolicLink())
      throw new Error(
        "Managed package metadata is invalid because its path is not a real directory.",
      );
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeManagedMetadata(
  path: string,
  metadata: ManagedMetadata,
): Promise<void> {
  if (!isManagedMetadata(metadata))
    throw new Error("Refusing to write invalid managed package metadata.");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await renameWithRetry(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function resolveInstalledPackage(
  directory: string,
  identifier: string,
  expectedEntryPoint?: string,
  expectedEntryTarget?: string,
): Promise<{ version: string; bin: string }> {
  const packageDir = join(directory, "node_modules", ...identifier.split("/"));
  const resolvedPackageDir = await realpath(packageDir);
  if (!resolvedPackageDir.startsWith(`${await realpath(directory)}${sep}`))
    throw new Error(
      "The npm package resolves outside its managed installation directory.",
    );
  const metadataPath = await realpath(join(packageDir, "package.json"));
  if (
    !metadataPath.startsWith(`${resolvedPackageDir}${sep}`) ||
    (await stat(metadataPath)).size > 1_000_000
  )
    throw new Error(
      "The npm package metadata is unsafe or exceeds the size limit.",
    );
  const metadata = JSON.parse(
    await readFile(metadataPath, "utf8"),
  ) as PackageMetadata;
  if (metadata.name !== identifier || typeof metadata.version !== "string")
    throw new Error(
      "npm completed, but the installed package identity or version could not be verified.",
    );
  let binValue: unknown;
  if (typeof metadata.bin === "string") {
    if (
      expectedEntryPoint &&
      expectedEntryPoint !== identifier.split("/").at(-1)
    )
      throw new Error(
        "The installed npm package executable does not match the inspected entry point.",
      );
    binValue = metadata.bin;
  } else if (
    typeof metadata.bin === "object" &&
    metadata.bin !== null &&
    !Array.isArray(metadata.bin)
  ) {
    const bins = metadata.bin as Record<string, unknown>;
    const preferred = identifier
      .split("/")
      .at(-1)!
      .replace(/^mcp-server-/, "");
    binValue = expectedEntryPoint
      ? bins[expectedEntryPoint]
      : (bins[preferred] ??
        (Object.keys(bins).length === 1 ? Object.values(bins)[0] : undefined));
  }
  if (typeof binValue !== "string")
    throw new Error(
      "The installed npm package does not expose an unambiguous executable. Inspect the package documentation before using it.",
    );
  if (
    expectedEntryTarget &&
    binValue.replace(/^(?:\.\/)+/, "") !== expectedEntryTarget
  )
    throw new Error(
      "The installed npm executable path differs from the inspected manifest.",
    );
  const bin = resolve(packageDir, binValue);
  if (!isAbsolute(bin) || !bin.startsWith(`${resolve(packageDir)}${sep}`))
    throw new Error(
      "The npm package executable points outside its installation directory.",
    );
  const resolvedBin = await realpath(bin);
  if (!resolvedBin.startsWith(`${resolvedPackageDir}${sep}`))
    throw new Error(
      "The npm package executable resolves outside its installation directory.",
    );
  if (
    expectedEntryTarget &&
    !samePath(resolvedBin, resolve(resolvedPackageDir, binValue))
  )
    throw new Error(
      "The npm executable differs from the planned configuration path.",
    );
  await access(resolvedBin);
  return { version: metadata.version, bin: resolvedBin };
}

async function readDocumentedRequirements(
  directory: string,
  identifier: string,
): Promise<RegistryInputRequirement[]> {
  const packageDir = join(directory, "node_modules", ...identifier.split("/"));
  let readme: string;
  try {
    readme = await readFile(join(packageDir, "README.md"), "utf8");
  } catch {
    try {
      readme = await readFile(join(packageDir, "readme.md"), "utf8");
    } catch {
      return [];
    }
  }
  const found = new Map<string, RegistryInputRequirement>();
  for (const line of readme.split(/\r?\n/)) {
    if (
      !/required|must provide|must set|needed/i.test(line) ||
      !/api\s*key|token|credential|secret|environment variable|env var/i.test(
        line,
      )
    )
      continue;
    for (const match of line.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) {
      found.set(match[0], {
        name: match[0],
        required: true,
        secret: /api\s*key|token|credential|secret|password/i.test(
          `${line} ${match[0]}`,
        ),
        description: line.trim().slice(0, 240),
        deployment: "local-package",
      });
    }
  }
  return [...found.values()].slice(0, 8);
}

export function validateNpmPackageIdentifier(identifier: string): void {
  if (
    !/^(?:@[a-z0-9._~-]+\/)?[a-z0-9][a-z0-9._~-]*$/i.test(identifier) ||
    identifier.startsWith("-") ||
    identifier.startsWith(".")
  ) {
    throw new Error(
      "The npm package identifier is invalid or could be interpreted as an npm option.",
    );
  }
}

export function npmInvocation(
  directory: string,
  packageReference: string,
  allowLifecycleScripts: boolean,
): [string, string[]] {
  const { identifier, version } = parseNpmPackageReference(packageReference);
  validateNpmPackageIdentifier(identifier);
  if (
    version !== undefined &&
    (!version ||
      version.startsWith("-") ||
      /[\s/@\\]/.test(version) ||
      version.includes("\0"))
  ) {
    throw new Error(
      "The npm package reference contains an invalid version or tag.",
    );
  }
  const args = [
    "install",
    "--prefix",
    directory,
    "--no-audit",
    "--no-fund",
    "--package-lock=true",
    allowLifecycleScripts ? "--foreground-scripts" : "--ignore-scripts",
    "--",
    packageReference,
  ];
  if (process.platform !== "win32") return ["npm", args];
  const npmCli = join(
    dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  return [process.execPath, [npmCli, ...args]];
}

function parseNpmPackageReference(packageReference: string): {
  identifier: string;
  version?: string;
} {
  const separator = packageReference.lastIndexOf("@");
  if (packageReference.startsWith("@")) {
    const scopeSeparator = packageReference.indexOf("/");
    if (scopeSeparator < 2) return { identifier: packageReference };
    if (separator > scopeSeparator)
      return {
        identifier: packageReference.slice(0, separator),
        version: packageReference.slice(separator + 1),
      };
    return { identifier: packageReference };
  }
  if (separator > 0) {
    return {
      identifier: packageReference.slice(0, separator),
      version: packageReference.slice(separator + 1),
    };
  }
  return { identifier: packageReference };
}

export interface ManagedNpmProcessOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  label?: string;
  cwd?: string;
  stdio?: "ignore" | "inherit";
  timeoutMessage?: string;
  capture?: {
    stdout: (data: Buffer) => void;
    stderr: (data: Buffer) => void;
    exit: (code: number | null, signal: NodeJS.Signals | null) => void;
  };
  gracefulTimeoutMs?: number;
  forceTimeoutMs?: number;
  terminateTree?: (
    child: ChildProcess,
    gracefulTimeoutMs: number,
    forceTimeoutMs: number,
  ) => Promise<void>;
}

const defaultGracefulTerminationMs = 750;
const defaultForcedTerminationMs = 5_000;

export async function runManagedNpmProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  options: ManagedNpmProcessOptions = {},
): Promise<void> {
  if (options.signal?.aborted) throw new ManagedNpmCancelledError("ABORT");

  const child = spawn(command, args, {
    shell: false,
    windowsHide: true,
    stdio: options.capture
      ? ["ignore", "pipe", "pipe"]
      : (options.stdio ?? "ignore"),
    detached: process.platform !== "win32",
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  if (options.capture) {
    const capture = options.capture;
    child.stdout?.on("data", (data: Buffer) => capture.stdout(data));
    child.stderr?.on("data", (data: Buffer) => capture.stderr(data));
  }
  const exitPromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  const controller = new AbortController();
  let cancellation: ManagedNpmCancelledError | undefined;
  const cancel = (signal: NodeJS.Signals | "ABORT"): void => {
    if (cancellation) return;
    cancellation = new ManagedNpmCancelledError(signal);
    controller.abort();
  };
  const onSigint = (): void => cancel("SIGINT");
  const onSigterm = (): void => cancel("SIGTERM");
  const onAbort = (): void => cancel("ABORT");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<"timeout">((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
  });
  const cancellationPromise = new Promise<"cancelled">(
    (resolveCancellation) => {
      controller.signal.addEventListener(
        "abort",
        () => resolveCancellation("cancelled"),
        { once: true },
      );
    },
  );
  const terminateTree = options.terminateTree ?? terminateProcessTree;
  try {
    let outcome:
      | { code: number | null; signal: NodeJS.Signals | null }
      | "timeout"
      | "cancelled";
    try {
      outcome = await Promise.race([
        exitPromise,
        timeoutPromise,
        cancellationPromise,
      ]);
    } catch (error) {
      if (child.pid !== undefined)
        await terminateOrFail(
          child,
          terminateTree,
          options.gracefulTimeoutMs,
          options.forceTimeoutMs,
          error,
        );
      throw new Error(
        `Could not start or monitor the ${options.label ?? "npm"} runtime: ${error instanceof Error ? error.message : "unknown process error"}`,
        { cause: error },
      );
    }

    if (outcome !== "timeout" && outcome !== "cancelled") {
      options.capture?.exit(outcome.code, outcome.signal);
      if (outcome.code === 0) return;
      if (child.pid !== undefined) {
        try {
          await terminateOrFail(
            child,
            terminateTree,
            options.gracefulTimeoutMs,
            options.forceTimeoutMs,
          );
        } catch (error) {
          if (error instanceof ManagedNpmTerminationError)
            throw new ManagedNpmTerminationError(
              { cause: error },
              `Managed ${options.label ?? "npm"} installation failed with exit code ${outcome.code ?? "unknown"}.`,
            );
          throw error;
        }
      }
      throw new Error(
        `Managed ${options.label ?? "npm"} installation failed with exit code ${outcome.code ?? "unknown"}.`,
      );
    }

    await terminateOrFail(
      child,
      terminateTree,
      options.gracefulTimeoutMs,
      options.forceTimeoutMs,
    );
    if (outcome === "cancelled") throw cancellation;
    throw new Error(
      options.timeoutMessage ??
        `Managed ${options.label ?? "npm"} installation timed out; the incomplete isolated installation was removed.`,
    );
  } finally {
    if (timer) clearTimeout(timer);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

type TreeTerminator = NonNullable<ManagedNpmProcessOptions["terminateTree"]>;

async function terminateOrFail(
  child: ChildProcess,
  terminateTree: TreeTerminator,
  gracefulTimeoutMs = defaultGracefulTerminationMs,
  forceTimeoutMs = defaultForcedTerminationMs,
  cause?: unknown,
): Promise<void> {
  if (child.pid === undefined)
    throw new ManagedNpmTerminationError({
      cause: new Error("The npm process did not expose a PID for termination."),
    });
  try {
    await terminateTree(child, gracefulTimeoutMs, forceTimeoutMs);
  } catch (error) {
    throw new ManagedNpmTerminationError({ cause: cause ?? error });
  }
}

async function terminateProcessTree(
  child: ChildProcess,
  gracefulTimeoutMs: number,
  forceTimeoutMs: number,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(pid, gracefulTimeoutMs, forceTimeoutMs);
    return;
  }

  const processGroupId = -pid;
  try {
    process.kill(processGroupId, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
  }
  if (await waitForProcessGroupExit(processGroupId, gracefulTimeoutMs)) return;

  try {
    process.kill(processGroupId, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  if (!(await waitForProcessGroupExit(processGroupId, forceTimeoutMs)))
    throw new Error(
      "The npm process group remained active after force termination.",
    );
}

async function terminateWindowsProcessTree(
  pid: number,
  gracefulTimeoutMs: number,
  forceTimeoutMs: number,
): Promise<void> {
  let gracefulSucceeded = false;
  try {
    gracefulSucceeded =
      (await runTaskkill(pid, false, gracefulTimeoutMs)) === 0;
  } catch {
    gracefulSucceeded = false;
  }
  if (gracefulSucceeded && (await waitForProcessExit(pid, gracefulTimeoutMs)))
    return;

  const forceSucceeded = (await runTaskkill(pid, true, forceTimeoutMs)) === 0;
  if (!forceSucceeded || !(await waitForProcessExit(pid, forceTimeoutMs)))
    throw new Error(
      "Windows could not confirm termination of the npm process tree.",
    );
}

async function runTaskkill(
  pid: number,
  force: boolean,
  timeoutMs: number,
): Promise<number> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const executable = join(systemRoot, "System32", "taskkill.exe");
  const child = spawn(
    executable,
    ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])],
    { shell: false, windowsHide: true, stdio: "ignore" },
  );
  let closeResolve: (code: number | null) => void = () => undefined;
  let closeReject: (error: Error) => void = () => undefined;
  const closePromise = new Promise<number | null>(
    (resolveClose, rejectClose) => {
      closeResolve = resolveClose;
      closeReject = rejectClose;
    },
  );
  child.once("error", closeReject);
  child.once("close", (code) => closeResolve(code));
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      closePromise.then((code) => ({ kind: "closed" as const, code })),
      new Promise<{ kind: "timeout" }>((resolveTimeout) => {
        timer = setTimeout(
          () => resolveTimeout({ kind: "timeout" }),
          timeoutMs,
        );
      }),
    ]);
    if (outcome.kind === "closed") return outcome.code ?? -1;
    child.kill();
    const closed = await Promise.race([
      closePromise.then(() => true),
      delay(Math.min(timeoutMs, 500)).then(() => false),
    ]);
    if (!closed)
      throw new Error(
        "The Windows process-tree termination utility did not exit.",
      );
    throw new Error("The Windows process-tree termination utility timed out.");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForProcessGroupExit(
  processGroupId: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let firstAttempt = true;
  while (firstAttempt || Date.now() < deadline) {
    firstAttempt = false;
    try {
      process.kill(processGroupId, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return false;
}

async function waitForProcessExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let firstAttempt = true;
  while (firstAttempt || Date.now() < deadline) {
    firstAttempt = false;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return false;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function isManagedMetadata(value: unknown): value is ManagedMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const metadata = value as Record<string, unknown>;
  if (
    metadata.schemaVersion !== 1 ||
    typeof metadata.packageIdentifier !== "string" ||
    !isSafeNpmIdentifier(metadata.packageIdentifier) ||
    typeof metadata.installedVersion !== "string" ||
    !isSafeVersion(metadata.installedVersion) ||
    !["npm", "python", "github-npm", "github-python", "github-pypi"].includes(
      String(metadata.installationType),
    ) ||
    typeof metadata.installationLocation !== "string" ||
    typeof metadata.installedAt !== "string" ||
    !Number.isFinite(Date.parse(metadata.installedAt)) ||
    !Array.isArray(metadata.servers) ||
    (metadata.requestedVersion !== undefined &&
      (typeof metadata.requestedVersion !== "string" ||
        !isSafeVersion(metadata.requestedVersion))) ||
    (metadata.lifecycleScriptsEnabled !== undefined &&
      typeof metadata.lifecycleScriptsEnabled !== "boolean")
  )
    return false;
  if (metadata.installationType === "npm") {
    if (metadata.github !== undefined || metadata.python !== undefined)
      return false;
  } else if (metadata.installationType === "python") {
    const python = metadata.python;
    if (
      metadata.github !== undefined ||
      typeof python !== "object" ||
      python === null ||
      Array.isArray(python) ||
      typeof (python as Record<string, unknown>).entryPoint !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(
        (python as { entryPoint: string }).entryPoint,
      ) ||
      typeof (python as Record<string, unknown>).entryTarget !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_.]*$/.test(
        (python as { entryTarget: string }).entryTarget,
      )
    )
      return false;
  } else if (
    metadata.python !== undefined ||
    !isGitHubMetadata(metadata.github) ||
    !metadata.github.entryTarget ||
    (metadata.installationType === "github-npm" &&
      !isSafeNpmTarget(metadata.github.entryTarget)) ||
    (metadata.installationType === "github-python" &&
      !/^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_.]*$/.test(
        metadata.github.entryTarget,
      )) ||
    (metadata.installationType === "github-pypi" &&
      (!isPublishedPythonWheel(metadata.github.publishedWheel) ||
        normalizePythonName(metadata.packageIdentifier) !==
          normalizePythonName(metadata.github.publishedWheel.name) ||
        metadata.installedVersion !== metadata.github.publishedWheel.version ||
        !/^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_.]*$/.test(
          metadata.github.entryTarget,
        ))) ||
    (metadata.installationType !== "github-pypi" &&
      metadata.github.publishedWheel !== undefined)
  )
    return false;
  const serverIdentifiers = new Set<string>();
  return metadata.servers.every((server: unknown) => {
    if (typeof server !== "object" || server === null || Array.isArray(server))
      return false;
    const association = server as Record<string, unknown>;
    const identifier = association.serverIdentifier;
    if (
      typeof identifier !== "string" ||
      identifier.length === 0 ||
      serverIdentifiers.has(identifier)
    )
      return false;
    const valid =
      typeof association.serverName === "string" &&
      Array.isArray(association.clients) &&
      association.clients.every(
        (client: unknown) =>
          client === "claude" ||
          client === "claude-code" ||
          client === "copilot-vscode" ||
          client === "copilot-cli" ||
          client === "codex" ||
          client === "cursor",
      ) &&
      Array.isArray(association.configurationEntries) &&
      association.configurationEntries.every(
        (entry: unknown) => typeof entry === "string" && entry.length > 0,
      ) &&
      typeof association.verificationStatus === "string" &&
      (association.lastVerifiedAt === undefined ||
        (typeof association.lastVerifiedAt === "string" &&
          Number.isFinite(Date.parse(association.lastVerifiedAt))));
    if (!valid) return false;
    serverIdentifiers.add(identifier);
    return true;
  });
}

function isSafeNpmTarget(value: string): boolean {
  return (
    /^[A-Za-z0-9_./@+-]{1,240}$/.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function isGitHubMetadata(
  value: unknown,
): value is NonNullable<ManagedMetadata["github"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const github = value as Record<string, unknown>;
  if (
    typeof github.repositoryUrl !== "string" ||
    typeof github.commitSha !== "string" ||
    !/^[a-f0-9]{40}$/.test(github.commitSha) ||
    typeof github.entryPoint !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(github.entryPoint) ||
    (github.publishedWheel !== undefined &&
      !isPublishedPythonWheel(github.publishedWheel)) ||
    (github.entryTarget !== undefined &&
      (typeof github.entryTarget !== "string" ||
        !/^[A-Za-z0-9_./@+:-]{1,240}$/.test(github.entryTarget) ||
        github.entryTarget
          .split("/")
          .some((part) => part === "" || part === "." || part === "..")))
  )
    return false;
  try {
    return (
      parseGitHubRepository(github.repositoryUrl).url === github.repositoryUrl
    );
  } catch {
    return false;
  }
}

function isSafeNpmIdentifier(value: string): boolean {
  return /^(?:@[a-z0-9._~-]+\/)?[a-z0-9][a-z0-9._~-]*$/i.test(value);
}

function isSafeVersion(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(value)
  );
}
