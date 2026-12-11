import { createHash } from "node:crypto";
import type { GitHubRepositoryFile } from "./repository-classifier.js";

export interface GitHubInstallationMethod {
  id: string;
  kind: "upstream-cli" | "package-manager" | "script" | "container";
  purpose:
    "setup" | "server" | "addon" | "inspection" | "deployment" | "unknown";
  command: string;
  source: { path: string; line: number; commitSha: string };
  prerequisites: string[];
  options: Array<{
    name: string;
    source: string;
    confidence: "documented" | "heuristic";
  }>;
  execution: {
    status: "manual" | "supported";
    reason: string;
  };
  provenance: string;
}

/**
 * Discover evidence, not executable instructions. Documentation and CLI source
 * may describe a different published artifact than the inspected revision.
 */
export function discoverGitHubInstallationMethods(
  files: GitHubRepositoryFile[],
  commitSha: string,
): GitHubInstallationMethod[] {
  const methods: GitHubInstallationMethod[] = [];
  const seen = new Set<string>();
  const documentation = files.filter((file) => /\.md$/i.test(file.path));
  for (const file of documentation) {
    let fenced = false;
    for (const [index, line] of file.content.split(/\r?\n/).entries()) {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        continue;
      }
      const candidates = [
        ...(fenced ? [line.trim().replace(/^\$\s+/, "")] : []),
        ...[...line.matchAll(/`([^`\r\n]{1,300})`/g)].map((match) => match[1]!),
      ];
      for (const raw of candidates) {
        const command = raw.trim();
        const classified = classify(command);
        if (!classified || seen.has(command) || methods.length >= 40) continue;
        seen.add(command);
        const optionNames = command.match(/(?:^|\s)--[a-z][a-z0-9-]*/gi) ?? [];
        const options: GitHubInstallationMethod["options"] = optionNames.map(
          (name) => ({
            name: name.trim(),
            source: `${file.path}:${index + 1}`,
            confidence: "documented",
          }),
        );
        if (classified.subcommand) {
          for (const candidate of files) {
            if (!candidate.path.endsWith(".py")) continue;
            for (const option of pythonParserOptions(
              candidate,
              classified.subcommand,
            ))
              if (!options.some((existing) => existing.name === option.name))
                options.push(option);
          }
        }
        methods.push({
          id: `method:${createHash("sha256").update(`${file.path}\0${command}`).digest("hex").slice(0, 20)}`,
          kind: classified.kind,
          purpose: classified.purpose,
          command,
          source: { path: file.path, line: index + 1, commitSha },
          prerequisites: classified.prerequisites,
          options,
          execution: {
            status: "manual",
            reason:
              "Documentation alone does not establish client scope, side effects, backup or rollback behavior; review and run this upstream method separately.",
          },
          provenance:
            classified.kind === "upstream-cli" ||
            classified.kind === "package-manager"
              ? "Documented at the inspected GitHub revision; a package-manager command may resolve a different published release."
              : "Documented at the inspected GitHub revision; execution and effects are not verified.",
        });
      }
    }
  }
  return methods;
}

function classify(command: string):
  | {
      kind: GitHubInstallationMethod["kind"];
      purpose: GitHubInstallationMethod["purpose"];
      prerequisites: string[];
      subcommand?: string;
    }
  | undefined {
  if (
    !command ||
    command.length > 300 ||
    [...command].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  )
    return undefined;
  const words = command.split(/\s+/);
  const tool = words[0]?.toLowerCase();
  if (tool === "uvx" || tool === "npx") {
    const packageIndex =
      tool === "npx" && ["-y", "--yes"].includes(words[1] ?? "") ? 2 : 1;
    if (
      !words[packageIndex] ||
      !/^[a-z0-9@][a-z0-9@/_.-]*$/i.test(words[packageIndex]!)
    )
      return undefined;
    const subcommand = words[packageIndex + 1];
    return {
      kind: "upstream-cli",
      purpose: purpose(subcommand),
      prerequisites: [tool === "uvx" ? "uvx and Python" : "npx and Node.js"],
      ...(subcommand && /^[a-z][a-z0-9-]*$/i.test(subcommand)
        ? { subcommand }
        : {}),
    };
  }
  if (
    (["pip", "pipx"].includes(tool ?? "") && words[1] === "install") ||
    (["python", "python3", "py"].includes(tool ?? "") &&
      words[1] === "-m" &&
      words[2] === "pip" &&
      words[3] === "install") ||
    (tool === "uv" && words[1] === "pip" && words[2] === "install") ||
    (tool === "npm" && ["install", "i"].includes(words[1] ?? ""))
  )
    return {
      kind: "package-manager",
      purpose: "unknown",
      prerequisites: [
        tool === "npm" ? "Node.js and npm" : "Python package manager",
      ],
    };
  if (tool === "docker" || tool === "docker-compose")
    return {
      kind: "container",
      purpose: "deployment",
      prerequisites: ["Docker"],
    };
  if (
    ((tool === "bash" ||
      tool === "sh" ||
      tool === "python" ||
      tool === "python3") &&
      /(?:install|setup|bootstrap)[^/]*\.(?:sh|py)$/i.test(words[1] ?? "")) ||
    ((tool === "curl" || tool === "wget") && /\|\s*(?:ba)?sh\b/.test(command))
  )
    return { kind: "script", purpose: "setup", prerequisites: [tool] };
  return undefined;
}

function purpose(
  subcommand: string | undefined,
): GitHubInstallationMethod["purpose"] {
  if (!subcommand || subcommand.startsWith("-")) return "server";
  if (/^(?:setup|configure|init)$/.test(subcommand)) return "setup";
  if (/^(?:install|update)-(?:addon|extension)$/.test(subcommand))
    return "addon";
  if (/^(?:addon|extension)-(?:paths|status|list)$/.test(subcommand))
    return "inspection";
  if (/^(?:install|start|serve|run)(?:-server)?$/.test(subcommand))
    return "server";
  return "unknown";
}

function pythonParserOptions(
  file: GitHubRepositoryFile,
  subcommand: string,
): GitHubInstallationMethod["options"] {
  const escaped = subcommand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(
    `\\b([A-Za-z_]\\w*)\\s*=\\s*[A-Za-z_]\\w*\\.add_parser\\(\\s*["']${escaped}["']`,
    "g",
  );
  const result: GitHubInstallationMethod["options"] = [];
  for (const match of file.content.matchAll(declaration)) {
    const variable = match[1]!;
    const pattern = new RegExp(
      `\\b${variable}\\.add_argument\\(\\s*["'](--[a-z][a-z0-9-]*)["']`,
      "gi",
    );
    for (const option of file.content.matchAll(pattern))
      result.push({
        name: option[1]!,
        source: `${file.path}:${file.content.slice(0, option.index).split("\n").length}`,
        confidence: "heuristic",
      });
  }
  return result;
}
