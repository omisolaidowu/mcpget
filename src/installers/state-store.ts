import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { InstallationRecord } from "../models/installation.js";
import type {
  GitHubComponentPlan,
  GitHubComponentRelationship,
} from "../models/github-component.js";
import { parseGitHubRepository } from "../discovery/github/repository-resolver.js";
import { isPublishedPythonWheel } from "../discovery/pypi-release.js";
import { renameWithRetry, withFileLock } from "./file-lock.js";

interface StateFile {
  schemaVersion: 1;
  installations: InstallationRecord[];
  [key: string]: unknown;
}
const EMPTY: StateFile = { schemaVersion: 1, installations: [] };

export class InstallationStateStore {
  constructor(
    readonly path = join(homedir(), ".mcpget", "installations.json"),
  ) {}
  async all(): Promise<InstallationRecord[]> {
    return (await this.read()).installations;
  }
  async get(
    id: string,
    client?: string,
    configPath?: string,
  ): Promise<InstallationRecord | undefined> {
    return (await this.all()).find(
      (record) =>
        record.id === id &&
        (!client || record.client === client) &&
        (!configPath || record.configPath === configPath),
    );
  }
  async put(record: InstallationRecord): Promise<void> {
    await withFileLock(this.path, async () => {
      const file = await this.read();
      const index = file.installations.findIndex(
        (item) =>
          item.id === record.id &&
          item.client === record.client &&
          item.configPath === record.configPath,
      );
      if (index < 0) file.installations.push(record);
      else file.installations[index] = record;
      await this.write(file);
    });
  }
  async delete(id: string, client: string, configPath?: string): Promise<void> {
    await withFileLock(this.path, async () => {
      const file = await this.read();
      file.installations = file.installations.filter(
        (item) =>
          item.id !== id ||
          item.client !== client ||
          (configPath !== undefined && item.configPath !== configPath),
      );
      await this.write(file);
    });
  }
  private async read(): Promise<StateFile> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return structuredClone(EMPTY);
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(
        "MCPGet installation state is invalid JSON; it was left unchanged.",
      );
    }
    if (!isStateFile(value))
      throw new Error(
        "MCPGet installation state has an unsupported format; it was left unchanged.",
      );
    for (const record of value.installations)
      if (record.github) {
        record.github.componentPlans ??= [];
        record.github.componentRelationships ??= [];
      }
    return value;
  }
  private async write(value: StateFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await renameWithRetry(temp, this.path);
    } finally {
      await rm(temp, { force: true });
    }
  }
}
function isStateFile(value: unknown): value is StateFile {
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as StateFile).schemaVersion === 1 &&
    Array.isArray((value as StateFile).installations)
  )
    return (value as StateFile).installations.every(isInstallationRecord);
  return false;
}

function isInstallationRecord(value: unknown): value is InstallationRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value as Record<string, unknown>;
  const states = record.states;
  return (
    typeof record.id === "string" &&
    typeof record.serverIdentifier === "string" &&
    typeof record.displayName === "string" &&
    (record.client === "claude" ||
      record.client === "claude-code" ||
      record.client === "copilot-vscode" ||
      record.client === "copilot-cli" ||
      record.client === "codex" ||
      record.client === "cursor") &&
    typeof record.source === "string" &&
    (record.strategy === "managed" ||
      record.strategy === "ephemeral" ||
      record.strategy === "remote") &&
    typeof record.configName === "string" &&
    typeof record.configPath === "string" &&
    (record.configScope === undefined ||
      record.configScope === "user" ||
      record.configScope === "project" ||
      record.configScope === "local") &&
    (record.projectRoot === undefined ||
      typeof record.projectRoot === "string") &&
    typeof record.createdAt === "string" &&
    Number.isFinite(Date.parse(record.createdAt)) &&
    (record.installationPath === undefined ||
      typeof record.installationPath === "string") &&
    (record.packageIdentifier === undefined ||
      typeof record.packageIdentifier === "string") &&
    (record.installedVersion === undefined ||
      typeof record.installedVersion === "string") &&
    (record.lifecycleScriptsEnabled === undefined ||
      typeof record.lifecycleScriptsEnabled === "boolean") &&
    (record.github === undefined || isGitHubRecord(record.github)) &&
    (record.remoteEndpoint === undefined ||
      typeof record.remoteEndpoint === "string") &&
    (record.remoteEndpointTrust === undefined ||
      record.remoteEndpointTrust === "pending" ||
      record.remoteEndpointTrust === "public_https" ||
      record.remoteEndpointTrust === "rejected") &&
    (record.lastError === undefined || typeof record.lastError === "string") &&
    typeof states === "object" &&
    states !== null &&
    !Array.isArray(states) &&
    [
      "resolved",
      "install_confirmed",
      "installed",
      "execution_registered",
      "configured",
      "setup_required",
      "authenticated",
      "startup_verified",
      "connection_verified",
      "client_connection_verified",
    ].every((key) =>
      isInstallationStep((states as Record<string, unknown>)[key]),
    )
  );
}
function isGitHubRecord(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const github = value as Record<string, unknown>;
  const reference = github.selectedReference;
  if (
    typeof github.repositoryUrl !== "string" ||
    typeof github.owner !== "string" ||
    typeof github.repository !== "string" ||
    typeof github.commitSha !== "string" ||
    !/^[a-f0-9]{40}$/.test(github.commitSha) ||
    !["Standard Python", "Standard Node.js"].includes(String(github.profile)) ||
    (github.publishedWheel !== undefined &&
      (!isPublishedPythonWheel(github.publishedWheel) ||
        github.profile !== "Standard Python")) ||
    (github.upstreamExecutions !== undefined &&
      (!Array.isArray(github.upstreamExecutions) ||
        !github.upstreamExecutions.every(isUpstreamExecution))) ||
    !Array.isArray(github.manualActions) ||
    !github.manualActions.every((item: unknown) => typeof item === "string") ||
    typeof reference !== "object" ||
    reference === null ||
    Array.isArray(reference) ||
    !["branch", "tag", "commit"].includes(
      String((reference as Record<string, unknown>).kind),
    ) ||
    typeof (reference as Record<string, unknown>).value !== "string" ||
    !Array.isArray(github.components) ||
    (github.selectedComponentId !== undefined &&
      typeof github.selectedComponentId !== "string") ||
    (github.componentPlans !== undefined &&
      (!Array.isArray(github.componentPlans) ||
        !github.componentPlans.every(
          (item: unknown) =>
            isComponentPlan(item) &&
            item.source.repositoryUrl === github.repositoryUrl &&
            item.source.commitSha === github.commitSha,
        ))) ||
    (github.selectedComponentId !== undefined &&
      (!Array.isArray(github.componentPlans) ||
        !github.componentPlans.some(
          (item: unknown) =>
            typeof item === "object" &&
            item !== null &&
            (item as Record<string, unknown>).id === github.selectedComponentId,
        ))) ||
    (github.componentRelationships !== undefined &&
      (!Array.isArray(github.componentRelationships) ||
        !github.componentRelationships.every(
          (item: unknown) =>
            isComponentRelationship(item) &&
            Array.isArray(github.componentPlans) &&
            github.componentPlans.some(
              (plan: unknown) =>
                typeof plan === "object" &&
                plan !== null &&
                (plan as Record<string, unknown>).id === item.from,
            ) &&
            github.componentPlans.some(
              (plan: unknown) =>
                typeof plan === "object" &&
                plan !== null &&
                (plan as Record<string, unknown>).id === item.to,
            ),
        ))) ||
    !github.components.every(
      (item: unknown) =>
        typeof item === "object" &&
        item !== null &&
        !Array.isArray(item) &&
        typeof (item as Record<string, unknown>).name === "string" &&
        ["automated", "manual"].includes(
          String((item as Record<string, unknown>).automation),
        ) &&
        ["pending", "installed", "verified", "failed", "manual"].includes(
          String((item as Record<string, unknown>).status),
        ),
    )
  )
    return false;
  try {
    const identity = parseGitHubRepository(github.repositoryUrl);
    return (
      identity.url === github.repositoryUrl &&
      identity.owner === github.owner &&
      identity.name === github.repository
    );
  } catch {
    return false;
  }
}

function isUpstreamExecution(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const item = value as Record<string, unknown>;
  const strings = (input: unknown): boolean =>
    Array.isArray(input) && input.every((entry) => typeof entry === "string");
  return (
    typeof item.methodId === "string" &&
    typeof item.componentId === "string" &&
    (item.operationId === undefined ||
      (typeof item.operationId === "string" &&
        /^[0-9a-f-]{36}$/i.test(item.operationId))) &&
    (item.source === undefined || isUpstreamSource(item.source)) &&
    typeof item.command === "string" &&
    strings(item.args) &&
    typeof item.cwd === "string" &&
    strings(item.environmentNames) &&
    item.approval === "explicit" &&
    ["running", "completed", "failed", "interrupted"].includes(
      String(item.status),
    ) &&
    typeof item.startedAt === "string" &&
    Number.isFinite(Date.parse(item.startedAt)) &&
    (item.finishedAt === undefined ||
      (typeof item.finishedAt === "string" &&
        Number.isFinite(Date.parse(item.finishedAt)))) &&
    (item.exitCode === undefined ||
      item.exitCode === null ||
      (typeof item.exitCode === "number" && Number.isInteger(item.exitCode))) &&
    ["stdoutBytes", "stderrBytes"].every(
      (key) =>
        item[key] === undefined ||
        (typeof item[key] === "number" &&
          Number.isSafeInteger(item[key]) &&
          Number(item[key]) >= 0),
    ) &&
    ["stdoutTruncated", "stderrTruncated"].every(
      (key) => item[key] === undefined || typeof item[key] === "boolean",
    ) &&
    (item.configBackupPath === undefined ||
      typeof item.configBackupPath === "string")
  );
}

function isUpstreamSource(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const source = value as Record<string, unknown>;
  return (
    source.type === "pypi" &&
    typeof source.package === "string" &&
    typeof source.version === "string" &&
    typeof source.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(source.sha256) &&
    typeof source.inspectionCommit === "string" &&
    /^[a-f0-9]{40}$/.test(source.inspectionCommit)
  );
}

function isComponentRelationship(
  value: unknown,
): value is GitHubComponentRelationship {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const relationship = value as Record<string, unknown>;
  return (
    typeof relationship.from === "string" &&
    typeof relationship.to === "string" &&
    [
      "required-dependency",
      "optional-dependency",
      "manual-prerequisite",
      "alternative-deployment",
      "supporting-integration",
    ].includes(String(relationship.type)) &&
    ["declared", "heuristic"].includes(String(relationship.confidence)) &&
    typeof relationship.explanation === "string"
  );
}

function isComponentPlan(value: unknown): value is GitHubComponentPlan {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const component = value as Record<string, unknown>;
  const source = component.source;
  const verification = component.verification;
  const strings = (input: unknown): boolean =>
    Array.isArray(input) && input.every((item) => typeof item === "string");
  return (
    typeof component.id === "string" &&
    /^component:[a-f0-9]{24}$/.test(component.id) &&
    [
      "mcp-server",
      "desktop-addon",
      "ide-extension",
      "external-application",
      "container-deployment",
      "supporting-component",
    ].includes(String(component.type)) &&
    ["declared", "heuristic"].includes(String(component.confidence)) &&
    typeof component.name === "string" &&
    typeof source === "object" &&
    source !== null &&
    !Array.isArray(source) &&
    typeof (source as Record<string, unknown>).repositoryUrl === "string" &&
    typeof (source as Record<string, unknown>).commitSha === "string" &&
    /^[a-f0-9]{40}$/.test(
      String((source as Record<string, unknown>).commitSha),
    ) &&
    typeof (source as Record<string, unknown>).path === "string" &&
    Array.isArray(component.evidence) &&
    component.evidence.every(
      (item: unknown) =>
        typeof item === "object" &&
        item !== null &&
        !Array.isArray(item) &&
        typeof (item as Record<string, unknown>).value === "string" &&
        typeof (item as Record<string, unknown>).source === "string" &&
        ["declared", "heuristic"].includes(
          String((item as Record<string, unknown>).confidence),
        ),
    ) &&
    ["managed-python", "managed-npm", "manual"].includes(
      String(component.method),
    ) &&
    ["Standard Python", "Standard Node.js", "Manual-assisted"].includes(
      String(component.profile),
    ) &&
    typeof component.eligibility === "string" &&
    (component.packageIdentifier === undefined ||
      typeof component.packageIdentifier === "string") &&
    strings(component.runtimeRequirements) &&
    strings(component.dependencyFiles) &&
    ["unknown", "not_enforced"].includes(String(component.dependencyStatus)) &&
    strings(component.environmentVariables) &&
    component.environmentVariableRequiredness === "unknown" &&
    strings(component.prerequisites) &&
    strings(component.approvals) &&
    strings(component.manualActions) &&
    strings(component.recovery) &&
    ["pending", "installed", "failed", "manual", "unknown"].includes(
      String(component.status),
    ) &&
    (component.lifecycleStatus === undefined ||
      [
        "not_installed",
        "installed",
        "configured",
        "verified",
        "pending_manual_integration",
        "failed",
        "unknown",
      ].includes(String(component.lifecycleStatus))) &&
    typeof verification === "object" &&
    verification !== null &&
    !Array.isArray(verification) &&
    [
      "packageInstallation",
      "executableAvailability",
      "mcpInitialization",
      "externalApplicationAvailability",
      "addonInstallation",
      "integrationConnectivity",
    ].every((key) =>
      [
        "pending",
        "verified",
        "failed",
        "not_verified",
        "not_applicable",
      ].includes(String((verification as Record<string, unknown>)[key])),
    )
  );
}

function isInstallationStep(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const step = value as Record<string, unknown>;
  return (
    [
      "completed",
      "not_applicable",
      "not_verified",
      "authentication_required",
      "setup_required",
      "failed",
    ].includes(String(step.status)) &&
    typeof step.detail === "string" &&
    (step.at === undefined || typeof step.at === "string")
  );
}
