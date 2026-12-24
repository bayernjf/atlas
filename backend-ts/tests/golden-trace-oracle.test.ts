import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { executeGraph, parseGraphDefinition, type ExecutionEvent } from '../src/graph/runtime.js';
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
  return {
    status: result.status,
    starts: events.filter((e) => e.type === 'node_start').map((e) => e.node_id),
    ends: events.filter((e) => e.type === 'node_end').map((e) => e.node_id),
    outputs: out,
  };
}

describe('Atlas Python golden trace oracle', () => {
  it('matches Python runtime traces for refund and condition scenarios', async () => {
    process.env.ATLAS_DEMO_SURFACE = '1';
    const expected = runPythonGoldenTraces();
    const cases: Array<[string, typeof refundGraph, Record<string, unknown>]> = [
      ['refund_auto', refundGraph, { order_id: '12345', reason: '商品破损', amount: 299 }],
      ['refund_human', refundGraph, { order_id: '12346', reason: '不想要了', amount: 5000 }],
      ['cond_large', conditionGraph, { order_id: '12346', amount: 1500 }],
      ['cond_small', conditionGraph, { order_id: '12347', amount: 800 }],
      ['cond_missing', conditionGraph, { order_id: '12348' }],
    ];
    for (const [name, graph, payload] of cases) {
      resetDemoShop();
      const events: ExecutionEvent[] = [];
      const result = await executeGraph(graph, { event: { payload }, emit: (event) => events.push(event) });
      expect(normalize(result, events), name).toEqual(expected[name]);
    }
    resetDemoShop();
  }, 30_000);
});
