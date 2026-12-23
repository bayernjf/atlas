import { randomUUID } from 'node:crypto';
import { parseGraphDefinition, type RuntimeGraph } from '../graph/runtime.js';
import { ApiError } from '../errors.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function scalarForm(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function triggerNodeId(graph: Rec): string | null {
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  for (const n of nodes) if (isRec(n) && n.type === 'trigger' && typeof n.id === 'string') return n.id;
  return null;
}

function spans(text: string, needle: string): number[] {
  const out: number[] = []; let from = 0;
  while (true) { const at = text.indexOf(needle, from); if (at < 0) break; out.push(at); from = at + needle.length; }
  return out;
}

export function findCandidates(caseData: Rec): { triggerId: string | null; inputsDeclaration: Array<Rec>; substitutions: Array<Rec>; ambiguous: Array<Rec>; skipped: Array<Rec> } {
  const graph = isRec(caseData.graph) ? caseData.graph : {};
  const inputs = isRec(caseData.inputs) ? caseData.inputs : {};
  const triggerId = triggerNodeId(graph);
  const needles: Record<string, string> = {};
  for (const [k, v] of Object.entries(inputs)) { const s = scalarForm(v); if (s) needles[k] = s; }
  const substitutions: Array<Rec> = []; const ambiguous: Array<Rec> = []; const skipped: Array<Rec> = [];
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  nodes.forEach((node, index) => {
    if (!isRec(node) || !isRec(node.config)) return;
    for (const [key, raw] of Object.entries(node.config)) {
      if (typeof raw !== 'string') continue;
      const byStart = new Map<number, string[]>();
      for (const [inputKey, needle] of Object.entries(needles)) {
        for (const at of spans(raw, needle)) {
          const list = byStart.get(at) ?? []; list.push(inputKey); byStart.set(at, list);
        }
      }
      if (byStart.size === 0) continue;
      const path = `nodes[${index}].config.${key}`;
      const allowed = node.type === 'tool_call' && key === 'params';
      let occurrence = 0;
      for (const at of [...byStart.keys()].sort((a, b) => a - b)) {
        occurrence += 1;
        const keys = [...new Set(byStart.get(at)!)].sort();
        const value = needles[keys[0]!]!;
        const base = { id: `${path}#${occurrence}`, path, nodeId: String(node.id ?? ''), occurrence, value,
          excerpt: raw.slice(Math.max(0, at - 20), at + value.length + 20) };
        if (!allowed) { skipped.push({ ...base, candidates: keys, inputKey: keys.length === 1 ? keys[0] : null, reason: '非替换位（白名单＝tool_call.config.params 文本）' }); continue; }
        if (triggerId === null) { skipped.push({ ...base, candidates: keys, inputKey: keys.length === 1 ? keys[0] : null, reason: '图里没有 trigger 节点，无 payload 引用可指向' }); continue; }
        if (keys.length > 1) { ambiguous.push({ ...base, candidates: keys, reason: '同值多键，机器不选' }); continue; }
        const inputKey = keys[0]!;
        substitutions.push({ ...base, from: value, to: `{{${triggerId}.context.payload.${inputKey}}}`, inputKey });
      }
    }
  });
  const inputsDeclaration = Object.entries(inputs).map(([name, v]) => ({ name, type: Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v,
    example: scalarForm(v) ?? JSON.stringify(v) }));
  return { triggerId, inputsDeclaration, substitutions, ambiguous, skipped };
}

function compileCheck(graph: Rec): Rec {
  try {
    const parsed = parseGraphDefinition(graph as never);
    const errors: string[] = [];
    if (!parsed.nodes.some((n) => n.type === 'trigger')) errors.push('图缺少 trigger 节点');
    return { ok: errors.length === 0, errors };
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

export function planPromotion(caseData: Rec): Rec {
  const graph = isRec(caseData.graph) ? caseData.graph : {};
  const candidates = findCandidates(caseData);
  const nodeIds = (Array.isArray(graph.nodes) ? graph.nodes : []).map((n) => isRec(n) ? String(n.id ?? '') : '').filter(Boolean);
  const steps = Array.isArray(caseData.steps) ? caseData.steps : [];
  const walked = new Set(steps.map((s) => isRec(s) ? String(s.node_id ?? '') : ''));
  const probe = applyPromotion(caseData, candidates.substitutions.map((s) => String(s.id)), false).graph as Rec;
  return {
    caseId: caseData.id, suggestedName: `${String(caseData.name ?? '')}（来自用例 ${String(caseData.id ?? '')}）`,
    graph, triggerId: candidates.triggerId, inputsDeclaration: candidates.inputsDeclaration,
    substitutions: candidates.substitutions, ambiguous: candidates.ambiguous, skipped: candidates.skipped,
    prunePreview: { keptNodeIds: nodeIds.filter((id) => walked.has(id)), droppedNodeIds: nodeIds.filter((id) => !walked.has(id)) },
    compile: compileCheck(probe),
  };
}

export function applyPromotion(caseData: Rec, accept: string[], pruneToPath: boolean): { graph: Rec; applied: Array<Rec> } {
  const candidates = findCandidates(caseData);
  const known = new Map(candidates.substitutions.map((s) => [String(s.id), s]));
  const unknown = [...new Set(accept.filter((id) => !known.has(id)))].sort();
  if (unknown.length) {
    throw new ApiError(422, { code: 'RECORDING_PROMOTE_ACCEPT_UNKNOWN', message: `接受的替换不在机器提议的候选表里：${unknown.join('、')}`, params: { unknown } });
  }
  const graph = structuredClone(isRec(caseData.graph) ? caseData.graph : {}) as Rec;
  const nodes = Array.isArray(graph.nodes) ? graph.nodes as unknown[] : [];
  const perPath = new Map<string, Array<{ start: number; end: number; to: string }>>();
  const applied: Array<Rec> = [];
  for (const id of accept) {
    const item = known.get(id)!;
    const match = /^nodes\[(\d+)\]\.config\.(.+)$/.exec(String(item.path));
    if (!match) continue;
    const node = nodes[Number(match[1])];
    const cfg = isRec(node) && isRec(node.config) ? node.config : null;
    const text = cfg && typeof cfg[match[2]!] === 'string' ? cfg[match[2]!] as string : null;
    if (!text) continue;
    const starts = spans(text, String(item.from));
    const start = starts[Number(item.occurrence) - 1];
    if (start === undefined) continue;
    const list = perPath.get(String(item.path)) ?? [];
    list.push({ start, end: start + String(item.from).length, to: String(item.to) });
    perPath.set(String(item.path), list);
    applied.push(item);
  }
  for (const [path, list] of perPath) {
    const match = /^nodes\[(\d+)\]\.config\.(.+)$/.exec(path)!;
    const cfg = (nodes[Number(match[1])] as Rec).config as Rec; const key = match[2]!;
    let text = String(cfg[key]);
    for (const span of [...list].sort((a, b) => b.start - a.start)) text = text.slice(0, span.start) + span.to + text.slice(span.end);
    cfg[key] = text;
  }
  if (pruneToPath) {
    const steps = Array.isArray(caseData.steps) ? caseData.steps : [];
    const walked = new Set(steps.map((s) => isRec(s) ? String(s.node_id ?? '') : ''));
    const kept = nodes.filter((n) => isRec(n) && walked.has(String(n.id ?? '')));
    const keptIds = new Set(kept.map((n) => String((n as Rec).id ?? '')));
    const edges = Array.isArray(graph.edges) ? graph.edges : [];
    graph.nodes = kept;
    graph.edges = edges.filter((e) => isRec(e) && keptIds.has(String(e.source)) && keptIds.has(String(e.target)));
  }
  applied.sort((a, b) => `${a.path}#${a.occurrence}`.localeCompare(`${b.path}#${b.occurrence}`));
  return { graph, applied };
}

export function promoteCompile(graph: Rec): Rec { return compileCheck(graph); }

export function buildReplayPresets(graph: RuntimeGraph, steps: Array<Rec>): { approvals: Record<string, string>; waitEvents: Record<string, unknown> } {
  const approvals: Record<string, string> = {}; const waitEvents: Record<string, unknown> = {};
  const stepByNode = new Map(steps.map((s) => [String(s.node_id ?? ''), s]));
  for (const node of graph.nodes) {
    if (node.type === 'human_approval') {
      const out = stepByNode.get(node.id)?.output;
      const dec = isRec(out) && (out.decision === 'rejected' || out.decision === 'approved') ? String(out.decision) : 'approved';
      approvals[node.id] = dec;
    } else if (node.type === 'wait') {
      const out = stepByNode.get(node.id)?.output;
      waitEvents[node.id] = isRec(out) && out.payload !== undefined ? out.payload : {};
    }
  }
  return { approvals, waitEvents };
}
void randomUUID;
