import type { GraphDefinition, GraphStore } from './store.js';

export const SUBSCRIPT_KEY = '@';

export interface SubgraphUpgrade {
  node_id: string;
  sub_id: string;
  from_version: number | null;
  to_version: number;
  first_pin: boolean;
}

export function splitGraphRef(ref: unknown): [string | null, number | null] {
  if (typeof ref !== 'string' || !ref) return [null, null];
  let subId: string;
  let pinned: number | null = null;
  if (ref.includes(SUBSCRIPT_KEY)) {
    const index = ref.indexOf(SUBSCRIPT_KEY);
    subId = ref.slice(0, index);
    const tail = ref.slice(index + 1);
    pinned = /^\d+$/.test(tail.trim()) ? Number.parseInt(tail.trim(), 10) : null;
  } else {
    subId = ref;
  }
  const trimmed = subId.trim();
  return [trimmed || null, pinned];
}

function releasedPins(snapshot: GraphDefinition): Map<string, number> {
  const pins = new Map<string, number>();
  const nodes = snapshot.nodes;
  if (!Array.isArray(nodes)) return pins;
  for (const item of nodes) {
    if (!item || typeof item !== 'object') continue;
    const node = item as Record<string, unknown>;
    if (node.type !== 'subgraph') continue;
    if (typeof node.id !== 'string') continue;
    const config = node.config && typeof node.config === 'object' && !Array.isArray(node.config)
      ? node.config as Record<string, unknown>
      : {};
    const [, pinned] = splitGraphRef(config.graphId);
    if (pinned !== null) pins.set(node.id, pinned);
  }
  return pins;
}

export async function subgraphUpgradePlan(
  store: GraphStore,
  graphId: string,
  tenant: string,
): Promise<SubgraphUpgrade[] | null> {
  const draft = await store.get(graphId, tenant);
  if (draft === null) return null;

  const parentVersions = await store.listVersions(graphId, tenant);
  const parentFirstRelease = parentVersions.length === 0;
  let released: Map<string, number> = new Map();
  if (parentVersions.length > 0) {
    const snapshot = await store.get(graphId, tenant, parentVersions[parentVersions.length - 1]!);
    if (snapshot !== null) released = releasedPins(snapshot);
  }

  const plan: SubgraphUpgrade[] = [];
  const nodes = Array.isArray(draft.nodes) ? draft.nodes : [];
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const node = item as Record<string, unknown>;
    if (node.type !== 'subgraph') continue;
    if (typeof node.id !== 'string') continue;
    const config = node.config && typeof node.config === 'object' && !Array.isArray(node.config)
      ? node.config as Record<string, unknown>
      : {};
    const [subId, draftPinned] = splitGraphRef(config.graphId);
    if (subId === null) continue;

    const subVersions = await store.listVersions(subId, tenant);
    let toVersion: number;
    let subNeverPublished: boolean;
    if (subVersions.length > 0) {
      toVersion = subVersions[subVersions.length - 1]!;
      subNeverPublished = false;
    } else {
      toVersion = 1;
      subNeverPublished = true;
    }

    let fromVersion: number | null;
    let firstPin: boolean;
    if (draftPinned !== null) {
      fromVersion = draftPinned;
      firstPin = false;
    } else {
      fromVersion = parentFirstRelease ? null : (released.get(node.id) ?? null);
      firstPin = parentFirstRelease || subNeverPublished || fromVersion === null;
    }
    if (firstPin || fromVersion !== toVersion) {
      plan.push({
        node_id: node.id,
        sub_id: subId,
        from_version: fromVersion,
        to_version: toVersion,
        first_pin: Boolean(firstPin),
      });
    }
  }
  return plan;
}
