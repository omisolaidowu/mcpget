import {
  deduplicateCandidates,
  getCandidateId,
  type CandidateSourceReference,
  type ServerCandidate,
} from "../models/server-candidate.js";
import type {
  DiscoveryPaginationMode,
  DiscoveryProvider,
  DiscoveryProviderMetadata,
  DiscoverySearchRequest,
} from "./provider.js";
import { GitHubDiscoveryAdapter } from "./github/github-discovery-adapter.js";
import { OfficialRegistryAdapter } from "./registry/official-registry-adapter.js";

export type DiscoverySource = "registry" | "github";
export type DiscoverySourceSelection = DiscoverySource | "all";

export type DiscoveryProviderFilters = Readonly<
  Record<string, string | number | boolean | readonly string[]>
>;

export interface SearchAcrossProvidersOptions {
  query: string;
  source: DiscoverySourceSelection;
  limit: number;
  filters?: DiscoveryProviderFilters;
}

export interface DiscoveryProviderCatalog {
  registry: DiscoveryProvider;
  github: DiscoveryProvider;
}

export interface DiscoveryProviderFailure {
  source: DiscoverySource;
  providerId: string;
  providerName: string;
  message: string;
  code?: string;
}

export interface UnifiedProviderResult {
  source: DiscoverySource;
  provider: DiscoveryProviderMetadata;
  pagesFetched: number;
  candidatesSeen: number;
  paginationMode: DiscoveryPaginationMode;
  hasMore: boolean | null;
  nextPage?: number;
  nextOffset?: number;
  nextCursorAvailable?: boolean;
  pageMetadata: unknown[];
  error?: DiscoveryProviderFailure;
}

export interface UnifiedSearchResult {
  query: string;
  selectedSources: DiscoverySource[];
  candidates: ServerCandidate[];
  limit: number;
  status: "complete" | "partial";
  moreAvailable: boolean | null;
  providers: UnifiedProviderResult[];
  providerErrors: DiscoveryProviderFailure[];
  warnings: string[];
}

interface ProviderPagination {
  cursor?: string;
  page?: number;
  offset?: number;
  perPage: number;
}

interface ProviderState {
  source: DiscoverySource;
  provider: DiscoveryProvider;
  pageSize: number;
  paginationMode: DiscoveryPaginationMode;
  requestPagination: ProviderPagination;
  candidates: ServerCandidate[];
  pagesFetched: number;
  hasMore?: boolean;
  pageMetadata: unknown[];
  seenPositions: Set<string>;
  error?: DiscoveryProviderFailure;
}

const MAX_PAGES_PER_PROVIDER = 100;
const MAX_PROVIDER_PAGE_SIZE = 100;

export function createDefaultDiscoveryProviders(): DiscoveryProviderCatalog {
  return {
    registry: new OfficialRegistryAdapter(),
    github: new GitHubDiscoveryAdapter(),
  };
}

export async function searchAcrossProviders(
  options: SearchAcrossProvidersOptions,
  providers: DiscoveryProviderCatalog = createDefaultDiscoveryProviders(),
): Promise<UnifiedSearchResult> {
  const query = options.query.trim();
  if (!query) throw new Error("Enter a non-empty search query.");
  if (!Number.isSafeInteger(options.limit) || options.limit < 1)
    throw new Error("The result limit must be a positive safe integer.");

  const selectedSources: DiscoverySource[] =
    options.source === "all" ? ["registry", "github"] : [options.source];
  const pageSize = Math.min(options.limit, MAX_PROVIDER_PAGE_SIZE);
  const states: ProviderState[] = selectedSources.map((source) => {
    const provider = providers[source];
    const paginationMode = provider.capabilities.pagination ?? "none";
    return {
      source,
      provider,
      pageSize,
      paginationMode,
      requestPagination: firstPageRequest(paginationMode, pageSize),
      candidates: [],
      pagesFetched: 0,
      pageMetadata: [],
      seenPositions: new Set<string>(),
    };
  });
  const warnings: string[] = [];

  if (options.source === "all" && options.filters) {
    const githubFilters = providers.github.capabilities.filters ?? [];
    const registryFilters = providers.registry.capabilities.filters ?? [];
    const githubOnly = Object.keys(options.filters).filter(
      (filter) =>
        githubFilters.includes(filter) && !registryFilters.includes(filter),
    );
    if (githubOnly.length)
      warnings.push(
        `GitHub-only filters (${githubOnly.join(", ")}) do not apply to Registry results.`,
      );
  }

  await Promise.all(states.map((state) => fetchNextPage(state, options)));
  let candidates = orderedDeduplicatedCandidates(states);
  let pageRounds = 1;

  while (
    candidates.length < options.limit &&
    pageRounds < MAX_PAGES_PER_PROVIDER &&
    states.some((state) => state.hasMore === true && !state.error)
  ) {
    const active = states.filter(
      (state) => state.hasMore === true && !state.error,
    );
    await Promise.all(active.map((state) => fetchNextPage(state, options)));
    pageRounds += 1;
    candidates = orderedDeduplicatedCandidates(states);
  }

  const moreAvailable = resolveMoreAvailable(
    states,
    candidates.length,
    options.limit,
  );
  const providerErrors = states.flatMap((state) =>
    state.error ? [state.error] : [],
  );
  if (providerErrors.length && states.some((state) => state.pagesFetched > 0)) {
    warnings.push(
      `Partial results: ${providerErrors.map((failure) => failure.providerName).join(", ")} failed; successful provider results are retained.`,
    );
  } else if (providerErrors.length) {
    warnings.push(
      `All selected discovery providers failed: ${providerErrors.map((failure) => failure.providerName).join(", ")}.`,
    );
  }
  if (moreAvailable === true)
    warnings.push(
      `The result limit of ${options.limit} was reached or additional provider pages remain; more matches may exist.`,
    );
  else if (moreAvailable === null)
    warnings.push(
      "Search completeness could not be established because a provider failed.",
    );

  const status =
    providerErrors.length || moreAvailable !== false ? "partial" : "complete";
  const providersResult = states.map(toProviderResult);
  return {
    query,
    selectedSources,
    candidates: candidates.slice(0, options.limit),
    limit: options.limit,
    status,
    moreAvailable,
    providers: providersResult,
    providerErrors,
    warnings,
  };
}

async function fetchNextPage(
  state: ProviderState,
  options: SearchAcrossProvidersOptions,
): Promise<void> {
  if (state.error) return;
  const providerId = state.provider.metadata.id;
  const providerName = state.provider.metadata.name;
  const positionKey = paginationKey(
    state.requestPagination,
    state.paginationMode,
  );
  if (state.seenPositions.has(positionKey)) {
    state.error = {
      source: state.source,
      providerId,
      providerName,
      message: "The provider repeated a pagination position.",
      code: "repeated_pagination",
    };
    return;
  }
  state.seenPositions.add(positionKey);

  try {
    if (typeof state.provider.search !== "function")
      throw new Error("This provider does not support search.");
    const filters = filtersForProvider(options, state.source);
    validateProviderFilters(state.provider, filters);
    const request: DiscoverySearchRequest = {
      query: options.query.trim(),
      ...(filters ? { filters } : {}),
      ...(state.paginationMode !== "none"
        ? { pagination: state.requestPagination }
        : {}),
    };
    const response = await state.provider.search(request);
    if (
      !providerId ||
      response.provider.id.trim().toLowerCase() !==
        providerId.trim().toLowerCase()
    )
      throw new Error(
        "Provider response metadata did not match the declared provider.",
      );

    const normalized = response.candidates.map((candidate) =>
      ensureProviderProvenance(candidate, state.provider),
    );
    const nextPagination = nextPageRequest(
      response.pagination,
      state.paginationMode,
      state.requestPagination,
      state.pageSize,
    );
    if (nextPagination) {
      const nextKey = paginationKey(nextPagination, state.paginationMode);
      if (state.seenPositions.has(nextKey))
        throw new Error("The provider repeated a pagination position.");
    }

    state.pagesFetched += 1;
    state.candidates.push(...normalized);
    if (response.metadata !== undefined)
      state.pageMetadata.push(response.metadata);
    state.hasMore = nextPagination !== undefined;
    if (nextPagination) state.requestPagination = nextPagination;
  } catch (error) {
    const code = errorCode(error);
    state.error = {
      source: state.source,
      providerId: providerId || state.source,
      providerName: providerName || state.source,
      message:
        error instanceof Error
          ? error.message
          : "The provider failed with an unknown error.",
      ...(code ? { code } : {}),
    };
  }
}

function filtersForProvider(
  options: SearchAcrossProvidersOptions,
  source: DiscoverySource,
): DiscoveryProviderFilters | undefined {
  if (!options.filters) return undefined;
  if (options.source === "all")
    return source === "github" ? options.filters : undefined;
  return options.filters;
}

function validateProviderFilters(
  provider: DiscoveryProvider,
  filters: DiscoveryProviderFilters | undefined,
): void {
  if (!filters || Object.keys(filters).length === 0) return;
  const supported = provider.capabilities.filters ?? [];
  if (Object.keys(filters).some((filter) => !supported.includes(filter)))
    throw new Error(
      `${provider.metadata.name} does not support one or more requested filters.`,
    );
}

function firstPageRequest(
  paginationMode: DiscoveryPaginationMode,
  perPage: number,
): ProviderPagination {
  switch (paginationMode) {
    case "cursor":
      return { perPage };
    case "page":
      return { page: 1, perPage };
    case "offset":
      return { offset: 0, perPage };
    default:
      return { perPage };
  }
}

function nextPageRequest(
  pagination:
    | {
        hasMore?: boolean;
        nextCursor?: string;
        nextPage?: number;
        nextOffset?: number;
        page?: number;
        perPage?: number;
      }
    | undefined,
  mode: DiscoveryPaginationMode,
  current: ProviderPagination,
  perPage: number,
): ProviderPagination | undefined {
  const more = pagination?.hasMore;
  if (more === false) return undefined;
  switch (mode) {
    case "cursor": {
      if (!pagination?.nextCursor) {
        if (more === true)
          throw new Error(
            "The provider reported more results without a next cursor.",
          );
        return undefined;
      }
      return { cursor: pagination.nextCursor, perPage };
    }
    case "page": {
      const nextPage =
        pagination?.nextPage ??
        (more === true ? (current.page ?? 1) + 1 : undefined);
      if (nextPage === undefined) return undefined;
      if (!Number.isSafeInteger(nextPage) || nextPage <= (current.page ?? 1))
        throw new Error("The provider returned an invalid next page.");
      return { page: nextPage, perPage };
    }
    case "offset": {
      const nextOffset =
        pagination?.nextOffset ??
        (more === true ? (current.offset ?? 0) + perPage : undefined);
      if (nextOffset === undefined) return undefined;
      if (
        !Number.isSafeInteger(nextOffset) ||
        nextOffset <= (current.offset ?? 0)
      )
        throw new Error("The provider returned an invalid next offset.");
      return { offset: nextOffset, perPage };
    }
    default:
      if (more === true)
        throw new Error(
          "The provider reported more results but does not declare pagination.",
        );
      return undefined;
  }
}

function paginationKey(
  pagination: ProviderPagination,
  mode: DiscoveryPaginationMode,
): string {
  switch (mode) {
    case "cursor":
      return `cursor:${pagination.cursor ?? ""}`;
    case "page":
      return `page:${pagination.page ?? 1}`;
    case "offset":
      return `offset:${pagination.offset ?? 0}`;
    default:
      return "none";
  }
}

function ensureProviderProvenance(
  candidate: ServerCandidate,
  provider: DiscoveryProvider,
): ServerCandidate {
  const providerId = provider.metadata.id.trim().toLowerCase();
  const hasSourceReference = candidate.sourceReferences?.some(
    (reference) =>
      reference.providerId.trim().toLowerCase() === providerId &&
      reference.sourceIdentifier.trim().length > 0,
  );
  if (hasSourceReference) return candidate;

  const sourceIdentifier =
    candidate.registryIdentifier?.trim() ||
    candidate.candidateId?.trim() ||
    candidate.repositoryUrl?.trim() ||
    getCandidateId(candidate);
  const reference: CandidateSourceReference = {
    providerId,
    sourceIdentifier,
    sourceRecordUrl: candidate.sourceRecordUrl,
    ...(candidate.registryIdentifier
      ? { registryIdentifier: candidate.registryIdentifier }
      : {}),
    ...(candidate.repositoryUrl
      ? { repositoryUrl: candidate.repositoryUrl }
      : {}),
    ...(candidate.operational.packages.length
      ? { packageIdentifiers: candidate.operational.packages }
      : {}),
    ...(candidate.version ? { version: candidate.version } : {}),
  };
  return {
    ...candidate,
    sourceReferences: [...(candidate.sourceReferences ?? []), reference],
  };
}

function orderedDeduplicatedCandidates(
  states: ProviderState[],
): ServerCandidate[] {
  const output: ServerCandidate[] = [];
  const maximum = Math.max(
    0,
    ...states.map((state) => state.candidates.length),
  );
  for (let index = 0; index < maximum; index += 1) {
    for (const state of states) {
      const candidate = state.candidates[index];
      if (candidate) output.push(candidate);
    }
  }
  return deduplicateCandidates(output);
}

function resolveMoreAvailable(
  states: ProviderState[],
  uniqueCount: number,
  limit: number,
): boolean | null {
  if (uniqueCount > limit || states.some((state) => state.hasMore === true))
    return true;
  if (states.some((state) => state.error && state.hasMore === undefined))
    return null;
  return false;
}

function toProviderResult(state: ProviderState): UnifiedProviderResult {
  const paginationMode = state.paginationMode;
  const nextRequest = state.hasMore ? state.requestPagination : undefined;
  return {
    source: state.source,
    provider: state.provider.metadata,
    pagesFetched: state.pagesFetched,
    candidatesSeen: state.candidates.length,
    paginationMode,
    hasMore:
      state.hasMore === undefined && state.error
        ? null
        : (state.hasMore ?? false),
    ...(nextRequest?.page !== undefined ? { nextPage: nextRequest.page } : {}),
    ...(nextRequest?.offset !== undefined
      ? { nextOffset: nextRequest.offset }
      : {}),
    ...(nextRequest?.cursor !== undefined ? { nextCursorAvailable: true } : {}),
    pageMetadata: state.pageMetadata,
    ...(state.error ? { error: state.error } : {}),
  };
}

function errorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    typeof error.reason === "string"
  )
    return error.reason;
  return undefined;
}
