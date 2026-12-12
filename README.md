# MCPGet

**Install MCP servers. Connect them to your AI client. Skip the configuration headache.**

MCPGet is an MCP server installer and configuration manager for developers and AI agents.

Find MCP servers, install them, configure your preferred AI client, and verify that they work—all from one CLI.

**Resolve → Install → Configure → Verify**

[![npm version](https://img.shields.io/npm/v/@idowupaul/mcpget)](https://www.npmjs.com/package/@idowupaul/mcpget)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Listed on Best MCP](https://bestmcp.it/badge/github/omisolaidowu/mcpget.svg)](https://bestmcp.it/mcp-client/mcpget/?utm_source=github&utm_medium=readme_badge&utm_campaign=badge)

## Table of Contents

- [Get Started](#get-started)
- [Why MCPGet?](#why-mcpget)
- [MCPGet for AI Agents](#mcpget-for-ai-agents)
- [Features](#features)
- [Supported AI Clients](#supported-ai-clients)
- [Finding MCP Servers](#finding-mcp-servers)
- [Installing MCP Servers](#installing-mcp-servers)
  - [Install Using a Service Name](#install-using-a-service-name)
  - [Install an MCP Server Distributed Through npm](#install-an-mcp-server-distributed-through-npm)
  - [Select a Registry Candidate](#select-a-registry-candidate)
  - [Install Directly from GitHub](#install-directly-from-github)
  - [Choose a GitHub Installation Source](#choose-a-github-installation-source)
  - [Install a Python Server from PyPI](#install-a-python-server-from-pypi)
  - [Register a Remote HTTPS Server](#register-a-remote-https-server)
- [Installation and Verification](#installation-and-verification)
- [Managing MCP Servers](#managing-mcp-servers)
- [CLI Reference](#cli-reference)
- [JSON Output and Automation](#json-output-and-automation)
- [Security](#security)
- [Limitations](#limitations)
- [Development](#development)
- [License](#license)

## Get Started

### Install MCPGet

```bash
npm install -g @idowupaul/mcpget
```

Check that it is available:

```bash
mcpget --version
```

### Find an MCP server

```bash
mcpget search notion
```

### Install it into your AI client

```bash
mcpget install notion codex
```

Replace `notion` with your preferred service or MCP server, and `codex` with your target client.

MCPGet handles supported package installation and client configuration.

### Check your installation

```bash
mcpget list
mcpget doctor
```

That's it. You're ready to use your configured MCP server.

## Why MCPGet?

Installing an MCP server manually can involve finding the right package, identifying its runtime, installing dependencies, configuring environment variables, and editing the correct configuration file for your AI client.

If you use multiple AI clients, you may have to repeat that process for each one.

MCPGet brings these steps together.

| Without MCPGet                      | With MCPGet             |
| ----------------------------------- | ----------------------- |
| Search repositories manually        | `mcpget search`         |
| Compare installation instructions   | `mcpget inspect`        |
| Install dependencies manually       | `mcpget install`        |
| Edit client configuration files     | Automatic configuration |
| Check configuration and executables | `mcpget doctor`         |
| Track configured servers yourself   | `mcpget list`           |
| Manually remove configurations      | `mcpget remove`         |

MCPGet supports Registry discovery, npm and Python package installations, GitHub repositories, and supported remote MCP endpoints.

## MCPGet for AI Agents

MCPGet is designed to work with AI coding agents that have terminal access.

Instead of asking an agent to search for installation instructions, figure out the correct package manager, and manually edit configuration files, you can ask it to use MCPGet.

### Example: Find an MCP server

**Give your agent this prompt:**

> Find an MCP server for Notion. Compare suitable candidates, inspect the strongest match, and explain its installation requirements. Don't install anything yet.

The agent can run:

```bash
mcpget search notion
mcpget inspect <server-id>
```

### Example: Install an MCP server

**Give your agent this prompt:**

> Install the Notion MCP server into Cursor. Ask me for any required credentials, preserve my existing configuration, and verify the installation.

The agent can run:

```bash
mcpget install <server-id> cursor
```

### Example: Diagnose an installation

**Give your agent this prompt:**

> Check my configured MCP servers. Identify broken configurations, missing executables, and incomplete installations. Explain what needs attention without modifying anything.

The agent can run:

```bash
mcpget clients
mcpget list
mcpget doctor
```

### Example: Manage an existing server

**Give your agent this prompt:**

> Remove the specified MCP server from Claude Code without affecting my other configured servers.

The agent can run:

```bash
mcpget remove <server-name> claude-code
```

### Example: Automate installation

MCPGet supports JSON output and non-interactive workflows.

**Give your agent this prompt:**

> Install this MCP server into Codex non-interactively. Use the required environment variables already available to the process, approve the installation, and return the result as JSON. Do not expose credential values.

The agent can run:

```bash
mcpget install <server-id> codex --yes --json
```

For non-interactive installation, required credentials must be available in the process environment.

**Note:** These are prompts for AI agents with terminal access, not built-in MCPGet chat commands. The agent needs appropriate permissions to execute local commands.

## Features

| Feature              | Description                                                                          |
| -------------------- | ------------------------------------------------------------------------------------ |
| MCP discovery        | Find servers through the Official MCP Registry and GitHub.                           |
| Server inspection    | Review metadata, requirements, maintenance signals, and available safety indicators. |
| Managed installation | Install supported npm and Python servers in isolated environments.                   |
| GitHub installation  | Install supported Python and Node.js server packages from repositories.              |
| Remote registration  | Register supported HTTPS MCP endpoints.                                              |
| Client configuration | Configure supported AI clients without replacing unrelated entries.                  |
| Credential setup     | Collect known required environment variables.                                        |
| Verification         | Check configuration and perform supported MCP startup and initialization checks.     |
| Server management    | List, remove, and diagnose configured servers.                                       |
| Agent automation     | Support JSON output and non-interactive workflows.                                   |
| Recovery             | Reconcile interrupted operations and diagnose incomplete transactions.               |

## Supported AI Clients

MCPGet currently supports six client surfaces.

| AI client                  | Local servers | Remote servers |
| -------------------------- | :-----------: | :------------: |
| Claude Desktop             |      Yes      |       No       |
| Claude Code                |      Yes      |      Yes       |
| GitHub Copilot for VS Code |      Yes      |      Yes       |
| GitHub Copilot CLI         |      Yes      |      Yes       |
| Cursor                     |      Yes      |      Yes       |
| OpenAI Codex               |      Yes      |      Yes       |

### Configuration scopes

MCPGet preserves unrelated configuration entries and modifies only the selected target.

| Client                     | Supported scopes             |
| -------------------------- | ---------------------------- |
| Claude Desktop             | User                         |
| Claude Code                | User, local, trusted project |
| GitHub Copilot for VS Code | User, project                |
| GitHub Copilot CLI         | User, project                |
| Cursor                     | User                         |
| OpenAI Codex               | User, trusted project        |

Some project-level configurations depend on the target client's own trust and approval mechanisms.

## Finding MCP Servers

### Search by service or domain

```bash
mcpget search notion
mcpget search notion.so
mcpget search github.com
mcpget search notion.so --limit 10
```

By default, MCPGet searches the Official MCP Registry and returns up to five ranked candidates.

When multiple candidates match, review the available options rather than assuming the first result is necessarily the right implementation.

### Search GitHub and the Registry

Use `--source` to search across the Official MCP Registry, GitHub, or both.

```bash
mcpget search "browser automation" --source registry
mcpget search "browser automation" --source github
mcpget search "browser automation" --source all
```

Additional GitHub filters:

```bash
mcpget search "database" --source github --language python
mcpget search "database" --source github --min-stars 50
mcpget search "browser automation" --source github --sort stars
mcpget search "browser automation" --source github --sort recently-updated
```

GitHub-specific filters apply only to GitHub results. GitHub stars indicate repository popularity, not verified MCP adoption.

### Inspect a Registry candidate

```bash
mcpget inspect <server-id>
```

Inspection provides candidate metadata, operational requirements, evaluation evidence, and available safety indicators.

### Inspect a GitHub repository

```bash
mcpget inspect https://github.com/owner/repo
```

You can also inspect a specific branch, tag, or commit:

```bash
mcpget inspect github:owner/repo --branch develop
mcpget inspect github:owner/repo --tag v1.0.0
mcpget inspect github:owner/repo --commit abc123
```

GitHub inspection is read-only. It resolves the selected reference to a commit and examines a bounded set of repository files without executing scripts or changing configuration.

Use `--verbose` for detailed inspection evidence or `--json` for structured output.

## Installing MCP Servers

MCPGet supports several installation paths. You can install through a Registry candidate, identify an npm or PyPI package directly, or provide a GitHub repository URL.

### Install using a service name

```bash
mcpget install notion codex
mcpget install github claude
mcpget install notion.com cursor
```

MCPGet resolves the input against available Registry candidates.

### Install an MCP server distributed through npm

If you already know the npm package that distributes the MCP server, install it directly:

```bash
mcpget install npm:<package-name> codex
```

For a versioned package, use `npm:<package-name>@<version>`.

This identifies the package distribution source. It does not describe the MCP transport protocol.

For example, an npm-distributed MCP server can run locally and communicate with its AI client over stdio.

MCPGet installs supported packages and configures the selected client to launch the server.

### Select a Registry candidate

If a service has multiple matching implementations, you can select a specific Registry candidate:

```bash
mcpget install notion codex --candidate <registry-id>
```

### Install directly from GitHub

You don't have to search the Registry first if you already know the repository.

Provide the repository's HTTPS URL:

```bash
mcpget install https://github.com/owner/repo codex
```

You can also use MCPGet's GitHub shorthand:

```bash
mcpget install github:owner/repo codex
```

MCPGet supports automatic installation of identified root-level Python and Node.js server packages with an unambiguous declared executable.

Preview an installation before making changes:

```bash
mcpget install https://github.com/owner/repo codex --dry-run
```

Select a particular branch, tag, or commit:

```bash
mcpget install github:owner/repo codex --branch main
mcpget install github:owner/repo codex --tag v1.0.0
mcpget install github:owner/repo codex --commit <sha>
```

GitHub branches and tags are resolved to immutable commit SHAs.

### Choose a GitHub installation source

When a matching separately published PyPI wheel is available, MCPGet presents the available sources.

For non-interactive installations, choose explicitly.

Install from the GitHub repository:

```bash
mcpget install github:owner/repo codex --github-source github
```

Or select the separately published PyPI package:

```bash
mcpget install github:owner/repo codex --github-source pypi
```

A separately published PyPI package is not automatically assumed to be identical to its GitHub repository revision.

MCPGet verifies the wheel hash and checks the installed package identity, version, and executable. However, matching package identity and version do not prove that the published wheel is identical to the selected GitHub revision.

### Install a Python server from PyPI

If you already know the Python package name, install it directly:

```bash
mcpget install pypi:<package-name> codex
```

Use `pypi:<package-name>==<version>` to select a version. Supported Python installations use managed environments through `uv`. Direct PyPI installs may build source distributions.

### Register a remote HTTPS server

MCPGet can register supported remote HTTPS MCP endpoints with compatible clients without installing a local package.

```bash
mcpget install https://mcp.example.com/mcp codex
```

Replace the example URL with the server's actual public HTTPS endpoint. GitHub repository URLs are treated as repository installations, not remote endpoints.

Claude Desktop remote MCP configuration is not currently supported.

## Installation and Verification

### Managed installations

MCPGet supports persistent managed installations for npm and Python packages.

Managed installations allow MCPGet to track package locations and coordinate their lifecycle with client configuration.

### Installation verification

After installation, MCPGet rereads the client configuration and performs supported server startup and MCP protocol initialization checks.

A successful initialization confirms that the server can start and complete the MCP initialization handshake.

It does not guarantee successful authentication, application-level tool execution, or that the target AI client has loaded the server.

### Optional integrations

Some MCP projects require an additional application, desktop addon, or extension.

MCPGet treats supported server installation and external application integration as separate concerns.

A manually installed addon or unavailable external application does not automatically prevent independent server installation.

### GitHub installation limitations

Automatic GitHub installation currently supports identified root-level Python and Node.js server packages with an unambiguous declared executable.

The GitHub installer does not enforce repository Python or Node.js lockfiles. Dependency versions may therefore differ from those in the repository's lockfile.

Multiple server packages and packages below the repository root may require manual installation.

GitHub ephemeral installation is not currently supported.

### Upstream installation methods

Some MCP projects provide their own installation commands or setup CLIs. MCPGet discovers documented methods; discovery does not mean every method is executable.

Supported upstream execution is limited to a matching published PyPI wheel and documented server-only `uvx` commands with `--no-client-config`; `setup` also requires `--server-only`. Obtain the method ID from `--verbose` or `--json`, then review the plan before separately approving execution:

```bash
mcpget install github:owner/repo codex --github-source pypi --upstream-method <method-id> --dry-run
mcpget install github:owner/repo codex --github-source pypi --upstream-method <method-id> --approve-upstream-execution
```

A separately approved `--upstream-preview` executes a supported upstream setup command with its `--dry-run` option. Unlike an ordinary MCPGet dry-run, it runs third-party code and may modify files. It requires `--github-source pypi --allow-unlocked-dependencies --approve-upstream-execution` and cannot be used with `--json`.

Upstream execution is not a security sandbox. External changes may not be automatically reversible, and multi-client setup or addon installation is not automatically executed.

## Managing MCP Servers

### List configured servers

```bash
mcpget list
mcpget list claude-code
mcpget list codex
```

The human-readable list groups entries by client and distinguishes managed
installations from external configurations. Use `--verbose` for paths and
installation identities. Protocol initialization and client-runtime verification
are reported separately.

### Diagnose installations

```bash
mcpget doctor
mcpget doctor codex
```

`doctor` checks configuration and local executable availability. It separates
the requested client's configuration health from global managed-installation
health, groups related findings by installation path, and recommends a next
step. Scoped checks label other clients as uninspected; unverified references
do not by themselves establish that an installation is broken. Doctor is
read-only and does not connect to servers or verify application-level
functionality. JSON retains the existing diagnostic format; managed-directory
existence findings remain human-output only.
Directories directly under the managed installation root that match MCPGet's
managed-hash quarantine naming pattern are reported as quarantined directories,
even when their original installation metadata is unavailable. The name does
not prove who moved the directory; doctor preserves its contents, and recovery
leaves it untouched.

### Remove a server

```bash
mcpget remove <server-name> codex
```

MCPGet removes the selected server configuration without intentionally affecting unrelated entries.

When a configuration file is shared, MCPGet names the affected clients and asks
for confirmation. Copilot Global is shared by Copilot VS Code and Copilot CLI.
For non-interactive removal from a shared file, use `--yes --confirm-shared`;
this removes the entry for every client using that file. With `--json`, the
pre-removal disclosure is written to stderr and the JSON result to stdout.

Managed packages are retained when other references are detected or remain
recorded and cannot safely be ruled out.

MCPGet does not track servers launched by clients. Stop the server and close the
relevant client before removing a managed package. On Windows, cleanup checks
managed Python executables for locks, but it cannot detect every running server.
If cleanup remains pending, stop the server and run `mcpget recover`.

### Recover interrupted operations

```bash
mcpget recover
```

Recovery reconciles interrupted operations and diagnoses incomplete transactions.

Ambiguous artifacts and failed rollbacks are preserved rather than overwritten automatically.
Non-empty managed installation directories without valid ownership metadata
must be inspected and confirmed unused before being moved aside for a retry.

## CLI Reference

### Discovery and inspection

| Command                                                                  | Description                        |
| ------------------------------------------------------------------------ | ---------------------------------- |
| `mcpget search <query>`                                                  | Search the Official MCP Registry.  |
| `mcpget search <query> --source registry\|github\|all`                   | Search selected discovery sources. |
| `mcpget search <query> --source github --sort <stars\|recently-updated>` | Sort GitHub results.               |
| `mcpget inspect <server-id>`                                             | Inspect a Registry candidate.      |
| `mcpget inspect github:owner/repo`                                       | Inspect a GitHub repository.       |

### Installation

| Command or option                  | Description                                                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `mcpget install <server> <client>` | Install or register an MCP server.                                                                  |
| `--candidate <registry-id>`        | Select an exact Registry candidate.                                                                 |
| `--source <source>`                | Select an installation source.                                                                      |
| `--scope user\|project\|local`     | Select a configuration scope.                                                                       |
| `--config <path>`                  | Select a supported exact Codex or Copilot configuration target.                                     |
| `--codex-profile <profile>`        | Select a Codex profile.                                                                             |
| `--ephemeral`                      | Use supported ephemeral installation mode.                                                          |
| `--allow-lifecycle-scripts`        | Authorize npm lifecycle scripts.                                                                    |
| `--dry-run`                        | Preview a GitHub installation without making changes, unless `--upstream-preview` is also selected. |
| `--github-source github\|pypi`     | Select a GitHub or separately published PyPI source.                                                |
| `--component <id>`                 | Select an identified GitHub server component.                                                       |
| `--upstream-method <id>`           | Select a supported server-only upstream method.                                                     |
| `--upstream-preview <id>`          | Execute a supported upstream setup preview.                                                         |
| `--approve-upstream-execution`     | Separately approve the selected upstream operation.                                                 |
| `--allow-unlocked-dependencies`    | Approve unlocked dependencies for an upstream preview.                                              |
| `--verbose`                        | Show detailed installation information.                                                             |
| `--json`                           | Return structured output.                                                                           |

### Client and server management

| Command                           | Description                                      |
| --------------------------------- | ------------------------------------------------ |
| `mcpget clients`                  | Show supported clients and configuration status. |
| `mcpget list [client]`            | List configured servers.                         |
| `mcpget remove <server> <client>` | Remove a server configuration.                   |
| `mcpget doctor [client]`          | Diagnose an installation.                        |
| `mcpget recover`                  | Reconcile interrupted operations.                |

For complete command options:

```bash
mcpget --help
mcpget help install
```

## JSON Output and Automation

MCPGet supports machine-readable JSON output for terminal automation and AI agents.

Ordinary installation no longer requires a separate confirmation or `--yes` when the source and client are clear. Review the requested operation first; `--yes` remains relevant to possible duplicate registrations and management operations.

Examples:

```bash
mcpget search notion --json
mcpget inspect <server-id> --json
mcpget install <server-id> codex --yes --json
mcpget clients --json
mcpget list --json
mcpget doctor --json
mcpget remove <server-name> codex --yes --json
mcpget recover --yes --json
```

Successful operations use a consistent response envelope:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "command": "clients",
  "data": {},
  "warnings": []
}
```

Errors use the same top-level structure:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "command": "install",
  "error": {
    "code": "INVALID_INPUT",
    "message": "Invalid installation input"
  },
  "warnings": []
}
```

### Exit codes

| Exit code | Meaning                            |
| --------: | ---------------------------------- |
|       `0` | Success                            |
|       `1` | General operational failure        |
|       `2` | Invalid input                      |
|       `3` | Unsupported operation or source    |
|       `4` | Missing required input or approval |
|     `130` | Cancelled                          |

### Non-interactive credentials

Required credential variables must be available in the process environment.

Windows PowerShell example:

```powershell
$env:NOTION_TOKENS_DIR = "$HOME\.config\notion-tokens"
mcpget install <server-id> codex --yes --json
```

Bash example:

```bash
export NOTION_TOKENS_DIR="$HOME/.config/notion-tokens"
mcpget install <server-id> codex --yes --json
```

MCPGet reports credential variable names and types, not secret values.

Credential configuration, authentication, and MCP protocol verification are separate outcomes.

Search without `--source` retains the Registry service-search response; explicitly selecting `--source` returns the unified discovery response. Non-Registry candidates may not have a Registry identifier.

## Security

MCP servers are third-party programs. They may execute code, access local resources, and handle sensitive information.

Only install servers and packages you trust.

MCPGet includes safeguards for package installation, client configuration, remote endpoints, and recovery.

### Package installation

- npm lifecycle scripts are disabled by default.
- Use `--allow-lifecycle-scripts` to explicitly authorize npm lifecycle scripts.
- Python package builds and server verification can execute third-party code.
- Managed environments are isolated for dependency management, but are not security sandboxes.

The `--yes` option does not authorize npm lifecycle scripts.

### Remote endpoints

Remote MCP endpoints must use HTTPS and resolve only to globally routable addresses.

MCPGet validates DNS destinations, pins connections to validated addresses, rejects private and local destinations, and follows bounded same-origin redirects.

### Credentials and configuration

Depending on the target client's configuration format, credentials may be stored in plaintext.

MCPGet does not store credentials in installation metadata. Treat client configuration files, backups, and archives as sensitive.

### Configuration safety and recovery

MCPGet uses configuration backups, transactional updates, and filesystem locks to help protect existing configurations.

It preserves ambiguous recovery artifacts and does not arbitrarily overwrite active client configuration.

See [SECURITY.md](./SECURITY.md) for additional security information.

## Limitations

- Claude Desktop remote MCP configuration is not supported.
- Persistent managed installations support npm and Python packages.
- OCI sources require explicit ephemeral mode.
- GitHub ephemeral installation is not supported.
- Automated container builds and addon installation are not supported.
- MCPGet does not implement a universal OAuth flow. Authentication remains client/server-managed.
- Registry metadata is not a security certification or guarantee of publisher identity.
- Search does not independently verify server capabilities or trustworthiness.
- MCP initialization does not prove successful authentication or application-level functionality.
- Project configuration may be restricted by the target client's trust and approval mechanisms.

## Development

Clone the repository:

```bash
git clone https://github.com/omisolaidowu/mcpget.git
cd mcpget
```

Install dependencies:

```bash
npm install
```

Build:

```bash
npm run build
```

Run tests:

```bash
npm test
npm run test:acceptance
```

Run code quality checks:

```bash
npm run lint
npm run typecheck
npm run format:check
```

Run the CLI from the build output:

```bash
node dist/cli/index.js --help
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidelines.

## License

MIT. See [LICENSE](./LICENSE).
