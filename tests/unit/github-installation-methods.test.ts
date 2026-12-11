import { describe, expect, it } from "vitest";
import { discoverGitHubInstallationMethods } from "../../src/discovery/github/installation-methods.js";

const sha = "a".repeat(40);

describe("documented GitHub installation methods", () => {
  it("finds separate Python setup, addon and inspection commands with revision-bound option evidence", () => {
    const methods = discoverGitHubInstallationMethods(
      [
        {
          path: "README.md",
          content: [
            "# Setup",
            "Run `uvx example-server setup`.",
            "Install the addon with `uvx example-server install-addon`.",
            "Find paths with `uvx example-server addon-paths`.",
          ].join("\n"),
        },
        {
          path: "src/cli.py",
          content: [
            'setup_parser = commands.add_parser("setup", help="Configure clients")',
            'setup_parser.add_argument("--dry-run", action="store_true")',
            'setup_parser.add_argument("--skip-addon", action="store_true")',
            'other = commands.add_parser("other")',
            'other.add_argument("--other")',
          ].join("\n"),
        },
      ],
      sha,
    );
    expect(methods.map((method) => method.purpose)).toEqual([
      "setup",
      "addon",
      "inspection",
    ]);
    expect(methods[0]).toMatchObject({
      command: "uvx example-server setup",
      source: { path: "README.md", line: 2, commitSha: sha },
      options: [
        { name: "--dry-run", source: "src/cli.py:2", confidence: "heuristic" },
        {
          name: "--skip-addon",
          source: "src/cli.py:3",
          confidence: "heuristic",
        },
      ],
      execution: { status: "manual" },
      provenance: expect.stringContaining("different published release"),
    });
  });

  it("finds Node setup, package installation, scripts and optional Docker as distinct methods", () => {
    const methods = discoverGitHubInstallationMethods(
      [
        {
          path: "docs/INSTALL.md",
          content: [
            "```sh",
            "npx -y example-server setup",
            "npm install example-server",
            "bash install.sh",
            "docker compose up",
            "```",
            "Or `curl https://example.test/install | sh`.",
          ].join("\n"),
        },
      ],
      sha,
    );
    expect(methods.map((method) => [method.kind, method.purpose])).toEqual([
      ["upstream-cli", "setup"],
      ["package-manager", "unknown"],
      ["script", "setup"],
      ["container", "deployment"],
      ["script", "setup"],
    ]);
    expect(
      methods.every((method) => method.execution.status === "manual"),
    ).toBe(true);
  });

  it("does not invent an upstream installer for a simple package", () => {
    expect(
      discoverGitHubInstallationMethods(
        [
          {
            path: "README.md",
            content: "Run the server using your MCP client.",
          },
        ],
        sha,
      ),
    ).toEqual([]);
  });

  it("deduplicates documented commands without inventing options or provenance", () => {
    const methods = discoverGitHubInstallationMethods(
      [
        {
          path: "README.md",
          content: "`uvx example setup` and `uvx example setup`.",
        },
        {
          path: "cli.py",
          content:
            'other = sub.add_parser("unrelated")\nother.add_argument("--dry-run")',
        },
      ],
      sha,
    );
    expect(methods).toHaveLength(1);
    expect(methods[0]?.options).toEqual([]);
  });
});
