import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';
import { issueEmailToken } from '../src/approvals/email_token.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Approval card/email continuation and reflection autoapply (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_exec_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let operatorA: { authorization: string };
  let viewerA: { authorization: string };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn); url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    built = buildApp({ config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' }, pool });
    const login = async (username: string, password: string) => {
      const resp = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
      expect(resp.statusCode).toBe(200);
      return { authorization: `Bearer ${resp.json().token as string}` };
    };
    operatorA = await login('operator-a', 'operator123');
    viewerA = await login('viewer-a', 'viewer123');
  }, 120000);

  afterAll(async () => {
    if (built) { await built.app.close(); await built.db.destroy(); }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); await admin.end();
  }, 60000);

  it('suspends at approval, lists pending, renders card, and resumes via email decision', async () => {
    const graph = { version: 1, variables: [{ name: 'approval_limit', value: '500' }], nodes: [
      { id: 'trigger-1', type: 'trigger', name: '触发', config: {} },
      { id: 'ai-1', type: 'ai_decision', name: '决策', config: { promptTemplate: '{{trigger-1.context.payload.reason}}' } },
      { id: 'human-1', type: 'human_approval', name: '人工审批', config: {
        cardTemplateId: 'refund-approval', timeoutSeconds: 600, summary: '退款人工审批', notifyEmails: ['ops@example.com'],
      } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'ai-1' }, { id: 'e2', source: 'ai-1', target: 'human-1' }] };
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES ('g-approval','t1',$1::jsonb,3,now()::text)`, [JSON.stringify(graph)]);
    const run = await built.app.inject({ method: 'POST', url: '/api/graphs/g-approval/run', headers: operatorA,
      payload: { event: { payload: { order_id: 'o-1', amount: 120, reason: '破损' } } } });
    expect(run.statusCode).toBe(200);
    expect(run.json().status).toBe('suspended');
    const pending = await built.app.inject({ method: 'GET', url: '/api/approvals', headers: viewerA });
    expect(pending.json().items).toHaveLength(1);
    const item = pending.json().items[0] as { token: string; cardTemplateId: string; summary: string; graph_id: string };
    expect(item).toMatchObject({ cardTemplateId: 'refund-approval', summary: '退款人工审批', graph_id: 'g-approval' });

    const card = await built.app.inject({ method: 'GET', url: `/api/approvals/${item.token}/card?channel=web`, headers: viewerA });
    expect(card.statusCode).toBe(200);
    expect(card.json()).toMatchObject({ channel: 'web', cardId: 'refund-approval', token: item.token });
    expect(card.json().fields).toEqual(expect.arrayContaining([
      { label: '订单号', value: 'o-1' }, { label: '退款金额', value: '120' }, { label: '退款原因', value: '破损' },
    ]));

    const signed = issueEmailToken('t1', item.token, 600, 'ops@example.com');
    const view = await built.app.inject({ method: 'GET', url: `/api/approvals/email-view?token=${encodeURIComponent(signed)}`, headers: viewerA });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ status: 'pending', graphId: 'g-approval', nodeId: 'human-1' });
    expect(view.json().card).toMatchObject({ channel: 'email', subject: '审批请求：退款审批卡片' });

    const decided = await built.app.inject({ method: 'POST', url: '/api/approvals/email-decision',
      payload: { token: signed, actionId: 'approve', form: { comment: '同意退款' } } });
    expect(decided.statusCode).toBe(200);
    expect(decided.json()).toMatchObject({ decision: 'approved', status: 'completed' });
    const runRow = await pool.query(`SELECT status, outputs FROM runs WHERE tenant_id='t1' AND id=$1`, [decided.json().runId]);
    expect(runRow.rows[0].status).toBe('completed');
    expect(runRow.rows[0].outputs['human-1']).toMatchObject({ decision: 'approved' });
    const history = await pool.query(`SELECT decision, resolved_by, comment FROM approval_history WHERE tenant_id='t1' AND token=$1`, [item.token]);
    expect(history.rows[0]).toMatchObject({ decision: 'approved', resolved_by: 'email-link', comment: '同意退款' });
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals', headers: viewerA })).json().items).toHaveLength(0);
  });

  it('runs reflection autoapply patch, shadow, gate and publish chain', async () => {
    const graph = { version: 1, variables: [{ name: 'approval_limit', value: '500' }], nodes: [
      { id: 'trigger-1', type: 'trigger', name: '触发', config: {} },
      { id: 'ai-1', type: 'ai_decision', name: '决策', config: { promptTemplate: '{{trigger-1.context.payload.reason}}', confidenceThreshold: 0.6 } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'ai-1' }] };
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES ('g-auto','t1',$1::jsonb,2,now()::text)`, [JSON.stringify(graph)]);
    await pool.query(`INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at)
      VALUES ('g-auto', 1, 't1', $1::jsonb, now()::text)`, [JSON.stringify({ ...graph, releaseVersion: 1 })]);
    await pool.query(`INSERT INTO reflection_candidates (tenant_id, id, seq, graph_id, base_version, changes,
      prompt_suggestions, evidence_digest, generated_at) VALUES ('t1','refl-auto',1,'g-auto',1,
      '[{"param_key":"approval_limit","from":"500","to":800,"reason":"提高限额"}]'::jsonb,'[]'::jsonb,'d','2026-01-01T00:00:00Z')`);
    const resp = await built.app.inject({ method: 'POST', url: '/api/reflection/candidates/refl-auto/autoapply', headers: operatorA,
      payload: { enabledScopes: ['graph_variable'] } });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toMatchObject({ status: 'completed', publish_version: 2, rollout_status: 'idle' });
    expect(resp.json().patch.diff[0]).toMatchObject({ param_key: 'approval_limit', from: '500', to: 800, path: 'variables[0].value' });
    expect(resp.json().shadow.status).toBe('completed');
    expect(resp.json().gate).toMatchObject({ blocked: false });
    const draft = await pool.query(`SELECT definition FROM graphs WHERE id='g-auto'`);
    expect(draft.rows[0].definition.variables[0].value).toBe(800);
    const v2 = await pool.query(`SELECT definition FROM graph_versions WHERE graph_id='g-auto' AND release_version=2`);
    expect(v2.rows[0].definition.variables[0].value).toBe(800);
    expect((await built.app.inject({ method: 'POST', url: '/api/reflection/candidates/refl-auto/autoapply', headers: operatorA, payload: {} })).statusCode).toBe(409);
  });

  it('suspends at event wait and resumes via wait token signal', async () => {
    const graph = { version: 1, nodes: [
      { id: 'trigger-1', type: 'trigger', name: '触发', config: {} },
      { id: 'wait-1', type: 'wait', name: '等待支付', config: { waitType: 'event', eventKey: 'order_paid', timeoutSeconds: 300 } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'wait-1' }] };
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES ('g-wait','t1',$1::jsonb,2,now()::text)`, [JSON.stringify(graph)]);
    const run = await built.app.inject({ method: 'POST', url: '/api/graphs/g-wait/run', headers: operatorA,
      payload: { event: { payload: { order_id: 'w-1' } } } });
    expect(run.statusCode).toBe(200);
    expect(run.json().status).toBe('suspended');
    const waits = await built.app.inject({ method: 'GET', url: '/api/waits', headers: viewerA });
    expect(waits.statusCode).toBe(200);
    const item = waits.json().items.find((w: { graphId: string }) => w.graphId === 'g-wait');
    expect(item).toMatchObject({ eventKey: 'order_paid', nodeId: 'wait-1', timeoutSeconds: 300 });
    const signaled = await built.app.inject({ method: 'POST', url: `/api/waits/${item.token}/signal`, headers: operatorA,
      payload: { payload: { paid: true } } });
    expect(signaled.statusCode).toBe(200);
    expect(signaled.json()).toEqual({ token: item.token, released: true });
    const runRow = await pool.query(`SELECT id, status, outputs FROM runs WHERE tenant_id='t1' AND graph_id='g-wait' ORDER BY started_at DESC LIMIT 1`);
    expect(runRow.rows[0].status).toBe('completed');
    expect(runRow.rows[0].outputs['wait-1']).toMatchObject({ mode: 'wait', waitType: 'event', signaled: true, payload: { paid: true }, resolvedBy: 'input' });
    expect((await built.app.inject({ method: 'POST', url: `/api/waits/${item.token}/signal`, headers: operatorA, payload: { payload: {} } })).statusCode).toBe(409);
  });

  it('pauses streaming runs at debugger breakpoints, resumes with globals override and stops cleanly', async () => {
    const graph = { version: 1, variables: [{ name: 'approval_limit', value: '500' }], nodes: [
      { id: 'trigger-1', type: 'trigger', name: '触发', config: {} },
      { id: 'ai-1', type: 'ai_decision', name: '决策', config: { promptTemplate: '限额={{global.approval_limit}}' } },
    ], edges: [{ id: 'e1', source: 'trigger-1', target: 'ai-1' }] };
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES ('g-debug','t1',$1::jsonb,2,now()::text)`, [JSON.stringify(graph)]);

    const bad = await built.app.inject({ method: 'POST', url: '/api/graphs/g-debug/run/stream', headers: operatorA,
      payload: { debug: { breakpoints: [{ node_id: 'missing' }, { node_id: 'ai-1', hitCount: 0 }] } } });
    expect(bad.statusCode).toBe(422);
    expect(String(bad.body)).toContain('断点节点不存在：missing');
    expect(String(bad.body)).toContain('hitCount 必须为正整数');

    const streamPromise = built.app.inject({ method: 'POST', url: '/api/graphs/g-debug/run/stream', headers: operatorA,
      payload: { event: { payload: { reason: '破损', amount: 100 } }, debug: { breakpoints: [{ node_id: 'ai-1' }] } } });
    const waitForPause = async (expectedNode: string) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const list = await built.app.inject({ method: 'GET', url: '/api/debug', headers: viewerA });
        const item = list.json().items.find((i: { graph_id: string; node_id: string }) => i.graph_id === 'g-debug' && i.node_id === expectedNode);
        if (item) return item as { token: string; reason: string; node_type: string };
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`debug pause not found for ${expectedNode}`);
    };

    const first = await waitForPause('trigger-1');
    expect(first).toMatchObject({ reason: 'step', node_type: 'trigger' });
    expect((await built.app.inject({ method: 'POST', url: '/api/debug/nope/resume', headers: operatorA, payload: { action: 'step' } })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: `/api/debug/${first.token}/resume`, headers: operatorA, payload: { action: 'bad' } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: `/api/debug/${first.token}/resume`, headers: operatorA, payload: { action: 'step', globals: { 'bad-key': 1 } } })).statusCode).toBe(422);
    const step = await built.app.inject({ method: 'POST', url: `/api/debug/${first.token}/resume`, headers: operatorA, payload: { action: 'step' } });
    expect(step.json()).toEqual({ token: first.token, action: 'step' });
    expect([404, 409]).toContain((await built.app.inject({ method: 'POST', url: `/api/debug/${first.token}/resume`, headers: operatorA, payload: { action: 'continue' } })).statusCode);

    const second = await waitForPause('ai-1');
    const cont = await built.app.inject({ method: 'POST', url: `/api/debug/${second.token}/resume`, headers: operatorA,
      payload: { action: 'continue', globals: { approval_limit: 777 } } });
    expect(cont.json()).toEqual({ token: second.token, action: 'continue' });
    const result = await streamPromise;
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toContain('text/event-stream');
    const frames = String(result.body).split('\n\n').filter(Boolean);
    expect(frames.filter((f) => f.includes('"type":"paused"'))).toHaveLength(2);
    const endLine = frames.find((f) => f.includes('"type":"run_end"'));
    expect(endLine).toBeTruthy();
    const runEnd = JSON.parse(endLine!.slice(endLine!.indexOf('data: ') + 6)) as { status: string; outputs: Record<string, unknown> };
    expect(runEnd.status).toBe('completed');
    expect((runEnd.outputs['ai-1'] as { prompt_rendered: string }).prompt_rendered).toBe('限额=777');
    expect((await built.app.inject({ method: 'GET', url: '/api/debug', headers: viewerA })).json().items).toEqual([]);

    const stopPromise = built.app.inject({ method: 'POST', url: '/api/graphs/g-debug/run/stream', headers: operatorA,
      payload: { debug: { breakpoints: [] } } });
    const stopPause = await waitForPause('trigger-1');
    const stopped = await built.app.inject({ method: 'POST', url: `/api/debug/${stopPause.token}/resume`, headers: operatorA, payload: { action: 'stop' } });
    expect(stopped.json()).toEqual({ token: stopPause.token, action: 'stop' });
    const stopResult = await stopPromise;
    expect(String(stopResult.body)).toContain('"type":"stopped"');
    expect(String(stopResult.body)).not.toContain('"type":"run_end"');
  });
});
