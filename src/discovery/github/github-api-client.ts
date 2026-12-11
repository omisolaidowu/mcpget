export type GitHubApiErrorReason =
  | "invalid_query"
  | "invalid_response"
  | "http_failure"
  | "network_timeout"
  | "transport_failure"
  | "rate_limit"
  | "secondary_rate_limit"
  | "response_too_large";

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly reason: GitHubApiErrorReason,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GitHubApiError";
  }
}

export interface GitHubRateLimitMetadata {
  limit?: number;
  remaining?: number;
  resetAt?: string;
}

export interface GitHubApiClientOptions {
  token?: string;
  env?: NodeJS.ProcessEnv;
  apiBaseUrl?: string;
  rawBaseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxRateLimitWaitMs?: number;
  maxJsonBytes?: number;
  maxFileBytes?: number;
  fetchImpl?: typeof fetch;
  rawFetchImpl?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

const API_BASE_URL = "https://api.github.com";
const RAW_BASE_URL = "https://raw.githubusercontent.com";
const API_VERSION = "2022-11-28";

export class GitHubApiClient {
  readonly apiBaseUrl: string;
  readonly rawBaseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxRateLimitWaitMs: number;
  private readonly maxJsonBytes: number;
  private readonly maxFileBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly rawFetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private rateLimit: GitHubRateLimitMetadata = {};

  constructor(options: GitHubApiClientOptions = {}) {
    this.apiBaseUrl = trimBaseUrl(options.apiBaseUrl ?? API_BASE_URL);
    this.rawBaseUrl = trimBaseUrl(options.rawBaseUrl ?? RAW_BASE_URL);
    validateHttpsBaseUrl(this.apiBaseUrl);
    validateHttpsBaseUrl(this.rawBaseUrl);

    const environment = options.env ?? process.env;
    const token =
      options.token ?? environment.GITHUB_TOKEN ?? environment.GH_TOKEN;
    if (token && /[\r\n]/.test(token))
      throw new Error("The GitHub token environment value is invalid.");
    this.token = token?.trim() || undefined;

    this.timeoutMs = positiveInteger(options.timeoutMs ?? 10_000, "timeout");
    this.maxRetries = boundedInteger(options.maxRetries ?? 2, 0, 5, "retries");
    this.maxRateLimitWaitMs = nonNegativeInteger(
      options.maxRateLimitWaitMs ?? 2_000,
      "maximum rate-limit wait",
    );
    this.maxJsonBytes = positiveInteger(
      options.maxJsonBytes ?? 5_000_000,
      "maximum JSON response size",
    );
    this.maxFileBytes = positiveInteger(
      options.maxFileBytes ?? 256_000,
      "maximum file size",
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.rawFetchImpl = options.rawFetchImpl ?? this.fetchImpl;
    this.sleep = options.sleep ?? delay;
    this.now = options.now ?? Date.now;
  }

  get rateLimitMetadata(): GitHubRateLimitMetadata {
    return { ...this.rateLimit };
  }

  async getJson(url: URL, allowNotFound = false): Promise<unknown | undefined> {
    const response = await this.send(url, true, allowNotFound);
    if (!response) return undefined;
    const body = await readBoundedBody(response, this.maxJsonBytes);
    if (body === undefined)
      throw new GitHubApiError(
        "GitHub returned a JSON response larger than the configured safety limit.",
        "response_too_large",
      );
    try {
      return JSON.parse(body) as unknown;
    } catch (error) {
      throw new GitHubApiError(
        "GitHub returned invalid JSON.",
        "invalid_response",
        response.status,
        { cause: error },
      );
    }
  }

  async getText(url: URL, allowNotFound = true): Promise<string | undefined> {
    const response = await this.send(url, false, allowNotFound);
    if (!response) return undefined;
    return readBoundedText(response, this.maxFileBytes);
  }

  private async send(
    url: URL,
    useApiHeaders: boolean,
    allowNotFound: boolean,
  ): Promise<Response | undefined> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await (useApiHeaders ? this.fetchImpl : this.rawFetchImpl)(
          url,
          {
            headers: useApiHeaders
              ? this.apiHeaders()
              : { accept: "text/plain" },
            redirect: "error",
            signal: AbortSignal.timeout(this.timeoutMs),
          },
        );
      } catch (error) {
        const timedOut = isTimeout(error);
        if (attempt < this.maxRetries) {
          await this.sleep(retryDelay(attempt));
          continue;
        }
        throw new GitHubApiError(
          timedOut
            ? `GitHub request timed out after ${this.timeoutMs} ms.`
            : "Could not reach GitHub.",
          timedOut ? "network_timeout" : "transport_failure",
          undefined,
          { cause: error },
        );
      }

      if (useApiHeaders) this.updateRateLimit(response.headers);
      if (response.ok) return response;
      if (response.status === 404 && allowNotFound) return undefined;

      const rateLimitMessage =
        useApiHeaders && response.status === 403
          ? await readRateLimitMessage(response)
          : undefined;
      if (
        (useApiHeaders || response.status === 429) &&
        (response.status === 429 ||
          response.headers.get("x-ratelimit-remaining") === "0" ||
          (rateLimitMessage !== undefined &&
            /rate limit/i.test(rateLimitMessage)))
      ) {
        const secondary =
          response.status === 429 ||
          (rateLimitMessage !== undefined &&
            /secondary rate limit/i.test(rateLimitMessage));
        const reason: GitHubApiErrorReason = secondary
          ? "secondary_rate_limit"
          : "rate_limit";
        const waitMs = rateLimitWaitMs(response.headers, this.now());
        if (
          attempt < this.maxRetries &&
          waitMs !== undefined &&
          waitMs <= this.maxRateLimitWaitMs
        ) {
          await this.sleep(waitMs);
          continue;
        }
        throw new GitHubApiError(
          secondary
            ? "GitHub is applying a secondary rate limit. Wait before retrying."
            : "GitHub API rate limit reached. Wait for the limit to reset or configure a GitHub token.",
          reason,
          response.status,
        );
      }

      if (
        [500, 502, 503, 504].includes(response.status) &&
        attempt < this.maxRetries
      ) {
        await this.sleep(retryDelay(attempt));
        continue;
      }
      throw new GitHubApiError(
        `GitHub returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`,
        "http_failure",
        response.status,
      );
    }
    throw new GitHubApiError(
      "GitHub request retries were exhausted.",
      "transport_failure",
    );
  }

  private apiHeaders(): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      "x-github-api-version": API_VERSION,
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
  }

  private updateRateLimit(headers: Headers): void {
    const limit = parseNonNegativeInteger(headers.get("x-ratelimit-limit"));
    const remaining = parseNonNegativeInteger(
      headers.get("x-ratelimit-remaining"),
    );
    const reset = Number(headers.get("x-ratelimit-reset"));
    this.rateLimit = {
      ...(limit !== undefined ? { limit } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(Number.isFinite(reset) && reset > 0
        ? { resetAt: new Date(reset * 1000).toISOString() }
        : {}),
    };
  }
}

async function readRateLimitMessage(
  response: Response,
): Promise<string | undefined> {
  const body = await readBoundedBody(response, 16_384);
  if (body === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && typeof value.message === "string"
      ? value.message
      : undefined;
  } catch {
    return undefined;
  }
}

function rateLimitWaitMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  const reset = Number(headers.get("x-ratelimit-reset"));
  return Number.isFinite(reset) && reset > 0
    ? Math.max(0, reset * 1000 - now)
    : undefined;
}

function retryDelay(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 2_000);
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel();
    return undefined;
  }
  return readStream(response, maxBytes);
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel();
    return undefined;
  }
  const bytes = await readStreamBytes(response, maxBytes);
  if (!bytes) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

async function readStream(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const bytes = await readStreamBytes(response, maxBytes);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

async function readStreamBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function validateHttpsBaseUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("GitHub API base URLs must be valid HTTPS URLs.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("GitHub API base URLs must be valid HTTPS URLs.");
}

function trimBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`GitHub ${label} must be a positive safe integer.`);
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(
      `GitHub ${label} must be a non-negative safe integer.`,
    );
  return value;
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

function parseNonNegativeInteger(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
