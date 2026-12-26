import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { executeGraph, parseGraphDefinition, type ExecutionEvent } from '../src/graph/runtime.js';
import { InMemoryRuntimeMemoryStore } from '../src/graph/state-memory.js';
import { resetDemoShop } from '../src/shop/service.js';

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, 'fixtures/python_golden_traces.py');

function runPythonGoldenTraces(): Record<string, unknown> {
  const python = resolve(here, '../../.venv/bin/python');
  if (!existsSync(python)) throw new Error(`missing Atlas venv python: ${python}`);
  const stdout = execFileSync(python, [script], {
    encoding: 'utf8', cwd: resolve(here, '../..'), timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout.trim().split('\n').pop()!) as Record<string, unknown>;
}

const refundGraph = parseGraphDefinition({
  version: 1,
  variables: [{ name: 'approval_limit', value: '500' }],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: '新退款申请', config: { triggerType: 'webhook', webhookUrl: '/hooks/refund' } },
    { id: 'ai_decision-1', type: 'ai_decision', name: '退款决策', config: { promptTemplate: '退款 {{trigger-1.context.payload.reason}} 金额 {{trigger-1.context.payload.amount}}' } },
    { id: 'tool_call-1', type: 'tool_call', name: '执行处理', config: { tool: 'shop/process_refund' } },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'ai_decision-1' },
    { id: 'e2', source: 'ai_decision-1', target: 'tool_call-1' },
  ],
} as never);

const conditionGraph = parseGraphDefinition({
  version: 1,
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: '新退款申请', config: { triggerType: 'webhook', webhookUrl: '/hooks/refund' } },
    { id: 'condition-1', type: 'condition', name: '金额路由', config: {
      branches: [{ label: '大额', expression: '{{trigger-1.context.payload.amount}} > 1000', target: 'tool-human' }],
      defaultTarget: 'tool-auto',
    } },
    { id: 'tool-human', type: 'tool_call', name: '转人工审批', config: { tool: 'shop/request_human_approval' } },
    { id: 'tool-auto', type: 'tool_call', name: '自动退款', config: { tool: 'shop/execute_refund' } },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'condition-1' },
    { id: 'e2', source: 'condition-1', target: 'tool-human' },
    { id: 'e3', source: 'condition-1', target: 'tool-auto' },
  ],
} as never);

function whileGraph(maxIterations = 10, continueExpression = '{{loop-1.index}} < 3') {
  return parseGraphDefinition({
    version: 1, variables: [],
    nodes: [
      { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
      { id: 'loop-1', type: 'loop', name: '重试循环', config: {
        mode: 'while', continueExpression, maxIterations, bodyTarget: 'tool-body', exitTarget: 'tool-exit' } },
      { id: 'tool-body', type: 'tool_call', name: '循环体', config: { tool: 'body-op' } },
      { id: 'tool-exit', type: 'tool_call', name: '退出', config: { tool: 'exit-op' } },
    ],
    edges: [
      { id: 'e1', source: 'trigger-1', target: 'loop-1' },
      { id: 'e2', source: 'loop-1', target: 'tool-body' },
      { id: 'e3', source: 'tool-body', target: 'loop-1' },
      { id: 'e4', source: 'loop-1', target: 'tool-exit' },
    ],
  } as never);
}

const foreachGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
    { id: 'loop-1', type: 'loop', name: '遍历循环', config: {
      mode: 'foreach', itemsExpression: '{{trigger-1.context.payload.items}}',
      bodyTarget: 'tool-body', exitTarget: 'tool-exit', collectTarget: 'tool-body' } },
    { id: 'tool-body', type: 'tool_call', name: '循环体', config: {
      tool: 'body-op', params: 'item={{loop-1.item}}&index={{loop-1.index}}' } },
    { id: 'tool-exit', type: 'tool_call', name: '退出', config: { tool: 'exit-op' } },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'loop-1' },
    { id: 'e2', source: 'loop-1', target: 'tool-body' },
    { id: 'e3', source: 'tool-body', target: 'loop-1' },
    { id: 'e4', source: 'loop-1', target: 'tool-exit' },
  ],
} as never);

const parallelGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
    { id: 'parallel-1', type: 'parallel', name: '并行', config: {
      joinStrategy: 'all_success',
      branches: [{ label: '短支', target: 'tool-a' }, { label: '长支', target: 'tool-b' }],
      joinTarget: 'tool-join' } },
    { id: 'tool-a', type: 'tool_call', name: 'A', config: { tool: 'op-a' } },
    { id: 'tool-b', type: 'tool_call', name: 'B', config: { tool: 'op-b' } },
    { id: 'tool-mid', type: 'tool_call', name: '长支中段', config: { tool: 'op-mid' } },
    { id: 'tool-join', type: 'tool_call', name: '汇聚', config: { tool: 'op-join', params: '状态={{parallel-1.status}}' } },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'parallel-1' },
    { id: 'e2', source: 'parallel-1', target: 'tool-a' },
    { id: 'e3', source: 'parallel-1', target: 'tool-b' },
    { id: 'e4', source: 'tool-a', target: 'tool-join' },
    { id: 'e5', source: 'tool-b', target: 'tool-mid' },
    { id: 'e6', source: 'tool-mid', target: 'tool-join' },
  ],
} as never);

const humanGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'webhook', webhookUrl: '/hooks/refund' } },
    { id: 'human-1', type: 'human_approval', name: '人工审批', config: {
      summary: '订单 {{trigger-1.context.payload.order_id}} 退款审批', approver: '客服主管',
      timeoutSeconds: 300, onTimeout: 'reject',
      approvedTarget: 'tool-approve', rejectedTarget: 'tool-reject' } },
    { id: 'tool-approve', type: 'tool_call', name: '通过侧', config: { tool: 'op-approve' } },
    { id: 'tool-reject', type: 'tool_call', name: '拒绝侧', config: { tool: 'op-reject' } },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'human-1' },
    { id: 'e2', source: 'human-1', target: 'tool-approve' },
    { id: 'e3', source: 'human-1', target: 'tool-reject' },
  ],
} as never);

const waitGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
    { id: 'wait-1', type: 'wait', name: '等待事件', config: {
      waitType: 'event', eventKey: 'evt', timeoutSeconds: 30 } },
    { id: 'tool-after', type: 'tool_call', name: '后继', config: { tool: 'op-after' } },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'wait-1' },
    { id: 'e2', source: 'wait-1', target: 'tool-after' },
  ],
} as never);

const stateGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
    { id: 'sm', type: 'state_machine', name: 'sm', config: {
      objectRef: 'order-1', event: 'start', states: ['pending', 'active', 'closed'],
      initial: 'pending', store: 'memory',
      transitions: [{ event: 'start', from: 'pending', to: 'active' }] } },
  ],
  edges: [{ id: 'e1', source: 'trigger-1', target: 'sm' }],
} as never);

const subgraphChildGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: 'ct', config: { triggerType: 'manual' } },
    { id: 'tool-1', type: 'tool_call', name: 'ctool', config: {
      tool: 'child-op', params: 'v={{trigger-1.context.payload.in}}' } },
  ],
  edges: [{ id: 'ce1', source: 'trigger-1', target: 'tool-1' }],
} as never);

const subgraphParentGraph = parseGraphDefinition({
  version: 1, variables: [],
  nodes: [
    { id: 'p-trigger', type: 'trigger', name: 'pt', config: { triggerType: 'manual' } },
    { id: 'subgraph-1', type: 'subgraph', name: '子流程', config: {
      graphId: 'g-child', inputs: { in: '{{p-trigger.context.payload.x}}' } } },
    { id: 'tool-after', type: 'tool_call', name: '后继', config: {
      tool: 'after-op', params: 'out={{subgraph-1.outputs.tool-1.params_rendered}}' } },
  ],
  edges: [
    { id: 'pe1', source: 'p-trigger', target: 'subgraph-1' },
    { id: 'pe2', source: 'subgraph-1', target: 'tool-after' },
  ],
} as never);

function normalizeOutput(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const normalized = { ...(value as Record<string, unknown>) };
  if (typeof normalized.token === 'string' && normalized.token.length === 32) normalized.token = '<token>';
  if (normalized.params_rendered === '') delete normalized.params_rendered;
  return normalized;
}

function normalize(result: Awaited<ReturnType<typeof executeGraph>>, events: ExecutionEvent[]): Record<string, unknown> {
  const outs = result.outputs;
  const out: Record<string, unknown> = {};
  if (outs['ai_decision-1']) out.ai_action = (outs['ai_decision-1'] as { decision?: { action?: string } }).decision?.action;
  if (outs['condition-1']) {
    const cond = outs['condition-1'] as Record<string, unknown>;
    out.branch = cond.branch;
    out.cond_errors = cond.expression_errors;
    out.cond_error_codes = cond.expressionErrorCodes;
    out.cond_error_params = cond.expressionErrorParams;
  }
  for (const id of ['tool_call-1', 'tool-human', 'tool-auto']) {
    if (outs[id]) {
      const node = outs[id] as Record<string, unknown>;
      out[id] = { action_status: node.action_status, result: node.result };
    }
  }
  for (const [id, value] of Object.entries(outs)) {
    if (id === 'trigger-1') continue;
    out[id] = normalizeOutput(value);
  }
  const nodeEvents = events.filter((e) => e.type === 'node_start' || e.type === 'node_end');
  for (const [nodeId, value] of Object.entries(outs)) {
    if (value && typeof value === 'object' && (value as Record<string, unknown>).mode === 'parallel') {
      const bounds = nodeEvents
        .map((e, i) => (e.node_id === nodeId && e.type === 'node_end' ? i : -1))
        .filter((i) => i >= 0);
      if (bounds.length >= 2) {
        const left = bounds[0]!; const right = bounds[bounds.length - 1]!;
        nodeEvents.splice(left + 1, right - left - 1, ...nodeEvents.slice(left + 1, right).sort((a, b) => {
          const nodeCompare = String(a.node_id).localeCompare(String(b.node_id));
          if (nodeCompare !== 0) return nodeCompare;
          return (a.type === 'node_start' ? 0 : 1) - (b.type === 'node_start' ? 0 : 1);
        }));
      }
    }
  }
  return {
    status: result.status,
    starts: nodeEvents.filter((e) => e.type === 'node_start').map((e) => e.node_id),
    ends: nodeEvents.filter((e) => e.type === 'node_end').map((e) => e.node_id),
    event_paths: nodeEvents.map((e) => ({
      type: e.type, node: e.node_id, subgraphPath: (e.subgraphPath as string[] | undefined) ?? [],
    })),
    outputs: out,
  };
}

describe('Atlas Python golden trace oracle', () => {
  it('matches Python runtime traces across control-flow and output scenarios', async () => {
    process.env.ATLAS_DEMO_SURFACE = '1';
    const expected = runPythonGoldenTraces();
    const cases: Array<[string, ReturnType<typeof parseGraphDefinition>, Record<string, unknown>]> = [
      ['refund_auto', refundGraph, { order_id: '12345', reason: '商品破损', amount: 299 }],
      ['refund_human', refundGraph, { order_id: '12346', reason: '不想要了', amount: 5000 }],
      ['cond_large', conditionGraph, { order_id: '12346', amount: 1500 }],
      ['cond_small', conditionGraph, { order_id: '12347', amount: 800 }],
      ['cond_missing', conditionGraph, { order_id: '12348' }],
      ['while_loop', whileGraph(), {}],
      ['while_max', whileGraph(2, '{{loop-1.index}} < 99'), {}],
      ['foreach', foreachGraph, { items: [10, 20, 30] }],
      ['foreach_empty', foreachGraph, { items: [] }],
      ['foreach_too_large', foreachGraph, { items: Array.from({ length: 101 }, (_, i) => i) }],
      ['parallel', parallelGraph, {}],
      ['human_approved', humanGraph, { order_id: '12345', approvals: { 'human-1': 'approved' } }],
      ['human_rejected', humanGraph, { order_id: '12345', approvals: { 'human-1': 'rejected' } }],
      ['wait_preset', waitGraph, { waitEvents: { 'wait-1': { ok: true } } }],
      ['state_machine', stateGraph, {}],
      ['subgraph_success', subgraphParentGraph, { x: 'abc' }],
    ];
    for (const [name, graph, payload] of cases) {
      resetDemoShop();
      const events: ExecutionEvent[] = [];
      const result = await executeGraph(graph, {
        event: { payload }, inputs: payload, emit: (event) => events.push(event),
        ...(name.startsWith('subgraph') ? {
          resolveGraph: async (ref: string) => (ref === 'g-child' ? subgraphChildGraph : null),
        } : {}),
        ...(name.startsWith('state_machine') ? { memoryStore: new InMemoryRuntimeMemoryStore() } : {}),
      });
      expect(normalize(result, events), name).toEqual(expected[name]);
    }
    resetDemoShop();
  }, 60_000);
});
