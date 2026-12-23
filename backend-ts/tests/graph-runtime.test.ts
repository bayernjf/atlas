import { describe, expect, it } from 'vitest';
import { evaluateExpression, executeGraph, parseGraphDefinition } from '../src/graph/runtime.js';

const refundGraph = parseGraphDefinition({
  version: 1,
  variables: [{ name: 'approval_limit', value: '500' }],
  nodes: [
    { id: 'trigger-1', type: 'trigger', name: '触发', config: {} },
    { id: 'ai-1', type: 'ai_decision', name: '决策', config: { promptTemplate: '原因：{{trigger-1.context.payload.reason}} 金额：{{trigger-1.context.payload.amount}}' } },
    { id: 'cond-1', type: 'condition', name: '分支', config: { branches: [{ label: 'auto', expression: '{{ai-1.decision.action}} == "approve_refund"', target: 'tool-1' }], defaultTarget: 'human-1' } },
    { id: 'tool-1', type: 'tool_call', name: '退款', config: { tool: 'shop/process_refund', params: '{"order_id":"{{trigger-1.context.payload.order_id}}","action":"{{ai-1.decision.action}}"}' } },
    { id: 'human-1', type: 'human_approval', name: '人工', config: {} },
  ],
  edges: [
    { id: 'e1', source: 'trigger-1', target: 'ai-1' },
    { id: 'e2', source: 'ai-1', target: 'cond-1' },
    { id: 'e3', source: 'cond-1', target: 'human-1' },
  ],
} as never);

describe('graph runtime', () => {
  it('evaluates safe expressions', () => {
    expect(evaluateExpression('{{a}} > 3 && {{b}} == "ok"', { a: 5, b: 'ok' })).toBe(true);
    expect(evaluateExpression('!false', {})).toBe(true);
    expect(() => evaluateExpression('{{missing}} > 1', {})).toThrow();
    expect(evaluateExpression('max(1, 5) == 5', {})).toBe(true);
  });

  it('runs refund approval path with rule decision in demo surface', async () => {
    process.env.ATLAS_DEMO_SURFACE = '1';
    const res = await executeGraph(refundGraph, { event: { payload: { order_id: '12345', reason: '破损', amount: 299 } } });
    expect(res.status).toBe('completed');
    expect((res.outputs['ai-1'] as { decision: { action: string } }).decision.action).toBe('approve_refund');
    expect((res.outputs['tool-1'] as { result: { status: string } }).result.status).toBe('SUCCESS');
    expect(res.outputs['human-1']).toBeUndefined();
  });

  it('suspends at human approval when not preset', async () => {
    process.env.ATLAS_DEMO_SURFACE = '1';
    const graph = parseGraphDefinition({ version: 1, nodes: [{ id: 't', type: 'trigger', config: {} }, { id: 'h', type: 'human_approval', config: {} }], edges: [{ source: 't', target: 'h' }] } as never);
    const res = await executeGraph(graph, {});
    expect(res.status).toBe('suspended');
    expect(res.suspended?.nodeId).toBe('h');
  });
});
