import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { describe, expect, it } from 'vitest';

const State = Annotation.Root({
  outputs: Annotation<Record<string, Record<string, unknown>>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({}),
  }),
  trace: Annotation<string[]>({
    reducer: (left, right) => [...left, ...right],
    default: () => [],
  }),
});

function buildGraph() {
  const builder = new StateGraph(State)
    .addNode('trigger', async () => ({
      outputs: { trigger: { payload: { amount: 120 } } },
      trace: ['trigger'],
    }))
    .addNode('condition', async (state) => {
      const amount = Number(
        (state.outputs.trigger as { payload: { amount: number } }).payload.amount,
      );
      return {
        outputs: { condition: { target: amount >= 100 ? 'loop' : 'reject' } },
        trace: ['condition'],
      };
    })
    .addNode('loop', async (state) => {
      const round = Number((state.outputs.loop as { round?: number } | undefined)?.round ?? 0);
      const next = round + 1;
      return {
        outputs: { loop: { round: next } },
        trace: [`loop:${next}`],
      };
    })
    .addNode('again', async () => ({ trace: ['again'] }))
    .addNode('approve', async () => ({
      outputs: { approve: { ok: true } },
      trace: ['approve'],
    }))
    .addNode('reject', async () => ({
      outputs: { reject: { ok: false } },
      trace: ['reject'],
    }))
    .addEdge(START, 'trigger')
    .addEdge('trigger', 'condition')
    .addConditionalEdges(
      'condition',
      (state) => state.outputs.condition!.target as string,
      { loop: 'loop', reject: 'reject' },
    )
    .addConditionalEdges(
      'loop',
      (state) => (Number(state.outputs.loop!.round) < 2 ? 'again' : 'approve'),
      { again: 'again', approve: 'approve' },
    )
    .addEdge('again', 'loop')
    .addEdge('approve', END)
    .addEdge('reject', END);
  return builder.compile();
}

describe('Atlas S0 T4 LangGraph JS semantic probe', () => {
  it('supports dynamic conditional routing and loop back edges', async () => {
    const app = buildGraph();
    const result = await app.invoke({}, { recursionLimit: 50 });
    expect(result.outputs.approve).toEqual({ ok: true });
    expect(result.outputs.loop).toMatchObject({ round: 2 });
    expect(result.trace).toEqual(['trigger', 'condition', 'loop:1', 'again', 'loop:2', 'approve']);
  });

  it('supports conditional fan-out with an array of destinations', async () => {
    const FanState = Annotation.Root({
      outputs: Annotation<Record<string, unknown>>({
        reducer: (left, right) => ({ ...left, ...right }),
        default: () => ({}),
      }),
    });
    const graph = new StateGraph(FanState)
      .addNode('parallel', async () => ({ outputs: { parallel: true } }))
      .addNode('branch_a', async () => ({ outputs: { branch_a: { ok: true } } }))
      .addNode('branch_b', async () => ({ outputs: { branch_b: { ok: true } } }))
      .addEdge(START, 'parallel')
      .addConditionalEdges('parallel', () => ['branch_a', 'branch_b'], {
        branch_a: 'branch_a',
        branch_b: 'branch_b',
      })
      .addEdge('branch_a', END)
      .addEdge('branch_b', END)
      .compile();

    const result = await graph.invoke({});
    expect(result.outputs.branch_a).toEqual({ ok: true });
    expect(result.outputs.branch_b).toEqual({ ok: true });
  });
});
