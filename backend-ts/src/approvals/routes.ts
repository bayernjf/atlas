import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';
import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import { CARDS } from '../cards/catalog.js';
import { CardRenderError, mapActionOutput, renderCard } from '../cards/render.js';
import { EmailTokenError, verifyEmailToken } from './email_token.js';
import { notifyApprovalDecided, notifyApprovalPending } from './notifications.js';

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
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query(
      `SELECT resume_token, node_id, kind, payload, created_at FROM interruptions
       WHERE tenant_id = $1 AND resumed_at IS NULL AND kind LIKE 'approval%' ORDER BY created_at DESC`, [tenant],
    );
    const items = result.rows.map((row: Record<string, unknown>) => {
      const raw = row.payload;
      let payload: Record<string, unknown> = {};
      try { payload = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : (isRecord(raw) ? raw : {}); } catch { payload = {}; }
      const item: Record<string, unknown> = {
        token: row.resume_token, node_id: row.node_id, graph_id: String(payload.graphId ?? ''),
        summary: String(payload.summary || `审批节点 ${String(row.node_id)}`), approver: String(payload.approver ?? ''),
        timeoutSeconds: payload.timeoutSeconds ?? null, createdAt: row.created_at,
      };
      if (payload.cardTemplateId) item.cardTemplateId = payload.cardTemplateId;
      return item;
    });
    return { items };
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
      `SELECT resume_token, payload FROM interruptions WHERE tenant_id = $1 AND resume_token = $2`, [tenant, token],
    );
    const row = pending.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, `审批请求不存在或已清理：${token}`);
    const rawPayload = row.payload;
    let payload: Record<string, unknown> = {};
    try { payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) as Record<string, unknown> : (isRecord(rawPayload) ? rawPayload : {}); } catch { payload = {}; }
    const cardId = typeof payload.cardTemplateId === 'string' ? payload.cardTemplateId : '';
    if (!cardId) throw new ApiError(404, '该审批请求未配置交互卡片');
    const card = CARDS.find((c) => c.id === cardId);
    if (!card) throw new ApiError(404, `交互卡片不存在：${cardId}`);
    try {
      const context = isRecord(payload.cardContext) ? payload.cardContext : (isRecord(payload.inputs) ? payload.inputs : {});
      return renderCard(card, context, {
        token, channel: channel as 'web' | 'im' | 'email',
        approver: typeof payload.approver === 'string' ? payload.approver : '',
        timeoutSeconds: payload.timeoutSeconds === null || payload.timeoutSeconds === undefined ? null : Number(payload.timeoutSeconds),
      });
    } catch (error) {
      if (error instanceof CardRenderError) throw new ApiError(422, error.message);
      throw error;
    }
  });

  const applyDecision = async (tenant: string, actor: string, token: string, body: Record<string, unknown>, resolvedBy: string) => {
    const pending = await pool.query(
      `SELECT resume_token, run_id, node_id, kind, payload, created_at, resumed_at FROM interruptions WHERE tenant_id = $1 AND resume_token = $2`, [tenant, token],
    );
    const row = pending.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, `审批请求不存在或已清理：${token}`);
    if (row.resumed_at) throw new ApiError(409, '该审批已被处理，不能重复决策');
    const payloadRaw = row.payload;
    const payload = typeof payloadRaw === 'string' ? JSON.parse(payloadRaw) as Record<string, unknown> : (payloadRaw as Record<string, unknown> ?? {});
    const approver = typeof payload.approver === 'string' ? payload.approver : '';
    const notifyRecipients = Array.isArray(payload.notifyRecipients)
      ? payload.notifyRecipients.map((r) => String(r)).filter(Boolean) : [];
    if (resolvedBy === 'human' && approver) {
      const assigned = approver.startsWith('user:') ? actor === approver.slice(5) : false;
      if (!assigned) throw new ApiError(403, { code: 'APPROVAL_NOT_ASSIGNED', message: '该审批仅限指定审批人处理' });
    }
    let decision = body.decision === 'rejected' ? 'rejected' : body.decision === 'approved' ? 'approved' : '';
    let comment = typeof body.comment === 'string' ? body.comment : null;
    const actionId = typeof body.actionId === 'string' ? body.actionId : '';
    const cardId = typeof payload.cardTemplateId === 'string' ? payload.cardTemplateId : '';
    if (actionId) {
      const card = CARDS.find((c) => c.id === cardId);
      if (!card) throw new ApiError(404, `交互卡片不存在：${cardId}`);
      try {
        const mapped = mapActionOutput(card, actionId, isRecord(body.form) ? body.form : {});
        decision = String(mapped.decision);
        if (typeof mapped.comment === 'string' && comment === null) comment = mapped.comment;
      } catch (error) {
        if (error instanceof CardRenderError) throw new ApiError(422, error.message);
        throw error;
      }
    }
    if (!decision) throw new ApiError(422, 'decision 或 actionId 必填');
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
    const res = await executeGraph(parsed, { inputs, event, resolveGraph, memoryStore: new PgRuntimeMemoryStore(pool, tenant) });
    const nowIso = new Date().toISOString();
    await pool.query(
      `UPDATE runs SET status=$3, outputs=$4::jsonb, trace=$5::jsonb, error=$6, suspended_at=NULL, finished_at=$7 WHERE id=$1 AND tenant_id=$2`,
      [String(row.run_id), tenant, res.status, JSON.stringify(res.outputs), JSON.stringify(res.trace), res.error, res.status === 'suspended' ? null : nowIso],
    );
    await pool.query(
      `UPDATE interruptions SET resumed_at = CURRENT_TIMESTAMP, resumed_by = $3 WHERE tenant_id=$1 AND resume_token=$2`,
      [tenant, token, resolvedBy],
    );
    const seqResult = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const seq = Number(seqResult.rows[0]!.seq);
    const summary = String(payload.summary || `审批节点 ${String(row.node_id)}`);
    try {
      await pool.query(
        `INSERT INTO approval_history (tenant_id, token, seq, node_id, graph_id, summary, approver, decision, resolved_by, comment, card_template_id, created_at, resolved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (tenant_id, token) DO UPDATE SET decision=$8, resolved_by=$9, comment=$10, resolved_at=$13`,
        [tenant, token, seq, String(row.node_id), graphId, summary, approver, decision, resolvedBy, comment,
          cardId || null, String(row.created_at ?? nowIso), nowIso],
      );
    } catch { /* 历史写入失败不影响续跑结果 */ }
    await notifyApprovalDecided({
      graphId, nodeId: String(row.node_id), summary, decision, resolvedBy,
      comment: comment ?? '', recipients: notifyRecipients,
    });
    if (res.status === 'suspended' && res.suspended) {
      try {
        await pool.query(
          `INSERT INTO interruptions (resume_token, tenant_id, run_id, node_id, kind, payload, created_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
          [res.suspended.resumeToken, tenant, String(row.run_id), res.suspended.nodeId, res.suspended.kind,
            JSON.stringify({ graphId, graphVersion, inputs, event, summary: res.suspended.summary ?? '', approver: res.suspended.approver ?? '',
              cardTemplateId: res.suspended.cardTemplateId ?? '', timeoutSeconds: res.suspended.timeoutSeconds ?? null,
              notifyRecipients: res.suspended.notifyRecipients ?? [],
              cardContext: res.suspended.cardContext ?? {} }), nowIso],
        );
      } catch { /* ignore */ }
      if (res.suspended.kind.startsWith('approval')) {
        await notifyApprovalPending({
          tenant, graphId, nodeId: res.suspended.nodeId, token: res.suspended.resumeToken,
          summary: res.suspended.summary ?? '', approver: res.suspended.approver ?? '',
          timeoutSeconds: res.suspended.timeoutSeconds ?? 0,
          recipients: res.suspended.notifyRecipients ?? [],
        });
      }
    }
    return { token, decision, status: res.status, runId: String(row.run_id), outputs: res.outputs, trace: res.trace };
  };

  app.post('/api/approvals/:token/decision', { schema: { operationId: 'approval_decide' } }, async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    const body = isRecord(request.body) ? request.body : {};
    validateDecisionBody(body);
    return applyDecision(tenant, actor, token, body, 'human');
  });

  const resolveSignedLink = async (signed: string) => {
    let body;
    try { body = verifyEmailToken(signed); }
    catch (error) { if (error instanceof EmailTokenError) throw new ApiError(404, EMAIL_LINK_INVALID); throw error; }
    if (!body.rcpt) throw new ApiError(404, EMAIL_LINK_INVALID);
    const res = await pool.query(
      `SELECT resume_token, run_id, node_id, payload, created_at, resumed_at FROM interruptions WHERE tenant_id = $1 AND resume_token = $2`,
      [body.tenant, body.at],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, EMAIL_LINK_INVALID);
    const rawPayload = row.payload;
    let payload: Record<string, unknown> = {};
    try { payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) as Record<string, unknown> : (isRecord(rawPayload) ? rawPayload : {}); } catch { payload = {}; }
    const recipients = Array.isArray(payload.notifyRecipients) ? payload.notifyRecipients.map((r) => String(r).toLowerCase()) : [];
    if (!recipients.includes(body.rcpt.toLowerCase())) throw new ApiError(404, EMAIL_LINK_INVALID);
    return { tenant: body.tenant, approvalToken: body.at, row, payload };
  };

  app.get('/api/approvals/email-view', { schema: { operationId: 'approval_email_view' } }, async (request) => {
    const query = request.query as Record<string, unknown>;
    if (typeof query.token !== 'string' || !query.token) throw new ApiError(422, '缺少 token 查询参数');
    const { tenant, approvalToken, row, payload } = await resolveSignedLink(query.token);
    const timeoutSeconds = payload.timeoutSeconds === null || payload.timeoutSeconds === undefined ? 0 : Number(payload.timeoutSeconds);
    const createdAtRaw = row.created_at;
    const createdAtMs = createdAtRaw ? Date.parse(String(createdAtRaw)) : Date.now();
    const remaining = Math.max(0, (Number.isFinite(createdAtMs) ? createdAtMs : Date.now()) / 1000 + timeoutSeconds - Date.now() / 1000);
    const view: Record<string, unknown> = {
      status: row.resumed_at ? 'resolved' : 'pending',
      summary: String(payload.summary || `审批节点 ${String(row.node_id)}`),
      nodeId: String(row.node_id), graphId: String(payload.graphId ?? ''),
      approver: String(payload.approver ?? ''), timeoutSeconds, createdAt: Number.isFinite(createdAtMs) ? createdAtMs / 1000 : 0,
      remainingSeconds: Math.floor(remaining),
    };
    if (row.resumed_at) {
      const history = await pool.query(
        `SELECT decision, resolved_by FROM approval_history WHERE tenant_id = $1 AND token = $2`, [tenant, approvalToken],
      );
      if (history.rows[0]) {
        view.decision = history.rows[0].decision;
        view.resolvedBy = history.rows[0].resolved_by;
      }
    }
    const cardId = typeof payload.cardTemplateId === 'string' ? payload.cardTemplateId : '';
    if (cardId) {
      const card = CARDS.find((c) => c.id === cardId);
      if (card) {
        try {
          const context = isRecord(payload.cardContext) ? payload.cardContext : {};
          view.card = renderCard(card, context, { token: approvalToken, channel: 'email',
            approver: typeof payload.approver === 'string' ? payload.approver : '', timeoutSeconds });
        } catch (error) { if (error instanceof CardRenderError) throw new ApiError(422, error.message); throw error; }
      }
    }
    return view;
  });

  app.post('/api/approvals/email-decision', { schema: { operationId: 'approval_email_decision' } }, async (request) => {
    const body = request.body;
    if (!isRecord(body)) throw new ApiError(422, '请求体必须是对象');
    if (typeof body.token !== 'string' || body.token.length < 1) throw new ApiError(422, 'token 不能为空');
    validateDecisionBody(body);
    const { tenant, approvalToken } = await resolveSignedLink(body.token);
    const result = await applyDecision(tenant, 'email-link', approvalToken, body, 'email-link');
    try {
      const seqResult = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
      const seq = Number(seqResult.rows[0]!.seq);
      await pool.query(
        `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
         VALUES ($1,$2,$3,$4,$5,200,$6,$7,$8)`,
        [tenant, `aud-${seq}`, seq, 'email-link', `approval.email_decision:${String(result.decision)}`,
          '/api/approvals/email-decision', request.ip, new Date().toISOString()],
      );
    } catch { /* 审计不阻断决策 */ }
    return result;
  });
}
