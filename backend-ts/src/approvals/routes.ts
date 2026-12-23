import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';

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
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    validateDecisionBody(request.body);
    const pending = await pool.query(
      `SELECT resume_token FROM interruptions WHERE tenant_id = $1 AND resume_token = $2`, [tenant, token],
    );
    if (!pending.rows[0]) throw new ApiError(404, `审批请求不存在或已清理：${token}`);
    throw new ApiError(409, '审批运行态尚未迁移，无法应用决策');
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
