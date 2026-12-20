import { describe, test, expect, mock, spyOn, afterEach } from "bun:test";
import { mockConfigModule } from "../../mock-config";

mock.module("../../config", () => mockConfigModule({ VLLM_HF_TOKEN: "hf_node_token", HF_ENDPOINT: "https://hub.example" }));
mock.module("../../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { isPublicUngatedRepository } = await import("./repository-access");

type Answer = () => Response | Promise<Response>;

let spy: ReturnType<typeof spyOn> | undefined;
afterEach(() => spy?.mockRestore());

function hub(answer: Answer) {
  const calls: { url: string; init?: RequestInit }[] = [];
  spy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return answer();
  }) as typeof fetch);
  return calls;
}

let counter = 0;
// Every test asks about its own repository, so answers remembered by earlier tests do not leak in.
const repo = () => `acme/model-${++counter}`;

describe("isPublicUngatedRepository", () => {
  test("shares a public, ungated repository, asking the configured hub without the node's token", async () => {
    const model = repo();
    const calls = hub(() => Response.json({ private: false, gated: false }));

    expect(await isPublicUngatedRepository(model)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://hub.example/api/models/${model}`);
    expect(JSON.stringify(calls[0]!.init?.headers ?? {})).not.toContain("hf_node_token");
  });

  test("refuses private and gated repositories, and a mirror that leaves the fields out", async () => {
    for (const info of [{ private: true, gated: false }, { private: false, gated: "manual" }, { private: false, gated: "auto" }, {}]) {
      hub(() => Response.json(info));
      expect(await isPublicUngatedRepository(repo())).toBe(false);
      spy?.mockRestore();
    }
  });

  test("refuses a repository the hub hides from anonymous callers, and remembers that", async () => {
    const model = repo();
    const calls = hub(() => new Response("Unauthorized", { status: 401 }));

    expect(await isPublicUngatedRepository(model)).toBe(false);
    expect(await isPublicUngatedRepository(model)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("refuses while the hub cannot be reached, and asks again next time", async () => {
    const model = repo();
    let reachable = false;
    const calls = hub(() => {
      if (!reachable) throw new Error("connection refused");
      return Response.json({ private: false, gated: false });
    });

    expect(await isPublicUngatedRepository(model)).toBe(false);
    reachable = true;
    expect(await isPublicUngatedRepository(model)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("remembers an answer for ten minutes, so a repository made private stops being shared after that", async () => {
    const model = repo();
    let info = { private: false, gated: false };
    const calls = hub(() => Response.json(info));
    const now = Date.now();

    expect(await isPublicUngatedRepository(model, now)).toBe(true);
    info = { private: true, gated: false };
    expect(await isPublicUngatedRepository(model, now + 60_000)).toBe(true);
    expect(await isPublicUngatedRepository(model, now + 11 * 60_000)).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test("asks the hub once for requests that arrive together", async () => {
    const model = repo();
    const calls = hub(async () => {
      await Bun.sleep(20);
      return Response.json({ private: false, gated: false });
    });

    expect(await Promise.all([isPublicUngatedRepository(model), isPublicUngatedRepository(model)])).toEqual([true, true]);
    expect(calls).toHaveLength(1);
  });
});
