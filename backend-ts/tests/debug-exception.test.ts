import { describe, expect, it } from 'vitest';

import { DebugSession, type BreakpointSpec } from '../src/debug/broker.js';
import { executeGraph, parseGraphDefinition } from '../src/graph/runtime.js';

describe('debug onException breakpoints', () => {
  it('pauses only when the marked node throws and resumes fail afterwards', async () => {
    const events: Array<Record<string, unknown>> = [];
    const spec: BreakpointSpec = { nodeId: 'bad-1', expression: null, hitCount: null, logMessage: null, onException: true };
    const session = new DebugSession('t1', 'g1', new Map([['bad-1', spec]]), (evt) => events.push(evt));
    session.stepMode = false;
    const graph = parseGraphDefinition({ version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', config: { triggerType: 'manual' } },
      { id: 'bad-1', type: 'tool_call', config: {} },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'bad-1' }] } as never);
    const promise = executeGraph(graph, { debug: {
      beforeNode: (node, context, outputs) => session.beforeNode(node, context, outputs),
      afterException: (node, context, outputs, error) => session.afterException(node, context, outputs, error),
    } });
    for (let i = 0; i < 50 && !session.projection(); i += 1) await new Promise((r) => setTimeout(r, 5));
    const paused = session.projection();
    expect(paused).toMatchObject({ node_id: 'bad-1', reason: 'exception' });
    expect(events.find((e) => e.type === 'paused')).toMatchObject({ reason: 'exception', node_id: 'bad-1' });
    expect(session.resolvePause(String(paused?.token), 'continue')).toBe('ok');
    const res = await promise;
    expect(res.status).toBe('failed');
    expect(res.outputs['bad-1']).toMatchObject({ status: 'FAILED' });
  });
});
