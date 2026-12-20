import { describe, expect, mock, test } from "bun:test";
import { generateNodeKeypair, signAsNode, verifyNodeSignature } from "common-env";
import { mockConfigModule } from "../mock-config";

const configModule = mockConfigModule({ MESH_NETWORK: "10.0.0.0/24" });
mock.module("../config", () => configModule);
mock.module("../logger", () => ({
  rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const { meshRequestHandler } = await import("./mesh-network");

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
    const res = await handle(new Request(`http://10.0.0.2:29401${blobPath}`));
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized: missing");
  });
});
