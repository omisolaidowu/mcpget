import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";

export interface PublishedPythonWheel {
  name: string;
  version: string;
  filename: string;
  url: string;
  sha256: string;
  requiresPython?: string;
  dependencies: string[];
}

export class PyPiReleaseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PyPiReleaseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPublishedPythonWheel(
  value: unknown,
): value is PublishedPythonWheel {
  if (!isRecord(value)) return false;
  if (
    typeof value.name !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(value.name) ||
    typeof value.version !== "string" ||
    !/^\d+(?:\.\d+){1,3}$/.test(value.version) ||
    typeof value.filename !== "string" ||
    typeof value.url !== "string" ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    (value.requiresPython !== undefined &&
      (typeof value.requiresPython !== "string" ||
        value.requiresPython.length > 200 ||
        /[\r\n]/.test(value.requiresPython) ||
        !/^\s*(?:===|==|!=|~=|<=|>=|<|>)[A-Za-z0-9.<>=!~*,+\s-]+$/.test(
          value.requiresPython,
        ))) ||
    !Array.isArray(value.dependencies) ||
    value.dependencies.length > 100 ||
    !value.dependencies.every(
      (item: unknown) =>
        typeof item === "string" && item.length <= 500 && !/[\r\n@]/.test(item),
    )
  )
    return false;
  const wheelName = `${value.name.replace(/[-_.]+/g, "_")}-${value.version}-py3-none-any.whl`;
  if (value.filename.toLowerCase() !== wheelName.toLowerCase()) return false;
  try {
    const url = new URL(value.url);
    return (
      url.protocol === "https:" &&
      url.hostname === "files.pythonhosted.org" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/packages\/[a-f0-9/]+\/[^/]+$/i.test(url.pathname) &&
      url.pathname.endsWith(`/${value.filename}`)
    );
  } catch {
    return false;
  }
}

async function boundedResponse(
  url: string,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json, application/octet-stream" },
    });
  } catch (error) {
    throw new PyPiReleaseError("Could not retrieve the PyPI release.", {
      cause: error,
    });
  }
  if (!response.ok)
    throw new PyPiReleaseError(`PyPI returned HTTP ${response.status}.`);
  const declared = response.headers.get("content-length");
  if (declared && Number(declared) > limit)
    throw new PyPiReleaseError("PyPI response exceeds the safety limit.");
  if (!response.body)
    throw new PyPiReleaseError("PyPI returned an empty body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new PyPiReleaseError("PyPI response exceeds the safety limit.");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof PyPiReleaseError) throw error;
    throw new PyPiReleaseError("Could not read the PyPI response.", {
      cause: error,
    });
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export async function inspectPublishedPythonWheel(
  name: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PublishedPythonWheel> {
  if (
    !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(name) ||
    !/^\d+(?:\.\d+){1,3}$/.test(version)
  )
    throw new PyPiReleaseError(
      "The declared Python package or version is unsupported.",
    );
  const bytes = await boundedResponse(
    `https://pypi.org/pypi/${encodeURIComponent(name)}/${version}/json`,
    2_000_000,
    fetchImpl,
  );
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new PyPiReleaseError("PyPI returned invalid release metadata.", {
      cause: error,
    });
  }
  if (!isRecord(value) || !isRecord(value.info) || !Array.isArray(value.urls))
    throw new PyPiReleaseError("PyPI returned malformed release metadata.");
  const info = value.info;
  const normalize = (item: string) =>
    item.toLowerCase().replace(/[-_.]+/g, "-");
  if (
    typeof info.name !== "string" ||
    normalize(info.name) !== normalize(name) ||
    info.version !== version ||
    info.yanked !== false ||
    (info.requires_dist !== null && !Array.isArray(info.requires_dist)) ||
    (info.requires_python !== null && typeof info.requires_python !== "string")
  )
    throw new PyPiReleaseError(
      "PyPI release identity or metadata does not match.",
    );
  const matches = value.urls.filter(
    (item: unknown) =>
      isRecord(item) &&
      item.packagetype === "bdist_wheel" &&
      item.yanked === false &&
      typeof item.filename === "string" &&
      item.filename.toLowerCase() ===
        `${name.replace(/[-_.]+/g, "_")}-${version}-py3-none-any.whl`.toLowerCase(),
  );
  if (matches.length !== 1)
    throw new PyPiReleaseError(
      "A unique non-yanked universal Python wheel was not found.",
    );
  const wheel = matches[0] as Record<string, unknown>;
  const result = {
    name,
    version,
    filename: wheel.filename,
    url: wheel.url,
    sha256: isRecord(wheel.digests) ? wheel.digests.sha256 : undefined,
    ...(typeof info.requires_python === "string"
      ? { requiresPython: info.requires_python }
      : {}),
    dependencies: info.requires_dist ?? [],
  };
  if (!isPublishedPythonWheel(result))
    throw new PyPiReleaseError("PyPI wheel metadata is unsafe or incomplete.");
  return result;
}

export async function downloadPublishedPythonWheel(
  wheel: PublishedPythonWheel,
  destination: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!isPublishedPythonWheel(wheel))
    throw new PyPiReleaseError("The selected PyPI wheel metadata is invalid.");
  const bytes = await boundedResponse(wheel.url, 20_000_000, fetchImpl);
  if (createHash("sha256").update(bytes).digest("hex") !== wheel.sha256)
    throw new PyPiReleaseError(
      "The downloaded PyPI wheel hash does not match.",
    );
  await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
}
