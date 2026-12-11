import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  downloadPublishedPythonWheel,
  inspectPublishedPythonWheel,
} from "../../src/discovery/pypi-release.js";

const contents = Buffer.from("controlled wheel fixture");
const sha256 = createHash("sha256").update(contents).digest("hex");
const filename = "sample_server-1.2.3-py3-none-any.whl";
const url = `https://files.pythonhosted.org/packages/aa/bb/${filename}`;

function release() {
  return {
    info: {
      name: "sample-server",
      version: "1.2.3",
      yanked: false,
      requires_python: ">=3.10",
      requires_dist: ["mcp>=1", "httpx>=0.27"],
    },
    urls: [
      {
        packagetype: "bdist_wheel",
        filename,
        url,
        yanked: false,
        digests: { sha256 },
      },
    ],
  };
}

describe("published Python wheel inspection", () => {
  it("checks release identity and produces a pinned wheel with disclosed dependencies", async () => {
    const fetchImpl = vi.fn(async () => Response.json(release()));
    const wheel = await inspectPublishedPythonWheel(
      "sample-server",
      "1.2.3",
      fetchImpl,
    );
    expect(wheel).toMatchObject({
      name: "sample-server",
      version: "1.2.3",
      filename,
      sha256,
      requiresPython: ">=3.10",
      dependencies: ["mcp>=1", "httpx>=0.27"],
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://pypi.org/pypi/sample-server/1.2.3/json",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it.each(["name", "version", "yanked", "host", "direct-dependency"] as const)(
    "rejects mismatched or unsafe %s metadata",
    async (kind) => {
      const data = release();
      if (kind === "name") data.info.name = "another-package";
      if (kind === "version") data.info.version = "1.2.4";
      if (kind === "yanked") data.urls[0]!.yanked = true;
      if (kind === "host")
        data.urls[0]!.url = `https://evil.example/${filename}`;
      if (kind === "direct-dependency")
        data.info.requires_dist = ["dependency @ https://evil.example/wheel"];
      await expect(
        inspectPublishedPythonWheel("sample-server", "1.2.3", async () =>
          Response.json(data),
        ),
      ).rejects.toThrow();
    },
  );

  it("verifies the wheel hash before creating a file and rejects tampering", async () => {
    const wheel = await inspectPublishedPythonWheel(
      "sample-server",
      "1.2.3",
      async () => Response.json(release()),
    );
    const root = await mkdtemp(join(tmpdir(), "mcpget-wheel-"));
    try {
      const target = join(root, filename);
      await expect(
        downloadPublishedPythonWheel(
          wheel,
          target,
          async () => new Response("wrong"),
        ),
      ).rejects.toThrow("hash does not match");
      await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
      await downloadPublishedPythonWheel(
        wheel,
        target,
        async () => new Response(contents),
      );
      expect(await readFile(target)).toEqual(contents);
      await expect(
        downloadPublishedPythonWheel(
          wheel,
          target,
          async () => new Response(contents),
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
