import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';
import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition } from '../graph/runtime.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

const EMAIL_LINK_INVALID = '审批链接无效或已过期';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateDecisionBody(body: unknown): void {
  if (!isRecord(body)) throw new ApiError(422, '请求体必须是对象');
  const decision = body.decision;
  if (decision !== undefined && decision !== null && decision !== 'approved' && decision !== 'rejected') {
    throw new ApiError(422, 'decision 必须是 approved 或 rejected');
  }
  if (body.comment !== undefined && body.comment !== null) {
    if (typeof body.comment !== 'string') throw new ApiError(422, 'comment 必须是字符串');
    if (body.comment.length > 500) throw new ApiError(422, 'comment 最多 500 字符');
  }
  if (body.form !== undefined && body.form !== null && !isRecord(body.form)) {
    throw new ApiError(422, 'form 必须是对象');
  }
  if (body.actionId !== undefined && body.actionId !== null && typeof body.actionId !== 'string') {
    throw new ApiError(422, 'actionId 必须是字符串');
  }
}

export function registerApprovalRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/approvals', { schema: { operationId: 'approval_list_pending' } }, async (request) => {
    await deps.resolveActor(request, 'read');
    return { items: [] };
  });

  app.get('/api/approvals/decided', { schema: { operationId: 'approval_list_decided' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const raw = query.limit === undefined ? 50 : Number.parseInt(String(query.limit), 10);
    if (query.limit !== undefined && !Number.isFinite(raw)) throw new ApiError(422, 'limit 必须是整数');
    const limit = Math.max(1, Math.min(Number.isFinite(raw) ? raw : 50, 200));
    const result = await pool.query(
      `SELECT token, node_id, graph_id, summary, approver, created_at, resolved_at,
              decision, resolved_by, comment, card_template_id
       FROM approval_history WHERE tenant_id = $1 ORDER BY seq DESC LIMIT $2`, [tenant, limit],
    );
    const items = result.rows.map((row: Record<string, unknown>) => {
      const item: Record<string, unknown> = {
        token: row.token, node_id: row.node_id, graph_id: row.graph_id, summary: row.summary,
        approver: row.approver, createdAt: row.created_at, resolvedAt: row.resolved_at,
        decision: row.decision, resolvedBy: row.resolved_by, comment: row.comment,
      };
      if (row.card_template_id) item.cardTemplateId = row.card_template_id;
      return item;
    });
    return { items, limit };
  });

  app.get('/api/approvals/:token/card', { schema: { operationId: 'approval_render_card' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { token } = request.params as { token: string };
    const query = request.query as Record<string, unknown>;
    const channel = query.channel === undefined ? 'web' : query.channel;
    if (!['web', 'im', 'email'].includes(String(channel))) throw new ApiError(422, 'channel 必须是 web/im/email 之一');
    const pending = await pool.query(
      `SELECT resume_token FROM interruptions WHERE tenant_id = $1 AND resume_token = $2`, [tenant, token],
    );
    if (!pending.rows[0]) throw new ApiError(404, `审批请求不存在或已清理：${token}`);
    throw new ApiError(404, '该审批请求未配置交互卡片');
  });

  app.post('/api/approvals/:token/decision', { schema: { operationId: 'approval_decide' } }, async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    const body = isRecord(request.body) ? request.body : {};
    validateDecisionBody(body);
    const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
    const comment = typeof body.comment === 'string' ? body.comment : null;
    const pending = await pool.query(
      `SELECT resume_token, run_id, node_id, kind, payload, created_at, resumed_at FROM interruptions WHERE tenant_id = $1 AND resume_token = $2`, [tenant, token],
    );
    const row = pending.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, `审批请求不存在或已清理：${token}`);
    if (row.resumed_at) throw new ApiError(409, '该审批已被处理，不能重复决策');
    const payloadRaw = row.payload;
    const payload = typeof payloadRaw === 'string' ? JSON.parse(payloadRaw) as Record<string, unknown> : (payloadRaw as Record<string, unknown> ?? {});
    const graphId = String(payload.graphId ?? '');
    const graphVersion = payload.graphVersion === null || payload.graphVersion === undefined ? null : Number(payload.graphVersion);
    const store = new PgGraphStore(pool);
    const raw = await store.get(graphId, tenant, graphVersion);
    if (raw === null) throw new ApiError(404, `Graph 不存在：${graphId}`);
    const parsed = parseGraphDefinition(raw as never);
    const inputs: Record<string, unknown> = isRecord(payload.inputs) ? { ...payload.inputs } : {};
    const approvals: Record<string, unknown> = isRecord(inputs.approvals) ? { ...inputs.approvals } : {};
    approvals[String(row.node_id)] = decision;
    inputs.approvals = approvals;
    const event = isRecord(payload.event) ? payload.event : {};
    const resolveGraph = async (ref: string) => {
      const [id, ver] = ref.split('@');
      if (!id) return null;
      const sub = await store.get(id, tenant, ver ? Number.parseInt(ver, 10) : null);
      return sub ? parseGraphDefinition(sub as never) : null;
    };
    const res = await executeGraph(parsed, { inputs, event, resolveGraph });
    const nowIso = new Date().toISOString();
    await pool.query(
      `UPDATE runs SET status=$3, outputs=$4::jsonb, trace=$5::jsonb, error=$6, suspended_at=NULL, finished_at=$7 WHERE id=$1 AND tenant_id=$2`,
      [String(row.run_id), tenant, res.status, JSON.stringify(res.outputs), JSON.stringify(res.trace), res.error, res.status === 'suspended' ? null : nowIso],
    );
    await pool.query(
      `UPDATE interruptions SET resumed_at = CURRENT_TIMESTAMP, resumed_by = $3 WHERE tenant_id=$1 AND resume_token=$2`,
      [tenant, token, actor],
    );
    const seqResult = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const seq = Number(seqResult.rows[0]!.seq);
    try {
      await pool.query(
        `INSERT INTO approval_history (tenant_id, token, seq, node_id, graph_id, summary, approver, decision, resolved_by, comment, created_at, resolved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (tenant_id, token) DO UPDATE SET decision=$8, resolved_by=$9, comment=$10, resolved_at=$12`,
        [tenant, token, seq, String(row.node_id), graphId, decision === 'approved' ? '批准' : '拒绝', actor, decision, actor, comment,
          String(row.created_at ?? nowIso), nowIso],
      );
    } catch { /* 历史写入失败不影响续跑结果 */ }
    if (res.status === 'suspended' && res.suspended) {
      try {
        await pool.query(
          `INSERT INTO interruptions (resume_token, tenant_id, run_id, node_id, kind, payload, created_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
          [res.suspended.resumeToken, tenant, String(row.run_id), res.suspended.nodeId, res.suspended.kind,
            JSON.stringify({ graphId, graphVersion, inputs, event }), nowIso],
        );
      } catch { /* ignore */ }
    }
    return { token, decision, status: res.status, runId: String(row.run_id), outputs: res.outputs, trace: res.trace };
  });

  app.get('/api/approvals/email-view', { schema: { operationId: 'approval_email_view' } }, async (request) => {
    const query = request.query as Record<string, unknown>;
    if (typeof query.token !== 'string' || !query.token) throw new ApiError(422, '缺少 token 查询参数');
    throw new ApiError(404, EMAIL_LINK_INVALID);
  });

  app.post('/api/approvals/email-decision', { schema: { operationId: 'approval_email_decision' } }, async (request) => {
    const body = request.body;
    if (!isRecord(body)) throw new ApiError(422, '请求体必须是对象');
    if (typeof body.token !== 'string' || body.token.length < 1) throw new ApiError(422, 'token 不能为空');
    validateDecisionBody(body);
    throw new ApiError(404, EMAIL_LINK_INVALID);
  });
}
