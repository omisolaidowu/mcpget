# Security Policy

## Reporting a vulnerability

Please do not report exploitable vulnerabilities in public issues. Contact the repository maintainers privately through the security reporting channel configured for this repository. No private channel has been configured in this initial repository; until one is available, avoid sharing sensitive exploit details publicly and contact a maintainer directly.

## Scope

MCPGet discovers Registry and GitHub candidates, inspects public GitHub repositories, and can install supported servers. Treat all third-party metadata and code as untrusted. Never submit credentials, tokens, or private configuration in bug reports. See [the security model](docs/development/SECURITY_MODEL.md).

## Installation boundaries

GitHub inspection is read-only and bounded; it does not execute repository scripts. Managed GitHub installations pin the repository to a resolved commit, but dependencies may still be resolved separately and are not all pinned by that commit. Unsupported or incomplete profiles receive a manual-assisted plan. GitHub ephemeral evaluation is not supported.

Component plans and relationships are heuristic, not proof that components are independent or safe. Bounded inspection does not follow repository symlinks and can omit files; incomplete inspection and unreadable package data do not by themselves prevent installation. Actual missing build or runtime inputs can still cause failure. Python and Node repository lockfiles are not enforced by Git source installation. Nested or ambiguous server packages remain manual-assisted. Addons and container builds are not automated.

npm lifecycle scripts are disabled by default and require `--allow-lifecycle-scripts`. Ordinary package installation, including Python source builds, does not require a separate confirmation. A managed directory is not a security sandbox: package builds, enabled lifecycle scripts, and MCP startup verification can execute untrusted code with the user's permissions. Review the dry-run and only install code you trust.

The GitHub-associated PyPI route verifies the downloaded universal wheel against the hash reported by PyPI, not against the GitHub commit or an independent publisher attestation. It uses wheel-only installation and checks the installed identity, version and executable before startup. Dependencies remain unlocked. A matching PyPI name and version do not establish GitHub equivalence; the user must choose the source. Direct PyPI package installs use `uv` in a managed environment and can execute source build code.

Documented installation methods are untrusted inspection evidence, not commands MCPGet automatically executes. The separately approved `--upstream-preview` runs a matching PyPI wheel's CLI with `--dry-run`; it executes third-party code with the user's permissions and may inspect multiple clients or change files despite that option. It uses a temporary environment and disables source builds, but is not a sandbox and does not lock dependencies. It cannot prove the published artifact implements the options observed in Git source.

Separately approved `--upstream-method` execution is limited to documented server-only commands with explicit no-client-configuration flags. MCPGet snapshots the selected client configuration and uses a separate home/configuration environment before execution, but third-party code still runs with the user's permissions and can bypass those conventions. MCPGet cannot automatically reverse arbitrary upstream changes. It records bounded output sizes rather than raw stdout and stderr, which may contain secrets; interrupted operations require review.

Client configurations and their backups may contain plaintext credentials. MCPGet keeps credential values out of its installation records, uses configuration backups and locks, and preserves ambiguous recovery artifacts for review. Verification of configuration or MCP initialization does not establish authentication, safety, or that a client loaded the server.
Component records distinguish package and executable checks from MCP initialization and external application, addon and integration connectivity checks. The latter are not assumed verified merely because the server initialized.
