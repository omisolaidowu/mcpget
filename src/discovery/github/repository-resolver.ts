import { GitHubApiClient, GitHubApiError } from "./github-api-client.js";

export interface GitHubRepositoryIdentity {
  owner: string;
  name: string;
  url: string;
}

export type SelectedReference =
  | { kind: "branch"; value: string }
  | { kind: "tag"; value: string }
  | { kind: "commit"; value: string };

export interface ResolvedGitHubRepository {
  repository: GitHubRepositoryIdentity & {
    defaultBranch: string;
    language?: string;
  };
  selectedReference: SelectedReference;
  commitSha: string;
  latestRelease?: { tagName: string; publishedAt?: string };
  description?: string;
  topics: string[];
}

export function parseGitHubRepository(input: string): GitHubRepositoryIdentity {
  let path: string;
  if (/^github:/i.test(input)) {
    path = input.slice(7);
  } else {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw invalidInput(
        "Use github:owner/repository or a GitHub repository URL.",
      );
    }
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== "github.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw invalidInput(
        "Use an HTTPS GitHub repository URL without credentials, query, or fragment.",
      );
    path = url.pathname.replace(/^\/|\/$/g, "");
  }
  const parts = path.split("/");
  const owner = parts[0];
  const name = parts[1]?.replace(/\.git$/i, "");
  if (
    parts.length !== 2 ||
    !owner ||
    !name ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(name) ||
    name === "." ||
    name === ".."
  )
    throw invalidInput(
      "GitHub repository identifiers must contain a valid owner and repository only.",
    );
  return { owner, name, url: `https://github.com/${owner}/${name}` };
}

export async function resolveGitHubRepository(
  client: GitHubApiClient,
  identity: GitHubRepositoryIdentity,
  selection?: SelectedReference,
): Promise<ResolvedGitHubRepository> {
  const base = `${client.apiBaseUrl}/repos/${encodeURIComponent(identity.owner)}/${encodeURIComponent(identity.name)}`;
  const repo = await client.getJson(new URL(base), true);
  if (repo === undefined)
    throw new GitHubApiError(
      "GitHub repository was not found or is inaccessible.",
      "http_failure",
      404,
    );
  if (
    !isRecord(repo) ||
    typeof repo.default_branch !== "string" ||
    !isValidRef(repo.default_branch) ||
    typeof repo.private !== "boolean" ||
    typeof repo.full_name !== "string" ||
    repo.full_name.toLowerCase() !==
      `${identity.owner}/${identity.name}`.toLowerCase()
  )
    throw invalidResponse("GitHub repository metadata is malformed.");
  if (repo.private)
    throw new GitHubApiError(
      "Only public GitHub repositories can be inspected.",
      "invalid_query",
    );

  const selectedReference = selection ?? {
    kind: "branch",
    value: repo.default_branch,
  };
  const value = selectedReference.value;
  let commitSha: string;
  if (selectedReference.kind === "commit") {
    if (!/^[a-f0-9]{7,40}$/i.test(value))
      throw invalidInput(
        "Commit must be a hexadecimal SHA of 7 to 40 characters.",
      );
    const commit = await client.getJson(
      new URL(`${base}/commits/${value}`),
      true,
    );
    if (commit === undefined)
      throw new GitHubApiError(
        "GitHub commit was not found or is inaccessible.",
        "http_failure",
        404,
      );
    if (!isRecord(commit) || !isSha(commit.sha))
      throw invalidResponse(
        "GitHub commit response does not contain a full SHA.",
      );
    commitSha = commit.sha.toLowerCase();
    if (!commitSha.startsWith(value.toLowerCase()))
      throw invalidResponse(
        "Resolved GitHub commit does not match the requested SHA.",
      );
  } else {
    if (!isValidRef(value))
      throw invalidInput(
        "Branch or tag contains invalid Git reference characters.",
      );
    const kind = selectedReference.kind === "branch" ? "heads" : "tags";
    const encoded = value.split("/").map(encodeURIComponent).join("/");
    const ref = await client.getJson(
      new URL(`${base}/git/ref/${kind}/${encoded}`),
      true,
    );
    if (ref === undefined)
      throw new GitHubApiError(
        `GitHub ${selectedReference.kind} was not found or is inaccessible.`,
        "http_failure",
        404,
      );
    if (
      !isRecord(ref) ||
      ref.ref !== `refs/${kind}/${value}` ||
      !isRecord(ref.object)
    )
      throw invalidResponse("GitHub reference response is malformed.");
    let object = ref.object;
    for (let depth = 0; object.type === "tag" && depth < 5; depth += 1) {
      if (!isSha(object.sha))
        throw invalidResponse("GitHub tag object does not contain a full SHA.");
      const tag = await client.getJson(
        new URL(`${base}/git/tags/${object.sha}`),
      );
      if (!isRecord(tag) || !isRecord(tag.object))
        throw invalidResponse("GitHub annotated tag response is malformed.");
      object = tag.object;
    }
    if (object.type !== "commit" || !isSha(object.sha))
      throw invalidResponse("GitHub reference did not resolve to a commit.");
    commitSha = object.sha.toLowerCase();
  }

  const release = await client.getJson(
    new URL(`${base}/releases/latest`),
    true,
  );
  if (
    release !== undefined &&
    (!isRecord(release) || typeof release.tag_name !== "string")
  )
    throw invalidResponse("GitHub release metadata is malformed.");
  const tagName = isRecord(release) && safeLabel(release.tag_name);
  const publishedAt =
    isRecord(release) &&
    typeof release.published_at === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(release.published_at)
      ? release.published_at
      : undefined;
  const language = safeLabel(repo.language);
  return {
    repository: {
      ...identity,
      defaultBranch: repo.default_branch,
      ...(language ? { language } : {}),
    },
    selectedReference,
    commitSha,
    ...(tagName
      ? { latestRelease: { tagName, ...(publishedAt ? { publishedAt } : {}) } }
      : {}),
    ...(typeof repo.description === "string"
      ? { description: repo.description }
      : {}),
    topics: Array.isArray(repo.topics)
      ? repo.topics
          .filter((topic): topic is string => typeof topic === "string")
          .slice(0, 30)
      : [],
  };
}

export function isGitHubInspectionInput(input: string): boolean {
  return (
    /^github:/i.test(input) ||
    /^https?:\/\/(?:[^/]*@)?(?:www\.)?github\.com(?::\d+)?(?:[/?#]|$)/i.test(
      input,
    )
  );
}

function isValidRef(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    // Git forbids control characters in ref names.
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x20\x7f~^:?*\\[\]]/.test(value) &&
    !value.includes("..") &&
    !value.includes("@{") &&
    !value.startsWith("-") &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    value
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          !part.startsWith(".") &&
          !part.endsWith(".") &&
          !part.endsWith(".lock"),
      )
  );
}

function isSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.+/-]{1,100}$/.test(value)
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidInput(message: string): GitHubApiError {
  return new GitHubApiError(message, "invalid_query");
}

function invalidResponse(message: string): GitHubApiError {
  return new GitHubApiError(message, "invalid_response");
}
