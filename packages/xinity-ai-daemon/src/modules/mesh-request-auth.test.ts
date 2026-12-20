import { describe, expect, test } from "bun:test";
import { generateNodeKeypair, signAsNode } from "common-env";
import { createMeshRequestVerifier, signMeshRequest } from "./mesh-request-auth";

const REQUESTER = "00000000-0000-4000-8000-000000000001";
const SERVER = "00000000-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000003";
const requester = generateNodeKeypair();
const request = { method: "GET", path: "/blobs/org/model/abc/def" };

const signAs = (keys = requester) => async (payload: string) => signAsNode(keys.privateKeyPem, payload);
const members = new Map([[REQUESTER, requester.publicKey]]);
const verifier = () => createMeshRequestVerifier(SERVER, (nodeId) => members.get(nodeId));

describe("mesh request signatures", () => {
  test("accept a request a current member signed for this node, and name that member", async () => {
    const header = await signMeshRequest(signAs(), REQUESTER, SERVER, request);
    expect(verifier()(header, request)).toEqual({ ok: true, nodeId: REQUESTER });
  });

  test("accept each signature only once", async () => {
    const verify = verifier();
    const header = await signMeshRequest(signAs(), REQUESTER, SERVER, request);
    expect(verify(header, request).ok).toBe(true);
    expect(verify(header, request)).toEqual({ ok: false, reason: "replayed" });
  });

  test("refuse a node the tether does not list, or one signing with another key", async () => {
    const stranger = generateNodeKeypair();
    expect(verifier()(await signMeshRequest(signAs(stranger), OTHER, SERVER, request), request)).toEqual({ ok: false, reason: "unknown-node" });
    expect(verifier()(await signMeshRequest(signAs(stranger), REQUESTER, SERVER, request), request)).toEqual({ ok: false, reason: "mismatch" });
  });

  test("refuse a signature meant for another member, path or method", async () => {
    const forOther = await signMeshRequest(signAs(), REQUESTER, OTHER, request);
    expect(verifier()(forOther, request)).toEqual({ ok: false, reason: "mismatch" });

    const header = await signMeshRequest(signAs(), REQUESTER, SERVER, request);
    expect(verifier()(header, { ...request, path: "/blobs/org/model/abc/fed" })).toEqual({ ok: false, reason: "mismatch" });
    expect(verifier()(header, { ...request, method: "DELETE" })).toEqual({ ok: false, reason: "mismatch" });
  });

  test("refuse a missing, malformed or stale header", async () => {
    const header = await signMeshRequest(signAs(), REQUESTER, SERVER, request);
    expect(verifier()(null, request)).toEqual({ ok: false, reason: "missing" });
    expect(verifier()("Xinity ts=1,nonce=a,mac=b", request)).toEqual({ ok: false, reason: "malformed" });
    expect(verifier()(header, request, Date.now() + 120_000)).toEqual({ ok: false, reason: "stale" });
  });

  test("forget a member as soon as the tether stops listing it", async () => {
    const listed = new Map(members);
    const verify = createMeshRequestVerifier(SERVER, (nodeId) => listed.get(nodeId));
    listed.delete(REQUESTER);
    expect(verify(await signMeshRequest(signAs(), REQUESTER, SERVER, request), request)).toEqual({ ok: false, reason: "unknown-node" });
  });
});
