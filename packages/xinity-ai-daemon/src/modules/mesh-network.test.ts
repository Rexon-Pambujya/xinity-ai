import { describe, expect, mock, test } from "bun:test";
import { generateNodeKeypair, signAsNode, verifyNodeSignature, type MeshPeer } from "common-env";
import { mockConfigModule } from "../mock-config";

const configModule = mockConfigModule({ MESH_NETWORK: "10.0.0.0/24" });
mock.module("../config", () => configModule);
mock.module("../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { meshFileTargets, meshRequestHandler, meshSourcesFrom, meshTargetsFrom } = await import("./mesh-network");
const { createMeshRequestVerifier } = await import("./mesh-request-auth");

const NODE = "00000000-0000-4000-8000-000000000002";
const PROBER = "00000000-0000-4000-8000-000000000001";
const keys = generateNodeKeypair();
const handle = meshRequestHandler(NODE, async (payload) => signAsNode(keys.privateKeyPem, payload));
const blobPath = `/blobs/acme/model/${"a".repeat(64)}/${"b".repeat(64)}`;

function setModelSharing(enabled: boolean): void {
  configModule.config.mesh!.modelSharing = enabled;
}

describe("meshRequestHandler", () => {
  test("keeps answering probes on the same port, with model sharing on or off", async () => {
    for (const enabled of [false, true]) {
      setModelSharing(enabled);
      const res = await handle(new Request(`http://10.0.0.2:29401/?from=${PROBER}&nonce=n-${enabled}`));
      const { signature } = (await res.json()) as { signature: string };
      expect(verifyNodeSignature(keys.publicKey, JSON.stringify(["mesh-probe", NODE, PROBER, `n-${enabled}`]), signature)).toBe(true);
    }
  });

  test("shares no model files unless MESH_MODEL_SHARING is set", async () => {
    expect(mockConfigModule({ MESH_NETWORK: "10.0.0.0/24" }).config.mesh?.modelSharing).toBe(false);
    expect(mockConfigModule({ MESH_NETWORK: "10.0.0.0/24", MESH_MODEL_SHARING: "true" }).config.mesh?.modelSharing).toBe(true);

    setModelSharing(false);
    expect((await handle(new Request(`http://10.0.0.2:29401${blobPath}`))).status).toBe(404);
  });

  test("hands model file requests to the mesh share once it is set, which wants a member's signature", async () => {
    setModelSharing(true);
    for (const request of [new Request(`http://10.0.0.2:29401${blobPath}`), new Request(`http://10.0.0.2:29401/have/${"c".repeat(64)}`, { method: "POST", body: "{}" })]) {
      const res = await handle(request);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("Unauthorized: missing");
    }
  });
});

describe("meshTargetsFrom", () => {
  const member = (nodeId: string, address: string): MeshPeer => ({ nodeId, address, probePort: 29401, publicKey: keys.publicKey });
  const REACHED = "00000000-0000-4000-8000-000000000003";
  const UNREACHED = "00000000-0000-4000-8000-000000000004";
  const members = [member(NODE, "10.0.0.2"), member(REACHED, "10.0.0.3"), member(UNREACHED, "10.0.0.4")];

  test("asks the members this node reached, never itself or one it did not reach", () => {
    const targets = meshTargetsFrom(NODE, members, new Set([NODE, REACHED]), async () => "");
    expect(targets.map(({ name, url }) => [name, url])).toEqual([[REACHED, "http://10.0.0.3:29401"]]);
  });

  test("signs as this node for the member it asks, which that member accepts", async () => {
    const [target] = meshTargetsFrom(NODE, members, new Set([REACHED]), async (payload) => signAsNode(keys.privateKeyPem, payload));
    const request = { method: "POST", path: `/have/${"c".repeat(64)}` };
    const verify = createMeshRequestVerifier(REACHED, (nodeId) => (nodeId === NODE ? keys.publicKey : undefined));
    expect(verify(await target!.authorize(request), request)).toEqual({ ok: true, nodeId: NODE });
  });

  test("lists nobody to ask while model sharing is off", () => {
    setModelSharing(false);
    expect(meshFileTargets(NODE)).toEqual([]);
  });
});

describe("meshSourcesFrom", () => {
  const target = { name: "peer", url: "http://10.0.0.3:29401", authorize: async () => "" };

  test("asks no member about a model that is not public and ungated, so its name stays on this node", async () => {
    const checked: string[] = [];
    const isShareable = async (model: string) => {
      checked.push(model);
      return model === "acme/public";
    };
    expect(await meshSourcesFrom("acme/gated", NODE, [target], isShareable)).toBeUndefined();
    expect(typeof (await meshSourcesFrom("acme/public", NODE, [target], isShareable))).toBe("function");
    expect(checked).toEqual(["acme/gated", "acme/public"]);
  });

  test("does not even look up a model when no member is there to ask", async () => {
    const isShareable = mock(async () => true);
    expect(await meshSourcesFrom("acme/public", NODE, [], isShareable)).toBeUndefined();
    expect(isShareable).not.toHaveBeenCalled();
  });
});
