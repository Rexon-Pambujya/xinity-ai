export type HfTreeEntry = {
  type: string;
  path: string;
  size: number;
  oid?: string;
  lfs?: { size: number; oid?: string } | null;
};

type FileLocation = {
  repository: string;
  revision: string;
  path: string;
  size: number;
};

export type IdentifiedModelFile = FileLocation & {
  digestAlgorithm: "sha256" | "git-sha1";
  digest: string;
};

// Mirrors can omit object IDs. Those files still belong in the snapshot, but only the Hub can supply them.
export type ModelFile = IdentifiedModelFile | (FileLocation & { digestAlgorithm: null; digest: null });

export function modelFileManifest(repository: string, revision: string, entries: readonly HfTreeEntry[]): ModelFile[] {
  const files: ModelFile[] = [];
  for (const entry of entries) {
    if (entry.type !== "file") continue;
    const file = { repository, revision, path: entry.path, size: entry.lfs?.size ?? entry.size };
    // For LFS the Git object ID identifies the pointer, not the weight file.
    const digest = entry.lfs ? entry.lfs.oid : entry.oid;
    const pattern = entry.lfs ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{40}$/;
    if (typeof digest === "string" && pattern.test(digest)) {
      files.push({ ...file, digestAlgorithm: entry.lfs ? "sha256" : "git-sha1", digest });
    } else {
      files.push({ ...file, digestAlgorithm: null, digest: null });
    }
  }
  return files;
}
