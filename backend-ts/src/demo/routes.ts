import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { demoSurfaceEnabled } from '../iam/accounts.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface DemoOrder {
  order_id: string;
  reason: string;
  amount: number;
  status: 'pending' | 'refunded' | 'human_review' | 'rejected';
  history: string[];
}

const MOCK_ORDERS = [
  { order_id: '12345', reason: '商品破损', amount: 299 },
  { order_id: '12346', reason: '不想要了', amount: 5000 },
];

const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Atlas Demo 店铺</title></head>
<body><h1>Atlas Demo 售后工作台</h1><p>演示环境：请通过 /api/demo/shop/login 登录后查询退款订单。</p></body></html>`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function seedOrders(): DemoOrder[] {
  return [
    { order_id: '12345', reason: '商品破损', amount: 299, status: 'pending', history: [] },
    { order_id: '12346', reason: '不想要了', amount: 5000, status: 'pending', history: [] },
    { order_id: '12347', reason: '商品有质量瑕疵', amount: 128, status: 'pending', history: [] },
    { order_id: '12348', reason: '商家错发商品', amount: 460, status: 'pending', history: [] },
    { order_id: '12349', reason: '尺寸不合适', amount: 899, status: 'pending', history: [] },
  ];
}

function parsePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value.trim())) throw new ApiError(422, `${field} 必须是整数`);
  return Number.parseInt(value.trim(), 10);
}

function projectDelivery(row: Record<string, unknown>): Record<string, unknown> {
  let targets = row.to_targets;
  if (typeof targets === 'string') {
    try { targets = JSON.parse(targets); } catch { targets = []; }
  }
  const sentAt = row.sent_at instanceof Date ? row.sent_at.toISOString() : String(row.sent_at ?? '');
  return {
    seq: Number(row.seq),
    id: String(row.id),
    channel: String(row.channel),
    to: Array.isArray(targets) ? targets : [],
    subject: String(row.subject ?? ''),
    sentAt,
    status: String(row.status),
    attempts: Number(row.attempts),
    elapsedMs: Number(row.elapsed_ms),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    body: row.body ?? '',
  };
}

const DELIVERY_COLS = 'id, seq, channel, to_targets, subject, status, attempts, elapsed_ms, error_code, error_message, sent_at, body';
const RESET_TABLES = [
  'graphs', 'graph_versions', 'runs', 'monitoring_runs', 'monitoring_alerts', 'monitoring_rules',
  'monitoring_silences', 'monitoring_oncall', 'rollout_states', 'release_reports', 'memory_items',
  'message_deliveries', 'schedules', 'schedule_fires', 'approval_history', 'shadow_runs',
  'reflection_reports', 'reflection_candidates', 'autoapply_runs', 'embed_configs', 'adapter_drafts',
  'experiments', 'evaluations', 'message_templates', 'user_templates', 'user_rule_templates',
  'interruptions',
];

export function registerDemoRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  let orders = seedOrders();
  let loggedIn = false;
  const mockWebhooks = new Map<number, { topic: string; address: string; format: 'json' }>();
  let mockWebhookSeq = 1;
  const messages = new Map<string, Array<Record<string, unknown>>>();

  const requireDemo = (): void => {
    if (!demoSurfaceEnabled()) throw new ApiError(404, 'Not Found');
  };

  app.post('/api/demo/shop/login', { schema: { operationId: 'demo_shop_login' } }, async (request) => {
    requireDemo();
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body.username !== 'string' || typeof body.password !== 'string') {
      throw new ApiError(422, 'username 与 password 必填');
    }
    if (body.username === 'demo' && body.password === 'demo') {
      loggedIn = true;
      return { logged_in: true };
    }
    throw new ApiError(401, '登录失败：用户名或密码错误（demo/demo）');
  });

  app.get('/api/demo/shop/orders', { schema: { operationId: 'demo_shop_orders' } }, async () => {
    requireDemo();
    if (!loggedIn) throw new ApiError(401, '未登录');
    const pending = orders.filter((order) => order.status === 'pending')
      .map(({ order_id, reason, amount }) => ({ order_id, reason, amount }));
    const processed = orders.filter((order) => order.status !== 'pending')
      .map((order) => ({
        order_id: order.order_id, reason: order.reason, amount: order.amount,
        status: order.status, note: order.history[order.history.length - 1] ?? '',
      }));
    return { orders: pending, processed };
  });

  app.get('/api/demo/mock/orders', { schema: { operationId: 'demo_mock_orders' } }, async (request) => {
    requireDemo();
    if (request.headers['x-demo-token'] !== 'demo-token') {
      throw new ApiError(401, '缺少或错误的 X-Demo-Token 请求头');
    }
    return { orders: MOCK_ORDERS };
  });

  app.post('/api/demo/mock/orders/:order_id/receipt', { schema: { operationId: 'demo_mock_receipt' } }, async (request) => {
    requireDemo();
    const { order_id: orderId } = request.params as { order_id: string };
    return { order_id: orderId, body: isRecord(request.body) ? request.body : {}, received: true };
  });

  app.get('/api/demo/mock/shopify-admin/webhooks.json', { schema: { operationId: 'demo_shopify_webhooks_list' } }, async () => {
    requireDemo();
    return { webhooks: [...mockWebhooks.entries()].map(([id, record]) => ({ id, ...record })) };
  });

  app.post('/api/demo/mock/shopify-admin/webhooks.json', { schema: { operationId: 'demo_shopify_webhooks_create' } }, async (request) => {
    requireDemo();
    const body = isRecord(request.body) ? request.body : {};
    const webhook = isRecord(body.webhook) ? body.webhook : null;
    if (!webhook || typeof webhook.topic !== 'string' || typeof webhook.address !== 'string' || webhook.format !== 'json') {
      throw new ApiError(422, 'webhook 必填 topic、address 且 format=json');
    }
    for (const existing of mockWebhooks.values()) {
      if (existing.topic === webhook.topic && existing.address === webhook.address) {
        throw new ApiError(422, 'Topic and address combination has already been taken');
      }
    }
    const remoteId = mockWebhookSeq;
    mockWebhookSeq += 1;
    const record = { topic: webhook.topic, address: webhook.address, format: 'json' as const };
    mockWebhooks.set(remoteId, record);
    return { webhook: { id: remoteId, ...record } };
  });

  app.delete('/api/demo/mock/shopify-admin/webhooks/:webhook_id.json', { schema: { operationId: 'demo_shopify_webhooks_delete' } }, async (request) => {
    requireDemo();
    const { webhook_id: rawId } = request.params as { webhook_id: string };
    if (!/^[+-]?\d+$/.test(rawId)) throw new ApiError(404, 'Not Found');
    const remoteId = Number.parseInt(rawId, 10);
    if (!mockWebhooks.has(remoteId)) throw new ApiError(404, 'Not Found');
    mockWebhooks.delete(remoteId);
    return {};
  });

  app.get('/api/demo/messages', { schema: { operationId: 'demo_messages' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    return { items: messages.get(tenant) ?? [] };
  });

  app.get('/api/demo/deliveries', { schema: { operationId: 'demo_deliveries' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const status = typeof query.status === 'string' ? query.status : null;
    if (status !== null && status !== 'failed' && status !== 'delivered') {
      throw new ApiError(422, { code: 'DELIVERY_STATUS_INVALID', message: 'status 只接受 failed 或 delivered' });
    }
    let limit = 100;
    if (query.limit !== undefined) limit = parsePositiveInt(query.limit, 'limit');
    limit = Math.max(1, Math.min(limit, 200));
    let where = 'tenant_id = $1';
    const params: unknown[] = [tenant, limit];
    if (status === 'failed') where += " AND status = 'failed'";
    if (status === 'delivered') where += " AND status LIKE 'delivered:%'";
    const result = await pool.query(
      `SELECT ${DELIVERY_COLS} FROM message_deliveries WHERE ${where} ORDER BY seq DESC LIMIT $2`, params,
    );
    return { items: result.rows.map(projectDelivery) };
  });

  app.post('/api/demo/deliveries/:seq/replay', { schema: { operationId: 'demo_replay_delivery' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { seq: rawSeq } = request.params as { seq: string };
    const seq = parsePositiveInt(rawSeq, 'seq');
    const existing = await pool.query(
      `SELECT ${DELIVERY_COLS} FROM message_deliveries WHERE tenant_id = $1 AND seq = $2`, [tenant, seq],
    );
    const row = existing.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, { code: 'DELIVERY_NOT_FOUND', message: '投递记录不存在' });
    if (String(row.status) !== 'failed') {
      throw new ApiError(409, { code: 'DLQ_NOT_FAILED', message: '该投递记录不是失败状态，无需重放' });
    }
    if (typeof row.body !== 'string' || !row.body) {
      throw new ApiError(422, { code: 'DLQ_BODY_UNAVAILABLE', message: '该失败记录未保存消息正文，无法重放' });
    }
    const next = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const newSeq = Number(next.rows[0]!.seq);
    const messageId = randomUUID();
    const sentAt = new Date();
    await pool.query(
      `INSERT INTO message_deliveries (tenant_id, id, seq, channel, to_targets, subject, status, attempts, elapsed_ms, error_code, error_message, sent_at, body)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'in_process', 1, 0, NULL, NULL, $7, $8)`,
      [tenant, messageId, newSeq, row.channel, JSON.stringify(row.to_targets), row.subject, sentAt, row.body],
    );
    return {
      replayOf: seq,
      deliveries: [projectDelivery({
        id: messageId, seq: newSeq, channel: row.channel, to_targets: row.to_targets, subject: row.subject,
        status: 'in_process', attempts: 1, elapsed_ms: 0, error_code: null, error_message: null,
        sent_at: sentAt, body: row.body,
      })],
    };
  });

  app.post('/api/demo/reset', { schema: { operationId: 'demo_reset' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    requireDemo();
    const existingTables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = new Set(existingTables.rows.map((row) => row.table_name));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const table of RESET_TABLES) {
        if (names.has(table)) await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenant]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    orders = seedOrders();
    loggedIn = false;
    mockWebhooks.clear();
    mockWebhookSeq = 1;
    messages.delete(tenant);
    return { reset: true };
  });

  app.get('/demo/shop', { schema: { operationId: 'demo_shop_console' } }, async (_request, reply) => {
    requireDemo();
    return reply.code(200).type('text/html; charset=utf-8').send(CONSOLE_HTML);
  });
}
