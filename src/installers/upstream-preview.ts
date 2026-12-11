import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubInstallationMethod } from "../discovery/github/installation-methods.js";
import {
  downloadPublishedPythonWheel,
  isPublishedPythonWheel,
} from "../discovery/pypi-release.js";
import type { GitHubPackagePlan } from "./github-install-plan.js";
import { runManagedNpmProcess } from "./managed-npm.js";

type PreviewDependencies = {
  download?: typeof downloadPublishedPythonWheel;
  run?: typeof runManagedNpmProcess;
};

export async function runUpstreamPreview(
  method: GitHubInstallationMethod,
  plan: GitHubPackagePlan,
  dependencies: PreviewDependencies = {},
): Promise<void> {
  const wheel = plan.publishedWheel;
  const words = method.command.split(/\s+/);
  const normalize = (value: string) =>
    value.toLowerCase().replace(/[-_.]+/g, "-");
  if (
    !wheel ||
    !isPublishedPythonWheel(wheel) ||
    plan.type !== "python" ||
    !/^[a-f0-9]{40}$/.test(plan.commitSha) ||
    !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(plan.entryPoint) ||
    normalize(plan.identifier) !== normalize(wheel.name) ||
    plan.declaredVersion !== wheel.version ||
    method.kind !== "upstream-cli" ||
    method.purpose !== "setup" ||
    method.source.commitSha !== plan.commitSha ||
    words.length !== 3 ||
    words[0] !== "uvx" ||
    normalize(words[1]!) !== normalize(wheel.name) ||
    normalize(words[1]!) !== normalize(plan.entryPoint) ||
    !/^[a-z][a-z0-9-]*$/.test(words[2]!) ||
    !method.options.some((option) => option.name === "--dry-run")
  )
    throw new Error(
      "This upstream preview is unsupported: it requires a documented uvx setup command, a matching selected PyPI wheel and evidence for --dry-run.",
    );
  const directory = await mkdtemp(join(tmpdir(), "mcpget-upstream-preview-"));
  try {
    const wheelPath = join(directory, wheel.filename);
    await (dependencies.download ?? downloadPublishedPythonWheel)(
      wheel,
      wheelPath,
    );
    const env: NodeJS.ProcessEnv = {
      UV_CACHE_DIR: join(directory, "cache"),
      UV_PYTHON_DOWNLOADS: "never",
      PYTHONNOUSERSITE: "1",
      TMP: directory,
      TEMP: directory,
      TMPDIR: directory,
      XDG_CACHE_HOME: join(directory, "cache"),
    };
    for (const key of [
      "PATH",
      "HOME",
      "USERPROFILE",
      "SystemRoot",
      "WINDIR",
      "PATHEXT",
      "ComSpec",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CONFIG_HOME",
      "CODEX_HOME",
    ])
      if (process.env[key] !== undefined) env[key] = process.env[key];
    await (dependencies.run ?? runManagedNpmProcess)(
      "uvx",
      [
        "--isolated",
        "--no-cache",
        "--no-config",
        "--no-env-file",
        "--no-python-downloads",
        "--no-build",
        ...(wheel.requiresPython ? ["--python", wheel.requiresPython] : []),
        "--default-index",
        "https://pypi.org/simple",
        "--from",
        wheelPath,
        plan.entryPoint,
        words[2]!,
        "--dry-run",
      ],
      180_000,
      { env, cwd: directory, label: "upstream preview", stdio: "inherit" },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
