import { createHmac } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateExpression, executeGraph, parseGraphDefinition } from '../src/graph/runtime.js';
import { InMemoryRuntimeMemoryStore } from '../src/graph/state-memory.js';
import { resetDemoShop } from '../src/shop/service.js';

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
    expect(res.outputs['tool-1']).toMatchObject({ action_status: 'SUCCESS', result: { order_id: '12345', status: 'refunded' } });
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
    const loopOut = res.outputs['loop-1'] as { results: Array<{ params_rendered: string }>; index: number; iterations: number; exitReason: string };
    expect(loopOut.index).toBe(2);
    expect(loopOut.iterations).toBe(2);
    expect(loopOut.exitReason).toBe('completed');
    expect(loopOut.results.map((r) => r.params_rendered)).toEqual(['a', 'b']);
    expect((res.outputs['done-1'] as { params_rendered: string }).params_rendered).toBe('{"count":2}');
  });


  it('persists state_machine memory store across runs and fails closed without a store', async () => {
    const graph = parseGraphDefinition({
      version: 1, variables: [],
      nodes: [
        { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
        { id: 'sm', type: 'state_machine', name: 'sm', config: {
          objectRef: 'order-1', event: 'advance', states: ['pending', 'active', 'closed'],
          initial: 'pending', store: 'memory',
          transitions: [
            { event: 'advance', from: 'pending', to: 'active' },
            { event: 'advance', from: 'active', to: 'closed' },
          ] } },
      ],
      edges: [{ id: 'e1', source: 'trigger-1', target: 'sm' }],
    } as never);
    const store = new InMemoryRuntimeMemoryStore();
    const first = await executeGraph(graph, { inputs: {}, memoryStore: store });
    expect(first.outputs.sm).toMatchObject({ from: 'pending', to: 'active', state: 'active' });
    const second = await executeGraph(graph, { inputs: {}, memoryStore: store });
    expect(second.outputs.sm).toMatchObject({ from: 'active', to: 'closed', state: 'closed' });
    const missing = await executeGraph(graph, { inputs: {} });
    expect(missing.status).toBe('failed');
    expect(missing.error).toContain('未装配记忆存储');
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

  it('marks all_success parallel join failed when a branch node fails', async () => {
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'par-1', type: 'parallel', config: { joinStrategy: 'all_success', joinTarget: 'join-1',
        branches: [{ label: 'ok', target: 'tool-a' }, { label: 'bad', target: 'tool-b' }] } },
      { id: 'tool-a', type: 'tool_call', config: { tool: 'noop/a', params: '{}' } },
      { id: 'tool-b', type: 'tool_call', config: {}, retry: { on_error: 'continue' } },
      { id: 'join-1', type: 'tool_call', config: { tool: 'noop/join', params: '{"status":"{{par-1.status}}"}' } },
    ], edges: [
      { id: 'e1', source: 'trigger-1', target: 'par-1' },
      { id: 'e2', source: 'tool-a', target: 'join-1' },
      { id: 'e3', source: 'tool-b', target: 'join-1' },
    ] } as never);
    const res = await executeGraph(graph, {});
    expect(res.status).toBe('completed');
    const parallel = res.outputs['par-1'] as { status: string; branches: Array<{ status: string; error: string }> };
    expect(parallel.status).toBe('failed');
    expect(parallel.branches.map((b) => b.status)).toEqual(['success', 'failed']);
    expect(parallel.branches[1]!.error).toContain('tool_call 节点缺少 tool 配置');
    expect((res.outputs['join-1'] as { params_rendered: string }).params_rendered).toBe('{"status":"failed"}');
  });

  it('short-circuits unfinished branches under any_success and joins immediately', async () => {
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'par-1', type: 'parallel', config: { joinStrategy: 'any_success', joinTarget: 'join-1',
        branches: [{ label: 'fast', target: 'tool-a' }, { label: 'slow', target: 'tool-b' }] } },
      { id: 'tool-a', type: 'tool_call', config: { tool: 'noop/a', params: '{}' } },
      { id: 'tool-b', type: 'tool_call', config: { tool: 'noop/b', params: '{}' } },
      { id: 'join-1', type: 'tool_call', config: { tool: 'noop/join', params: '{"status":"{{par-1.status}}"}' } },
    ], edges: [
      { id: 'e1', source: 'trigger-1', target: 'par-1' },
      { id: 'e2', source: 'tool-a', target: 'join-1' },
      { id: 'e3', source: 'tool-b', target: 'join-1' },
    ] } as never);
    const res = await executeGraph(graph, {});
    expect(res.status).toBe('completed');
    const parallel = res.outputs['par-1'] as { status: string; branches: Array<{ status: string }> };
    expect(parallel.status).toBe('success');
    expect(parallel.branches.map((b) => b.status)).toEqual(['success', 'skipped']);
    expect(res.outputs['tool-b']).toBeUndefined();
    expect(res.trace.filter((line) => line.startsWith('join-1'))).toHaveLength(1);
  });

  it('joins all_completed when branches settle even with failures', async () => {
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'par-1', type: 'parallel', config: { joinStrategy: 'all_completed', joinTarget: 'join-1',
        branches: [{ label: 'a', target: 'tool-a' }, { label: 'b', target: 'tool-b' }] } },
      { id: 'tool-a', type: 'tool_call', config: {} , retry: { on_error: 'continue' } },
      { id: 'tool-b', type: 'tool_call', config: { tool: 'noop/b', params: '{}' } },
      { id: 'join-1', type: 'tool_call', config: { tool: 'noop/join', params: '{"status":"{{par-1.status}}"}' } },
    ], edges: [
      { id: 'e1', source: 'trigger-1', target: 'par-1' },
      { id: 'e2', source: 'tool-a', target: 'join-1' },
      { id: 'e3', source: 'tool-b', target: 'join-1' },
    ] } as never);
    const res = await executeGraph(graph, {});
    const parallel = res.outputs['par-1'] as { status: string; branches: Array<{ status: string }> };
    expect(parallel.status).toBe('success');
    expect(parallel.branches.map((b) => b.status)).toEqual(['failed', 'success']);
  });

  it('executes message/send as an in-process message with validation', async () => {
    const make = (params: string) => parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'msg-1', type: 'tool_call', config: { tool: 'message/send', params } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'msg-1' }] } as never);
    const ok = await executeGraph(make('{"channel":"email","to":["ops@example.com"],"subject":"通知","body":"内容"}'), {});
    const msg = ok.outputs['msg-1'] as { action_status: string; result: Record<string, unknown> };
    expect(msg.action_status).toBe('SUCCESS');
    expect(msg.result).toMatchObject({ channel: 'email', to: ['ops@example.com'], subject: '通知', body: '内容', delivered: 'in_process' });
    expect(typeof msg.result.id).toBe('string');
    expect(typeof msg.result.sent_at).toBe('string');

    const badJson = await executeGraph(make('{broken'), {});
    expect(badJson.outputs['msg-1']).toMatchObject({ action_status: 'FAILED',
      result: { status: 'FAILED', code: 'TOOL_PARAMS_NOT_JSON' } });
    const badEmail = await executeGraph(make('{"channel":"email","to":["ops"],"subject":"s","body":"b"}'), {});
    expect(badEmail.outputs['msg-1']).toMatchObject({ action_status: 'FAILED',
      result: { status: 'FAILED', code: 'MESSAGE_EMAIL_ADDRESS_INVALID' } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('executes http/request through egress guard, JSON body and header redaction', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 201, headers: { 'content-type': 'application/json', 'set-cookie': 'sid=secret', 'x-trace': 't1' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'http-1', type: 'tool_call', config: { tool: 'http/request',
        params: '{"method":"post","url":"http://93.184.216.34/orders","headers":{"Authorization":"Bearer x"},"body":{"id":1}}' } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'http-1' }] } as never);
    const res = await executeGraph(graph, {});
    const out = res.outputs['http-1'] as { action_status: string; result: Record<string, unknown> };
    expect(out.action_status).toBe('SUCCESS');
    expect(out.result).toMatchObject({ status: 201, body: { ok: true } });
    const headers = out.result.headers as Record<string, string>;
    expect(headers['set-cookie']).toBe('***');
    expect(headers['x-trace']).toBe('t1');
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('http://93.184.216.34/orders');
    expect(call[1].method).toBe('POST');
    expect(call[1].redirect).toBe('manual');
    expect(call[1].body).toBe('{"id":1}');
    expect((call[1].headers as Record<string, string>).Authorization).toBe('Bearer x');
  });

  it('fails http/request on SSRF targets before calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'http-1', type: 'tool_call', config: { tool: 'http/request', params: '{"url":"http://127.0.0.1/admin"}' } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'http-1' }] } as never);
    const res = await executeGraph(graph, {});
    expect(res.outputs['http-1']).toMatchObject({ action_status: 'FAILED',
      result: { status: 'FAILED', code: 'EGRESS_DENIED' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('executes database/query and database/execute against demo sqlite with binding and guards', async () => {
    const make = (tool: string, params: string) => parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'db-1', type: 'tool_call', config: { tool, params } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'db-1' }] } as never);
    const query = await executeGraph(make('database/query', '{"sql":"SELECT order_id, amount FROM orders WHERE amount > :min ORDER BY amount DESC","params":{"min":1000},"limit":10}'), {});
    const q = query.outputs['db-1'] as { action_status: string; result: Record<string, unknown> };
    expect(q.action_status).toBe('SUCCESS');
    expect(q.result).toMatchObject({ columns: ['order_id', 'amount'], rows: [{ order_id: '12346', amount: 5000 }], row_count: 1, truncated: false });

    const smallLimit = await executeGraph(make('database/query', '{"sql":"SELECT order_id FROM orders ORDER BY amount DESC","limit":1}'), {});
    expect((smallLimit.outputs['db-1'] as { result: Record<string, unknown> }).result).toMatchObject({ row_count: 1, truncated: true });

    const write = await executeGraph(make('database/execute', '{"sql":"UPDATE orders SET status = :status WHERE order_id = :id","params":{"status":"refunded","id":"12345"}}'), {});
    expect(write.outputs['db-1']).toMatchObject({ action_status: 'SUCCESS', result: { rowcount: 1 } });

    const blocked = await executeGraph(make('database/query', '{"sql":"DELETE FROM orders WHERE order_id = :id","params":{"id":"12345"}}'), {});
    expect(blocked.outputs['db-1']).toMatchObject({ action_status: 'FAILED', result: { status: 'FAILED', code: 'DB_SQL_NOT_READ_ONLY' } });
  });

  it('runs shop refund tools against seeded demo orders with validation', async () => {
    resetDemoShop();
    try {
      const graphFor = (tool: string, params = '') => parseGraphDefinition({ version: 1, nodes: [
        { id: 'trigger-1', type: 'trigger', config: {} },
        { id: 'shop-1', type: 'tool_call', config: { tool, params } },
      ], edges: [{ id: 'e1', source: 'trigger-1', target: 'shop-1' }] } as never);
      const pending = await executeGraph(graphFor('shop/list_pending_refunds'), {});
      const list = pending.outputs['shop-1'] as { action_status: string; result: { orders: Array<{ order_id: string }> } };
      expect(list.action_status).toBe('SUCCESS');
      expect(list.result.orders.map((o) => o.order_id)).toEqual(['12345', '12346', '12347', '12348', '12349']);

      const human = await executeGraph(graphFor('shop/process_refund'), { event: { payload: { order_id: '12346' } }, inputs: { approvals: {} } });
      // 无上游决策时 process_refund 返回 INVALID_ACTION
      expect(human.outputs['shop-1']).toMatchObject({ action_status: 'FAILED', result: { status: 'FAILED', code: 'INVALID_ACTION' } });

      const refunded = await executeGraph(graphFor('shop/execute_refund', '人工审批通过'), { event: { payload: { order_id: '12345' } } });
      expect(refunded.outputs['shop-1']).toMatchObject({ action_status: 'SUCCESS', result: { order_id: '12345', status: 'refunded' } });

      const rejected = await executeGraph(graphFor('shop/reject_refund', '人工拒绝'), { event: { payload: { order_id: '12346' } } });
      expect(rejected.outputs['shop-1']).toMatchObject({ action_status: 'SUCCESS', result: { order_id: '12346', status: 'rejected' } });

      const missing = await executeGraph(graphFor('shop/execute_refund'), { event: { payload: { order_id: 'nope' } } });
      expect(missing.outputs['shop-1']).toMatchObject({ action_status: 'FAILED', result: { status: 'FAILED', code: 'ORDER_NOT_FOUND' } });
    } finally {
      resetDemoShop();
    }
  });

  it('delivers message/send webhook with HMAC signature and blocks SSRF targets', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const make = (params: Record<string, unknown>) => parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: {} },
      { id: 'msg-1', type: 'tool_call', config: { tool: 'message/send', params: JSON.stringify(params) } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'msg-1' }] } as never);
    const res = await executeGraph(make({
      channel: 'webhook', to: ['http://93.184.216.34/hook'], subject: '通知', body: '内容', secret: 's3',
    }), {});
    const out = res.outputs['msg-1'] as { action_status: string; result: Record<string, unknown> };
    expect(out.action_status).toBe('SUCCESS');
    expect(out.result).toMatchObject({ channel: 'webhook', delivered: 'webhook', to: ['http://93.184.216.34/hook'] });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('http://93.184.216.34/hook');
    expect(call[1].method).toBe('POST');
    expect(call[1].redirect).toBe('manual');
    const headers = call[1].headers as Record<string, string>;
    const raw = String(call[1].body);
    const timestamp = headers['X-Atlas-Timestamp']!;
    expect(timestamp).toMatch(/^\d+$/);
    const expected = createHmac('sha256', 's3').update(`${timestamp}
${raw}`).digest('hex');
    expect(headers['X-Atlas-Signature']).toBe(`sha256=${expected}`);
    expect(JSON.parse(raw)).toMatchObject({ channel: 'webhook', subject: '通知', body: '内容' });

    fetchMock.mockClear();
    const blocked = await executeGraph(make({
      channel: 'webhook', to: ['http://169.254.169.254/latest/meta-data'], subject: 's', body: 'b',
    }), {});
    expect(blocked.outputs['msg-1']).toMatchObject({ action_status: 'FAILED', result: { status: 'FAILED', code: 'EGRESS_DENIED' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
