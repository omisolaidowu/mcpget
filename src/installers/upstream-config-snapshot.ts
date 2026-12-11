import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { withFileLock } from "./file-lock.js";

async function readConfiguration(path: string): Promise<Buffer | undefined> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 10_000_000)
    throw new Error(
      "Cannot safely snapshot the selected client configuration.",
    );
  return readFile(path);
}

export async function snapshotUpstreamConfiguration(
  path: string,
  operationId: string,
): Promise<{ digest?: string; backupPath?: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(operationId))
    throw new Error("Invalid upstream operation identifier.");
  return withFileLock(path, async () => {
    const data = await readConfiguration(path);
    if (!data) return {};
    const backupPath = `${path}.mcpget.upstream-${operationId}.bak`;
    await writeFile(backupPath, data, { mode: 0o600, flag: "wx" });
    return {
      backupPath,
      digest: createHash("sha256").update(data).digest("hex"),
    };
  });
}

export async function verifyUpstreamConfigurationUnchanged(
  path: string,
  snapshot: { digest?: string },
): Promise<void> {
  await withFileLock(path, async () => {
    const data = await readConfiguration(path);
    const digest = data
      ? createHash("sha256").update(data).digest("hex")
      : undefined;
    if (digest !== snapshot.digest)
      throw new Error(
        "The selected client configuration changed during upstream execution. It was not overwritten; review the retained backup and recovery journal.",
      );
  });
}
