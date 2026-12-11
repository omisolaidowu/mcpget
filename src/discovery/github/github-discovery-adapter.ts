import type {
  DiscoveryProvider,
  DiscoveryProviderSearchResult,
  DiscoverySearchRequest,
} from "../provider.js";
import {
  deduplicateCandidates,
  type CandidateRevision,
  type PackageReference,
  type RepositoryLicenseMetadata,
  type RepositoryMetadata,
  type RepositoryReleaseMetadata,
  type ServerCandidate,
} from "../../models/server-candidate.js";
import {
  GitHubApiClient,
  GitHubApiError,
  type GitHubApiClientOptions,
} from "./github-api-client.js";
import {
  classifyGitHubRepository,
  type GitHubRepositoryFile,
} from "./repository-classifier.js";

type GitHubSort = "stars" | "recently-updated";

interface GitHubRepository {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  url: string;
  description?: string;
  defaultBranch?: string;
  stars?: number;
  forks?: number;
  openIssuesCount?: number;
  primaryLanguage?: string;
  createdAt?: string;
  updatedAt?: string;
  license?: RepositoryLicenseMetadata;
  topics: string[];
}

export interface GitHubDiscoveryAdapterOptions extends GitHubApiClientOptions {
  maxRepositoriesPerSearch?: number;
  maxFilesToInspect?: number;
}

const SEARCH_RESULT_LIMIT = 1_000;

export class GitHubDiscoveryAdapter implements DiscoveryProvider {
  readonly metadata = {
    id: "github",
    name: "GitHub",
    sourceType: "public-repository",
    baseUrl: "https://github.com",
  } as const;
  readonly capabilities = {
    searchModes: ["free-text", "keyword"],
    identifierLookup: true,
    filters: ["keywords", "topic", "language", "owner", "minStars", "sort"],
    pagination: "page",
  } as const;

  private readonly client: GitHubApiClient;
  private readonly maxRepositoriesPerSearch: number;
  private readonly maxFilesToInspect: number;
  private readonly ownerTypes = new Map<string, "user" | "org">();

  constructor(options: GitHubDiscoveryAdapterOptions = {}) {
    this.client = new GitHubApiClient(options);
    this.maxRepositoriesPerSearch = boundedInteger(
      options.maxRepositoriesPerSearch ?? 100,
      1,
      100,
      "maximum repositories per page",
    );
    this.maxFilesToInspect = boundedInteger(
      options.maxFilesToInspect ?? 8,
      1,
      12,
      "maximum repository files to inspect",
    );
  }

  async search(
    request: DiscoverySearchRequest,
  ): Promise<DiscoveryProviderSearchResult> {
    const page = request.pagination?.page ?? 1;
    const perPage = request.pagination?.perPage ?? 25;
    validatePagination(page, perPage, this.maxRepositoriesPerSearch);
    if (request.pagination?.cursor !== undefined)
      throw new GitHubApiError(
        "GitHub repository search uses page pagination, not cursors.",
        "invalid_query",
      );
    if (request.pagination?.offset !== undefined)
      throw new GitHubApiError(
        "GitHub repository search does not support offset pagination.",
        "invalid_query",
      );

    const builtSearch = await this.buildSearch(request);
    const url = new URL(`${this.client.apiBaseUrl}/search/repositories`);
    url.searchParams.set("q", builtSearch.query);
    url.searchParams.set("per_page", String(perPage));
    url.searchParams.set("page", String(page));
    if (builtSearch.sort) {
      url.searchParams.set(
        "sort",
        builtSearch.sort === "stars" ? "stars" : "updated",
      );
      url.searchParams.set("order", "desc");
    }

    const response = await this.client.getJson(url);
    const searchResult = parseSearchResponse(response);
    const candidates: ServerCandidate[] = [];
    for (const repository of searchResult.repositories)
      candidates.push(await this.toCandidate(repository));
    const uniqueCandidates = deduplicateCandidates(candidates);
    const hasMore =
      page * perPage < Math.min(searchResult.totalCount, SEARCH_RESULT_LIMIT);

    return {
      provider: this.metadata,
      candidates: uniqueCandidates,
      pagination: {
        page,
        perPage,
        hasMore,
        ...(hasMore ? { nextPage: page + 1 } : {}),
      },
      metadata: {
        totalCount: searchResult.totalCount,
        incompleteResults: searchResult.incompleteResults,
        sort: builtSearch.sort ?? "best-match",
        rateLimit: this.client.rateLimitMetadata,
      },
    };
  }

  async getByIdentifier(identifier: string): Promise<ServerCandidate> {
    const parts = identifier
      .trim()
      .replace(/\.git$/i, "")
      .split("/");
    if (
      parts.length !== 2 ||
      !parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part))
    )
      throw new GitHubApiError(
        "GitHub repository identifiers must use owner/repository format.",
        "invalid_query",
      );

    const url = new URL(
      `${this.client.apiBaseUrl}/repos/${encodeURIComponent(parts[0]!)}/${encodeURIComponent(parts[1]!)}`,
    );
    const value = await this.client.getJson(url, true);
    if (value === undefined)
      throw new GitHubApiError(
        `GitHub repository "${parts[0]}/${parts[1]}" was not found.`,
        "http_failure",
        404,
      );
    return this.toCandidate(parseRepository(value));
  }

  private async buildSearch(
    request: DiscoverySearchRequest,
  ): Promise<{ query: string; sort?: GitHubSort }> {
    const filters = request.filters ?? {};
    const supportedFilters = new Set([
      "keywords",
      "topic",
      "language",
      "owner",
      "minStars",
      "sort",
    ]);
    const unsupportedFilters = Object.keys(filters).filter(
      (filter) => !supportedFilters.has(filter),
    );
    if (unsupportedFilters.length)
      throw new GitHubApiError(
        "Unsupported GitHub search filter provided.",
        "invalid_query",
      );
    const terms: string[] = [];
    const query = request.query.trim();
    if (query) terms.push(query);

    for (const keyword of readStringList(filters, "keywords")) {
      const trimmed = keyword.trim();
      if (trimmed) terms.push(quoteSearchTerm(trimmed));
    }
    const qualifiers: string[] = [];
    for (const topic of readStringList(filters, "topic")) {
      const trimmed = topic.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(trimmed))
        throw new GitHubApiError(
          "GitHub topic filters must contain only letters, numbers, and hyphens.",
          "invalid_query",
        );
      qualifiers.push(`topic:${trimmed}`);
    }

    const language = readStringFilter(filters, "language");
    if (language) {
      if (!/^[A-Za-z0-9+#.-]{1,50}$/.test(language))
        throw new GitHubApiError(
          "GitHub language filter contains unsupported characters.",
          "invalid_query",
        );
      qualifiers.push(`language:${quoteQualifier(language)}`);
    }

    const owner = readStringFilter(filters, "owner");

    const minStars = readNumberFilter(filters, "minStars");
    if (minStars !== undefined) {
      if (!Number.isSafeInteger(minStars) || minStars < 0)
        throw new GitHubApiError(
          "The minimum star count must be a non-negative integer.",
          "invalid_query",
        );
      qualifiers.push(`stars:>=${minStars}`);
    }

    const sortValue = readStringFilter(filters, "sort")?.toLowerCase();
    let sort: GitHubSort | undefined;
    if (sortValue) {
      if (sortValue === "stars") sort = "stars";
      else if (sortValue === "updated" || sortValue === "recently-updated")
        sort = "recently-updated";
      else
        throw new GitHubApiError(
          'GitHub sort must be "stars" or "recently-updated".',
          "invalid_query",
        );
    }

    if (!terms.length && !qualifiers.length && !owner)
      throw new GitHubApiError(
        "A free-text query or at least one GitHub filter is required.",
        "invalid_query",
      );
    if (owner) qualifiers.push(await this.ownerQualifier(owner));
    const searchQuery = [...terms, ...qualifiers].join(" ");
    if (searchQuery.length > 256)
      throw new GitHubApiError(
        "GitHub search queries cannot exceed 256 characters.",
        "invalid_query",
      );
    return { query: searchQuery, ...(sort ? { sort } : {}) };
  }

  private async ownerQualifier(ownerInput: string): Promise<string> {
    const owner = ownerInput.trim();
    const explicit = /^(user|org):([A-Za-z0-9-]+)$/i.exec(owner);
    if (explicit)
      return `${explicit[1]!.toLowerCase()}:${explicit[2]!.toLowerCase()}`;
    if (!/^[A-Za-z0-9-]+$/.test(owner))
      throw new GitHubApiError(
        "GitHub owner filters must be valid account names.",
        "invalid_query",
      );

    const normalizedOwner = owner.toLowerCase();
    let type = this.ownerTypes.get(normalizedOwner);
    if (!type) {
      const url = new URL(
        `${this.client.apiBaseUrl}/users/${encodeURIComponent(owner)}`,
      );
      const value = await this.client.getJson(url, true);
      if (value === undefined)
        throw new GitHubApiError(
          `GitHub owner "${owner}" was not found.`,
          "invalid_query",
          404,
        );
      if (!isRecord(value) || typeof value.type !== "string")
        throw invalidResponse(
          "GitHub owner response is missing its account type.",
        );
      type = value.type.toLowerCase() === "organization" ? "org" : "user";
      this.ownerTypes.set(normalizedOwner, type);
    }
    return `${type}:${owner}`;
  }

  private async toCandidate(
    repository: GitHubRepository,
  ): Promise<ServerCandidate> {
    const repositoryMetadata: RepositoryMetadata = {
      owner: repository.owner,
      name: repository.name,
      fullName: repository.fullName,
      ...(repository.defaultBranch
        ? { defaultBranch: repository.defaultBranch }
        : {}),
      ...(repository.stars !== undefined ? { stars: repository.stars } : {}),
      ...(repository.forks !== undefined ? { forks: repository.forks } : {}),
      ...(repository.openIssuesCount !== undefined
        ? { openIssuesCount: repository.openIssuesCount }
        : {}),
      ...(repository.primaryLanguage
        ? { primaryLanguage: repository.primaryLanguage }
        : {}),
      ...(repository.createdAt ? { createdAt: repository.createdAt } : {}),
      ...(repository.updatedAt ? { updatedAt: repository.updatedAt } : {}),
      ...(repository.license ? { license: repository.license } : {}),
      ...(repository.topics.length ? { topics: repository.topics } : {}),
    };
    const fileEvidence = await this.getRepositoryFiles(repository);
    const release = await this.getLatestRelease(repository);
    const files = fileEvidence.files;
    const classification = classifyGitHubRepository({
      ...(repository.description
        ? { description: repository.description }
        : {}),
      topics: repository.topics,
      files,
      treeAvailable: fileEvidence.treeAvailable,
    });
    const packageIdentifiers = extractPackageIdentifiers(files);
    const revision: CandidateRevision | undefined = repository.defaultBranch
      ? { kind: "branch", value: repository.defaultBranch }
      : undefined;
    const sourceReference = {
      providerId: "github",
      sourceIdentifier: String(repository.id),
      sourceRecordUrl: repository.url,
      repositoryUrl: repository.url,
      ...(packageIdentifiers.length ? { packageIdentifiers } : {}),
      ...(release ? { version: release.tagName } : {}),
      ...(revision ? { revision } : {}),
    };

    return {
      candidateId: `github:${repository.id}`,
      name: repository.fullName,
      ...(repository.description
        ? { description: repository.description }
        : {}),
      repositoryUrl: repository.url,
      sourceRegistry: "GitHub",
      sourceRecordUrl: repository.url,
      repository: {
        ...repositoryMetadata,
        ...(release ? { latestRelease: release } : {}),
      },
      mcpClassification: classification,
      operational: {
        deploymentModels: [],
        transports: [],
        packages: packageIdentifiers,
        remoteEndpoints: [],
        configurationInputs: [],
        authentication: "Unknown",
        clientCompatibility: "Unknown",
        setupComplexity: "Unknown",
      },
      sourceReferences: [sourceReference],
    };
  }

  private async getLatestRelease(
    repository: GitHubRepository,
  ): Promise<RepositoryReleaseMetadata | undefined> {
    const url = new URL(
      `${this.client.apiBaseUrl}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/releases/latest`,
    );
    const value = await this.client.getJson(url, true);
    if (value === undefined) return undefined;
    if (!isRecord(value) || typeof value.tag_name !== "string")
      throw invalidResponse("GitHub release response is missing its tag name.");
    const tagName = value.tag_name.trim();
    if (!tagName)
      throw invalidResponse(
        "GitHub release response contains an empty tag name.",
      );
    const publishedAt = normalizeDate(value.published_at);
    return {
      tagName,
      ...(typeof value.name === "string" && value.name
        ? { name: value.name }
        : {}),
      ...(publishedAt ? { publishedAt } : {}),
      url: `${repository.url}/releases/tag/${encodeURIComponent(tagName)}`,
    };
  }

  private async getRepositoryFiles(
    repository: GitHubRepository,
  ): Promise<{ files: GitHubRepositoryFile[]; treeAvailable: boolean }> {
    const branch = repository.defaultBranch;
    if (!branch || !isValidBranch(branch))
      return { files: [], treeAvailable: false };
    const treeUrl = new URL(
      `${this.client.apiBaseUrl}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/git/trees/${encodeBranch(branch)}`,
    );
    treeUrl.searchParams.set("recursive", "1");
    let value: unknown | undefined;
    try {
      value = await this.client.getJson(treeUrl, true);
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        error.reason === "response_too_large"
      )
        return { files: [], treeAvailable: false };
      throw error;
    }
    if (value === undefined) return { files: [], treeAvailable: false };
    const tree = parseTreeResponse(value);
    const paths = selectFilesToInspect(tree.paths, this.maxFilesToInspect);
    const results = await Promise.all(
      paths.map(async (path) => {
        const url = new URL(
          `${this.client.rawBaseUrl}/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/${encodeBranch(branch)}/${path.split("/").map(encodeURIComponent).join("/")}`,
        );
        const content = await this.client.getText(url);
        return content === undefined ? undefined : { path, content };
      }),
    );
    return {
      files: results.filter(
        (file): file is GitHubRepositoryFile => file !== undefined,
      ),
      treeAvailable: !tree.truncated,
    };
  }
}

function parseSearchResponse(value: unknown): {
  totalCount: number;
  incompleteResults: boolean;
  repositories: GitHubRepository[];
} {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.total_count) ||
    (value.total_count as number) < 0 ||
    !Array.isArray(value.items)
  )
    throw invalidResponse("GitHub repository search response is malformed.");
  return {
    totalCount: value.total_count as number,
    incompleteResults: value.incomplete_results === true,
    repositories: value.items.map(parseRepository),
  };
}

function parseRepository(value: unknown): GitHubRepository {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.id) ||
    typeof value.full_name !== "string" ||
    typeof value.name !== "string" ||
    typeof value.html_url !== "string"
  )
    throw invalidResponse(
      "GitHub repository response is missing required fields.",
    );

  const fullName = value.full_name.trim();
  const name = value.name.trim();
  const [ownerFromFullName, nameFromFullName, ...extra] = fullName.split("/");
  const owner =
    isRecord(value.owner) && typeof value.owner.login === "string"
      ? value.owner.login.trim()
      : ownerFromFullName;
  if (
    extra.length ||
    !owner ||
    !name ||
    !nameFromFullName ||
    nameFromFullName.toLowerCase() !== name.toLowerCase() ||
    owner.toLowerCase() !== ownerFromFullName?.toLowerCase() ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(name)
  )
    throw invalidResponse("GitHub repository owner/name is invalid.");

  const url = canonicalGitHubRepositoryUrl(value.html_url, owner, name);
  if (!url) throw invalidResponse("GitHub repository URL is invalid.");

  const license = parseLicense(value.license);
  const stars = nonNegativeIntegerValue(value.stargazers_count);
  const forks = nonNegativeIntegerValue(value.forks_count);
  const openIssuesCount = nonNegativeIntegerValue(value.open_issues_count);
  const createdAt = normalizeDate(value.created_at);
  const updatedAt = normalizeDate(value.updated_at);
  const topics = Array.isArray(value.topics)
    ? value.topics.filter(
        (topic): topic is string =>
          typeof topic === "string" && topic.length > 0,
      )
    : [];
  return {
    id: value.id as number,
    owner,
    name,
    fullName: `${owner}/${name}`,
    url,
    ...(typeof value.description === "string" && value.description.trim()
      ? { description: value.description.trim() }
      : {}),
    ...(typeof value.default_branch === "string" && value.default_branch.trim()
      ? { defaultBranch: value.default_branch.trim() }
      : {}),
    ...(stars !== undefined ? { stars } : {}),
    ...(forks !== undefined ? { forks } : {}),
    ...(openIssuesCount !== undefined ? { openIssuesCount } : {}),
    ...(typeof value.language === "string" && value.language
      ? { primaryLanguage: value.language }
      : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(license ? { license } : {}),
    topics,
  };
}

function parseTreeResponse(value: unknown): {
  paths: string[];
  truncated: boolean;
} {
  if (!isRecord(value) || !Array.isArray(value.tree))
    throw invalidResponse("GitHub repository tree response is malformed.");
  const paths = value.tree
    .filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) &&
        entry.type === "blob" &&
        typeof entry.path === "string" &&
        isSafeRepositoryPath(entry.path),
    )
    .map((entry) => entry.path as string);
  return { paths, truncated: value.truncated === true };
}

function selectFilesToInspect(paths: string[], maximum: number): string[] {
  const uniquePaths = [...new Set(paths)];
  const readmes = uniquePaths
    .filter((path) => /^readme(?:\.[^/]+)?$/i.test(path.split("/").pop() ?? ""))
    .sort((left, right) => pathDepth(left) - pathDepth(right));
  const manifests = uniquePaths
    .filter((path) =>
      [
        "package.json",
        "pyproject.toml",
        "uv.lock",
        "mcp.json",
        ".mcp.json",
      ].includes((path.split("/").pop() ?? "").toLowerCase()),
    )
    .sort((left, right) => pathDepth(left) - pathDepth(right));
  const sources = uniquePaths
    .filter(
      (path) =>
        /\.(?:[cm]?[jt]sx?|py)$/i.test(path) &&
        !/(?:^|\/)(?:node_modules|vendor|dist|build|test|tests|examples?)(?:\/|$)/i.test(
          path,
        ),
    )
    .sort((left, right) => sourcePathScore(left) - sourcePathScore(right));
  const selected: string[] = [];
  for (const path of [
    ...readmes.slice(0, 1),
    ...manifests.slice(0, 3),
    ...sources,
  ]) {
    if (!selected.includes(path)) selected.push(path);
    if (selected.length >= maximum) break;
  }
  return selected;
}

function extractPackageIdentifiers(
  files: GitHubRepositoryFile[],
): PackageReference[] {
  const packages = new Map<string, PackageReference>();
  for (const file of files) {
    const basename = file.path.split("/").pop()?.toLowerCase();
    if (basename === "package.json") {
      let value: unknown;
      try {
        value = JSON.parse(file.content) as unknown;
      } catch {
        continue;
      }
      if (
        isRecord(value) &&
        typeof value.name === "string" &&
        /^@?[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)?$/.test(value.name)
      ) {
        const pkg = { registryType: "npm", identifier: value.name };
        packages.set(`npm:${value.name.toLowerCase()}`, pkg);
      }
    } else if (basename === "pyproject.toml") {
      const name = pyProjectName(file.content);
      if (name && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        const pkg = { registryType: "pypi", identifier: name };
        packages.set(`pypi:${name.toLowerCase().replace(/[._-]+/g, "-")}`, pkg);
      }
    }
  }
  return [...packages.values()];
}

function pyProjectName(content: string): string | undefined {
  let section = "";
  for (const line of content.split(/\r?\n/)) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1]!.toLowerCase();
      continue;
    }
    if (section === "project" || section === "tool.poetry") {
      const nameMatch = /^\s*name\s*=\s*["']([^"']+)["']/.exec(line);
      if (nameMatch) return nameMatch[1]!.trim();
    }
  }
  return undefined;
}

function parseLicense(value: unknown): RepositoryLicenseMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const spdxId =
    typeof value.spdx_id === "string" && value.spdx_id !== "NOASSERTION"
      ? value.spdx_id
      : undefined;
  const name = typeof value.name === "string" ? value.name : undefined;
  return spdxId || name
    ? {
        ...(spdxId ? { spdxId } : {}),
        ...(name ? { name } : {}),
      }
    : undefined;
}

function canonicalGitHubRepositoryUrl(
  value: string,
  owner: string,
  name: string,
): string | undefined {
  try {
    const url = new URL(value);
    const [pathOwner, pathName, ...extra] = url.pathname
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean);
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== "github.com" ||
      url.username ||
      url.password ||
      extra.length ||
      pathOwner?.toLowerCase() !== owner.toLowerCase() ||
      pathName?.replace(/\.git$/i, "").toLowerCase() !== name.toLowerCase()
    )
      return undefined;
    return `https://github.com/${owner}/${name}`;
  } catch {
    return undefined;
  }
}

function isSafeRepositoryPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1_000 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").some((part) => part === "." || part === "..") &&
    !hasControlCharacters(path)
  );
}

function isValidBranch(branch: string): boolean {
  return (
    branch.length <= 255 &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.includes("\\") &&
    !branch.split("/").some((part) => part === "." || part === "..") &&
    !hasControlCharacters(branch)
  );
}

function encodeBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

function pathDepth(path: string): number {
  return path.split("/").length;
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

function sourcePathScore(path: string): number {
  const lower = path.toLowerCase();
  const entrypoint = /(?:^|\/)(?:main|index|server)\.(?:[cm]?[jt]sx?|py)$/.test(
    lower,
  );
  const sourceDirectory = /(?:^|\/)src\//.test(lower);
  return (
    (entrypoint ? 0 : 2) + (sourceDirectory ? 0 : 1) + pathDepth(path) / 100
  );
}

function normalizeDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function nonNegativeIntegerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function readStringFilter(
  filters: DiscoverySearchRequest["filters"],
  name: string,
): string | undefined {
  const value = filters?.[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string")
    throw new GitHubApiError(
      `The GitHub "${name}" filter must be a string.`,
      "invalid_query",
    );
  return value.trim() || undefined;
}

function readStringList(
  filters: DiscoverySearchRequest["filters"],
  name: string,
): string[] {
  const value = filters?.[name];
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === "string"))
    return [...value];
  throw new GitHubApiError(
    `The GitHub "${name}" filter must be a string or list of strings.`,
    "invalid_query",
  );
}

function readNumberFilter(
  filters: DiscoverySearchRequest["filters"],
  name: string,
): number | undefined {
  const value = filters?.[name];
  if (value === undefined) return undefined;
  if (typeof value !== "number")
    throw new GitHubApiError(
      `The GitHub "${name}" filter must be a number.`,
      "invalid_query",
    );
  return value;
}

function quoteSearchTerm(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function quoteQualifier(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function validatePagination(
  page: number,
  perPage: number,
  maximumPerPage: number,
): void {
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(perPage) ||
    perPage < 1 ||
    perPage > maximumPerPage ||
    (page - 1) * perPage >= SEARCH_RESULT_LIMIT
  )
    throw new GitHubApiError(
      `GitHub pagination requires page >= 1, perPage <= ${maximumPerPage}, and a start offset below ${SEARCH_RESULT_LIMIT}.`,
      "invalid_query",
    );
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new RangeError(
      `GitHub ${label} must be an integer from ${minimum} to ${maximum}.`,
    );
  return value;
}

function invalidResponse(message: string): GitHubApiError {
  return new GitHubApiError(message, "invalid_response");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
