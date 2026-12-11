import { describe, expect, it, vi } from "vitest";
import {
  GitHubApiClient,
  GitHubApiError,
} from "../../src/discovery/github/github-api-client.js";
import { GitHubDiscoveryAdapter } from "../../src/discovery/github/github-discovery-adapter.js";
import { classifyGitHubRepository } from "../../src/discovery/github/repository-classifier.js";
import {
  deduplicateCandidates,
  type ServerCandidate,
} from "../../src/models/server-candidate.js";

const serverRepository = {
  id: 123,
  name: "mcp-server",
  full_name: "acme/mcp-server",
  html_url: "https://github.com/acme/mcp-server",
  description: "An MCP server for internal tools",
  owner: { login: "acme", type: "Organization" },
  default_branch: "main",
  stargazers_count: 81,
  forks_count: 9,
  open_issues_count: 3,
  language: "TypeScript",
  created_at: "2024-01-02T03:04:05Z",
  updated_at: "2025-02-03T04:05:06Z",
  license: { spdx_id: "MIT", name: "MIT License" },
  topics: ["mcp", "developer-tools"],
};

const manifest = JSON.stringify({
  name: "@acme/mcp-server",
  dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" },
  bin: { "acme-mcp": "src/index.js" },
});
const source = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
const server = new McpServer({ name: "acme", version: "1.0.0" });
server.registerTool("ping", {}, async () => ({ content: [] }));
`;
const readme = "# Acme MCP server";

function response(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

function mockGitHubFetch(
  options: {
    repositories?: unknown[];
    totalCount?: number;
    readme?: string | Uint8Array | null;
    packageJson?: string | undefined;
    sourceFile?: string | undefined;
    release?: unknown;
    onRequest?: (
      url: URL,
      init: RequestInit | undefined,
    ) => Response | undefined;
  } = {},
): typeof fetch {
  const {
    repositories = [serverRepository],
    totalCount = repositories.length,
    readme: readmeContent = readme,
    packageJson = manifest,
    sourceFile = source,
    release,
  } = options;
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const customResponse = options.onRequest?.(url, init);
      if (customResponse) return customResponse;

      if (url.pathname === "/search/repositories")
        return response({
          total_count: totalCount,
          incomplete_results: false,
          items: repositories,
        });
      if (url.pathname === "/users/acme")
        return response({ type: "Organization" });
      if (url.pathname.endsWith("/releases/latest"))
        return release === undefined
          ? response(undefined, 404)
          : response(release);
      if (url.pathname.endsWith("/git/trees/main")) {
        return response({
          truncated: false,
          tree: [
            { path: "README.md", type: "blob" },
            { path: "package.json", type: "blob" },
            { path: "src/index.ts", type: "blob" },
          ],
        });
      }
      if (url.hostname === "raw.githubusercontent.com") {
        if (url.pathname.endsWith("/README.md")) {
          if (readmeContent === null) return response(undefined, 404);
          return new Response(readmeContent, { status: 200 });
        }
        if (url.pathname.endsWith("/package.json")) {
          if (packageJson === undefined) return response(undefined, 404);
          return new Response(packageJson, { status: 200 });
        }
        if (url.pathname.endsWith("/src/index.ts")) {
          if (sourceFile === undefined) return response(undefined, 404);
          return new Response(sourceFile, { status: 200 });
        }
      }
      return response({ message: "not found" }, 404);
    },
  );
  return fetchImpl as typeof fetch;
}

describe("GitHub repository classifier", () => {
  it("confirms only implementation with SDK and executable evidence", () => {
    const result = classifyGitHubRepository({
      description: "A useful MCP service",
      topics: ["mcp-server"],
      files: [
        { path: "README.md", content: "MCP server" },
        { path: "package.json", content: manifest },
        { path: "src/index.ts", content: source },
      ],
      treeAvailable: true,
    });

    expect(result).toMatchObject({
      classification: "confirmed MCP server",
      confidence: "high",
      evidence: expect.arrayContaining([
        expect.objectContaining({ source: "package.json" }),
        expect.objectContaining({ source: "src/index.ts" }),
      ]),
    });
  });

  it("marks implementation without a declared entry point as likely", () => {
    const result = classifyGitHubRepository({
      topics: [],
      files: [
        {
          path: "pyproject.toml",
          content: '[project]\ndependencies = ["fastmcp>=2"]',
        },
        {
          path: "worker.py",
          content:
            'from fastmcp import FastMCP\nmcp = FastMCP("example")\n@mcp.tool()\ndef ping():\n    return "pong"',
        },
      ],
      treeAvailable: true,
    });

    expect(result.classification).toBe("likely MCP server");
    expect(result.missingInformation).toContain(
      "No executable package entry point or conventional server entry-point file was identified.",
    );
  });

  it("does not confirm a README-only MCP mention", () => {
    const result = classifyGitHubRepository({
      description: "MCP integration examples",
      topics: ["mcp"],
      files: [{ path: "README.md", content: "Mentions MCP in a list." }],
      treeAvailable: true,
    });

    expect(result.classification).toBe("MCP-related project");
    expect(result.classification).not.toBe("confirmed MCP server");
  });

  it("classifies unrelated projects and reports missing README evidence", () => {
    const result = classifyGitHubRepository({
      topics: [],
      files: [{ path: "index.ts", content: "export const value = 1;" }],
      treeAvailable: true,
    });

    expect(result.classification).toBe("not an MCP server");
    expect(result.missingInformation).toContain(
      "README is missing or could not be read.",
    );
  });

  it("treats a configuration manifest as related evidence, not proof", () => {
    const result = classifyGitHubRepository({
      topics: [],
      files: [{ path: "mcp.json", content: "{ malformed" }],
      treeAvailable: true,
    });

    expect(result.classification).toBe("MCP-related project");
    expect(result.classification).not.toBe("confirmed MCP server");
  });
});

describe("GitHubDiscoveryAdapter", () => {
  it("searches, classifies, normalizes repository metadata, and creates stable identities", async () => {
    const fetchImpl = mockGitHubFetch({
      release: {
        tag_name: "v1.2.0",
        name: "First release",
        published_at: "2025-01-10T00:00:00Z",
      },
    });
    const adapter = new GitHubDiscoveryAdapter({
      env: {},
      fetchImpl,
    });

    const result = await adapter.search({
      query: "MCP tools",
      pagination: { page: 1, perPage: 10 },
    });
    const searchUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    const candidate = result.candidates[0]!;

    expect(searchUrl.pathname).toBe("/search/repositories");
    expect(searchUrl.searchParams.get("q")).toBe("MCP tools");
    expect(searchUrl.searchParams.get("page")).toBe("1");
    expect(searchUrl.searchParams.get("per_page")).toBe("10");
    expect(
      (fetchImpl.mock.calls[0]?.[1] as RequestInit).headers,
    ).not.toHaveProperty("authorization");
    expect(candidate).toMatchObject({
      candidateId: "github:123",
      repositoryUrl: "https://github.com/acme/mcp-server",
      sourceRegistry: "GitHub",
      repository: {
        owner: "acme",
        name: "mcp-server",
        fullName: "acme/mcp-server",
        defaultBranch: "main",
        latestRelease: {
          tagName: "v1.2.0",
          publishedAt: "2025-01-10T00:00:00.000Z",
        },
        stars: 81,
        forks: 9,
        openIssuesCount: 3,
        primaryLanguage: "TypeScript",
        license: { spdxId: "MIT", name: "MIT License" },
        topics: ["mcp", "developer-tools"],
      },
      mcpClassification: { classification: "confirmed MCP server" },
      operational: {
        packages: [{ registryType: "npm", identifier: "@acme/mcp-server" }],
      },
      sourceReferences: [
        {
          providerId: "github",
          sourceIdentifier: "123",
          repositoryUrl: "https://github.com/acme/mcp-server",
          version: "v1.2.0",
          revision: { kind: "branch", value: "main" },
        },
      ],
    });
    expect(result.candidates[0]?.candidateId).toBe(candidate.candidateId);
  });

  it("maps star and update sorting, filters, and owner qualifiers to GitHub search", async () => {
    const fetchImpl = mockGitHubFetch({ repositories: [] });
    const adapter = new GitHubDiscoveryAdapter({ env: {}, fetchImpl });
    await adapter.search({
      query: "",
      filters: {
        keywords: ["model context protocol", "server"],
        topic: ["mcp-server"],
        language: "TypeScript",
        owner: "acme",
        minStars: 12,
        sort: "recently-updated",
      },
      pagination: { page: 2, perPage: 5 },
    });

    const userLookup = fetchImpl.mock.calls.find(
      ([input]) => new URL(String(input)).pathname === "/users/acme",
    );
    const searchCall = fetchImpl.mock.calls.find(
      ([input]) => new URL(String(input)).pathname === "/search/repositories",
    );
    const searchUrl = new URL(String(searchCall?.[0]));
    expect(userLookup).toBeDefined();
    expect(searchUrl.searchParams.get("q")).toContain(
      '"model context protocol"',
    );
    expect(searchUrl.searchParams.get("q")).toContain("topic:mcp-server");
    expect(searchUrl.searchParams.get("q")).toContain("language:TypeScript");
    expect(searchUrl.searchParams.get("q")).toContain("org:acme");
    expect(searchUrl.searchParams.get("q")).toContain("stars:>=12");
    expect(searchUrl.searchParams.get("sort")).toBe("updated");
    expect(searchUrl.searchParams.get("order")).toBe("desc");
    expect(searchUrl.searchParams.get("page")).toBe("2");

    await adapter.search({ query: "mcp", filters: { sort: "stars" } });
    const starsSearch = fetchImpl.mock.calls
      .filter(
        ([input]) => new URL(String(input)).pathname === "/search/repositories",
      )
      .pop();
    const starsUrl = new URL(String(starsSearch?.[0]));
    expect(starsUrl.searchParams.get("sort")).toBe("stars");
    expect(starsUrl.searchParams.get("order")).toBe("desc");
  });

  it("uses GitHub token environment configuration without exposing it in results", async () => {
    const token = "test-secret-token";
    const fetchImpl = mockGitHubFetch({ repositories: [] });
    const adapter = new GitHubDiscoveryAdapter({
      env: { GITHUB_TOKEN: token },
      fetchImpl,
    });
    const result = await adapter.search({ query: "mcp" });

    expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject(
      { authorization: `Bearer ${token}` },
    );
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("looks up a repository by its validated owner/name identifier", async () => {
    const fetchImpl = mockGitHubFetch({
      onRequest: (url) =>
        url.pathname === "/repos/acme/mcp-server"
          ? response(serverRepository)
          : undefined,
    });
    const adapter = new GitHubDiscoveryAdapter({ env: {}, fetchImpl });
    const candidate = await adapter.getByIdentifier("acme/mcp-server");

    expect(candidate.candidateId).toBe("github:123");
    expect(candidate.registryIdentifier).toBeUndefined();
    expect(candidate.repository?.fullName).toBe("acme/mcp-server");
    await expect(
      adapter.getByIdentifier("https://github.com/acme/mcp-server"),
    ).rejects.toMatchObject({ reason: "invalid_query" });
  });

  it("reports page metadata and enforces GitHub's 1000-result search window", async () => {
    const fetchImpl = mockGitHubFetch({
      repositories: [],
      totalCount: 150,
    });
    const adapter = new GitHubDiscoveryAdapter({ env: {}, fetchImpl });
    const result = await adapter.search({
      query: "mcp",
      pagination: { page: 1, perPage: 10 },
    });

    expect(result.pagination).toMatchObject({
      page: 1,
      perPage: 10,
      hasMore: true,
      nextPage: 2,
    });
    await expect(
      adapter.search({
        query: "mcp",
        pagination: { page: 101, perPage: 10 },
      }),
    ).rejects.toMatchObject({ reason: "invalid_query" });
  });

  it("requests subsequent pages using GitHub's page parameter", async () => {
    const fetchImpl = mockGitHubFetch({
      repositories: [],
      totalCount: 30,
    });
    const adapter = new GitHubDiscoveryAdapter({ env: {}, fetchImpl });
    await adapter.search({
      query: "mcp",
      pagination: { page: 1, perPage: 10 },
    });
    await adapter.search({
      query: "mcp",
      pagination: { page: 2, perPage: 10 },
    });

    const pages = fetchImpl.mock.calls
      .filter(
        ([input]) => new URL(String(input)).pathname === "/search/repositories",
      )
      .map(([input]) => new URL(String(input)).searchParams.get("page"));
    expect(pages).toEqual(["1", "2"]);
  });

  it("rejects malformed search responses explicitly", async () => {
    const adapter = new GitHubDiscoveryAdapter({
      env: {},
      fetchImpl: (async () =>
        response({ total_count: "many", items: {} })) as typeof fetch,
    });

    await expect(adapter.search({ query: "mcp" })).rejects.toMatchObject({
      reason: "invalid_response",
    });
  });

  it("retains candidates when README files are missing or malformed", async () => {
    const missingReadme = new GitHubDiscoveryAdapter({
      env: {},
      fetchImpl: mockGitHubFetch({ readme: null }),
    });
    const missing = await missingReadme.search({ query: "mcp" });
    expect(
      missing.candidates[0]?.mcpClassification?.missingInformation,
    ).toContain("README is missing or could not be read.");

    const malformedReadme = new GitHubDiscoveryAdapter({
      env: {},
      fetchImpl: mockGitHubFetch({ readme: new Uint8Array([0xff, 0xfe]) }),
    });
    const malformed = await malformedReadme.search({ query: "mcp" });
    expect(
      malformed.candidates[0]?.mcpClassification?.missingInformation,
    ).toContain("README is missing or could not be read.");
  });

  it("reports oversized repository trees as missing classification evidence", async () => {
    const fetchImpl = mockGitHubFetch({
      onRequest: (url) =>
        url.pathname.endsWith("/git/trees/main")
          ? new Response(
              JSON.stringify({
                truncated: false,
                tree: Array.from({ length: 100 }, (_, index) => ({
                  path: `src/${index}-${"x".repeat(40)}.ts`,
                  type: "blob",
                })),
              }),
            )
          : undefined,
    });
    const adapter = new GitHubDiscoveryAdapter({
      env: {},
      fetchImpl,
      maxJsonBytes: 1_000,
    });
    const result = await adapter.search({ query: "mcp" });

    expect(
      result.candidates[0]?.mcpClassification?.missingInformation,
    ).toContain("Repository file listing was unavailable or incomplete.");
  });

  it("deduplicates across validated repository identity and preserves provenance", () => {
    const githubCandidate = {
      candidateId: "github:acme/mcp-server",
      name: "MCP server",
      description: "Same project description",
      repositoryUrl: "https://github.com/acme/mcp-server",
      repository: {
        owner: "acme",
        name: "mcp-server",
        fullName: "acme/mcp-server",
        stars: 100,
      },
      sourceRegistry: "GitHub",
      sourceRecordUrl: "https://github.com/acme/mcp-server",
      sourceReferences: [
        {
          providerId: "github",
          sourceIdentifier: "acme/mcp-server",
          repositoryUrl: "https://github.com/acme/mcp-server",
        },
      ],
      operational: emptyOperationalMetadata(),
    } satisfies ServerCandidate;
    const registryCandidate = {
      candidateId: "registry:acme-server",
      name: "Acme server",
      registryIdentifier: "io.github.acme/mcp-server",
      repositoryUrl: "https://github.com/acme/mcp-server.git",
      sourceRegistry: "Official MCP Registry",
      sourceRecordUrl: "https://registry.modelcontextprotocol.io/servers/acme",
      sourceReferences: [
        {
          providerId: "official-mcp-registry",
          sourceIdentifier: "io.github.acme/mcp-server",
          registryIdentifier: "io.github.acme/mcp-server",
          repositoryUrl: "https://github.com/acme/mcp-server",
        },
      ],
      operational: emptyOperationalMetadata(),
    } satisfies ServerCandidate;

    const merged = deduplicateCandidates([githubCandidate, registryCandidate]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.sourceReferences).toHaveLength(2);
    expect(
      deduplicateCandidates([
        { ...githubCandidate, repositoryUrl: "https://github.com/acme/one" },
        {
          ...githubCandidate,
          candidateId: "github:acme/two",
          name: "MCP server",
          description: "Same project description",
          repositoryUrl: "https://github.com/acme/two",
          repository: {
            owner: "acme",
            name: "two",
            fullName: "acme/two",
            stars: 100,
          },
          sourceReferences: [
            {
              providerId: "github",
              sourceIdentifier: "acme/two",
              repositoryUrl: "https://github.com/acme/two",
            },
          ],
        },
      ]),
    ).toHaveLength(2);
  });
});

describe("GitHub API client failures", () => {
  it("bounds and cancels oversized rate-limit error bodies", async () => {
    let cancelled = false;
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        controller.enqueue(new Uint8Array(10_000));
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = new GitHubApiClient({
      env: {},
      maxRetries: 0,
      fetchImpl: (async () =>
        new Response(body, {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        })) as typeof fetch,
    });
    await expect(
      client.getJson(new URL("https://api.github.com/search/repositories")),
    ).rejects.toMatchObject({ reason: "rate_limit" });
    expect(cancelled).toBe(true);
    expect(chunks).toBeLessThanOrEqual(3);
  });

  it("handles primary and secondary rate limits without leaking credentials", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 60);
    const token = "secret-token";
    const primary = new GitHubApiClient({
      env: { GITHUB_TOKEN: token },
      fetchImpl: (async () =>
        response({ message: "API rate limit exceeded for token" }, 403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": reset,
        })) as typeof fetch,
      maxRetries: 0,
    });

    const primaryError = await primary
      .getJson(new URL("https://api.github.com/search/repositories"))
      .catch((error: unknown) => error);
    expect(primaryError).toMatchObject({ reason: "rate_limit" });
    expect(primaryError).toBeInstanceOf(GitHubApiError);
    expect((primaryError as Error).message).not.toContain(token);

    const secondary = new GitHubApiClient({
      env: {},
      fetchImpl: (async () =>
        response(
          { message: "You have exceeded a secondary rate limit." },
          429,
          { "retry-after": "120" },
        )) as typeof fetch,
      maxRetries: 0,
    });
    await expect(
      secondary.getJson(new URL("https://api.github.com/search/repositories")),
    ).rejects.toMatchObject({ reason: "secondary_rate_limit" });
  });

  it("retries a rate-limited response when the requested wait is within bounds", async () => {
    const sleep = vi.fn(async () => {});
    let attempts = 0;
    const client = new GitHubApiClient({
      env: {},
      maxRetries: 1,
      maxRateLimitWaitMs: 1_000,
      sleep,
      fetchImpl: (async () => {
        attempts += 1;
        return attempts === 1
          ? response(
              { message: "You have exceeded a secondary rate limit." },
              429,
              { "retry-after": "0" },
            )
          : response({ ok: true });
      }) as typeof fetch,
    });

    await expect(
      client.getJson(new URL("https://api.github.com/search/repositories")),
    ).resolves.toEqual({ ok: true });
    expect(attempts).toBe(2);
    expect(sleep).toHaveBeenCalledWith(0);
  });

  it("bounds and identifies network timeouts", async () => {
    const client = new GitHubApiClient({
      env: {},
      timeoutMs: 10,
      maxRetries: 0,
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Missing request timeout signal.");
        await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }) as typeof fetch,
    });

    await expect(
      client.getJson(new URL("https://api.github.com/search/repositories")),
    ).rejects.toMatchObject({ reason: "network_timeout" });
  });

  it("retries transient server failures with bounded delay", async () => {
    const sleep = vi.fn(async () => {});
    let attempts = 0;
    const client = new GitHubApiClient({
      env: {},
      maxRetries: 1,
      sleep,
      fetchImpl: (async () => {
        attempts += 1;
        return attempts === 1 ? response({}, 503) : response({ ok: true });
      }) as typeof fetch,
    });

    await expect(
      client.getJson(new URL("https://api.github.com/search/repositories")),
    ).resolves.toEqual({ ok: true });
    expect(attempts).toBe(2);
    expect(sleep).toHaveBeenCalledWith(250);
  });
});

function emptyOperationalMetadata(): ServerCandidate["operational"] {
  return {
    deploymentModels: [],
    transports: [],
    packages: [],
    remoteEndpoints: [],
    configurationInputs: [],
    authentication: "Unknown",
    clientCompatibility: "Unknown",
    setupComplexity: "Unknown",
  };
}
