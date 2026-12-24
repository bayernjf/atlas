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

  it('accumulates foreach collectTarget results across iterations', async () => {
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'loop-1', type: 'loop', config: { mode: 'foreach', itemsExpression: '{{trigger-1.context.payload.items}}', bodyTarget: 'tool-1', exitTarget: 'done-1', collectTarget: 'tool-1' } },
      { id: 'tool-1', type: 'tool_call', config: { tool: 'noop/work', params: '{{loop-1.item}}' } },
      { id: 'done-1', type: 'tool_call', config: { tool: 'noop/done', params: '{"count":{{loop-1.results.length}}}' } },
    ], edges: [
      { id: 'e1', source: 'trigger-1', target: 'loop-1' },
      { id: 'e2', source: 'tool-1', target: 'loop-1' },
      { id: 'e3', source: 'loop-1', target: 'done-1' },
    ] } as never);
    const res = await executeGraph(graph, { event: { payload: { items: ['a', 'b'] } } });
    expect(res.status).toBe('completed');
    const loopOut = res.outputs['loop-1'] as { results: Array<{ params_rendered: string }>; index: number; exitReason: string };
    expect(loopOut.index).toBe(2);
    expect(loopOut.exitReason).toBe('items_exhausted');
    expect(loopOut.results.map((r) => r.params_rendered)).toEqual(['a', 'b']);
    expect((res.outputs['done-1'] as { params_rendered: string }).params_rendered).toBe('{"count":2}');
  });

  it('forks parallel branches and joins once with all_success', async () => {
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'par-1', type: 'parallel', config: { joinStrategy: 'all_success', joinTarget: 'join-1',
        branches: [{ label: 'a', target: 'tool-a' }, { label: 'b', target: 'tool-b' }] } },
      { id: 'tool-a', type: 'tool_call', config: { tool: 'noop/a', params: '{"branch":"a"}' } },
      { id: 'tool-b', type: 'tool_call', config: { tool: 'noop/b', params: '{"branch":"b"}' } },
      { id: 'join-1', type: 'tool_call', config: { tool: 'noop/join', params: '{"status":"{{par-1.status}}"}' } },
    ], edges: [
      { id: 'e1', source: 'trigger-1', target: 'par-1' },
      { id: 'e2', source: 'tool-a', target: 'join-1' },
      { id: 'e3', source: 'tool-b', target: 'join-1' },
    ] } as never);
    const res = await executeGraph(graph, {});
    expect(res.status).toBe('completed');
    const parallel = res.outputs['par-1'] as { status: string; branches: Array<{ status: string }>; result: Record<string, unknown> };
    expect(parallel.status).toBe('success');
    expect(parallel.branches.map((b) => b.status)).toEqual(['success', 'success']);
    expect(Object.keys(parallel.result).sort()).toEqual(['tool-a', 'tool-b']);
    expect((res.outputs['join-1'] as { params_rendered: string }).params_rendered).toBe('{"status":"success"}');
    expect(res.trace.filter((line) => line.startsWith('join-1'))).toHaveLength(1);
  });
});
