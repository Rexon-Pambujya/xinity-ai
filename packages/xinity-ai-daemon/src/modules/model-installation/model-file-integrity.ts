import { lstat, open } from "node:fs/promises";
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

const HASH_CHUNK_BYTES = 1024 * 1024;

export async function fileDigest(
  filePath: string,
  algorithm: DigestAlgorithm,
  size: number,
  onBytes: (bytes: number) => void = () => {},
): Promise<string> {
  const git = algorithm === "git-sha1";
  const hash = new Bun.CryptoHasher(git ? "sha1" : "sha256");
  if (git) hash.update(`blob ${size}\0`);
  // An explicit handle is closed the moment hashing ends. A file stream closes lazily, and until it does Windows
  // refuses to replace the file. Each read also goes through the thread pool, so a multi-gigabyte weight file
  // never holds up the event loop.
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let hashed = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      onBytes(hashed += bytesRead);
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** Only direct Hub downloads may lack an object ID. Those keep the existing size check. */
export async function matchesModelFile(filePath: string, file: ModelFile): Promise<boolean> {
  if (await blobSize(filePath) !== file.size) return false;
  if (file.digest === null) return true;
  return await fileDigest(filePath, file.digestAlgorithm, file.size) === file.digest;
}
