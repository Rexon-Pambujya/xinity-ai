import { lstat } from "node:fs/promises";
import type { IdentifiedModelFile, ModelFile } from "./model-file-manifest";

export type DigestAlgorithm = IdentifiedModelFile["digestAlgorithm"];

/** A missing file is distinct from a valid zero-byte blob. Never follow a cache entry outside the blob store. */
export async function blobSize(filePath: string): Promise<number | undefined> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) throw new Error(`Expected a regular model blob at ${filePath}`);
    return info.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** The two digests the Hub lists differ in length, so a digest names its own algorithm. */
export function digestAlgorithmOf(digest: string): DigestAlgorithm | undefined {
  if (/^[a-f0-9]{64}$/.test(digest)) return "sha256";
  if (/^[a-f0-9]{40}$/.test(digest)) return "git-sha1";
  return undefined;
}

export async function fileDigest(
  filePath: string,
  algorithm: DigestAlgorithm,
  size: number,
  onBytes: (bytes: number) => void = () => {},
): Promise<string> {
  const git = algorithm === "git-sha1";
  const hash = new Bun.CryptoHasher(git ? "sha1" : "sha256");
  if (git) hash.update(`blob ${size}\0`);
  let hashed = 0;
  for await (const chunk of Bun.file(filePath).stream()) {
    hash.update(chunk);
    onBytes(hashed += chunk.byteLength);
    // Reads from the page cache can settle without leaving the event loop, which would stall the daemon
    // for the whole of a multi-gigabyte weight file.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return hash.digest("hex");
}

/** Only direct Hub downloads may lack an object ID. Those keep the existing size check. */
export async function matchesModelFile(filePath: string, file: ModelFile): Promise<boolean> {
  if (await blobSize(filePath) !== file.size) return false;
  if (file.digest === null) return true;
  return await fileDigest(filePath, file.digestAlgorithm, file.size) === file.digest;
}
