import type { FindSources } from "./vllm-download";

type MeshSources = (model: string) => Promise<FindSources | undefined>;

const none: MeshSources = async () => undefined;
let meshSources: MeshSources = none;

/**
 * Set by the mesh while it runs, since only it knows this node's id and members. Installing reads it through
 * here rather than importing the mesh, so a node outside a mesh installs exactly as before.
 */
export function provideMeshSources(provider: MeshSources | undefined): void {
  meshSources = provider ?? none;
}

/** How to find a model's files on mesh members, or nothing when they cannot be asked about it. */
export function meshSourcesFor(model: string): Promise<FindSources | undefined> {
  return meshSources(model);
}
