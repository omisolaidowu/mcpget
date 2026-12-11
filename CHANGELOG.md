# Changelog

## 0.3.1

- Fix managed npm and Python executable verification when an ancestor of the installation directory is a symbolic link or Windows junction.
- Fix offline installation acceptance tests on Windows short paths while retaining subprocess isolation and real startup verification.

## 0.3.0

### Added

- Search GitHub repositories alongside the Official MCP Registry, with source selection, GitHub filters, pagination metadata, and source-aware candidate identity and provenance.
- Inspect public GitHub repositories at a selected branch, tag, or commit and preview supported installations without changing client configuration.
- Install supported root-level Python and Node.js MCP server packages from GitHub HTTPS URLs or `github:owner/repo` references, pinned to a resolved commit.
- Install Python packages directly from PyPI, or choose a matching published PyPI wheel as a separate source for an inspected GitHub repository.
- Discover documented upstream installation methods and support narrowly scoped, explicitly approved server-only PyPI CLI operations and upstream previews.
- Track server, addon, external application, and client configuration outcomes separately, including pending manual integration and unverified connectivity.

### Changed

- Ordinary installations no longer require a separate confirmation or `--yes` when the target and source are clear. `--yes` can authorize proceeding past possible duplicate registrations; lifecycle scripts and upstream execution still require their own explicit approvals.
- Simplify default installation and GitHub dry-run output; detailed inspection, source provenance, warnings, and plans remain available through `--verbose` and `--json`.
- Preserve independent server installation when optional addons, external applications, unrelated unreadable files, or unenforced repository lockfiles require attention.
- Expand managed installation state and recovery information while preserving selected-client configuration and unrelated entries. Remote HTTPS registration, client management, `doctor`, and recovery remain supported.

### Compatibility and limitations

- This pre-1.0 release changes installation confirmation behavior. Automation that relied on a non-interactive install stopping without `--yes` must explicitly review commands before running them.
- Default Registry service search retains its existing response shape. Explicit `--source` searches use a unified discovery response; non-Registry candidates may not have a Registry identifier.
- GitHub source installation does not enforce repository lockfiles. Automatic installation requires an unambiguous supported root package and executable; nested or ambiguous packages may require manual setup, and GitHub ephemeral installation is not supported.
- A GitHub-associated PyPI wheel is a separate artifact and is not proven identical to the inspected revision. Upstream previews run third-party code even with `--dry-run`; upstream external changes may not be reversible.
- MCP initialization does not establish authentication, target-client loading, or external application connectivity. Claude Desktop remote registration, automatic addon installation, and container builds are not supported.

## Earlier release notes

- Improve suitability ranking, expose hosted/local comparisons, group duplicate Registry entries, surface security-sensitive configuration, and compact default search output.
- Add URL and Official MCP Registry discovery, multidimensional candidate evaluation, recommendations, inspection, and JSON output.
- Initialize the MCPGet repository, development tooling, documentation, and CLI command surface.
