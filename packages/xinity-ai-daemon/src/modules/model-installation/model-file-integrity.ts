import { lstat } from "node:fs/promises";
import type { ModelFile } from "./model-file-manifest";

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

/** Only direct Hub downloads may lack an object ID. Those keep the existing size check. */
export async function matchesModelFile(filePath: string, file: ModelFile): Promise<boolean> {
  if (await blobSize(filePath) !== file.size) return false;
  if (file.digest === null) return true;

  const git = file.digestAlgorithm === "git-sha1";
  const hash = new Bun.CryptoHasher(git ? "sha1" : "sha256");
  if (git) hash.update(`blob ${file.size}\0`);
  for await (const chunk of Bun.file(filePath).stream()) {
    hash.update(chunk);
  }
  return hash.digest("hex") === file.digest;
}
