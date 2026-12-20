import { describe, test, expect, mock, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

mock.module("../../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { cachedBlobState, knownBlobState, rememberVerifiedBlob } = await import("./cached-blob-check");

const dir = path.join(os.tmpdir(), `cached-blob-check-test-${Date.now()}`);
const sha256 = (data: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
const gitSha1 = (data: string) => new Bun.CryptoHasher("sha1").update(`blob ${Buffer.byteLength(data)}\0${data}`).digest("hex");

function blob(name: string, data: Uint8Array | string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

// Swapped in under the same name, the way a fresh download is promoted.
function replace(file: string, data: string): void {
  fs.writeFileSync(`${file}.new`, data);
  fs.renameSync(`${file}.new`, file);
}

beforeAll(() => fs.mkdirSync(dir, { recursive: true }));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("cachedBlobState", () => {
  test("verifies a file against a SHA-256 or a git blob id, and refuses any other digest", async () => {
    const file = blob("plain", "0123456789");

    expect(await cachedBlobState(file, sha256("0123456789"))).toEqual({ state: "verified", size: 10 });
    expect(await cachedBlobState(file, gitSha1("0123456789"))).toEqual({ state: "verified", size: 10 });
    expect(await cachedBlobState(file, sha256("9876543210"))).toEqual({ state: "absent" });
    expect(await cachedBlobState(file, "not-a-digest")).toEqual({ state: "absent" });
  });

  test("reports hashing progress for a large file instead of holding the request, then verifies it", async () => {
    const data = new Uint8Array(32 * 1024 * 1024).fill(7);
    const file = blob("large", data);
    const digest = sha256(data);

    const first = await cachedBlobState(file, digest, 0);
    expect(first.state).toBe("verifying");

    // Requests arriving mid-check share it and end with the same answer.
    const answers = await Promise.all([cachedBlobState(file, digest, 30_000), cachedBlobState(file, digest, 30_000)]);
    expect(answers).toEqual([{ state: "verified", size: data.byteLength }, { state: "verified", size: data.byteLength }]);
  });

  test("checks a file again once it was replaced, and forgets one that was evicted", async () => {
    const file = blob("replaced", "0123456789");
    const digest = sha256("0123456789");
    expect((await cachedBlobState(file, digest)).state).toBe("verified");

    // Swapping quickly, many times over, lands same-size files in the same millisecond and in neighbouring
    // file ids, which must still count as changed.
    for (let round = 0; round < 20; round++) {
      replace(file, "9876543210");
      expect(await cachedBlobState(file, digest)).toEqual({ state: "absent" });

      replace(file, "0123456789");
      expect((await cachedBlobState(file, digest)).state).toBe("verified");
    }

    fs.rmSync(file);
    expect(await cachedBlobState(file, digest)).toEqual({ state: "absent" });
  });

  test("trusts a file the downloader just verified, until it changes", async () => {
    const file = blob("downloaded", "0123456789");
    // A digest the content does not match shows the file was not hashed again.
    const digest = sha256("as the downloader verified it");
    await rememberVerifiedBlob(file, digest);
    expect(await cachedBlobState(file, digest)).toEqual({ state: "verified", size: 10 });

    replace(file, "0123456789");
    expect(await cachedBlobState(file, digest)).toEqual({ state: "absent" });
  });

  test("never follows a symlink out of the blob store", async () => {
    const target = blob("outside", "0123456789");
    const link = path.join(dir, "link");
    fs.symlinkSync(target, link);

    expect(await cachedBlobState(link, sha256("0123456789"))).toEqual({ state: "absent" });
  });
});

describe("knownBlobState", () => {
  test("tells unchecked, verified and refused files apart without hashing, and checks the size", async () => {
    const file = blob("known", "0123456789");
    const digest = sha256("0123456789");

    expect(await knownBlobState(file, digest, 10)).toBe("unchecked");
    expect(await knownBlobState(file, digest, 11)).toBe("absent");
    expect(await knownBlobState(path.join(dir, "missing"), digest, 10)).toBe("absent");

    await cachedBlobState(file, digest);
    expect(await knownBlobState(file, digest, 10)).toBe("verified");

    replace(file, "9876543210");
    expect(await knownBlobState(file, digest, 10)).toBe("unchecked");
    await cachedBlobState(file, digest);
    expect(await knownBlobState(file, digest, 10)).toBe("absent");
  });
});
