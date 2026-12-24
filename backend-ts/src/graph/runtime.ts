import { randomBytes, randomUUID } from 'node:crypto';

import { DatabaseAdapterError, databaseExecute, databaseQuery } from '../database/service.js';
import { MessageSendError, sendMessage } from '../message/service.js';
import { ShopError, shopExecuteRefund, shopListPendingRefunds, shopRejectRefund, shopRequestHumanApproval } from '../shop/service.js';
import { HttpApiError, executeHttpRequest } from '../httpapi/service.js';
import { demoSurfaceEnabled } from '../iam/accounts.js';
import { chatCompletion, extractJson, LlmError, resolveLlmConfig } from '../llm/gateway.js';
import type { GraphDefinition } from './store.js';
import type { RuntimeMemoryStore } from './state-memory.js';

export interface RuntimeNode {
  id: string; type: string; name: string; config: Record<string, unknown>;
  retry: { maxRetries: number; onError: string; errorTarget?: string | null };
}
export interface RuntimeEdge { id: string; source: string; target: string }
export interface RuntimeGraph { version: number; variables: Array<{ name: string; value: unknown }>; nodes: RuntimeNode[]; edges: RuntimeEdge[] }

export interface ExecutionEvent { type: string; [key: string]: unknown }
export interface ExecutionResult {
  status: 'completed' | 'failed' | 'suspended' | 'stopped';
  outputs: Record<string, unknown>;
  trace: string[];
  error: string | null;
  suspended?: { nodeId: string; kind: string; resumeToken: string; summary?: string; approver?: string; cardTemplateId?: string; timeoutSeconds?: number | null; notifyRecipients?: string[]; cardContext?: Record<string, unknown>; waitType?: string; eventKey?: string; timeoutSecondsWait?: number | null } | null;
}
export interface DebugBeforeNode { action: 'step' | 'continue' | 'stop'; overrides?: Record<string, unknown> }
export interface DebugHook {
  beforeNode?: (node: RuntimeNode, context: Record<string, unknown>, outputs: Record<string, unknown>) => Promise<DebugBeforeNode>;
  afterException?: (node: RuntimeNode, context: Record<string, unknown>, outputs: Record<string, unknown>, error: string) => Promise<DebugBeforeNode>;
}
export interface ExecuteOptions {
  debug?: DebugHook;
  inputs?: Record<string, unknown>;
  event?: Record<string, unknown>;
  shadow?: boolean;
  emit?: (event: ExecutionEvent) => void;
  resolveGraph?: (graphId: string) => Promise<RuntimeGraph | null>;
  depth?: number;
  subgraphPath?: string[];
  memoryStore?: RuntimeMemoryStore;
}

class EvalError extends Error {}

function isRecord(v: unknown): v is Record<string, unknown> { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }

export function parseGraphDefinition(raw: GraphDefinition): RuntimeGraph {
  const nodesRaw = Array.isArray(raw.nodes) ? raw.nodes : [];
  const edgesRaw = Array.isArray(raw.edges) ? raw.edges : [];
  const varsRaw = Array.isArray(raw.variables) ? raw.variables : [];
  const nodes: RuntimeNode[] = nodesRaw.map((item, index) => {
    if (!isRecord(item)) throw new Error(`nodes[${index}] 必须是对象`);
    const id = String(item.id ?? '');
    const type = String(item.type ?? '');
    if (!id || !type) throw new Error(`nodes[${index}] 缺少 id/type`);
    const retry = isRecord(item.retry) ? item.retry : {};
    return {
      id, type, name: String(item.name ?? id), config: isRecord(item.config) ? item.config : {},
      retry: {
        maxRetries: Number(retry.max_retries ?? retry.maxRetries ?? 0),
        onError: String(retry.on_error ?? retry.onError ?? 'stop'),
        errorTarget: (retry.error_target ?? retry.errorTarget ?? null) as string | null,
      },
    };
  });
  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) throw new Error(`节点 id 重复：${node.id}`);
    ids.add(node.id);
  }
  const edges: RuntimeEdge[] = edgesRaw.map((item, index) => {
    if (!isRecord(item)) throw new Error(`edges[${index}] 必须是对象`);
    const source = String(item.source ?? ''); const target = String(item.target ?? '');
    if (!ids.has(source) || !ids.has(target)) throw new Error(`edges[${index}] 引用了不存在的节点`);
    return { id: String(item.id ?? `e-${index}`), source, target };
  });
  const variables = varsRaw.filter(isRecord).map((v) => ({ name: String(v.name ?? ''), value: v.value ?? null }));
  return { version: Number(raw.version ?? 1), variables, nodes, edges };
}

export function interpolate(template: unknown, context: Record<string, unknown>): unknown {
  if (typeof template !== 'string') return template;
  const single = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(template);
  if (single) return lookupPath(context, single[1]!.trim());
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, path: string) => {
    const value = lookupPath(context, path.trim());
    if (value === null || value === undefined) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}

function lookupPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
    else if (Array.isArray(current) && part === 'length') current = current.length;
    else if (typeof current === 'string' && part === 'length') current = current.length;
    else if (isRecord(current) && part in current) current = current[part];
    else return undefined;
  }
  return current;
}

// ---- Safe condition expression evaluator ---------------------------------
type Token = { kind: 'num' | 'str' | 'path' | 'ident' | 'op'; value: string };
const TOKEN_RE = /\{\{\s*[^{}]+?\s*\}\}|>=|<=|==|!=|&&|\|\||[()!><+\-*/%,]|\d+(?:\.\d+)?|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*/g;

function tokenize(expr: string): Token[] {
  const tokens: Token[] = []; let pos = 0;
  while (pos < expr.length) {
    if (/\s/.test(expr[pos]!)) { pos += 1; continue; }
    const m = /^(?:\{\{\s*[^{}]+?\s*\}\}|>=|<=|==|!=|&&|\|\||[()!><+\-*/%,]|\d+(?:\.\d+)?|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*)/.exec(expr.slice(pos));
    if (!m) throw new EvalError(`语法错误：意外字符 "${expr[pos]}"`);
    const text = m[0];
    if (text.startsWith('{{')) tokens.push({ kind: 'path', value: text.slice(2, -2).trim() });
    else if (/^\d/.test(text)) tokens.push({ kind: 'num', value: text });
    else if (text[0] === '\'' || text[0] === '"') tokens.push({ kind: 'str', value: text.slice(1, -1) });
    else if (['true', 'false', 'null'].includes(text) || /^[A-Za-z_]/.test(text)) tokens.push({ kind: 'ident', value: text });
    else tokens.push({ kind: 'op', value: text });
    pos += text.length; void TOKEN_RE;
  }
  return tokens;
}

export function evaluateExpression(expr: string, context: Record<string, unknown>): unknown {
  const tokens = tokenize(expr); let i = 0;
  const peek = () => tokens[i];
  const take = () => tokens[i++];
  const match = (v: string) => { if (peek()?.value === v) { i += 1; return true; } return false; };
  const truthy = (v: unknown) => v === true;
  const asBool = (v: unknown): boolean => { if (typeof v !== 'boolean') throw new EvalError('顶层表达式必须产出布尔值'); return v; };
  const cmp = (op: string, a: unknown, b: unknown): boolean => {
    if (op === '==') return a === b; if (op === '!=') return a !== b;
    if (a === null || a === undefined || b === null || b === undefined) throw new EvalError('空值（null/缺失变量）只能做 == / != 比较，不能参与大小比较');
    if (typeof a !== typeof b) throw new EvalError('比较两侧类型不一致');
    if (typeof a === 'number' && typeof b === 'number') {
      return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b;
    }
    if (typeof a === 'string' && typeof b === 'string') {
      return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b;
    }
    throw new EvalError('该类型不支持有序比较');
  };
  const callFn = (name: string, args: unknown[]): unknown => {
    const n = (x: unknown): number => { if (typeof x !== 'number') throw new EvalError(`${name} 参数必须是数字`); return x; };
    switch (name) {
      case 'abs': return Math.abs(n(args[0]));
      case 'floor': return Math.floor(n(args[0]));
      case 'ceil': return Math.ceil(n(args[0]));
      case 'round': return Math.round(n(args[0]));
      case 'min': return Math.min(...args.map(n));
      case 'max': return Math.max(...args.map(n));
      case 'len': return typeof args[0] === 'string' || Array.isArray(args[0]) ? args[0].length : 0;
      case 'lower': return String(args[0]).toLowerCase();
      case 'upper': return String(args[0]).toUpperCase();
      case 'random': return Math.random();
      case 'randint': { const lo = n(args[0]); const hi = n(args[1]); return lo + Math.floor(Math.random() * (hi - lo + 1)); }
      case 'uuid': return randomUUID();
      case 'choice': if (!args.length) throw new EvalError('choice 至少需要一个参数'); return args[Math.floor(Math.random() * args.length)];
      default: throw new EvalError(`不支持的函数：${name}`);
    }
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const primary = (): any => {
    const t = take(); if (!t) throw new EvalError('表达式意外结束');
    if (t.kind === 'num') return Number(t.value);
    if (t.kind === 'str') return t.value;
    if (t.kind === 'path') {
      const v = lookupPath(context, t.value);
      return v;
    }
    if (t.kind === 'ident') {
      if (t.value === 'true') return true; if (t.value === 'false') return false; if (t.value === 'null') return null;
      if (peek()?.value === '(') {
        take(); const args: unknown[] = [];
        if (!match(')')) { do { args.push(orExpr()); } while (match(',')); if (!match(')')) throw new EvalError('缺少右括号'); }
        return callFn(t.value, args);
      }
      throw new EvalError(`未知标识符：${t.value}`);
    }
    if (t.value === '(') { const v = orExpr(); if (!match(')')) throw new EvalError('缺少右括号'); return v; }
    throw new EvalError(`意外符号：${t.value}`);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unary = (): any => {
    if (match('!')) { return !asBool(unary()); }
    if (match('-')) { const v = unary(); if (typeof v !== 'number') throw new EvalError('负号需要数字'); return -v; }
    if (match('+')) { const v = unary(); if (typeof v !== 'number') throw new EvalError('正号需要数字'); return v; }
    return primary();
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mul = (): any => {
    let left = unary();
    while (peek()?.value === '*' || peek()?.value === '/' || peek()?.value === '%') {
      const op = take()!.value; const right = unary();
      if (typeof left !== 'number' || typeof right !== 'number') throw new EvalError('算术运算需要数字');
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const add = (): any => {
    let left = mul();
    while (peek()?.value === '+' || peek()?.value === '-') {
      const op = take()!.value; const right = mul();
      if (typeof left !== 'number' || typeof right !== 'number') throw new EvalError('算术运算需要数字');
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const comparison = (): any => {
    const left = add();
    const t = peek();
    if (t && ['>', '>=', '<', '<=', '==', '!='].includes(t.value)) {
      take();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const right: any = add();
      return cmp(t.value, left, right);
    }
    return left;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const notExpr = (): any => match('!') ? !asBool(notExpr()) : comparison();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const andExpr = (): any => {
    let left = notExpr();
    while (match('&&')) { const right = notExpr(); left = asBool(left) && asBool(right); }
    return left;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orExpr = (): any => {
    let left = andExpr();
    while (match('||')) { const right = andExpr(); left = asBool(left) || asBool(right); }
    return left;
  };
  const result = orExpr();
  if (i < tokens.length) throw new EvalError(`表达式尾随符号：${tokens[i]!.value}`);
  void truthy;
  return asBool(result);
}

const QUALITY_REASONS = ['破损', '损坏', '质量', '瑕疵', '残次', '漏发', '错发', '假货', '缺陷'];
function ruleDecision(payload: Record<string, unknown>, limit: number): Record<string, unknown> {
  const reason = String(payload.reason ?? '');
  const amount = Number(payload.amount ?? 0);
  const isQuality = QUALITY_REASONS.some((kw) => reason.includes(kw));
  if (isQuality && amount <= limit) {
    return { action: 'approve_refund', reason: `质量原因（${reason}）且金额 ${amount} ≤ 限额 ${limit}，自动退款`, confidence: 1, source: 'rule' };
  }
  const detail = !isQuality ? `非质量原因（${reason}），转人工审批` : `质量原因但金额 ${amount} 超过限额 ${limit}，转人工审批`;
  return { action: 'request_human_approval', reason: detail, confidence: 1, source: 'rule' };
}

export async function executeGraph(graph: RuntimeGraph, options: ExecuteOptions = {}): Promise<ExecutionResult> {
  const emit = options.emit ?? (() => undefined);
  const outputs: Record<string, unknown> = {};
  const trace: string[] = [];
  const inputs = options.inputs ?? {};
  const globalVars: Record<string, unknown> = {};
  for (const v of graph.variables) globalVars[v.name] = typeof v.value === 'string' && /^-?\d+(\.\d+)?$/.test(v.value) ? Number(v.value) : v.value;
  const eventPayload = isRecord(options.event?.payload) ? options.event!.payload : (isRecord(inputs.event) ? inputs.event.payload as Record<string, unknown> ?? {} : {});
  const context: Record<string, unknown> = { global: globalVars, inputs };
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const incoming = new Set(graph.edges.map((e) => e.target));
  const outgoing = new Map<string, RuntimeEdge[]>();
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.source) ?? []; list.push(edge); outgoing.set(edge.source, list);
  }
  const configTargets = new Set<string>();
  for (const n of graph.nodes) {
    if (n.type === 'loop') {
      for (const key of ['bodyTarget', 'exitTarget']) if (typeof n.config[key] === 'string') configTargets.add(n.config[key] as string);
    } else if (n.type === 'condition') {
      if (typeof n.config.defaultTarget === 'string') configTargets.add(n.config.defaultTarget);
      if (Array.isArray(n.config.branches)) for (const b of n.config.branches) if (isRecord(b) && typeof b.target === 'string') configTargets.add(b.target);
    } else if (n.type === 'parallel') {
      if (typeof n.config.joinTarget === 'string') configTargets.add(n.config.joinTarget);
      if (Array.isArray(n.config.branches)) for (const b of n.config.branches) if (isRecord(b) && typeof b.target === 'string') configTargets.add(b.target);
    }
  }
  interface ParallelState {
    nodeId: string; joinTarget: string; strategy: string;
    branches: Array<{ label: string; target: string }>;
    regions: Map<string, Set<string>>;
    nodeToEntry: Map<string, string>;
    terminals: Map<string, string[]>;
    finalized: boolean;
  }
  const parallelStates = new Map<string, ParallelState>();
  const skipNodes = new Set<string>();
  let queue = graph.nodes.filter((n) => !incoming.has(n.id) && !configTargets.has(n.id)).map((n) => n.id);
  if (queue.length === 0 && graph.nodes.length > 0) queue = [graph.nodes[0]!.id];
  const checkParallelGates = (nodeId: string): string[] => {
    const joins: string[] = [];
    for (const st of parallelStates.values()) {
      if (st.finalized) continue;
      if (!st.nodeToEntry.has(nodeId)) continue;
      const outcomes = new Map<string, { settled: boolean; success: boolean; failure: string }>();
      for (const branch of st.branches) {
        const region = st.regions.get(branch.target) ?? new Set<string>();
        const branchTerminals = st.terminals.get(branch.target) ?? [];
        const settled = branchTerminals.some((t) => outputs[t] !== undefined && !(isRecord(outputs[t]) && outputs[t].skipped));
        let failure = '';
        for (const areaNode of region) {
          const out = outputs[areaNode];
          if (isRecord(out) && out.skipped) continue;
          if (isRecord(out) && out.status === 'FAILED') { failure = String(out.error ?? 'FAILED'); break; }
          if (isRecord(out) && isRecord(out.result) && out.result.status === 'FAILED') { failure = String(out.result.error ?? out.result.message ?? 'FAILED'); break; }
        }
        outcomes.set(branch.target, { settled, success: settled && !failure, failure });
      }
      const allSettled = [...outcomes.values()].every((o) => o.settled);
      let overall: string | null = null;
      if (st.strategy === 'any_success') {
        const anyOk = [...outcomes.values()].some((o) => o.success);
        if (anyOk) overall = 'success'; else if (allSettled) overall = 'failed';
      } else if (allSettled) {
        overall = st.strategy === 'all_success' && [...outcomes.values()].some((o) => o.failure) ? 'failed' : 'success';
      }
      if (overall === null) continue;
      const branchResults: Array<Record<string, unknown>> = []; const resultMap: Record<string, unknown> = {};
      for (const branch of st.branches) {
        const outcome = outcomes.get(branch.target)!;
        const settledTerminals = (st.terminals.get(branch.target) ?? []).filter((t) => outputs[t] !== undefined);
        if (settledTerminals.length) resultMap[branch.target] = outputs[settledTerminals[0]!];
        branchResults.push({ label: branch.label, target: branch.target,
          status: outcome.failure ? 'failed' : outcome.settled ? 'success' : 'skipped', error: outcome.failure });
        if (st.strategy === 'any_success' && !outcome.settled) {
          for (const regionNode of st.regions.get(branch.target) ?? []) skipNodes.add(regionNode);
        }
      }
      const finalOutput = { mode: 'parallel', joinStrategy: st.strategy, status: overall,
        branches: branchResults, result: resultMap, joinTarget: st.joinTarget };
      st.finalized = true;
      outputs[st.nodeId] = finalOutput; context[st.nodeId] = finalOutput;
      emit({ type: 'node_end', node_id: st.nodeId, node_type: 'parallel', output: finalOutput });
      trace.push(`${st.nodeId}(parallel): joined (${st.strategy}) ${overall}`);
      joins.push(st.joinTarget);
    }
    return joins;
  };
  const visitedCount = new Map<string, number>();
  const maxSteps = Math.max(20, graph.nodes.length * 4 + 10);
  let steps = 0;
  while (queue.length > 0) {
    if (steps++ > maxSteps) {
      return { status: 'failed', outputs, trace, error: `执行步数超过上限 ${maxSteps}` };
    }
    const nodeId = queue.shift()!;
    if (skipNodes.has(nodeId)) continue;
    const node = byId.get(nodeId);
    if (!node) continue;
    const count = (visitedCount.get(nodeId) ?? 0) + 1;
    visitedCount.set(nodeId, count);
    if (count > 50) return { status: 'failed', outputs, trace, error: `节点重复执行次数过多：${nodeId}` };
    emit({ type: 'node_start', node_id: node.id, node_type: node.type, node_name: node.name });
    if (options.debug?.beforeNode) {
      const decision = await options.debug.beforeNode(node, context, outputs);
      if (decision.action === 'stop') {
        emit({ type: 'stopped', node_id: node.id, reason: 'user_stop' });
        return { status: 'stopped', outputs, trace, error: null };
      }
      if (decision.overrides && Object.keys(decision.overrides).length) {
        Object.assign(globalVars, decision.overrides);
      }
    }
    const stopFor = (res: ExecutionResult): ExecutionResult => res;
    let output: Record<string, unknown> = {};
    try {
      let nextIds: string[] | null = null;
      if (node.type === 'trigger') {
        const payload = options.event?.payload ?? eventPayload ?? inputs.payload ?? {};
        output = { context: {
          triggerType: String(node.config.triggerType ?? 'manual'),
          cron: String(node.config.cron ?? ''),
          timezone: String(node.config.timezone ?? 'UTC'),
          webhookUrl: String(node.config.webhookUrl ?? ''),
          payload: isRecord(payload) ? payload : {},
        } };
        context.trigger = output;
        context[node.id] = output;
      } else if (node.type === 'ai_decision') {
        const payload = isRecord(eventPayload) && Object.keys(eventPayload).length ? eventPayload : (isRecord(inputs.payload) ? inputs.payload : inputs);
        const limitRaw = Number(globalVars.approval_limit ?? 500);
        const limit = Number.isFinite(limitRaw) ? limitRaw : 500;
        const promptRenderedRaw = interpolate(node.config.promptTemplate ?? '', context);
        const promptRendered = typeof promptRenderedRaw === 'string' ? promptRenderedRaw : JSON.stringify(promptRenderedRaw ?? '');
        let decision: Record<string, unknown>;
        if (resolveLlmConfig()) {
          try {
            const content = await chatCompletion([
              { role: 'system', content: `你是退款决策器。依据原因与金额（审批限额 ${limit}）决定 approve_refund 或 request_human_approval，只输出 JSON：{"action":"...","reason":"...","confidence":0~1}` },
              { role: 'user', content: promptRendered || JSON.stringify(payload) },
            ], { jsonMode: true });
            const parsed = extractJson(content);
            if (!isRecord(parsed) || (parsed.action !== 'approve_refund' && parsed.action !== 'request_human_approval')) {
              throw new LlmError('决策输出缺少合法 action');
            }
            decision = { action: parsed.action, reason: String(parsed.reason ?? ''), confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.5, source: 'llm' };
          } catch (error) {
            if (!demoSurfaceEnabled()) throw error;
            decision = ruleDecision(payload as Record<string, unknown>, limit);
          }
        } else if (demoSurfaceEnabled()) {
          decision = ruleDecision(payload as Record<string, unknown>, limit);
        } else {
          throw new Error('生产环境未配置 LLM 决策器，ai_decision 节点拒绝静默降级到规则兜底');
        }
        output = { decision, prompt_rendered: promptRendered };
        context[node.id] = output;
      } else if (node.type === 'condition') {
        const branches = Array.isArray(node.config.branches) ? node.config.branches as Array<Record<string, unknown>> : [];
        let branch = '__default__'; let target = typeof node.config.defaultTarget === 'string' ? node.config.defaultTarget : '';
        const evaluation: Array<Record<string, unknown>> = [];
        const errors: string[] = []; const errorCodes: string[] = []; const errorParams: Array<Record<string, unknown>> = [];
        for (const item of branches) {
          const label = String(item.label ?? ''); const expression = String(item.expression ?? '');
          let result: unknown;
          try { result = evaluateExpression(expression, context); }
          catch (error) {
            const raw = error instanceof Error ? error.message : String(error);
            let code = 'COND_EVAL_FAILED'; let params: Record<string, unknown> = {};
            if (raw.includes('缺失变量') || raw.includes('空值')) code = 'COND_NULL_COMPARISON';
            else if (raw.includes('除数不能为 0')) { code = 'COND_DIVIDE_BY_ZERO'; params = { op: '/' }; }
            else if (raw.includes('模数不能为 0')) { code = 'COND_DIVIDE_BY_ZERO'; params = { op: '%' }; }
            else if (raw.startsWith('不支持的函数：')) { code = 'COND_UNKNOWN_FUNC'; params = { func: raw.slice('不支持的函数：'.length) }; }
            else if (raw.startsWith('未知标识符：')) { code = 'COND_UNKNOWN_IDENTIFIER'; params = { token: raw.slice('未知标识符：'.length) }; }
            else if (raw.includes('参数个数')) code = 'COND_FUNC_ARITY';
            errors.push(`分支 ${label}：${raw}`); errorCodes.push(code); errorParams.push({ branch: label, ...params });
            evaluation.push({ label, expression, result: null });
            continue;
          }
          if (typeof result !== 'boolean') {
            const actual = result === null || result === undefined ? 'null' : Array.isArray(result) ? 'array' : typeof result === 'number' ? (Number.isInteger(result) ? 'integer' : 'number') : typeof result;
            errors.push(`分支 ${label}：表达式结果必须是布尔值，实际为 ${actual}`);
            errorCodes.push('COND_TYPE_MISMATCH'); errorParams.push({ branch: label, expected: 'boolean', actual });
            evaluation.push({ label, expression, result: null });
            continue;
          }
          evaluation.push({ label, expression, result });
          if (result) { branch = label; target = String(item.target ?? ''); break; }
        }
        output = { branch, target, evaluation, expression_errors: errors, expressionErrorCodes: errorCodes, expressionErrorParams: errorParams };
        context[node.id] = output;
        nextIds = target ? [target] : [];
      } else if (node.type === 'tool_call') {
        const toolName = String(node.config.tool ?? '');
        const params = interpolate(node.config.params ?? '', context);
        if (!toolName) throw new Error('tool_call 节点缺少 tool 配置');
        let result: Record<string, unknown> = { status: options.shadow ? 'SIMULATED' : 'SIMULATED', tool: toolName };
        let actionStatus: string | undefined;
        if (!options.shadow && ['message/send', 'http/request', 'database/query', 'database/execute'].includes(toolName)) {
          const fail = (code: string, message: string): void => {
            result = { status: 'FAILED', code, message };
            actionStatus = 'FAILED';
          };
          if (toolName === 'database/query' || toolName === 'database/execute') {
            try {
              result = toolName === 'database/query' ? await databaseQuery(params) : await databaseExecute(params);
              actionStatus = 'SUCCESS';
            } catch (error) {
              if (error instanceof DatabaseAdapterError) fail(error.code, error.message);
              else fail('DB_SQL_ERROR', error instanceof Error ? error.message : String(error));
            }
          } else if (toolName === 'http/request') {
            try {
              result = await executeHttpRequest(params);
              actionStatus = 'SUCCESS';
            } catch (error) {
              if (error instanceof HttpApiError) fail(error.code, error.message);
              else fail('HTTP_CONNECT_ERROR', error instanceof Error ? error.message : String(error));
            }
          } else {
            try {
              result = await sendMessage(params);
              actionStatus = 'SUCCESS';
            } catch (error) {
              if (error instanceof MessageSendError) fail(error.code, error.message);
              else fail('MESSAGE_SEND_FAILED', error instanceof Error ? error.message : String(error));
            }
          }
        } else if (!options.shadow && toolName.startsWith('shop/')) {
          const cap = toolName.slice('shop/'.length);
          const payload = isRecord(eventPayload) ? eventPayload : {};
          try {
            let shopResult: Record<string, unknown>;
            let fallbackAction = false;
            if (cap === 'process_refund') {
              const decision = findDecision(context);
              const action = decision?.action;
              const orderId = payload.order_id;
              const note = String(decision?.reason ?? '');
              if (action === 'approve_refund' || action === 'execute_refund') shopResult = shopExecuteRefund(orderId, note);
              else if (action === 'request_human_approval') shopResult = shopRequestHumanApproval(orderId, note);
              else {
                result = { status: 'FAILED', code: 'INVALID_ACTION', message: `未知退款动作：${String(action ?? '')}` };
                actionStatus = 'FAILED';
                fallbackAction = true;
                shopResult = {};
              }
            } else if (cap === 'list_pending_refunds') {
              shopResult = { orders: shopListPendingRefunds() };
            } else if (cap === 'execute_refund' || cap === 'request_human_approval' || cap === 'reject_refund') {
              let note = typeof params === 'string' ? params : JSON.stringify(params ?? '');
              let orderId = payload.order_id;
              if (isRecord(params)) {
                orderId = params.order_id ?? orderId;
                note = String(params.note ?? '');
              } else if (typeof params === 'string' && params.trim().startsWith('{')) {
                try {
                  const parsed = JSON.parse(params) as unknown;
                  if (isRecord(parsed)) { orderId = parsed.order_id ?? orderId; note = String(parsed.note ?? ''); }
                } catch { /* plain note */ }
              }
              if (cap === 'execute_refund') shopResult = shopExecuteRefund(orderId, note);
              else if (cap === 'request_human_approval') shopResult = shopRequestHumanApproval(orderId, note);
              else shopResult = shopRejectRefund(orderId, note);
            } else {
              shopResult = {};
            }
            if (!fallbackAction) {
              result = shopResult;
              actionStatus = 'SUCCESS';
            }
          } catch (error) {
            if (error instanceof ShopError) { result = { status: 'FAILED', code: error.code, message: error.message }; actionStatus = 'FAILED'; }
            else throw error;
          }
        } else if (toolName.includes('/')) {
          const [, cap] = toolName.split('/', 2);
          const payload = isRecord(eventPayload) ? eventPayload : {};
          if (cap === 'process_refund') {
            const decision = findDecision(context);
            if (decision) {
              result = { order_id: payload.order_id ?? '', action: decision.action, note: decision.reason ?? '', status: 'SUCCESS' };
            }
          } else if (cap === 'list_pending_refunds') result = { status: 'SUCCESS', items: [] };
        }
        output = { result, params_rendered: typeof params === 'string' ? params : JSON.stringify(params ?? ''),
          ...(actionStatus ? { action_status: actionStatus } : {}) };
        context[node.id] = output;
      } else if (node.type === 'human_approval') {
        const approvals = isRecord(inputs.approvals) ? inputs.approvals : {};
        const decision = approvals[node.id];
        const cfg = node.config;
        const pendingSummary = typeof cfg.summary === 'string' && cfg.summary ? String(interpolate(cfg.summary, context) ?? cfg.summary) : `审批节点 ${node.id}`;
        const pendingApprover = typeof cfg.approver === 'string' ? cfg.approver : '';
        if (decision === 'approved' || decision === 'rejected') {
          const target = String(decision === 'approved' ? (cfg.approvedTarget ?? '') : (cfg.rejectedTarget ?? ''));
          output = { mode: 'human_approval', decision, target, token: randomBytes(16).toString('hex'),
            summary: pendingSummary, approver: pendingApprover, resolvedBy: 'input', comment: '' };
          context[node.id] = output;
          nextIds = target ? [target] : [];
        } else {
          const resumeToken = `ir-${randomUUID()}`;
          output = { decision: null, status: 'awaiting_approval' };
          context[node.id] = output; outputs[node.id] = output;
          emit({ type: 'node_end', node_id: node.id, node_type: node.type, output });
          trace.push(`${node.id}(${node.type}): suspended`);
          const timeoutRaw = cfg.timeoutSeconds === undefined || cfg.timeoutSeconds === null ? null : Number(cfg.timeoutSeconds);
          const notifyRecipients: string[] = [];
          if (Array.isArray(cfg.notifyEmails)) {
            for (const rawEmail of cfg.notifyEmails) {
              const rendered = String(interpolate(String(rawEmail), context) ?? '').trim();
              if (!rendered || !rendered.includes('@') || notifyRecipients.includes(rendered)) continue;
              notifyRecipients.push(rendered);
            }
          }
          return stopFor({ status: 'suspended', outputs, trace, error: null,
            suspended: {
              nodeId: node.id, kind: `approval-${node.id}`, resumeToken,
              summary: pendingSummary,
              approver: pendingApprover,
              cardTemplateId: typeof cfg.cardTemplateId === 'string' ? cfg.cardTemplateId : '',
              timeoutSeconds: timeoutRaw !== null && Number.isFinite(timeoutRaw) ? timeoutRaw : null,
              notifyRecipients,
              cardContext: { ...context },
            } });
        }
      } else if (node.type === 'wait') {
        const waitType = String(node.config.waitType ?? 'duration');
        const waitEvents = isRecord(inputs.waitEvents) ? inputs.waitEvents : {};
        const waitKeys = Array.isArray(node.config.eventKeys) ? node.config.eventKeys.map(String) : [];
        let payload: unknown = waitEvents[node.id] ?? (waitKeys.length ? waitKeys.map((k) => waitEvents[k]).find((v) => v !== undefined) : undefined);
        if (payload === undefined) payload = {};
        if (waitType === 'event' && !(node.id in waitEvents) && !waitKeys.some((k) => k in waitEvents) && !options.shadow) {
          const resumeToken = `ir-${randomUUID()}`;
          output = { status: 'awaiting_event', payload: null };
          context[node.id] = output; outputs[node.id] = output;
          trace.push(`${node.id}(${node.type}): suspended`);
          const timeoutWaitRaw = node.config.timeoutSeconds === undefined || node.config.timeoutSeconds === null ? null : Number(node.config.timeoutSeconds);
          const configuredKeys = Array.isArray(node.config.eventKeys) ? node.config.eventKeys.map(String) : (typeof node.config.eventKey === 'string' ? [node.config.eventKey] : []);
          return stopFor({ status: 'suspended', outputs, trace, error: null,
            suspended: { nodeId: node.id, kind: `wait-${node.id}`, resumeToken, waitType: 'event',
              eventKey: configuredKeys[0] ?? '', timeoutSecondsWait: timeoutWaitRaw !== null && Number.isFinite(timeoutWaitRaw) ? timeoutWaitRaw : null } });
        }
        output = waitType === 'event'
          ? { mode: 'wait', waitType: 'event', eventKey: '', signaled: true,
            payload: isRecord(payload) ? payload : {}, waitedSeconds: 0, resolvedBy: 'input', token: '' }
          : { status: 'completed', payload };
        context[node.id] = output;
      } else if (node.type === 'subgraph') {
        if ((options.depth ?? 0) >= 3) throw new Error('子图嵌套深度超过上限 3');
        const ref = String(node.config.graphId ?? '');
        if (!ref.trim()) throw new Error('subgraph 节点缺少 config.graphId');
        const mapping = isRecord(node.config.inputs) ? node.config.inputs : {};
        const childInputs: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(mapping)) {
          childInputs[key] = interpolate(value, context);
        }
        const childPath = [...(options.subgraphPath ?? []), node.id];
        const childEmit = (childEvent: ExecutionEvent): void => {
          if (childEvent.type === 'run_end') return;
          emit({ ...childEvent, subgraphPath: childPath });
        };
        let subResult: ExecutionResult | null = null;
        let subError = '';
        try {
          if (!options.resolveGraph) throw new Error('子图解析器未注入');
          const subGraphRaw = await options.resolveGraph(ref);
          if (!subGraphRaw) throw new Error(`子图不存在：${ref}`);
          subResult = await executeGraph(subGraphRaw, {
            ...options,
            inputs: childInputs,
            event: { payload: childInputs },
            depth: (options.depth ?? 0) + 1,
            subgraphPath: childPath,
            emit: childEmit,
          });
        } catch (error) {
          subError = error instanceof Error ? error.message : String(error);
        }
        if (subResult && subResult.status === 'suspended') {
          output = { mode: 'subgraph', graphId: ref, status: 'suspended', outputs: subResult.outputs ?? {}, trace: subResult.trace ?? [] };
          outputs[node.id] = output;
          context[node.id] = output;
          trace.push(`${node.id}(${node.type}): suspended`);
          return stopFor({ status: 'suspended', outputs, trace, error: null, suspended: subResult.suspended ?? null });
        }
        if (!subResult || subResult.status === 'failed') {
          const err = subError || subResult?.error || '子图执行失败';
          output = { mode: 'subgraph', graphId: ref, status: 'failed', error: err, outputs: {}, trace: [] };
        } else {
          output = { mode: 'subgraph', graphId: ref, status: 'success', outputs: subResult.outputs, trace: subResult.trace };
        }
        context[node.id] = output;
      } else if (node.type === 'intent_recognition' || node.type === 'info_extraction' || node.type === 'content_generation') {
        if (!resolveLlmConfig()) throw new Error(`${node.type} 节点需要已配置的模型网关（LITELLM_MODEL/OPENAI_API_KEY）`);
        const template = node.config.prompt ?? node.config.promptTemplate ?? node.config.instruction ?? '';
        const rendered = interpolate(template, context);
        const promptText = typeof rendered === 'string' ? rendered : JSON.stringify(rendered ?? '');
        const systemPrompts: Record<string, string> = {
          intent_recognition: '识别用户意图并只输出 JSON 对象，例如 {"intent":"...","confidence":0~1,"slots":{}}',
          info_extraction: '从输入中抽取结构化信息并只输出 JSON 对象',
          content_generation: '根据指令生成内容并只输出 JSON 对象，包含所需字段',
        };
        const content = await chatCompletion([
          { role: 'system', content: systemPrompts[node.type]! },
          { role: 'user', content: promptText || JSON.stringify(inputs) },
        ], { jsonMode: true });
        const parsed = extractJson(content);
        output = isRecord(parsed) ? parsed : { result: parsed };
        context[node.id] = output;
      } else if (node.type === 'parallel') {
        const rawBranches = Array.isArray(node.config.branches) ? node.config.branches as Array<Record<string, unknown>> : [];
        const branches = rawBranches.filter(isRecord).map((b) => ({ label: String(b.label ?? ''), target: String(b.target ?? '') }));
        const joinTarget = String(node.config.joinTarget ?? '');
        const strategy = String(node.config.joinStrategy ?? 'all_success');
        if (!joinTarget || branches.length < 2) throw new Error('parallel 节点缺少 joinTarget 或 branches');
        const bfs = (start: string): Set<string> => {
          const seen = new Set<string>(); const stack = [start];
          while (stack.length) {
            const current = stack.pop()!;
            if (seen.has(current) || current === node.id || current === joinTarget) continue;
            seen.add(current);
            for (const edge of outgoing.get(current) ?? []) stack.push(edge.target);
          }
          return seen;
        };
        const regions = new Map<string, Set<string>>(); const nodeToEntry = new Map<string, string>(); const terminals = new Map<string, string[]>();
        for (const branch of branches) {
          const region = bfs(branch.target); regions.set(branch.target, region);
          for (const id of region) nodeToEntry.set(id, branch.target);
          terminals.set(branch.target, [...region].filter((id) => (outgoing.get(id) ?? []).some((e) => e.target === joinTarget)));
        }
        parallelStates.set(node.id, { nodeId: node.id, joinTarget, strategy, branches, regions, nodeToEntry, terminals, finalized: false });
        output = { mode: 'parallel', joinStrategy: strategy, status: 'running',
          branches: branches.map((b) => ({ label: b.label, target: b.target, status: 'running', error: '' })),
          result: {}, joinTarget };
        context[node.id] = output;
        nextIds = branches.map((b) => b.target);
      } else if (node.type === 'loop') {
        const previous = isRecord(outputs[node.id]) ? outputs[node.id] as Record<string, unknown> : {};
        if (node.config.mode === 'foreach') {
          const collectTarget = typeof node.config.collectTarget === 'string' ? node.config.collectTarget : '';
          const bodyTarget = String(node.config.bodyTarget ?? '');
          const exitTarget = String(node.config.exitTarget ?? '');
          if ('items' in previous) {
            const items = Array.isArray(previous.items) ? previous.items as unknown[] : [];
            const index = Number(previous.index ?? 0);
            const results = Array.isArray(previous.results) ? [...previous.results as unknown[]] : [];
            const errors: string[] = []; const errorCodes: string[] = []; const errorParams: Array<Record<string, unknown>> = [];
            if (collectTarget) {
              if (outputs[collectTarget] !== undefined) results.push(outputs[collectTarget]);
              else { errors.push(`聚合节点 ${collectTarget} 无产出，跳过本轮收集`); errorCodes.push('FOREACH_COLLECT_MISSING'); errorParams.push({}); }
            }
            const nextIndex = index + 1;
            const done = nextIndex >= items.length;
            output = { mode: 'foreach', items, index: nextIndex, iterations: nextIndex, item: done ? (items[index] ?? null) : (items[nextIndex] ?? null), results,
              target: done ? exitTarget : bodyTarget, exitReason: done ? 'completed' : null,
              expression_errors: errors, expressionErrorCodes: errorCodes, expressionErrorParams: errorParams };
          } else {
            let itemsRaw: unknown = node.config.itemsExpression ?? node.config.items;
            if (typeof itemsRaw === 'string') {
              const interpolated = interpolate(itemsRaw, context);
              itemsRaw = typeof interpolated === 'string' && interpolated.startsWith('{{') ? lookupPath(context, interpolated.slice(2, -2).trim()) : interpolated;
            }
            if (!Array.isArray(itemsRaw)) {
              output = { mode: 'foreach', items: [], index: 0, iterations: 0, item: null, results: [],
                target: exitTarget, exitReason: 'expression_error',
                expression_errors: ['遍历对象必须是数组'], expressionErrorCodes: ['COND_TYPE_MISMATCH'], expressionErrorParams: [{ expected: 'array', actual: typeof itemsRaw }] };
            } else if (itemsRaw.length > 100) {
              output = { mode: 'foreach', items: [], index: 0, iterations: 0, item: null, results: [],
                target: exitTarget, exitReason: 'items_too_large',
                expression_errors: [`遍历数组长度 ${itemsRaw.length} 超过上限 100`], expressionErrorCodes: ['LOOP_ITEMS_TOO_LARGE'], expressionErrorParams: [{}] };
            } else if (itemsRaw.length === 0) {
              output = { mode: 'foreach', items: [], index: 0, iterations: 0, item: null, results: [],
                target: exitTarget, exitReason: 'empty',
                expression_errors: [], expressionErrorCodes: [], expressionErrorParams: [] };
            } else {
              output = { mode: 'foreach', items: itemsRaw, index: 0, iterations: 0, item: itemsRaw[0], results: [],
                target: bodyTarget, exitReason: null,
                expression_errors: [], expressionErrorCodes: [], expressionErrorParams: [] };
            }
          }
          context[node.id] = output;
          nextIds = output.target ? [String(output.target)] : [];
        } else {
          const maxIterations = Number(node.config.maxIterations ?? 10);
          let iterations = Number(previous.iterations ?? 0);
          let target: string; let exitReason: string | null = null; const errors: string[] = [];
          if (iterations >= maxIterations) {
            target = String(node.config.exitTarget ?? ''); exitReason = 'max_iterations'; errors.push(`已达最大次数 ${maxIterations}，强制退出循环`);
          } else {
            const loopContext = { ...context, [node.id]: { index: iterations, iterations } };
            try {
              const evaluated = evaluateExpression(String(node.config.continueExpression ?? 'false'), loopContext);
              if (evaluated === true) { iterations += 1; target = String(node.config.bodyTarget ?? ''); }
              else { target = String(node.config.exitTarget ?? ''); exitReason = 'condition_false'; }
            } catch (error) { target = String(node.config.exitTarget ?? ''); exitReason = 'expression_error'; errors.push(error instanceof Error ? error.message : String(error)); }
          }
          output = { mode: 'while', iterations, index: iterations, target, exitReason,
            expression_errors: errors,
            expressionErrorCodes: errors.length ? [exitReason === 'max_iterations' ? 'LOOP_MAX_ITERATIONS' : 'COND_EVAL_FAILED'] : [],
            expressionErrorParams: errors.length ? [{}] : [] };
          context[node.id] = output;
          nextIds = target ? [target] : [];
        }
      } else if (node.type === 'state_machine') {
        const storeKind = String(node.config.store ?? 'memory');
        const objectRef = String(interpolate(node.config.objectRef ?? '', context) ?? '').trim();
        if (!objectRef) throw new Error(`state_machine 节点 ${node.id} 缺少 objectRef`);
        const eventName = String(interpolate(node.config.event ?? '', context) ?? '').trim();
        const initial = String(node.config.initial ?? '');
        const stateKey = String(node.config.stateKey ?? `${objectRef}.status`);
        const states = Array.isArray(node.config.states) ? node.config.states.map(String) : [];
        const transitions = Array.isArray(node.config.transitions) ? node.config.transitions as Array<Record<string, unknown>> : [];
        let current: string;
        if (storeKind === 'run_globals') current = String(globalVars[stateKey] ?? initial);
        else if (storeKind === 'memory') {
          if (!options.memoryStore) {
            throw new Error(`state_machine 节点 ${node.id} 配置了 store=memory 但当前运行未装配记忆存储`);
          }
          current = (await options.memoryStore.readState(objectRef)) ?? initial;
        } else throw new Error(`state_machine store=${storeKind} 未实现（支持 run_globals/memory）`);
        const matched = transitions.find((t) => String(t.event ?? '') === eventName && (String(t.from ?? '') === current || String(t.from ?? '') === '*'));
        const toState = matched ? String(matched.to ?? '') : '';
        if (!matched || !toState) throw new Error(`状态迁移被拒绝：${objectRef} 当前状态 ${current} 无匹配事件 ${eventName}`);
        let actionOutput: Record<string, unknown> | null = null;
        const action = matched.action ? String(matched.action) : '';
        if (action) actionOutput = { status: options.shadow ? 'skipped' : 'SIMULATED', tool: action, reason: options.shadow ? 'shadow' : undefined };
        if (storeKind === 'run_globals') globalVars[stateKey] = toState;
        else await options.memoryStore!.writeState(objectRef, toState);
        output = { mode: 'state_machine', objectRef, from: current, to: toState, event: eventName, state: toState, states, action: actionOutput };
        context[node.id] = output;
        emit({ type: 'state_changed', node_id: node.id, objectRef, from: current, to: toState, event: eventName });
      } else {
        throw new Error(`未知节点类型：${node.type}`);
      }
      outputs[node.id] = output;
      trace.push(`${node.id}(${node.type}): executed`);
      emit({ type: 'node_end', node_id: node.id, node_type: node.type, node_name: node.name, output });
      const joinTargets = checkParallelGates(node.id);
      queue.unshift(...joinTargets);
      if (nextIds !== null) {
        queue.unshift(...nextIds);
      } else {
        const suppressed = new Set<string>();
        for (const st of parallelStates.values()) {
          if (st.nodeToEntry.has(node.id)) suppressed.add(st.joinTarget);
        }
        const next = (outgoing.get(node.id) ?? []).map((e) => e.target).filter((t) => !suppressed.has(t));
        if (next.length) queue.unshift(...next);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.debug?.afterException) {
        const decision = await options.debug.afterException(node, context, outputs, message);
        if (decision.action === 'stop') {
          emit({ type: 'stopped', node_id: node.id, reason: 'user_stop' });
          return { status: 'stopped', outputs, trace, error: null };
        }
        if (decision.overrides && Object.keys(decision.overrides).length) {
          Object.assign(globalVars, decision.overrides);
        }
      }
      if (node.retry.onError === 'continue') {
        output = { status: 'FAILED', error: message };
        outputs[node.id] = output; context[node.id] = output;
        trace.push(`${node.id}(${node.type}): continued_after_error`);
        emit({ type: 'node_end', node_id: node.id, node_type: node.type, error: message });
        const joinTargets = checkParallelGates(node.id);
        queue.unshift(...joinTargets);
        const suppressed = new Set<string>();
        for (const st of parallelStates.values()) {
          if (st.nodeToEntry.has(node.id)) suppressed.add(st.joinTarget);
        }
        const next = (outgoing.get(node.id) ?? []).map((e) => e.target).filter((t) => !suppressed.has(t));
        if (next.length) queue.unshift(...next);
        continue;
      }
      if (node.retry.onError === 'jump_to' && node.retry.errorTarget) {
        trace.push(`${node.id}(${node.type}): failed -> jump ${node.retry.errorTarget}`);
        queue.unshift(node.retry.errorTarget);
        continue;
      }
      outputs[node.id] = { status: 'FAILED', error: message };
      trace.push(`${node.id}(${node.type}): failed (${message})`);
      emit({ type: 'node_end', node_id: node.id, node_type: node.type, error: message });
      return { status: 'failed', outputs, trace, error: message };
    }
  }
  emit({ type: 'run_end', status: 'completed', outputs });
  return { status: 'completed', outputs, trace, error: null };
}

function findDecision(context: Record<string, unknown>): Record<string, unknown> | null {
  for (const value of Object.values(context)) {
    if (!isRecord(value)) continue;
    const decision = value.decision;
    if (isRecord(decision) && typeof decision.action === 'string') return decision;
  }
  return null;
}
