export interface GraphDiff {
  nodes: {
    added: string[];
    removed: string[];
    changed: Array<{ id: string; changes: Array<Record<string, unknown>> }>;
  };
  edges: { added: string[]; removed: string[] };
  variables: { added: string[]; removed: string[]; changed: string[] };
}

export interface GraphDiffSummary {
  nodesAdded: number;
  nodesRemoved: number;
  nodesChanged: number;
  edgesAdded: number;
  edgesRemoved: number;
  variablesAdded: number;
  variablesRemoved: number;
  variablesChanged: number;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  const rightKeys = Object.keys(rightObj);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(rightObj, key) && deepEqual(leftObj[key], rightObj[key]));
}

function indexById(items: unknown, key: string): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(items)) return result;
  for (const item of items) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      if (obj[key] !== undefined && obj[key] !== null) result.set(String(obj[key]), obj);
    }
  }
  return result;
}

function changedConfigKeys(base: unknown, candidate: unknown): string[] {
  const left = base && typeof base === 'object' && !Array.isArray(base) ? base as Record<string, unknown> : {};
  const right = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate as Record<string, unknown> : {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => !deepEqual(left[key], right[key])).sort();
}

function comparable(value: unknown): unknown {
  return value === undefined ? null : value;
}

export function diffGraph(baseRaw: unknown, candidateRaw: unknown): GraphDiff {
  const base = baseRaw && typeof baseRaw === 'object' ? baseRaw as Record<string, unknown> : {};
  const candidate = candidateRaw && typeof candidateRaw === 'object' ? candidateRaw as Record<string, unknown> : {};

  const bnodes = indexById(base.nodes, 'id');
  const cnodes = indexById(candidate.nodes, 'id');
  const nodesAdded: string[] = [];
  const nodesRemoved: string[] = [];
  const nodesChanged: Array<{ id: string; changes: Array<Record<string, unknown>> }> = [];
  for (const [nid, cnode] of cnodes) {
    const bnode = bnodes.get(nid);
    if (!bnode) {
      nodesAdded.push(nid);
      continue;
    }
    const changes: Array<Record<string, unknown>> = [];
    if (comparable(bnode.type) !== comparable(cnode.type)) {
      changes.push({ field: 'type', from: comparable(bnode.type), to: comparable(cnode.type) });
    }
    if (comparable(bnode.name) !== comparable(cnode.name)) {
      changes.push({ field: 'name', from: comparable(bnode.name), to: comparable(cnode.name) });
    }
    const configKeys = changedConfigKeys(bnode.config ?? {}, cnode.config ?? {});
    if (configKeys.length > 0) changes.push({ field: 'config', configKeys });
    if (changes.length > 0) nodesChanged.push({ id: nid, changes });
  }
  for (const nid of bnodes.keys()) {
    if (!cnodes.has(nid)) nodesRemoved.push(nid);
  }

  const bedges = indexById(base.edges, 'id');
  const cedges = indexById(candidate.edges, 'id');
  const edgesAdded = [...cedges.keys()].filter((eid) => !bedges.has(eid)).sort();
  const edgesRemoved = [...bedges.keys()].filter((eid) => !cedges.has(eid)).sort();

  const bvars = indexById(base.variables, 'name');
  const cvars = indexById(candidate.variables, 'name');
  const varsAdded: string[] = [];
  const varsRemoved: string[] = [];
  const varsChanged: string[] = [];
  for (const [name, cv] of cvars) {
    const bv = bvars.get(name);
    if (!bv) {
      varsAdded.push(name);
    } else if (!deepEqual(comparable(bv.value), comparable(cv.value)) || !deepEqual(comparable(bv.type), comparable(cv.type))) {
      varsChanged.push(name);
    }
  }
  for (const name of bvars.keys()) {
    if (!cvars.has(name)) varsRemoved.push(name);
  }

  return {
    nodes: { added: nodesAdded, removed: nodesRemoved, changed: nodesChanged },
    edges: { added: edgesAdded, removed: edgesRemoved },
    variables: { added: varsAdded.sort(), removed: varsRemoved.sort(), changed: varsChanged.sort() },
  };
}

export function diffSummary(diff: GraphDiff): GraphDiffSummary {
  return {
    nodesAdded: diff.nodes.added.length,
    nodesRemoved: diff.nodes.removed.length,
    nodesChanged: diff.nodes.changed.length,
    edgesAdded: diff.edges.added.length,
    edgesRemoved: diff.edges.removed.length,
    variablesAdded: diff.variables.added.length,
    variablesRemoved: diff.variables.removed.length,
    variablesChanged: diff.variables.changed.length,
  };
}
