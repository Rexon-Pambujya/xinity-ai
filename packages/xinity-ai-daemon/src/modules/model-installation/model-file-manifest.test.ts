import { describe, expect, test } from "bun:test";
import { modelFileManifest } from "./model-file-manifest";

const repository = "org/model";
const revision = "a".repeat(40);
const config = { type: "file", path: "text/config.json", size: 42, oid: "b".repeat(40) };
const weights = {
  type: "file", path: "model.safetensors", size: 130, oid: "c".repeat(40),
  lfs: { size: 5_000_000_000, oid: "d".repeat(64) },
};

describe("modelFileManifest", () => {
  test("keeps nested files and uses the size and digest of LFS content instead of its pointer", () => {
    const directory = { type: "directory", path: "text", size: 0 };
    expect(modelFileManifest(repository, revision, [directory, config, weights])).toEqual([
      { repository, revision, path: config.path, size: config.size, digestAlgorithm: "git-sha1", digest: config.oid },
      { repository, revision, path: weights.path, size: weights.lfs.size, digestAlgorithm: "sha256", digest: weights.lfs.oid },
    ]);
  });

  test("identifies unchanged content across revisions even when a file is renamed", () => {
    const next = "e".repeat(40);
    const before = modelFileManifest(repository, revision, [config, weights]);
    const after = modelFileManifest(repository, next, [
      { ...config, oid: "f".repeat(40) },
      { ...weights, path: "renamed.safetensors" },
    ]);
    expect(after[0]!.path).toBe(before[0]!.path);
    expect(after[0]!.digest).not.toBe(before[0]!.digest);
    expect(after[1]).toEqual({ ...before[1]!, revision: next, path: "renamed.safetensors" });
  });

  test("keeps files with missing or invalid digests for direct download without using an LFS pointer as a fallback", () => {
    const files = modelFileManifest(repository, revision, [
      { ...config, oid: undefined },
      { ...config, oid: "abc123" },
      { ...config, oid: "g".repeat(40) },
      { ...config, oid: weights.lfs.oid },
      { ...weights, lfs: { size: weights.lfs.size } },
      { ...weights, lfs: { ...weights.lfs, oid: config.oid } },
      { ...weights, lfs: { ...weights.lfs, oid: "z".repeat(64) } },
    ]);
    expect(files).toHaveLength(7);
    for (const file of files) {
      expect(file.digestAlgorithm).toBeNull();
      expect(file.digest).toBeNull();
    }
  });
});
