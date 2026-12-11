import type {
  CandidateClassification,
  CandidateEvidence,
  EvidenceConfidence,
} from "../../models/server-candidate.js";

export interface GitHubRepositoryFile {
  path: string;
  content: string;
}

export interface GitHubRepositoryEvidence {
  description?: string;
  topics: string[];
  files: GitHubRepositoryFile[];
  treeAvailable: boolean;
}

const MCP_MENTION = /\bMCP\b|Model Context Protocol/i;
const PACKAGE_MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "uv.lock",
]);
const MCP_MANIFESTS = new Set(["mcp.json", ".mcp.json", "mcp.yaml", "mcp.yml"]);

export function classifyGitHubRepository(
  repository: GitHubRepositoryEvidence,
): CandidateClassification {
  const evidence: CandidateEvidence[] = [];
  const reasons: string[] = [];
  const missingInformation: string[] = [];
  const readme = repository.files.find((file) =>
    /^readme(?:\.[^/]+)?$/i.test(file.path.split("/").pop() ?? ""),
  );
  const readmeMentionsMcp = Boolean(readme && MCP_MENTION.test(readme.content));
  const descriptionMentionsMcp = Boolean(
    repository.description && MCP_MENTION.test(repository.description),
  );
  const mcpTopics = repository.topics.filter((topic) =>
    /^(?:mcp|mcp-server|model-context-protocol)$/i.test(topic),
  );

  if (descriptionMentionsMcp) {
    evidence.push({
      source: "repository description",
      detail: "The description mentions MCP or Model Context Protocol.",
    });
  }
  if (mcpTopics.length) {
    evidence.push({
      source: "repository topics",
      detail: `MCP-related topics are declared: ${mcpTopics.join(", ")}.`,
    });
  }
  if (readme && readmeMentionsMcp) {
    evidence.push({
      source: readme.path,
      detail: "The README mentions MCP or Model Context Protocol.",
    });
  } else if (!readme) {
    missingInformation.push("README is missing or could not be read.");
  }

  const manifests = repository.files.filter((file) =>
    PACKAGE_MANIFESTS.has(file.path.split("/").pop()?.toLowerCase() ?? ""),
  );
  const mcpManifests = repository.files.filter((file) =>
    MCP_MANIFESTS.has(file.path.split("/").pop()?.toLowerCase() ?? ""),
  );
  if (!manifests.length)
    missingInformation.push(
      "No recognized package manifest (package.json, pyproject.toml, or uv.lock) was found.",
    );
  if (!repository.treeAvailable)
    missingInformation.push(
      "Repository file listing was unavailable or incomplete.",
    );

  const dependencyEvidence = new Set<string>();
  const hasEntrypoint = manifests.some((file) =>
    manifestHasEntrypoint(file.path, file.content),
  );
  for (const file of manifests) {
    const dependencyNames = declaredMcpDependencies(file.path, file.content);
    for (const dependencyName of dependencyNames) {
      dependencyEvidence.add(dependencyName);
      evidence.push({
        source: file.path,
        detail: `The package manifest declares the ${dependencyName} MCP SDK/runtime.`,
      });
    }
  }
  if (mcpManifests.length) {
    evidence.push({
      source: mcpManifests.map((file) => file.path).join(", "),
      detail:
        "An MCP configuration/manifest file is present; this alone does not establish a server implementation.",
    });
  }

  const sourceFiles = repository.files.filter((file) =>
    isSourceFile(file.path),
  );
  if (!sourceFiles.length)
    missingInformation.push(
      "No relevant source files were available for implementation checks.",
    );
  const implementationPaths = findServerImplementationPaths(repository.files);
  if (implementationPaths.length) {
    evidence.push({
      source: implementationPaths.join(", "),
      detail:
        "Source code constructs an MCP server and registers server capabilities or handlers.",
    });
  }

  const hasSdkEvidence =
    dependencyEvidence.size > 0 ||
    sourceFiles.some((file) => importsMcpRuntime(file.content));
  if (!hasSdkEvidence)
    missingInformation.push(
      "No MCP server SDK/runtime dependency or import was identified.",
    );
  if (!implementationPaths.length)
    missingInformation.push(
      "No MCP server construction and handler-registration pattern was identified.",
    );
  if (hasEntrypoint) {
    evidence.push({
      source: manifests
        .filter((file) => manifestHasEntrypoint(file.path, file.content))
        .map((file) => file.path)
        .join(", "),
      detail:
        "A package executable, start script, or Python console entry point is declared.",
    });
  } else if (repository.files.some((file) => isSourceEntrypoint(file.path))) {
    evidence.push({
      source: sourceFiles
        .filter((file) => isSourceEntrypoint(file.path))
        .map((file) => file.path)
        .join(", "),
      detail: "A conventional server entry-point source file is present.",
    });
  } else {
    missingInformation.push(
      "No executable package entry point or conventional server entry-point file was identified.",
    );
  }

  const sourceEntrypoint = sourceFiles.some((file) =>
    isSourceEntrypoint(file.path),
  );
  const hasExecutableEntrypoint = hasEntrypoint || sourceEntrypoint;
  let classification: CandidateClassification["classification"];
  let confidence: EvidenceConfidence;

  if (hasSdkEvidence && implementationPaths.length && hasExecutableEntrypoint) {
    classification = "confirmed MCP server";
    confidence = "high";
    reasons.push(
      "MCP server implementation evidence is corroborated by an MCP SDK/runtime signal and an executable entry point.",
    );
  } else if (hasSdkEvidence && implementationPaths.length) {
    classification = "likely MCP server";
    confidence = "medium";
    reasons.push(
      "MCP server implementation and SDK/runtime evidence are present, but no executable entry point was confirmed.",
    );
  } else if (
    hasSdkEvidence ||
    mcpManifests.length > 0 ||
    readmeMentionsMcp ||
    descriptionMentionsMcp ||
    mcpTopics.length > 0
  ) {
    classification = "MCP-related project";
    confidence = readmeMentionsMcp || mcpTopics.length > 0 ? "medium" : "low";
    reasons.push(
      "MCP-related metadata or configuration exists, but server implementation evidence is insufficient.",
    );
  } else {
    classification = "not an MCP server";
    confidence = "low";
    reasons.push(
      "No MCP-related metadata, manifest, SDK/runtime, or server implementation evidence was found.",
    );
  }

  return {
    classification,
    confidence,
    evidence,
    reasons,
    missingInformation: [...new Set(missingInformation)],
  };
}

function declaredMcpDependencies(path: string, content: string): string[] {
  const basename = path.split("/").pop()?.toLowerCase();
  if (basename === "package.json") {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      return [];
    }
    if (!isRecord(value)) return [];
    const dependencies = [
      ...readDependencyNames(value.dependencies),
      ...readDependencyNames(value.devDependencies),
      ...readDependencyNames(value.optionalDependencies),
      ...readDependencyNames(value.peerDependencies),
    ];
    return [...new Set(dependencies)].filter((name) =>
      /^(?:@modelcontextprotocol\/sdk|@modelcontextprotocol\/server(?:-.+)?|fastmcp)$/i.test(
        name,
      ),
    );
  }

  if (basename === "pyproject.toml") {
    const names = new Set<string>();
    for (const match of content.matchAll(
      /(?:^|[\s"'[,])(?:mcp|fastmcp)(?=\s*(?:\[|[<>=!~;,\]"']|$))/gim,
    )) {
      names.add(
        match[0]
          .trim()
          .replace(/^[\s"'[,]+/, "")
          .toLowerCase(),
      );
    }
    return [...names];
  }

  if (basename === "uv.lock") {
    return [
      ...new Set(
        [...content.matchAll(/^\s*name\s*=\s*"(mcp|fastmcp)"\s*$/gim)].map(
          (match) => match[1]!.toLowerCase(),
        ),
      ),
    ];
  }
  return [];
}

function manifestHasEntrypoint(path: string, content: string): boolean {
  const basename = path.split("/").pop()?.toLowerCase();
  if (basename === "package.json") {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      return false;
    }
    if (!isRecord(value)) return false;
    if (
      (typeof value.bin === "string" && value.bin.trim().length > 0) ||
      (isRecord(value.bin) &&
        Object.values(value.bin).some(
          (entry) => typeof entry === "string" && entry.trim().length > 0,
        ))
    )
      return true;
    const scripts = value.scripts;
    if (isRecord(scripts)) {
      return ["start", "serve"].some(
        (name) =>
          typeof scripts[name] === "string" && scripts[name].trim().length > 0,
      );
    }
    return false;
  }
  if (basename === "pyproject.toml") {
    let inScriptSection = false;
    for (const line of content.split(/\r?\n/)) {
      const section = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (section) {
        inScriptSection = /^(?:project|tool\.poetry)\.scripts$/i.test(
          section[1]!,
        );
        continue;
      }
      if (
        inScriptSection &&
        /^\s*[A-Za-z0-9_-]+\s*=\s*["'][^"']+["']/.test(line)
      )
        return true;
    }
    return false;
  }
  return false;
}

export function findServerImplementationPaths(
  files: GitHubRepositoryFile[],
): string[] {
  return files
    .filter(
      (file) =>
        isSourceFile(file.path) &&
        containsMcpServerImplementation(file.content),
    )
    .map((file) => file.path);
}

function containsMcpServerImplementation(content: string): boolean {
  const hasNodeServerConstruction =
    /\bnew\s+McpServer\s*\(/.test(content) ||
    (/\bnew\s+Server\s*\(/.test(content) &&
      /@modelcontextprotocol\/sdk\/server/.test(content));
  const importsPythonServer =
    /from\s+mcp\.server(?:\.[\w.]+)?\s+import[^\r\n]*\bServer\b/i.test(content);
  const hasPythonServerConstruction =
    /\bFastMCP\s*\(/.test(content) ||
    /\bmcp\.server\.Server\s*\(/i.test(content) ||
    (importsPythonServer && /\bServer\s*\(/.test(content));
  const registersServerFeatures =
    /\b(?:setRequestHandler|registerTool|registerResource)\b|\.tool\s*\(|\.resource\s*\(|@[\w.]*tool\b/i.test(
      content,
    );
  return (
    (hasNodeServerConstruction || hasPythonServerConstruction) &&
    registersServerFeatures
  );
}

function importsMcpRuntime(content: string): boolean {
  return /@modelcontextprotocol\/(?:sdk|server)|\b(?:from\s+mcp(?:\.|\s+import)|import\s+mcp\b|from\s+fastmcp|import\s+fastmcp)\b/i.test(
    content,
  );
}

function isSourceFile(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py)$/i.test(path);
}

function isSourceEntrypoint(path: string): boolean {
  return /(?:^|\/)(?:main|index|server)(?:\.[cm]?[jt]sx?|\.py)$/i.test(path);
}

function readDependencyNames(value: unknown): string[] {
  return isRecord(value)
    ? Object.keys(value).filter((name) => typeof value[name] === "string")
    : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
