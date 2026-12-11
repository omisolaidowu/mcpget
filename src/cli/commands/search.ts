import type { Command } from "commander";
import {
  discoverByServiceUrl,
  type CandidateSource,
} from "../../discovery/search-service.js";
import {
  createDefaultDiscoveryProviders,
  searchAcrossProviders,
  type DiscoveryProviderCatalog,
  type DiscoverySource,
  type DiscoverySourceSelection,
  type UnifiedSearchResult,
} from "../../discovery/unified-search-service.js";
import { RegistryError } from "../../discovery/registry/official-registry-adapter.js";
import type { CandidateEvaluation } from "../../models/candidate-evaluation.js";
import {
  getCandidateId,
  type CandidateSourceReference,
  type ServerCandidate,
} from "../../models/server-candidate.js";
import { UrlResolutionError } from "../../discovery/url-resolver.js";
import { redactEndpointCredentials } from "../../security/remote-endpoint.js";
import {
  printCandidate,
  printCandidateCompact,
  printRecommendationCompact,
  safeTerminalText,
  toSearchJson,
} from "../output.js";
import {
  CliError,
  EXIT_CODES,
  exitCodeForError,
  failureResponse,
  PARTIAL_DISCOVERY_WARNING,
  printJson,
  successResponse,
} from "../output.js";

const DEFAULT_CANDIDATE_LIMIT = 5;

export function registerSearchCommand(
  program: Command,
  source?: CandidateSource,
  unifiedProviders?: Partial<DiscoveryProviderCatalog>,
): void {
  const command = program
    .command("search <query>")
    .description(
      "Search MCP servers; without --source, evaluate a SaaS URL or domain against the Registry",
    )
    .option("--more", "show an expanded shortlist of candidates")
    .option(
      "--all",
      "include unrelated results (human output includes details)",
    )
    .option("--limit <count>", "maximum candidates to return (default: 5)")
    .option("--source <source>", "discovery source: registry, github, or all")
    .option("--sort <sort>", "GitHub sort: stars or recently-updated")
    .option("--language <language>", "filter GitHub repositories by language")
    .option("--min-stars <count>", "minimum GitHub repository star count")
    .option("--json", "print stable JSON output");

  command.action(async (input: string) => {
    const options = command.opts();
    const json = options.json === true;
    try {
      const limit = parseCandidateLimit(options.limit);
      if (options.source !== undefined) {
        if (typeof input !== "string" || !input.trim())
          throw new CliError(
            "INVALID_INPUT",
            "Enter a non-empty search query.",
          );
        const searchSource = parseDiscoverySource(options.source);
        const filters = parseGitHubFilters(options);
        if (searchSource === "registry" && Object.keys(filters).length > 0)
          throw new CliError(
            "INVALID_INPUT",
            "GitHub-only filters require --source github or --source all.",
          );
        if (options.more === true || options.all === true)
          throw new CliError(
            "INVALID_INPUT",
            "--more and --all apply only to legacy service search without --source.",
          );
        const providers = {
          ...createDefaultDiscoveryProviders(),
          ...unifiedProviders,
        };
        const result = await searchAcrossProviders(
          {
            query: input,
            source: searchSource,
            limit,
            ...(Object.keys(filters).length ? { filters } : {}),
          },
          providers,
        );
        if (
          result.providerErrors.length === result.selectedSources.length &&
          result.candidates.length === 0
        ) {
          const error = new CliError(
            "OPERATIONAL_FAILURE",
            `All selected discovery providers failed: ${result.providerErrors.map((failure) => failure.providerName).join(", ")}.`,
          );
          if (json)
            printJson(
              failureResponse(
                "search",
                error,
                result.warnings,
                toUnifiedSearchJson(result),
              ),
            );
          else printUnifiedSearchReport(result, true);
          process.exitCode = exitCodeForError(error);
          return;
        }
        if (json) {
          printJson(
            successResponse(
              "search",
              toUnifiedSearchJson(result),
              result.warnings,
              result.status === "partial"
                ? {
                    status: result.status,
                    moreAvailable: result.moreAvailable,
                    providerErrors: result.providerErrors,
                  }
                : undefined,
            ),
          );
        } else {
          printUnifiedSearchReport(result);
        }
        return;
      }
      if (
        options.sort !== undefined ||
        options.language !== undefined ||
        options.minStars !== undefined
      )
        throw new CliError(
          "INVALID_INPUT",
          "GitHub filters require an explicit --source github or --source all.",
        );
      const result = await discoverByServiceUrl(input, source);
      const includeAll = options.all === true;
      const expanded = options.more === true || includeAll;
      const matchedCandidates = result.evaluations.filter(
        (item) => item.relevance !== "Unrelated / false positive",
      );
      const unrelated = result.evaluations.filter(
        (item) => item.relevance === "Unrelated / false positive",
      );
      const candidatesBeforeLimit = includeAll
        ? result.evaluations
        : matchedCandidates;
      const visible = candidatesBeforeLimit.slice(0, limit);
      const counts = {
        discovered: result.candidateCount,
        matched: matchedCandidates.length,
        returned: visible.length,
        omitted: candidatesBeforeLimit.length - visible.length,
        excluded: includeAll ? 0 : unrelated.length,
      };

      if (options.json === true) {
        const data = {
          schemaVersion: 3,
          service: {
            name: result.service.canonicalName,
            domain: result.service.domain,
          },
          summary: {
            discoveredCandidates: counts.discovered,
            matchedCandidates: counts.matched,
            returnedCandidates: counts.returned,
            omittedCandidates: counts.omitted,
            excludedUnrelatedCandidates: counts.excluded,
          },
          discovery: result.discovery,
          recommendation: {
            status: result.recommendationStatus,
            ...(result.topCandidateId
              ? { candidateId: result.topCandidateId }
              : {}),
            alternativeCandidateIds: result.alternativeCandidateIds,
          },
          candidates: visible.map((item) => toSearchJson(item)),
          safety: {
            publisherOwnershipVerified: false,
            runtimeCompatibilityVerified: false,
            capabilitiesVerified: false,
            securityAudited: false,
            installedOrExecuted: false,
          },
        };
        printJson(
          successResponse(
            "search",
            data,
            result.discovery.status === "partial"
              ? [
                  PARTIAL_DISCOVERY_WARNING,
                  ...(visible.length === 0
                    ? [
                        "No useful candidates were retrieved before discovery became incomplete. Try a more specific service name.",
                      ]
                    : []),
                ]
              : [],
          ),
        );
        return;
      }

      printSearchReport(result, visible, counts, expanded, includeAll);
    } catch (error) {
      if (error instanceof CliError) {
        if (json) printJson(failureResponse("search", error));
        else console.error(`Search failed: ${safeTerminalText(error.message)}`);
        process.exitCode = exitCodeForError(error);
        return;
      }
      const message =
        error instanceof UrlResolutionError || error instanceof RegistryError
          ? error.message
          : error instanceof Error
            ? error.message
            : "An unexpected error occurred during discovery.";
      if (error instanceof UrlResolutionError) {
        if (json)
          printJson(
            failureResponse("search", new CliError("INVALID_INPUT", message)),
          );
        else console.error(`Search failed: ${safeTerminalText(message)}`);
        process.exitCode = EXIT_CODES.invalidInput;
        return;
      }
      if (json)
        printJson(
          failureResponse(
            "search",
            new CliError("OPERATIONAL_FAILURE", message),
          ),
        );
      else console.error(`Search failed: ${safeTerminalText(message)}`);
      process.exitCode = EXIT_CODES.operationalFailure;
    }
  });
}

function parseCandidateLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_CANDIDATE_LIMIT;
  if (
    typeof value !== "string" ||
    !/^[1-9]\d*$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new CliError(
      "INVALID_INPUT",
      "--limit must be a positive safe integer.",
    );
  }
  return Number(value);
}

function printSearchReport(
  result: Awaited<ReturnType<typeof discoverByServiceUrl>>,
  visible: CandidateEvaluation[],
  counts: {
    discovered: number;
    matched: number;
    returned: number;
    omitted: number;
    excluded: number;
  },
  expanded: boolean,
  includeAll: boolean,
): void {
  console.log("MCPGet — Integration Intelligence");
  if (result.discovery.status === "partial") {
    console.log(`\nWARNING: ${PARTIAL_DISCOVERY_WARNING}`);
    if (visible.length === 0) {
      console.log(
        "No useful candidates were retrieved before discovery became incomplete. Try a more specific service name.",
      );
    }
  }
  console.log(`Service: ${safeTerminalText(result.service.canonicalName)}`);
  console.log(
    `Candidates: ${counts.discovered} discovered · ${counts.matched} matched · ${counts.returned} returned · ${counts.omitted} omitted by limit · ${counts.excluded} unrelated excluded`,
  );

  const topCandidate = visible.find(
    (item) => getCandidateId(item.candidate) === result.topCandidateId,
  );
  const alternatives =
    topCandidate || result.recommendationStatus === "similar_candidates"
      ? collapseDuplicateAlternatives(
          result.alternativeCandidateIds
            .map((id) =>
              visible.find((item) => getCandidateId(item.candidate) === id),
            )
            .filter((item): item is CandidateEvaluation => Boolean(item)),
          topCandidate,
        )
      : [];
  const alternativeIds = new Set(
    alternatives.map((item) => getCandidateId(item.candidate)),
  );
  const reviewCandidates = visible.filter(
    (item) =>
      item.relevance !== "Unrelated / false positive" &&
      item !== topCandidate &&
      !alternativeIds.has(getCandidateId(item.candidate)),
  );
  const relatedCandidates = topCandidate
    ? reviewCandidates.filter((item) => item.relevance !== "Direct integration")
    : [];
  const otherReviewCandidates = topCandidate
    ? reviewCandidates.filter((item) => item.relevance === "Direct integration")
    : [];
  const unrelatedCandidates = includeAll
    ? visible.filter((item) => item.relevance === "Unrelated / false positive")
    : [];
  if (topCandidate) {
    const isRecommended = result.recommendationStatus === "recommended";
    console.log(
      isRecommended
        ? "\nRECOMMENDED FOR CONSIDERATION — Registry assessment only"
        : "\nTOP CANDIDATE — not an endorsement",
    );
    if (includeAll) printCandidate(topCandidate);
    else if (expanded) printCandidateCompact(topCandidate);
    else printRecommendationCompact(topCandidate);
    console.log("Why ranked first:");
    const deploymentAlternative = alternatives.find(
      (item) =>
        item.candidate.operational.deploymentModels.includes(
          "Remote endpoint",
        ) !==
        topCandidate.candidate.operational.deploymentModels.includes(
          "Remote endpoint",
        ),
    );
    for (const reason of selectedReasons(
      topCandidate,
      deploymentAlternative ?? alternatives[0],
    ).slice(0, 3))
      console.log(`  • ${safeTerminalText(reason, 220)}`);
    const duplicatePeers = topCandidate.duplicate?.relatedIdentifiers;
    if (duplicatePeers?.length) {
      console.log(
        `  Possible duplicate registry entries: ${duplicatePeers.map((id) => safeTerminalText(id, 100)).join(", ")} (${safeTerminalText(topCandidate.duplicate?.confidence.toLowerCase() ?? "unknown", 30)})`,
      );
      if (topCandidate.duplicate?.versionNote)
        console.log(
          `  ${safeTerminalText(topCandidate.duplicate.versionNote, 200)}`,
        );
    }
  } else if (result.recommendationStatus === "similar_candidates") {
    console.log(
      "\nSIMILAR CANDIDATES — available Registry evidence does not establish a clear winner.",
    );
  } else {
    console.log(
      `\nNO RECOMMENDATION\n${safeTerminalText(result.recommendationMessage)}`,
    );
  }

  if (alternatives.length)
    printCandidateGroup("Alternatives", alternatives, expanded, includeAll);
  if (topCandidate) {
    if (relatedCandidates.length)
      printCandidateGroup(
        "Related alternatives for review",
        relatedCandidates,
        expanded,
        includeAll,
      );
    if (otherReviewCandidates.length)
      printCandidateGroup(
        "Other candidates for review",
        otherReviewCandidates,
        expanded,
        includeAll,
      );
  } else if (reviewCandidates.length) {
    printCandidateGroup(
      "Candidates for review",
      reviewCandidates,
      expanded,
      includeAll,
    );
  }
  if (unrelatedCandidates.length)
    printCandidateGroup(
      "Unrelated candidates (--all)",
      unrelatedCandidates,
      true,
      true,
    );
  if (!expanded && (alternatives.length || reviewCandidates.length))
    console.log("\nUse --more for expanded candidate details.");
  if (counts.omitted > 0)
    console.log(
      `\n${counts.omitted} additional visible candidates were omitted by --limit; increase it to see more.`,
    );
  if (counts.discovered === 0)
    console.log("\nNo candidates were returned by the Registry name search.");
  console.log(
    "\nRegistry descriptions are claims, not verified capabilities. Trust, security, and runtime behavior are not independently verified; no candidate has been installed or executed.",
  );
}

function printCandidateGroup(
  label: string,
  candidates: CandidateEvaluation[],
  expanded: boolean,
  includeAll: boolean,
): void {
  console.log(`\n${label} (${candidates.length})`);
  for (const item of candidates)
    printSearchCandidate(item, expanded, includeAll);
}

function printSearchCandidate(
  item: CandidateEvaluation,
  expanded: boolean,
  includeAll: boolean,
): void {
  if (includeAll) {
    printCandidate(item);
    console.log(
      `  Available installation source: ${availableInstallationSources(item).join(", ")}`,
    );
    return;
  }
  if (expanded) printCandidateCompact(item, "  ");
  else
    console.log(
      `  ${safeTerminalText(item.candidate.title ?? item.candidate.name, 100)}`,
    );
  console.log(
    `    ${item.candidate.registryIdentifier ? "Registry" : "Candidate"} identity: ${safeTerminalText(getCandidateId(item.candidate), 180)}`,
  );
  console.log(
    `    Available installation source: ${availableInstallationSources(item).join(", ")}`,
  );
  if (!expanded)
    console.log(`    ${item.relevance} · ${item.confidence} match confidence`);
  if (item.duplicate) {
    console.log(
      `    Possible duplicate of ${item.duplicate.relatedIdentifiers.map((id) => safeTerminalText(id, 100)).join(", ")} (${safeTerminalText(item.duplicate.confidence.toLowerCase(), 30)})`,
    );
    if (item.duplicate.versionNote)
      console.log(`    ${safeTerminalText(item.duplicate.versionNote, 180)}`);
  }
}

function availableInstallationSources(item: CandidateEvaluation): string[] {
  const packages = item.candidate.operational.packages.flatMap((pkg) => {
    if (!pkg.registryType || !pkg.identifier) return [];
    const version = pkg.version
      ? ` (version ${safeTerminalText(pkg.version, 60)})`
      : "";
    return [
      `${safeTerminalText(pkg.registryType.toLowerCase(), 40)}:${safeTerminalText(pkg.identifier, 120)}${version}`,
    ];
  });
  const remotes = item.candidate.operational.remoteEndpoints
    .filter((endpoint) => endpoint.startsWith("https://"))
    .map(() => "remote HTTPS endpoint");
  const sources = [...new Set([...packages, ...remotes])];
  return sources.length ? sources : ["None declared"];
}

function collapseDuplicateAlternatives(
  items: CandidateEvaluation[],
  recommended?: CandidateEvaluation,
): CandidateEvaluation[] {
  const seen = new Set<string>();
  const output: CandidateEvaluation[] = [];
  for (const item of items) {
    if (
      recommended?.duplicate &&
      item.duplicate?.groupId === recommended.duplicate.groupId
    )
      continue;
    const key = item.duplicate?.groupId ?? getCandidateId(item.candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(item);
  }
  return output;
}

function selectedReasons(
  item: CandidateEvaluation,
  alternative?: CandidateEvaluation,
): string[] {
  const reasons: string[] = [];
  if (
    alternative &&
    item.capabilities.length > alternative.capabilities.length
  ) {
    reasons.push(
      `Description supports more distinct capabilities than ${safeTerminalText(alternative.candidate.title ?? alternative.candidate.name, 55)}`,
    );
  }
  if (
    alternative &&
    item.operationalFriction !== alternative.operationalFriction
  ) {
    const frictionRank = (value: CandidateEvaluation["operationalFriction"]) =>
      value === "Low"
        ? 0
        : value === "Medium"
          ? 1
          : value === "Unknown"
            ? 2
            : 3;
    if (
      frictionRank(item.operationalFriction) <
      frictionRank(alternative.operationalFriction)
    )
      reasons.push(
        "Fewer setup requirements are declared in Registry metadata",
      );
  }
  if (
    alternative &&
    item.securityRisk !== alternative.securityRisk &&
    (alternative.securityRisk === "Elevated concern" ||
      alternative.securityRisk === "Sensitive credential requirement") &&
    item.securityRisk !== "Elevated concern" &&
    item.securityRisk !== "Sensitive credential requirement"
  ) {
    reasons.push(
      "Fewer sensitive or elevated requirements are declared than for the alternative; authentication details remain unknown",
    );
  }
  if (
    item.hostingAssessment.startsWith(
      "Remote endpoint on a known service domain",
    )
  ) {
    reasons.push(
      "Provides a remote endpoint on a known service domain; operator and authentication are unverified",
    );
  }
  if (item.confidence === "High")
    reasons.push("Product association has corroborating Registry signals");
  reasons.push(
    ...item.suitabilityReasons.filter(
      (reason) =>
        reason.startsWith("Classified") ||
        reason.startsWith("Description supports"),
    ),
  );
  if (
    item.securityRisk === "Elevated concern" ||
    item.securityRisk === "Sensitive credential requirement"
  ) {
    reasons.push(`Security review needed: ${item.securityRisk.toLowerCase()}`);
  }
  if (item.trust === "Unverified" || item.trust === "Insufficient evidence")
    reasons.push("Maintainer identity remains unverified");
  return [...new Set(reasons)];
}

function parseDiscoverySource(value: unknown): DiscoverySourceSelection {
  if (value === "registry" || value === "github" || value === "all")
    return value;
  throw new CliError(
    "INVALID_INPUT",
    '--source must be "registry", "github", or "all".',
  );
}

function parseGitHubFilters(
  options: Record<string, unknown>,
): Record<string, string | number> {
  const filters: Record<string, string | number> = {};
  if (options.sort !== undefined) {
    if (options.sort !== "stars" && options.sort !== "recently-updated")
      throw new CliError(
        "INVALID_INPUT",
        '--sort must be "stars" or "recently-updated".',
      );
    filters.sort = options.sort;
  }
  if (options.language !== undefined) {
    if (typeof options.language !== "string" || !options.language.trim())
      throw new CliError("INVALID_INPUT", "--language must not be empty.");
    filters.language = options.language.trim();
  }
  if (options.minStars !== undefined) {
    if (
      typeof options.minStars !== "string" ||
      !/^(?:0|[1-9]\d*)$/.test(options.minStars) ||
      !Number.isSafeInteger(Number(options.minStars))
    )
      throw new CliError(
        "INVALID_INPUT",
        "--min-stars must be a non-negative safe integer.",
      );
    filters.minStars = Number(options.minStars);
  }
  return filters;
}

function toUnifiedSearchJson(
  result: UnifiedSearchResult,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    mode: "unified-discovery",
    query: safeTerminalText(result.query, 256),
    selectedSources: result.selectedSources,
    results: result.candidates.map(toUnifiedCandidateJson),
    pagination: {
      limit: result.limit,
      returned: result.candidates.length,
      status: result.status,
      moreAvailable: result.moreAvailable,
    },
    providers: result.providers.map((provider) => ({
      source: provider.source,
      provider: safeProviderMetadata(provider.provider),
      pagesFetched: provider.pagesFetched,
      candidatesSeen: provider.candidatesSeen,
      pageMetadata: provider.pageMetadata,
      pagination: {
        mode: provider.paginationMode,
        hasMore: provider.hasMore,
        ...(provider.nextPage !== undefined
          ? { nextPage: provider.nextPage }
          : {}),
        ...(provider.nextOffset !== undefined
          ? { nextOffset: provider.nextOffset }
          : {}),
        ...(provider.nextCursorAvailable ? { nextCursorAvailable: true } : {}),
      },
      ...(provider.error ? { error: safeProviderFailure(provider.error) } : {}),
    })),
    providerErrors: result.providerErrors.map(safeProviderFailure),
  };
}

function toUnifiedCandidateJson(
  candidate: ServerCandidate,
): Record<string, unknown> {
  const classification = candidate.mcpClassification
    ? {
        classification: candidate.mcpClassification.classification,
        confidence: candidate.mcpClassification.confidence,
        reasons: candidate.mcpClassification.reasons.map((reason) =>
          safeTerminalText(reason, 240),
        ),
        evidence: candidate.mcpClassification.evidence.map((item) => ({
          source: safeTerminalText(item.source, 120),
          detail: safeTerminalText(item.detail, 240),
        })),
        missingInformation: candidate.mcpClassification.missingInformation.map(
          (item) => safeTerminalText(item, 200),
        ),
      }
    : {
        classification: "not assessed",
        confidence: "not assessed",
        reasons: [],
        evidence: [],
        missingInformation: [],
      };
  const packages = candidate.operational.packages.map((pkg) => ({
    ...(pkg.registryType
      ? { registryType: safeTerminalText(pkg.registryType, 40) }
      : {}),
    ...(pkg.identifier
      ? { identifier: safeTerminalText(pkg.identifier, 120) }
      : {}),
    ...(pkg.version ? { version: safeTerminalText(pkg.version, 60) } : {}),
    ...(pkg.runtimeHint
      ? { runtimeHint: safeTerminalText(pkg.runtimeHint, 80) }
      : {}),
  }));
  const remoteEndpointHosts = [
    ...new Set(
      candidate.operational.remoteEndpoints.flatMap((endpoint) => {
        try {
          const parsed = new URL(endpoint);
          return parsed.protocol === "https:" ? [parsed.hostname] : [];
        } catch {
          return [];
        }
      }),
    ),
  ];

  return {
    candidateId: safeTerminalText(getCandidateId(candidate), 180),
    name: safeTerminalText(candidate.title ?? candidate.name, 120),
    ...(candidate.description
      ? { description: safeTerminalText(candidate.description, 260) }
      : {}),
    source: safeTerminalText(candidate.sourceRegistry, 80),
    sourceProvenance: (candidate.sourceReferences ?? []).map(
      toSourceReferenceJson,
    ),
    ...(candidate.registryIdentifier
      ? {
          registryIdentifier: safeTerminalText(
            candidate.registryIdentifier,
            180,
          ),
        }
      : {}),
    ...(candidate.repositoryUrl
      ? {
          repositoryUrl: safeTerminalText(
            redactEndpointCredentials(candidate.repositoryUrl),
            300,
          ),
        }
      : {}),
    ...(candidate.repository
      ? {
          repository: {
            ...candidate.repository,
            ...(candidate.repository.latestRelease?.url
              ? {
                  latestRelease: {
                    ...candidate.repository.latestRelease,
                    url: redactEndpointCredentials(
                      candidate.repository.latestRelease.url,
                    ),
                  },
                }
              : {}),
          },
        }
      : {}),
    githubStars: candidate.repository?.stars,
    primaryLanguage: candidate.repository?.primaryLanguage,
    mcpClassification: classification,
    installationMetadata: {
      verified: false,
      deploymentModels: candidate.operational.deploymentModels.map((item) =>
        safeTerminalText(item, 80),
      ),
      transports: candidate.operational.transports.map((item) =>
        safeTerminalText(item, 60),
      ),
      packages,
      remoteEndpointHosts,
    },
  };
}

function toSourceReferenceJson(
  reference: CandidateSourceReference,
): Record<string, unknown> {
  return {
    providerId: safeTerminalText(reference.providerId, 80),
    sourceIdentifier: safeTerminalText(reference.sourceIdentifier, 180),
    ...(reference.sourceRecordUrl
      ? {
          sourceRecordUrl: redactEndpointCredentials(reference.sourceRecordUrl),
        }
      : {}),
    ...(reference.registryIdentifier
      ? {
          registryIdentifier: safeTerminalText(
            reference.registryIdentifier,
            180,
          ),
        }
      : {}),
    ...(reference.repositoryUrl
      ? {
          repositoryUrl: redactEndpointCredentials(reference.repositoryUrl),
        }
      : {}),
    ...(reference.packageIdentifiers?.length
      ? {
          packageIdentifiers: reference.packageIdentifiers.map((pkg) => ({
            ...(pkg.registryType
              ? { registryType: safeTerminalText(pkg.registryType, 40) }
              : {}),
            ...(pkg.identifier
              ? { identifier: safeTerminalText(pkg.identifier, 120) }
              : {}),
            ...(pkg.version
              ? { version: safeTerminalText(pkg.version, 60) }
              : {}),
          })),
        }
      : {}),
    ...(reference.version
      ? { version: safeTerminalText(reference.version, 60) }
      : {}),
    ...(reference.revision
      ? {
          revision: {
            kind: reference.revision.kind,
            value: safeTerminalText(reference.revision.value, 120),
            ...(reference.revision.commitSha
              ? {
                  commitSha: safeTerminalText(reference.revision.commitSha, 80),
                }
              : {}),
          },
        }
      : {}),
  };
}

function safeProviderMetadata(
  metadata: UnifiedSearchResult["providers"][number]["provider"],
): Record<string, string> {
  return {
    id: safeTerminalText(metadata.id, 80),
    name: safeTerminalText(metadata.name, 100),
    sourceType: safeTerminalText(metadata.sourceType, 80),
    ...(metadata.baseUrl
      ? { baseUrl: redactEndpointCredentials(metadata.baseUrl) }
      : {}),
  };
}

function safeProviderFailure(
  failure: UnifiedSearchResult["providerErrors"][number],
): Record<string, string> {
  return {
    source: failure.source,
    providerId: safeTerminalText(failure.providerId, 80),
    providerName: safeTerminalText(failure.providerName, 100),
    message: safeTerminalText(failure.message, 500),
    ...(failure.code ? { code: safeTerminalText(failure.code, 80) } : {}),
  };
}

function printUnifiedSearchReport(
  result: UnifiedSearchResult,
  failed = false,
): void {
  console.log("MCPGet — Unified Discovery");
  console.log(`Query: ${safeTerminalText(result.query, 256)}`);
  console.log(`Sources: ${result.selectedSources.map(sourceLabel).join(", ")}`);
  console.log(
    `Results: ${result.candidates.length} returned (limit ${result.limit}) · more available: ${result.moreAvailable === null ? "unknown" : result.moreAvailable ? "yes" : "no"}`,
  );
  for (const warning of result.warnings)
    console.log(`WARNING: ${safeTerminalText(warning, 300)}`);
  for (const failure of result.providerErrors)
    console.log(
      `Provider error (${safeTerminalText(failure.providerName, 100)}): ${safeTerminalText(failure.message, 400)}`,
    );
  if (failed)
    console.log("Search failed: no selected provider returned usable results.");

  for (const [index, candidate] of result.candidates.entries()) {
    console.log(
      `\n${index + 1}. ${safeTerminalText(candidate.title ?? candidate.name, 120)}`,
    );
    if (candidate.description)
      console.log(
        `  Description: ${safeTerminalText(candidate.description, 260)}`,
      );
    const sourceReferences = candidate.sourceReferences ?? [];
    const sourceNames = [
      ...new Set(
        sourceReferences.length
          ? sourceReferences.map((reference) =>
              sourceLabelForProvider(reference.providerId),
            )
          : [candidate.sourceRegistry],
      ),
    ];
    console.log(
      `  Source: ${sourceNames.map((name) => safeTerminalText(name, 100)).join(", ")}`,
    );
    console.log(
      `  Candidate identity: ${safeTerminalText(getCandidateId(candidate), 180)}`,
    );
    if (candidate.registryIdentifier)
      console.log(
        `  Registry identifier: ${safeTerminalText(candidate.registryIdentifier, 180)}`,
      );
    if (candidate.repositoryUrl)
      console.log(
        `  Repository: ${safeTerminalText(redactEndpointCredentials(candidate.repositoryUrl), 300)}`,
      );
    if (candidate.repository?.stars !== undefined)
      console.log(
        `  GitHub stars: ${candidate.repository.stars} (repository popularity; not verified adoption)`,
      );
    if (candidate.repository?.primaryLanguage)
      console.log(
        `  Primary language: ${safeTerminalText(candidate.repository.primaryLanguage, 80)}`,
      );
    console.log(
      `  MCP classification: ${candidate.mcpClassification?.classification ?? "Not assessed"}`,
    );
    console.log(
      `  Classification confidence: ${candidate.mcpClassification?.confidence ?? "Not assessed"}`,
    );
    const installationMetadata = describeInstallationMetadata(candidate);
    console.log(
      `  Declared installation metadata (not verified): ${installationMetadata}`,
    );
    if (sourceReferences.length)
      console.log(
        `  Provenance: ${sourceReferences.map((reference) => `${sourceLabelForProvider(reference.providerId)} (${safeTerminalText(reference.sourceIdentifier, 120)})`).join("; ")}`,
      );
  }
  if (result.selectedSources.length > 1)
    console.log("\nNo global relevance or popularity ranking is applied.");
}

function describeInstallationMetadata(candidate: ServerCandidate): string {
  const sources = candidate.operational.packages.flatMap((pkg) => {
    if (!pkg.registryType || !pkg.identifier) return [];
    return [
      `${safeTerminalText(pkg.registryType, 40)}:${safeTerminalText(pkg.identifier, 120)}`,
    ];
  });
  const endpoints = candidate.operational.remoteEndpoints.flatMap(
    (endpoint) => {
      try {
        const parsed = new URL(endpoint);
        return parsed.protocol === "https:"
          ? [`HTTPS endpoint at ${parsed.hostname}`]
          : [];
      } catch {
        return [];
      }
    },
  );
  return sources.concat(endpoints).join(", ") || "None declared";
}

function sourceLabel(source: DiscoverySource): string {
  return source === "registry" ? "Official MCP Registry" : "GitHub";
}

function sourceLabelForProvider(providerId: string): string {
  if (providerId.toLowerCase() === "official-mcp-registry") return "Registry";
  if (providerId.toLowerCase() === "github") return "GitHub";
  return providerId;
}
