# Technical architecture

## Overall architecture

MCPGet is a Node.js CLI with separate discovery/evaluation and install/configuration flows. Install resolves a Registry, GitHub, or user-supplied source, confirms the action, checks MCP connectivity, configures one selected client, and persists independent step states. The official MCP TypeScript client SDK handles current protocol negotiation and supported transports.

```mermaid
flowchart LR
  User --> CLI[CLI commands]
  CLI --> Discovery[Discovery and evaluation]
  Discovery --> Registry[Official Registry adapter]
  Discovery --> GitHub[GitHub discovery adapter]
  CLI --> Resolve[Install source resolution]
  Resolve --> Plan[Validated install plan]
  Plan --> Consent[Explicit confirmation]
  Consent --> Verify[SDK runtime or endpoint verification]
  Verify --> Client[Selected client adapter]
  Client --> Config[Backup, mutate, validate]
  Resolve --> State[Persistent step state]
  Verify --> State
  Config --> State
```

## Current implementation boundary

- `install <server> <client>` accepts Registry identifiers, a unique friendly-name result, explicit `npm:`, `pypi:`, or `oci:` package references, and HTTPS remote endpoints. Ambiguous friendly-name matches are not selected automatically.
- GitHub URLs and `github:owner/repo` support read-only inspection, branch/tag/commit resolution and installation planning. Eligible root npm and Python packages are installed under an MCPGet-owned managed directory using the resolved full commit SHA. npm scripts are disabled unless separately enabled; Python source builds can execute code. Unsupported or ambiguous profiles receive a manual-assisted plan; addons and external applications are not installed automatically. GitHub ephemeral evaluation is unsupported.
- GitHub plans retain path-scoped component identities, evidence and independent verification states. Nested or multiple server packages remain manual-assisted. Python and Node lockfiles are not enforced by managed Git installation. Existing records without component details remain readable.
- A selected PyPI alternative uses a separately published universal wheel with matching declared Python identity and version. Its PyPI-reported SHA-256 and installed entry point are checked; dependencies are not locked by the Git lockfile. The user selects between distinct GitHub and PyPI sources; equivalence and publisher provenance remain unverified.
- Bounded inspection extracts documented installation methods and heuristic CLI option evidence with file, line and inspected revision; those methods are not shell commands for automatic execution. A separately approved upstream preview supports a matching PyPI wheel's documented `uvx` setup command with evidence for `--dry-run`, in a temporary environment without source builds. A separately approved execution route supports documented server-only commands that explicitly disable client configuration, using the installed wheel's validated executable and a separate home/configuration environment. The selected client is snapshotted before execution and configured by MCPGet afterward. The journal and additive execution record retain command, approval, output sizes and exit state; raw output is not persisted. Arbitrary external effects are not reversible, and interrupted operations retain their journals for review. These environments are not security sandboxes, and PyPI artifact equivalence to the Git revision is not established.
- Package installation and executable checks, MCP initialization, external application availability, addon installation, and integration connectivity are separate component states. An MCP handshake does not verify external integration. Existing configuration locks, journals, backups and recovery remain responsible for managed execution.
- A successfully installed, configured and initialized GitHub server returns success even when separate manual integration remains pending. Incomplete inspection and unreadable data are warnings, not proof of failure; actual missing inputs may cause installation or initialization to fail.
- npm and Python packages install in managed directories without routine confirmation, resolve declared executables and verify MCP initialization. Direct Python packages use `uv` and require an unambiguous console entry point. OCI execution remains explicitly ephemeral. Managed environments are not security sandboxes, and the repository SHA does not pin every transitive dependency.
- Claude support is limited to its local stdio JSON config. Remote connectors are managed through Claude settings.
- Claude and Cursor JSON adapters preserve unrelated root values and server entries, back up before writes, re-read the selected file, and compare the expected launch fields (command/args/env or endpoint). On Windows Claude uses its unique active `Claude-Data` profile when available, with an explicit override for multiple profiles and a legacy `%APPDATA%\Claude\claude_desktop_config.json` fallback. Cursor uses `~/.cursor/mcp.json`.
- Codex supports its user scope at `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and trusted project configurations. MCPGet reads, writes, removes, and verifies supported MCP server tables directly from TOML; the Codex CLI is used only for optional Codex CLI OAuth login. Required stdio environment values are written into the generated TOML server table.
- `configured` means the persisted entry was re-read and matched. It does not mean the selected client application has loaded or connected to it. MCPGet records that client-level check as not verified until the app is independently observed.
- Known required local environment inputs are prompted for during installation. Secret input is hidden; supplied values are stored only in the selected client's configuration, which may be plaintext. Backups are permission-restricted and MCPGet installation metadata excludes values. Skipped required inputs leave setup pending and defer startup/connection verification. OAuth stays client/server-managed; a successful MCP initialization or client login command does not independently verify service authentication.
- `list` reads configured entries and their last recorded state. `doctor` validates configuration syntax and runtime executable availability; it does not rerun MCP connections.
- Install records in `~/.mcpget/installations.json` distinguish resolution, confirmation, execution registration, config, auth, startup, and connection outcomes. Records contain no credentials.
- Configuration presence does not prove the desktop client is installed. Publisher trust and runtime compatibility are not established by Registry metadata.

## Component responsibilities

- **CLI:** parse arguments, present evidence and prompts, map errors to actionable messages.
- **Use case orchestration:** sequence work without owning registry, client, or trust policy details.
- **Discovery engine:** query configured discovery sources and normalize candidates with provenance.
- **Domain resolver:** normalize a supplied URL and identify its registrable domain using a vetted approach; exact behavior needs design and tests.
- **Trust engine:** expose evidence, provenance, freshness, and uncertainty as explainable classifications.
- **Compatibility engine:** compare server requirements with client adapter capabilities.
- **Installation orchestrator:** plan and apply only user-approved changes through adapters.
- **Config/auth/verification:** isolate configuration IO, credential flows, and post-setup checks.

## Discovery engine and provider contract

Discovery candidates have a source-neutral internal identity and can retain multiple provider references. Registry identifiers remain optional provider-specific data; legacy candidates can derive their identity from a Registry identifier, repository URL, canonical package identifier, or provider-qualified source identifier. Candidate names and descriptions are not identity keys.

Providers declare metadata and capabilities independently from optional search and identifier-lookup operations. Search requests support provider-specific filters and cursor, page, or offset pagination without requiring every provider to implement every mode. The Official MCP Registry adapter exposes this contract while retaining its existing name-search, cursor-pagination, and identifier-lookup methods for compatibility.

Cross-provider deduplication uses matching repository URLs or canonical package identifiers; provider-qualified identifiers match only within their source. When candidates are merged, their source references are retained. The Registry adapter and existing Registry evaluation behavior remain unchanged. Its documented API assumptions and known discovery limits are in [registry research](../research/REGISTRY_DISCOVERY.md).

The GitHub discovery provider uses REST repository search, page pagination, provider-specific topic/language/owner/star filters, and optional `GITHUB_TOKEN` or `GH_TOKEN` authentication. Repository records are normalized with GitHub provenance and repository metadata; bounded read-only requests inspect repository trees and selected README, manifest, and source files. Classification distinguishes confirmed, likely, MCP-related, and unrelated projects, and never treats README or popularity signals alone as proof of a server implementation. Explicit `--source registry`, `github`, and `all` searches use unified provider orchestration; without `--source`, Registry service search retains its existing interface. Providers paginate independently, preserve successful results on partial failures, and conservatively deduplicate strong identifiers. API requests use bounded timeouts and retries, report primary and secondary rate limits explicitly, and do not log credentials.

## Domain resolver

The resolver should normalize URL scheme, host, internationalized names, ports, and paths carefully; reject malformed or non-public destinations according to a documented policy; and avoid treating string suffixes as proof of ownership. Domain association is a discovery hint, not publisher verification.

## Trust engine

Trust output should be explainable and multi-dimensional. Preserve source links, timestamps, verification method, and unknown states. Do not convert absence of negative reports into proof of safety or call a publisher official without evidence.

## Compatibility and client adapters

Adapters should describe supported transports, authentication mechanisms, configuration capabilities, and safe read/write operations only where verified. Capability claims must cite current platform documentation. Platform details remain incomplete in [the research matrix](../research/PLATFORM_COMPATIBILITY.md).

## Installation orchestrator

Generate a preview before mutation, identify affected files, preserve unrelated settings, make recoverable backups, and require explicit confirmation. Keep write operations behind client adapters and make failure/rollback behavior explicit.

## Authentication

Authentication should be a separate flow with least privilege, no credential logging, and storage selected according to platform conventions after research. Do not assume a client's OAuth or secret storage behavior.

## Configuration management

Read and write through client-specific adapters. JSON adapters preserve unrelated keys, create a backup, perform atomic replacement, validate the resulting file, and independently verify the exact expected launch fields from disk. Codex uses a TOML parser to preserve unrelated configuration, backs up before atomic replacement, and independently re-reads the written server entry. Cross-process locks and operation journals coordinate writes and recovery; ambiguous artifacts are preserved rather than overwritten.

## Connection verification

The official SDK verifies local process startup and MCP negotiation or remote MCP negotiation over Streamable HTTP with SSE fallback. Calls are bounded; process/transport cleanup runs on completion or timeout. An auth challenge is reported separately. MCP initialization does not prove a SaaS API credential works, and authenticated client-side state cannot currently be independently inspected.

## Security considerations

Treat registry metadata, package instructions, endpoints, and server responses as untrusted. Risks include malicious package execution, endpoint impersonation, SSRF, credential theft, configuration corruption, and misleading identity claims. Apply the security model in `../development/SECURITY_MODEL.md`.

## Error handling

Use typed internal errors with safe user-facing messages and actionable recovery hints. Separate invalid input, unavailable discovery sources, unverified candidates, incompatibility, permission failures, cancellation, and partial writes. Never include credentials or secret-bearing URLs in logs. Retry only bounded transient failures and preserve original errors for local debugging after redaction.
