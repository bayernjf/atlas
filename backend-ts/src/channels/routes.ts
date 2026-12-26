import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { randomUUID } from 'node:crypto';
import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import { EgressDenied, localFixturePermit, validateEgressUrlAsync } from '../security/egress.js';
import { buildSecretProviderFromEnv, readSecret } from '../security/secrets.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

export const SUPPORTED_TOPICS = new Set(['orders/create', 'orders/updated', 'refunds/create']);
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const MAX_WEBHOOK_SUBSCRIPTIONS = 50;
const DEFAULT_API_VERSION = '2025-01';
const API_VERSION_RE = /^\d{4}-\d{2}$/;
const SHOP_RE = /^[a-z0-9][a-z0-9-]*$/;

class ChannelError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400, readonly params?: Record<string, unknown>) {
    super(message);
  }
}

interface BindingRow {
  id: string; tenant_id: string; provider: string; connection_id: string;
  config: unknown; status: string; last_error: string | null; created_by: string | null;
  created_at: string; updated_at: string; webhook_subscriptions: unknown; inbound_mappings: unknown;
}

interface Binding {
  id: string; tenant_id: string; provider: string; connection_id: string;
  config: Record<string, unknown>; status: string; last_error: string | null;
  created_by: string | null; created_at: string; updated_at: string;
  webhook_subscriptions: Array<Record<string, unknown>>;
  inbound_mappings: Array<Record<string, unknown>>;
}

const BINDING_COLS = `id, tenant_id, provider, connection_id, config, status, last_error,
  created_by, created_at, updated_at, webhook_subscriptions, inbound_mappings`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw === 'string') { try { return JSON.parse(raw) as T; } catch { return fallback; } }
  return (raw ?? fallback) as T;
}

function nowIso(): string { return new Date().toISOString(); }

function normalizeShop(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ChannelError('CHANNEL_INVALID_PARAMETER', '缺少店铺标识 shop');
  let value = raw.trim().toLowerCase();
  if (value.includes('://')) value = value.split('://', 2)[1]!;
  value = value.split('/', 1)[0]!.split('?', 1)[0]!;
  if (value.endsWith('.myshopify.com')) value = value.slice(0, -'.myshopify.com'.length);
  else if (value.endsWith('.myshopify.com.')) value = value.slice(0, -'.myshopify.com.'.length);
  if (!SHOP_RE.test(value)) throw new ChannelError('CHANNEL_INVALID_PARAMETER', 'shop 必须为合法的 myshopify 店铺名（字母数字与连字符）');
  return value;
}

function rowToBinding(row: BindingRow): Binding {
  return {
    id: row.id, tenant_id: row.tenant_id, provider: row.provider, connection_id: row.connection_id,
    config: parseJson(row.config, {} as Record<string, unknown>),
    status: row.status, last_error: row.last_error, created_by: row.created_by,
    created_at: row.created_at, updated_at: row.updated_at,
    webhook_subscriptions: parseJson(row.webhook_subscriptions, [] as Array<Record<string, unknown>>),
    inbound_mappings: parseJson(row.inbound_mappings, [] as Array<Record<string, unknown>>),
  };
}

function view(binding: Binding): Record<string, unknown> {
  return {
    id: binding.id, provider: binding.provider, connectionId: binding.connection_id,
    config: { shop: binding.config.shop ?? null, apiVersion: binding.config.apiVersion ?? null },
    status: binding.status, lastError: binding.last_error, createdBy: binding.created_by,
    createdAt: binding.created_at,
    webhookSubscriptions: binding.webhook_subscriptions.map((sub) => ({
      topic: sub.topic ?? null, graphId: sub.graph_id ?? null, enabled: sub.enabled ?? true,
    })),
    inboundMappings: binding.inbound_mappings.map((m) => ({
      conversationId: m.conversation_id ?? null, graphId: m.graph_id ?? null,
      agentId: m.agent_id ?? null, enabled: m.enabled ?? true,
    })),
  };
}

function header(headers: Record<string, unknown>, name: string): string | null {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] ? String(value[0]) : null;
  return value === undefined || value === null ? null : String(value);
}

function rawBodyOf(request: FastifyRequest): Buffer {
  const raw = (request as FastifyRequest & { rawBody?: Buffer }).rawBody;
  if (raw) return raw;
  if (typeof request.body === 'string') return Buffer.from(request.body, 'utf8');
  return Buffer.from(JSON.stringify(request.body ?? {}), 'utf8');
}

function verifyHmac(raw: Buffer, provided: string | null, secret: string): boolean {
  if (!provided) return false;
  const expected = createHmac('sha256', secret).update(raw).digest('base64');
  const left = Buffer.from(expected); const right = Buffer.from(provided);
  return left.length === right.length && timingSafeEqual(left, right);
}

function buildEnvelope(headers: Record<string, unknown>, data: Record<string, unknown>) {
  const shop = header(headers, 'x-shopify-shop-domain');
  const topic = header(headers, 'x-shopify-topic');
  const webhookId = header(headers, 'x-shopify-webhook-id');
  const missing: string[] = [];
  if (!shop) missing.push('X-Shopify-Shop-Domain');
  if (!topic) missing.push('X-Shopify-Topic');
  if (!webhookId) missing.push('X-Shopify-Webhook-Id');
  if (missing.length) {
    const text = missing.join(', ');
    throw new ChannelError('WEBHOOK_MALFORMED', `缺少必需的 Webhook 请求头：${text}`, 400, { headers: text });
  }
  return { shop: shop!, topic: topic!, webhookId: webhookId!, data };
}

export function registerChannelRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  const provider = buildSecretProviderFromEnv();
  const limiter = new Map<string, { failures: number; resetAt: number }>();

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ChannelError) {
      const detail: Record<string, unknown> = { code: error.code, message: error.message };
      if (error.params) detail.params = error.params;
      reply.code(error.statusCode);
      return { detail };
    }
    throw error;
  };

  const audit = async (tenant: string, actor: string, request: FastifyRequest, action: string, statusCode: number) => {
    try {
      const seqResult = await pool.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
      const seq = Number(seqResult.rows[0]?.seq);
      await pool.query(
        `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [tenant, `aud-${seq}`, seq, actor, action, statusCode, request.url.split('?')[0], request.ip ?? '', nowIso()],
      );
    } catch { /* ignore */ }
  };

  const load = async (tenant: string, id: string): Promise<Binding | null> => {
    const result = await pool.query<BindingRow>(`SELECT ${BINDING_COLS} FROM channel_bindings WHERE tenant_id = $1 AND id = $2`, [tenant, id]);
    return result.rows[0] ? rowToBinding(result.rows[0]) : null;
  };

  const requireBinding = async (tenant: string, id: string): Promise<Binding> => {
    const binding = await load(tenant, id);
    if (!binding) throw new ChannelError('CHANNEL_BINDING_NOT_FOUND', '渠道绑定不存在', 404);
    return binding;
  };

  const locateBinding = async (id: string): Promise<{ tenant: string; binding: Binding } | null> => {
    const result = await pool.query<BindingRow>(`SELECT ${BINDING_COLS} FROM channel_bindings WHERE id = $1`, [id]);
    return result.rows[0] ? { tenant: result.rows[0].tenant_id, binding: rowToBinding(result.rows[0]) } : null;
  };

  const save = async (binding: Binding): Promise<void> => {
    binding.updated_at = nowIso();
    await pool.query(
      `UPDATE channel_bindings SET provider=$1, connection_id=$2, config=$3::jsonb, status=$4,
         last_error=$5, updated_at=$6, webhook_subscriptions=$7::jsonb, inbound_mappings=$8::jsonb
       WHERE tenant_id=$9 AND id=$10`,
      [binding.provider, binding.connection_id, JSON.stringify(binding.config), binding.status,
        binding.last_error, binding.updated_at, JSON.stringify(binding.webhook_subscriptions),
        JSON.stringify(binding.inbound_mappings), binding.tenant_id, binding.id],
    );
  };

  const graphExists = async (tenant: string, graphId: string): Promise<boolean> => {
    const result = await pool.query('SELECT 1 FROM graphs WHERE tenant_id=$1 AND id=$2', [tenant, graphId]);
    return Boolean(result.rows[0]);
  };

  const hasPublishedVersion = async (tenant: string, graphId: string): Promise<boolean> => {
    const result = await pool.query('SELECT 1 FROM graph_versions WHERE tenant_id=$1 AND graph_id=$2 LIMIT 1', [tenant, graphId]);
    return Boolean(result.rows[0]);
  };

  const triggerPublishedGraph = async (tenant: string, graphId: string, event: Record<string, unknown>, agentId = ''): Promise<{ runId: string; status: string }> => {
    const store = new PgGraphStore(pool);
    const versions = await store.listVersions(graphId, tenant);
    if (versions.length === 0) throw new Error(`NO_PUBLISHED_VERSION:${graphId}`);
    const version = versions[versions.length - 1]!;
    const raw = await store.get(graphId, tenant, version);
    if (raw === null) throw new Error(`NO_PUBLISHED_VERSION:${graphId}`);
    const parsed = parseGraphDefinition(raw as never);
    const runId = `run-${randomUUID().replace(/-/g, '')}`;
    const startedAt = nowIso();
    const res = await executeGraph(parsed, { event, inputs: {}, memoryStore: new PgRuntimeMemoryStore(pool, tenant) });
    await pool.query(
      `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, suspended_at, finished_at, error, kind, node_id, deadline_at, resume_token, outputs, trace, agent_id, resolved_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,$12::jsonb,$13::jsonb,$14,$15)`,
      [runId, tenant, graphId, res.status, startedAt, res.status === 'suspended' ? startedAt : null,
        res.status === 'suspended' ? null : nowIso(), res.error, res.suspended?.kind ?? null, res.suspended?.nodeId ?? null,
        res.suspended?.resumeToken ?? null, JSON.stringify(res.outputs), JSON.stringify(res.trace), agentId || '', version],
    ).catch(() => undefined);
    return { runId, status: res.status };
  };

  const decryptedToken = async (tenant: string, connectionId: string): Promise<string | null> => {
    const result = await pool.query<{ access_token_envelope: string | null }>(
      'SELECT access_token_envelope FROM oauth_connections WHERE tenant_id=$1 AND id=$2', [tenant, connectionId],
    );
    const envelope = result.rows[0]?.access_token_envelope;
    if (!envelope) return null;
    try { const token = provider.decrypt(envelope); return token || null; } catch { return null; }
  };

  const markTokenMissing = async (binding: Binding): Promise<void> => {
    binding.status = 'error'; binding.last_error = '绑定连接未完成授权或令牌不可用'; await save(binding);
  };

  const shopRequest = async (
    binding: Binding, method: string, path: string,
  ): Promise<{ status: number; data: Record<string, unknown> | null; error?: string }> => {
    const token = await decryptedToken(binding.tenant_id, binding.connection_id);
    if (!token) return { status: 0, data: null, error: '绑定连接未完成授权或令牌不可用' };
    const version = String(binding.config.apiVersion ?? DEFAULT_API_VERSION);
    const fixtureBase = (process.env.ATLAS_SHOPIFY_ADMIN_BASE_URL ?? '').trim();
    const prod = (process.env.ATLAS_ENV ?? 'dev').toLowerCase() === 'prod';
    if (fixtureBase && prod && !readSecret('ATLAS_DEMO_SURFACE').trim()) {
      return { status: 0, data: null, error: '出向配置禁止在 prod 使用测试基址' };
    }
    const base = fixtureBase ? fixtureBase.replace(/\/+$/, '') : `https://${String(binding.config.shop)}.myshopify.com`;
    const url = `${base}/admin/api/${version}${path}`;
    try {
      if (fixtureBase && !prod) await validateEgressUrlAsync(url, { permitCidrs: localFixturePermit() });
      else await validateEgressUrlAsync(url);
    } catch (error) {
      if (error instanceof EgressDenied) return { status: 0, data: null, error: `出向校验未通过：${error.message}` };
      return { status: 0, data: null, error: `出向校验未通过：${error instanceof Error ? error.message : String(error)}` };
    }
    try {
      const response = await fetch(url, {
        method, redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { 'X-Shopify-Access-Token': token, accept: 'application/json', 'content-type': 'application/json' },
      });
      const text = await response.text();
      if (response.status === 401 || response.status === 403) return { status: response.status, data: null, error: `渠道鉴权失败（HTTP ${response.status}）` };
      if (response.status === 422) return { status: 422, data: null, error: '店铺侧已存在该回调注册（HTTP 422）' };
      if (response.status >= 400) return { status: response.status, data: null, error: `渠道上游错误 HTTP ${response.status}` };
      if (!text) return { status: response.status, data: {} };
      try { const parsed = JSON.parse(text); return { status: response.status, data: isRecord(parsed) ? parsed : {} }; }
      catch { return { status: response.status, data: null, error: '渠道响应不是合法 JSON' }; }
    } catch (error) {
      return { status: 0, data: null, error: `渠道请求失败：${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const recordDeadWebhook = async (tenant: string, bindingId: string, topic: string, shop: string,
    webhookId: string, reasons: Array<Record<string, string>>, payload: Record<string, unknown>): Promise<void> => {
    const now = nowIso();
    await pool.query(
      `INSERT INTO webhook_deliveries (tenant_id, webhook_id, binding_id, topic, shop, status, reasons, payload,
         duplicates, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'dead',$6::jsonb,$7::jsonb,0,$8,$8)`,
      [tenant, webhookId, bindingId, topic, shop, JSON.stringify(reasons), JSON.stringify(payload), now],
    );
  };

  const deliverWebhooks = async (tenant: string, active: Array<Record<string, unknown>>, event: Record<string, unknown>): Promise<{ reasons: Array<Record<string, string>>; runIds: string[] }> => {
    const reasons: Array<Record<string, string>> = []; const runIds: string[] = [];
    for (const sub of active) {
      const graphId = typeof sub.graph_id === 'string' ? sub.graph_id : '';
      if (!graphId) { reasons.push({ graphId: '', code: 'MISSING_GRAPH_ID' }); continue; }
      if (!(await graphExists(tenant, graphId))) { reasons.push({ graphId, code: 'RESOLVE_FAILED' }); continue; }
      if (!(await hasPublishedVersion(tenant, graphId))) { reasons.push({ graphId, code: 'NO_PUBLISHED_VERSION' }); continue; }
      try { runIds.push((await triggerPublishedGraph(tenant, graphId, event)).runId); }
      catch { reasons.push({ graphId, code: 'TRIGGER_FAILED' }); }
    }
    return { reasons, runIds };
  };

  app.get('/api/channels', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query<BindingRow>(`SELECT ${BINDING_COLS} FROM channel_bindings WHERE tenant_id=$1 ORDER BY created_at`, [tenant]);
    return { items: result.rows.map((row) => view(rowToBinding(row))) };
  });

  app.post('/api/channels', async (request, reply) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const body = isRecord(request.body) ? request.body : {};
    try {
      const providerName = body.provider;
      if (typeof providerName !== 'string' || providerName !== 'shopify') {
        throw new ChannelError('CHANNEL_INVALID_PARAMETER', `不支持的渠道类型：${String(providerName)}（当前支持 ('shopify',)）`);
      }
      if (typeof body.connectionId !== 'string' || !body.connectionId.trim()) throw new ChannelError('CHANNEL_INVALID_PARAMETER', '缺少 connectionId');
      const connectionId = body.connectionId.trim();
      const conn = await pool.query('SELECT 1 FROM oauth_connections WHERE tenant_id=$1 AND id=$2', [tenant, connectionId]);
      if (!conn.rows[0]) throw new ChannelError('CHANNEL_BOUND_CONNECTION_NOT_FOUND', '绑定的连接不存在', 404);
      const existing = await pool.query('SELECT 1 FROM channel_bindings WHERE tenant_id=$1 AND connection_id=$2', [tenant, connectionId]);
      if (existing.rows[0]) throw new ChannelError('CHANNEL_ALREADY_BOUND', '该连接已绑定渠道，请勿重复绑定', 409);
      const cfg = isRecord(body.config) ? body.config : {};
      const shop = normalizeShop(cfg.shop ?? '');
      const apiVersion = typeof cfg.apiVersion === 'string' && cfg.apiVersion ? cfg.apiVersion : DEFAULT_API_VERSION;
      if (!API_VERSION_RE.test(apiVersion)) throw new ChannelError('CHANNEL_INVALID_PARAMETER', `非法 API 版本：${apiVersion}`);
      const now = nowIso();
      const id = `ch-${randomBytes(16).toString('hex')}`;
      const config = { ...cfg, shop, apiVersion };
      const inserted = await pool.query<BindingRow>(
        `INSERT INTO channel_bindings (id, tenant_id, provider, connection_id, config, status, last_error,
           created_by, created_at, updated_at, webhook_subscriptions, inbound_mappings)
         VALUES ($1,$2,$3,$4,$5::jsonb,'connected',NULL,$6,$7,$7,'[]'::jsonb,'[]'::jsonb) RETURNING ${BINDING_COLS}`,
        [id, tenant, providerName, connectionId, JSON.stringify(config), actor, now],
      );
      await audit(tenant, actor, request, 'channel.bind', 201);
      return reply.code(201).send(view(rowToBinding(inserted.rows[0]!)));
    } catch (error) {
      if (error instanceof ChannelError) await audit(tenant, actor, request, 'channel.bind', error.statusCode);
      return fail(reply, error);
    }
  });

  app.get('/api/channels/:binding_id', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    try { return view(await requireBinding(tenant, bindingId)); } catch (error) { return fail(reply, error); }
  });

  app.post('/api/channels/:binding_id/test', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    try {
      const binding = await requireBinding(tenant, bindingId);
      const result = await shopRequest(binding, 'GET', '/shop.json');
      if (result.error || result.status >= 400) {
        const reason = result.error ?? `渠道上游错误 HTTP ${result.status}`;
        binding.status = 'error'; binding.last_error = reason; await save(binding);
        return { ok: false, status: 'error', reason };
      }
      const shop = result.data?.shop;
      if (!isRecord(shop)) {
        binding.status = 'error'; binding.last_error = 'shop 响应结构缺失'; await save(binding);
        return { ok: false, status: 'error', reason: 'shop 响应结构缺失' };
      }
      binding.status = 'connected'; binding.last_error = null; await save(binding);
      return { ok: true, status: 'connected' };
    } catch (error) { return fail(reply, error); }
  });

  app.delete('/api/channels/:binding_id', async (request, reply) => {
    const { tenant, actor } = await deps.resolveActor(request, 'administer');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    try {
      const binding = await requireBinding(tenant, bindingId);
      const result = await pool.query('DELETE FROM channel_bindings WHERE tenant_id=$1 AND id=$2', [tenant, binding.id]);
      await audit(tenant, actor, request, 'channel.unbind', 200);
      return { deleted: (result.rowCount ?? 0) > 0 };
    } catch (error) {
      if (error instanceof ChannelError) await audit(tenant, actor, request, 'channel.unbind', error.statusCode);
      return fail(reply, error);
    }
  });

  app.post('/api/channels/hooks/shopify/:binding_id', async (request, reply) => {
    const { binding_id: bindingId } = request.params as { binding_id: string };
    const located = await locateBinding(bindingId);
    if (!located) throw new ApiError(404, '渠道绑定不存在');
    const { tenant, binding } = located;
    const conn = await pool.query<{ client_secret_envelope: string | null }>(
      'SELECT client_secret_envelope FROM oauth_connections WHERE tenant_id=$1 AND id=$2', [tenant, binding.connection_id],
    );
    const envelope = conn.rows[0]?.client_secret_envelope;
    let secret = '';
    try { secret = envelope ? provider.decrypt(envelope) : ''; } catch { secret = ''; }
    if (!secret) throw new ApiError(503, 'Webhook 验签密钥暂不可用');
    const raw = rawBodyOf(request);
    if (raw.length > MAX_WEBHOOK_BODY_BYTES) throw new ApiError(413, 'Webhook 请求体超过 1MB 上限');
    const signature = header(request.headers as Record<string, unknown>, 'x-shopify-hmac-sha256');
    if (!verifyHmac(raw, signature, secret)) throw new ApiError(401, 'Webhook 签名校验失败');
    let data: unknown;
    try { data = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError(400, 'Webhook 请求体不是合法 JSON 对象'); }
    if (!isRecord(data)) throw new ApiError(400, 'Webhook 请求体必须是 JSON 对象');
    let built: ReturnType<typeof buildEnvelope>;
    try { built = buildEnvelope(request.headers as Record<string, unknown>, data); }
    catch (error) { return fail(reply, error); }
    const dup = await pool.query(
      'UPDATE webhook_deliveries SET duplicates = duplicates + 1, updated_at=$3 WHERE tenant_id=$1 AND webhook_id=$2',
      [tenant, built.webhookId, nowIso()],
    );
    if ((dup.rowCount ?? 0) > 0) return { duplicate: true };
    const active = binding.webhook_subscriptions.filter((sub) => sub.topic === built.topic && (sub.enabled ?? true) === true);
    if (!SUPPORTED_TOPICS.has(built.topic) || active.length === 0) return { ignored: true };
    const event = { channel: 'webhook', payload: { shop: built.shop, topic: built.topic, webhookId: built.webhookId, data: built.data } };
    const { reasons, runIds } = await deliverWebhooks(tenant, active, event);
    if (runIds.length === 0) {
      await recordDeadWebhook(tenant, binding.id, built.topic, built.shop, built.webhookId, reasons, built.data);
    } else {
      const now = nowIso();
      await pool.query(
        `INSERT INTO webhook_deliveries (tenant_id, webhook_id, binding_id, topic, shop, status, reasons, payload, duplicates, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'received',$6::jsonb,NULL,0,$7,$7)`,
        [tenant, built.webhookId, binding.id, built.topic, built.shop, JSON.stringify(reasons), now],
      );
    }
    return { received: true };
  });

  app.get('/api/channels/:binding_id/webhooks', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    try { return { items: view(await requireBinding(tenant, bindingId)).webhookSubscriptions }; }
    catch (error) { return fail(reply, error); }
  });

  app.put('/api/channels/:binding_id/webhooks', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    let binding: Binding;
    try { binding = await requireBinding(tenant, bindingId); } catch (error) { return fail(reply, error); }
    const body = isRecord(request.body) ? request.body : {};
    const subs = body.subscriptions;
    const errors: string[] = [];
    if (!Array.isArray(subs)) errors.push('订阅必须是数组');
    else if (subs.length > MAX_WEBHOOK_SUBSCRIPTIONS) errors.push(`订阅数量不能超过 ${MAX_WEBHOOK_SUBSCRIPTIONS} 条`);
    const normalized: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const [index, item] of (Array.isArray(subs) ? subs : []).entries()) {
      if (!isRecord(item)) { errors.push(`第 ${index + 1} 条订阅格式非法`); continue; }
      const topic = item.topic;
      let graphId = item.graphId;
      const enabled = item.enabled ?? true;
      const prefix = `第 ${index + 1} 条订阅`;
      if (typeof topic !== 'string' || !SUPPORTED_TOPICS.has(topic)) errors.push(`${prefix}：不支持的 Webhook topic：${String(topic)}`);
      if (typeof graphId !== 'string' || !graphId.trim()) errors.push(`${prefix}：缺少 graphId`);
      else if (!(await graphExists(tenant, graphId.trim()))) errors.push(`${prefix}：订阅的图不存在：${graphId}`);
      if (typeof enabled !== 'boolean') errors.push(`${prefix}：enabled 必须是布尔值`);
      if (typeof topic === 'string' && typeof graphId === 'string') {
        const key = `${topic}\u0000${graphId.trim()}`;
        if (seen.has(key)) errors.push(`${prefix}：同一 topic 与图的订阅重复：${topic} → ${graphId}`);
        seen.add(key);
      }
      if (typeof graphId === 'string') graphId = graphId.trim();
      normalized.push({ topic, graph_id: graphId, enabled });
    }
    if (errors.length) throw new ApiError(422, errors);
    binding.webhook_subscriptions = normalized;
    await save(binding);
    return { items: view(binding).webhookSubscriptions };
  });

  app.get('/api/channels/:binding_id/inbound-mappings', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    try { return { items: view(await requireBinding(tenant, bindingId)).inboundMappings }; }
    catch (error) { return fail(reply, error); }
  });

  app.put('/api/channels/:binding_id/inbound-mappings', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    let binding: Binding;
    try { binding = await requireBinding(tenant, bindingId); } catch (error) { return fail(reply, error); }
    const body = isRecord(request.body) ? request.body : {};
    const mappings = body.mappings;
    const errors: string[] = [];
    if (!Array.isArray(mappings)) errors.push('映射必须是数组');
    else if (mappings.length > MAX_WEBHOOK_SUBSCRIPTIONS) errors.push(`映射数量不能超过 ${MAX_WEBHOOK_SUBSCRIPTIONS} 条`);
    const normalized: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const [index, item] of (Array.isArray(mappings) ? mappings : []).entries()) {
      const prefix = `第 ${index + 1} 条映射`;
      if (!isRecord(item)) { errors.push(`${prefix}格式非法`); continue; }
      const conversationId = item.conversationId;
      const graphId = item.graphId;
      const agentId = item.agentId;
      const enabled = item.enabled ?? true;
      if (typeof conversationId !== 'string' || !conversationId.trim()) errors.push(`${prefix}：缺少 conversationId`);
      if (typeof graphId !== 'string' || !graphId.trim()) errors.push(`${prefix}：缺少 graphId`);
      else if (!(await graphExists(tenant, graphId.trim()))) errors.push(`${prefix}：映射的图不存在：${graphId}`);
      if (agentId !== undefined && agentId !== null) {
        if (typeof agentId !== 'string' || !agentId.trim()) errors.push(`${prefix}：agentId 必须是非空字符串`);
        else {
          const agent = await pool.query('SELECT 1 FROM agents WHERE tenant_id=$1 AND id=$2', [tenant, agentId.trim()]);
          if (!agent.rows[0]) errors.push(`${prefix}：映射的 agent 不存在：${agentId}`);
        }
      }
      if (typeof enabled !== 'boolean') errors.push(`${prefix}：enabled 必须是布尔值`);
      if (typeof conversationId === 'string' && conversationId.trim()) {
        const key = conversationId.trim();
        if (seen.has(key)) errors.push(`${prefix}：同一会话的映射重复：${key}`);
        seen.add(key);
      }
      normalized.push({
        conversation_id: typeof conversationId === 'string' ? conversationId.trim() : conversationId,
        graph_id: typeof graphId === 'string' ? graphId.trim() : graphId,
        agent_id: typeof agentId === 'string' ? agentId.trim() : null,
        enabled,
      });
    }
    if (errors.length) throw new ApiError(422, errors);
    binding.inbound_mappings = normalized;
    await save(binding);
    return { items: view(binding).inboundMappings };
  });

  app.get('/api/channels/webhooks/dead-letters', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as { topic?: string; bindingId?: string; limit?: string };
    const limit = Math.max(1, Math.min(100, Number.parseInt(query.limit ?? '100', 10) || 100));
    const conditions = ["tenant_id=$1", "status='dead'"];
    const params: unknown[] = [tenant];
    if (query.topic !== undefined) { params.push(query.topic); conditions.push(`topic=$${params.length}`); }
    if (query.bindingId !== undefined) { params.push(query.bindingId); conditions.push(`binding_id=$${params.length}`); }
    params.push(limit);
    const result = await pool.query<{ webhook_id: string; binding_id: string; topic: string; shop: string; reasons: unknown; created_at: string; replayed_at: string | null }>(
      `SELECT webhook_id, binding_id, topic, shop, reasons, created_at, replayed_at FROM webhook_deliveries
       WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`, params,
    );
    return {
      items: result.rows.map((r) => ({
        webhookId: r.webhook_id, bindingId: r.binding_id, topic: r.topic, shop: r.shop,
        reasons: parseJson(r.reasons, []), createdAt: r.created_at, replayedAt: r.replayed_at,
      })),
    };
  });

  app.post('/api/channels/webhooks/dead-letters/:webhook_id/replay', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { webhook_id: webhookId } = request.params as { webhook_id: string };
    const deadResult = await pool.query<{ binding_id: string; topic: string; shop: string; payload: unknown }>(
      "SELECT binding_id, topic, shop, payload FROM webhook_deliveries WHERE tenant_id=$1 AND webhook_id=$2 AND status='dead'",
      [tenant, webhookId],
    );
    const dead = deadResult.rows[0];
    if (!dead) throw new ApiError(404, '死信投递不存在或已处理');
    const binding = await load(tenant, dead.binding_id);
    if (!binding) throw new ApiError(404, '死信所属的渠道绑定不存在');
    const active = binding.webhook_subscriptions.filter((sub) => sub.topic === dead.topic && (sub.enabled ?? true) === true);
    if (!SUPPORTED_TOPICS.has(dead.topic) || active.length === 0) return { webhookId, status: 'ignored', reasons: [] };
    const data = typeof dead.payload === 'string' ? JSON.parse(dead.payload) as Record<string, unknown> : (isRecord(dead.payload) ? dead.payload : {});
    const event = { channel: 'webhook', payload: { shop: dead.shop, topic: dead.topic, webhookId, data } };
    const { reasons, runIds } = await deliverWebhooks(tenant, active, event);
    if (runIds.length > 0) {
      const stamp = nowIso();
      await pool.query(
        "UPDATE webhook_deliveries SET status='received', reasons='[]'::jsonb, replayed_at=$3, updated_at=$3 WHERE tenant_id=$1 AND webhook_id=$2",
        [tenant, webhookId, stamp],
      );
      return { webhookId, status: 'received', reasons: [], runIds };
    }
    await pool.query(
      "UPDATE webhook_deliveries SET reasons=$3::jsonb, replayed_at=$4, updated_at=$4 WHERE tenant_id=$1 AND webhook_id=$2 AND status='dead'",
      [tenant, webhookId, JSON.stringify(reasons), nowIso()],
    );
    return { webhookId, status: 'dead', reasons };
  });

  app.delete('/api/channels/webhooks/dead-letters/:webhook_id', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { webhook_id: webhookId } = request.params as { webhook_id: string };
    const result = await pool.query('DELETE FROM webhook_deliveries WHERE tenant_id=$1 AND webhook_id=$2', [tenant, webhookId]);
    return { deleted: (result.rowCount ?? 0) > 0 };
  });

  app.get('/api/channels/webhooks/metrics', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query<{ topic: string; status: string; n: string; dups: string | null }>(
      'SELECT topic, status, COUNT(*) AS n, SUM(duplicates) AS dups FROM webhook_deliveries WHERE tenant_id=$1 GROUP BY topic, status', [tenant],
    );
    const byTopic: Record<string, { received: number; dead: number; duplicates: number }> = {};
    for (const row of result.rows) {
      const bucket = (byTopic[row.topic] ??= { received: 0, dead: 0, duplicates: 0 });
      if (row.status === 'received' || row.status === 'dead') bucket[row.status] = Number(row.n);
      bucket.duplicates = Number(row.dups ?? 0);
    }
    const totals = { received: 0, dead: 0, duplicates: 0 };
    for (const bucket of Object.values(byTopic)) {
      totals.received += bucket.received; totals.dead += bucket.dead; totals.duplicates += bucket.duplicates;
    }
    return { byTopic, totals };
  });

  app.post('/api/channels/inbound/:binding_id', async (request) => {
    const { binding_id: bindingId } = request.params as { binding_id: string };
    const located = await locateBinding(bindingId);
    if (!located) throw new ApiError(404, '渠道绑定不存在');
    const { tenant, binding } = located;
    const raw = rawBodyOf(request);
    if (raw.length > MAX_WEBHOOK_BODY_BYTES) throw new ApiError(413, '入站请求体超过 1MB 上限');
    const secret = typeof binding.config.inbound_secret === 'string' ? binding.config.inbound_secret : '';
    const inboundAudit = async (action: string, metadata: Record<string, unknown>) => {
      try {
        const seqResult = await pool.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
        const seq = Number(seqResult.rows[0]?.seq);
        await pool.query(
          `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
           VALUES ($1,$2,$3,'system',$4,200,$5,$6,$7)`,
          [tenant, `aud-${seq}`, seq, action, JSON.stringify(metadata), request.ip ?? '', nowIso()],
        );
      } catch { /* ignore */ }
    };
    if (!secret) {
      await inboundAudit('channel.inbound_secret_missing', { bindingId });
      throw new ApiError(403, '渠道绑定未配置入站验签密钥，拒绝受理');
    }
    const clientKey = request.ip || 'unknown';
    const current = limiter.get(clientKey);
    const now = Date.now();
    if (current && current.resetAt > now && current.failures >= 10) {
      await inboundAudit('channel.inbound_rate_limited', { bindingId });
      throw new ApiError(429, '验签失败过于频繁，请稍后再试');
    }
    const signature = header(request.headers as Record<string, unknown>, 'x-inbound-signature');
    if (!verifyHmac(raw, signature, secret)) {
      const bucket = current && current.resetAt > now ? current : { failures: 0, resetAt: now + 60_000 };
      bucket.failures += 1;
      limiter.set(clientKey, bucket);
      await inboundAudit('channel.inbound_signature_failed', { bindingId });
      throw new ApiError(401, '入站签名校验失败');
    }
    limiter.delete(clientKey);
    let data: unknown;
    try { data = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError(400, '入站请求体不是合法 JSON 对象'); }
    if (!isRecord(data)) throw new ApiError(400, '入站请求体必须是 JSON 对象');
    const messageId = data.messageId ?? data.message_id;
    const conversationId = data.conversationId ?? data.conversation_id;
    const channel = data.channel ?? 'fake';
    const payload = data.data ?? data;
    if (!messageId || !conversationId) throw new ApiError(400, '入站消息缺少 messageId / conversationId');
    const msgId = String(messageId); const convId = String(conversationId); const chan = String(channel);
    const dup = await pool.query(
      'UPDATE inbound_deliveries SET duplicates = duplicates + 1, updated_at=$3 WHERE tenant_id=$1 AND message_id=$2',
      [tenant, msgId, nowIso()],
    );
    if ((dup.rowCount ?? 0) > 0) return { duplicate: true };
    await inboundAudit('channel.inbound_received', { bindingId, messageId: msgId, conversationId: convId });
    const mapping = binding.inbound_mappings.find((m) => m.conversation_id === convId && (m.enabled ?? true) === true);
    const recordDeadInbound = async (reasons: Array<Record<string, string>>) => {
      const stamp = nowIso();
      await pool.query(
        `INSERT INTO inbound_deliveries (tenant_id, message_id, binding_id, channel, conversation_id, status,
           reasons, payload, duplicates, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'dead',$6::jsonb,$7::jsonb,0,$8,$8)`,
        [tenant, msgId, bindingId, chan, convId, JSON.stringify(reasons), JSON.stringify(payload), stamp],
      );
    };
    if (!mapping || !mapping.graph_id) {
      await recordDeadInbound([{ code: mapping ? 'MISSING_GRAPH_ID' : 'NO_MAPPING' }]);
      return { deadLetter: true, messageId: msgId };
    }
    const graphId = String(mapping.graph_id);
    if (!(await hasPublishedVersion(tenant, graphId))) {
      await recordDeadInbound([{ code: 'NO_PUBLISHED_VERSION' }]);
      return { deadLetter: true, messageId: msgId };
    }
    const agentId = typeof mapping.agent_id === 'string' ? mapping.agent_id : '';
    try {
      const triggered = await triggerPublishedGraph(tenant, graphId, {
        channel: 'im', payload: { conversationId: convId, messageId: msgId, channel: chan, data: isRecord(payload) ? payload : {} },
      }, agentId);
      const stamp = nowIso();
      await pool.query(
        `INSERT INTO inbound_deliveries (tenant_id, message_id, binding_id, channel, conversation_id, status,
           reasons, payload, duplicates, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'received','[]'::jsonb,$6::jsonb,0,$7,$7)`,
        [tenant, msgId, bindingId, chan, convId, JSON.stringify(payload ?? {}), stamp],
      );
      return { received: true, runId: triggered.runId, agentId };
    } catch {
      await recordDeadInbound([{ code: 'TRIGGER_FAILED' }]);
      return { deadLetter: true, messageId: msgId };
    }
  });

  app.get('/api/channels/inbound/dead-letters', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as { channel?: string; bindingId?: string; limit?: string };
    const limit = Math.max(1, Math.min(100, Number.parseInt(query.limit ?? '100', 10) || 100));
    const conditions = ["tenant_id=$1", "status='dead'"];
    const params: unknown[] = [tenant];
    if (query.channel !== undefined) { params.push(query.channel); conditions.push(`channel=$${params.length}`); }
    if (query.bindingId !== undefined) { params.push(query.bindingId); conditions.push(`binding_id=$${params.length}`); }
    params.push(limit);
    const result = await pool.query<{ message_id: string; binding_id: string; channel: string; conversation_id: string; reasons: unknown; created_at: string; replayed_at: string | null }>(
      `SELECT message_id, binding_id, channel, conversation_id, reasons, created_at, replayed_at FROM inbound_deliveries
       WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`, params,
    );
    return {
      items: result.rows.map((r) => ({
        messageId: r.message_id, bindingId: r.binding_id, channel: r.channel, conversationId: r.conversation_id,
        reasons: parseJson(r.reasons, []), createdAt: r.created_at, replayedAt: r.replayed_at,
      })),
    };
  });

  app.post('/api/channels/inbound/dead-letters/:message_id/replay', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { message_id: messageId } = request.params as { message_id: string };
    const deadResult = await pool.query<{ binding_id: string; conversation_id: string; channel: string; payload: unknown }>(
      "SELECT binding_id, conversation_id, channel, payload FROM inbound_deliveries WHERE tenant_id=$1 AND message_id=$2 AND status='dead'",
      [tenant, messageId],
    );
    const dead = deadResult.rows[0];
    if (!dead) throw new ApiError(404, '死信投递不存在或已处理');
    const binding = await load(tenant, dead.binding_id);
    if (!binding) throw new ApiError(404, '死信所属的渠道绑定不存在');
    const mapping = binding.inbound_mappings.find((m) => m.conversation_id === dead.conversation_id && (m.enabled ?? true) === true);
    let reasons: Array<Record<string, string>> = [];
    if (!mapping || !mapping.graph_id) reasons = [{ code: mapping ? 'MISSING_GRAPH_ID' : 'NO_MAPPING' }];
    else if (!(await hasPublishedVersion(tenant, String(mapping.graph_id)))) reasons = [{ code: 'NO_PUBLISHED_VERSION' }];
    if (reasons.length === 0 && mapping?.graph_id) {
      const agentId = typeof mapping.agent_id === 'string' ? mapping.agent_id : '';
      const payload = typeof dead.payload === 'string' ? JSON.parse(dead.payload) : (isRecord(dead.payload) ? dead.payload : {});
      try {
        const triggered = await triggerPublishedGraph(tenant, String(mapping.graph_id), {
          channel: 'im', payload: { conversationId: dead.conversation_id, messageId, channel: dead.channel, data: payload },
        }, agentId);
        const stamp = nowIso();
        await pool.query(
          "UPDATE inbound_deliveries SET status='received', reasons='[]'::jsonb, replayed_at=$3, updated_at=$3 WHERE tenant_id=$1 AND message_id=$2",
          [tenant, messageId, stamp],
        );
        return { messageId, status: 'received', received: true, runId: triggered.runId, agentId };
      } catch { reasons = [{ code: 'TRIGGER_FAILED' }]; }
    }
    await pool.query(
      "UPDATE inbound_deliveries SET reasons=$3::jsonb, replayed_at=$4, updated_at=$4 WHERE tenant_id=$1 AND message_id=$2 AND status='dead'",
      [tenant, messageId, JSON.stringify(reasons), nowIso()],
    );
    return { messageId, status: 'dead', deadLetter: true, reasons };
  });

  app.delete('/api/channels/inbound/dead-letters/:message_id', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { message_id: messageId } = request.params as { message_id: string };
    const result = await pool.query('DELETE FROM inbound_deliveries WHERE tenant_id=$1 AND message_id=$2', [tenant, messageId]);
    return { deleted: (result.rowCount ?? 0) > 0 };
  });

  app.get('/api/channels/inbound/metrics', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query<{ channel: string; status: string; n: string; dups: string | null }>(
      'SELECT channel, status, COUNT(*) AS n, SUM(duplicates) AS dups FROM inbound_deliveries WHERE tenant_id=$1 GROUP BY channel, status', [tenant],
    );
    const byChannel: Record<string, { received: number; dead: number; duplicates: number }> = {};
    for (const row of result.rows) {
      const bucket = (byChannel[row.channel] ??= { received: 0, dead: 0, duplicates: 0 });
      if (row.status === 'received' || row.status === 'dead') bucket[row.status] = Number(row.n);
      bucket.duplicates = Number(row.dups ?? 0);
    }
    const totals = { received: 0, dead: 0, duplicates: 0 };
    for (const bucket of Object.values(byChannel)) {
      totals.received += bucket.received; totals.dead += bucket.dead; totals.duplicates += bucket.duplicates;
    }
    return { byChannel, totals };
  });

  app.get('/api/channels/inbound/sessions/:conversation_id', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { conversation_id: conversationId } = request.params as { conversation_id: string };
    const result = await pool.query<{ payload: unknown; created_at: string; message_id: string; channel: string }>(
      "SELECT message_id, channel, payload, created_at FROM inbound_deliveries WHERE tenant_id=$1 AND conversation_id=$2 AND status='received' ORDER BY created_at",
      [tenant, conversationId],
    );
    return {
      conversationId,
      items: result.rows.map((r) => ({
        role: 'user', conversation_id: conversationId, messageId: r.message_id, channel: r.channel,
        data: parseJson(r.payload, {}), createdAt: r.created_at,
      })),
    };
  });

  const remoteWebhooks = async (binding: Binding) => {
    const token = await decryptedToken(binding.tenant_id, binding.connection_id);
    if (!token) { await markTokenMissing(binding); throw new ChannelError('CHANNEL_TOKEN_UNAVAILABLE', '绑定连接未完成授权或令牌不可用'); }
    return shopRequest(binding, 'GET', '/webhooks.json?limit=250');
  };

  app.get('/api/channels/:binding_id/remote-webhooks', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    try {
      const binding = await requireBinding(tenant, bindingId);
      const result = await remoteWebhooks(binding);
      if (result.error) {
        if (result.status === 401 || result.status === 403) {
          binding.status = 'error'; binding.last_error = result.error; await save(binding);
          return { items: [], error: 'CHANNEL_UPSTREAM_UNAUTHORIZED' };
        }
        throw new ChannelError(result.status === 422 ? 'CHANNEL_ALREADY_REGISTERED' : 'CHANNEL_REQUEST_FAILED', result.error, result.status >= 400 ? result.status : 400);
      }
      const hooks = Array.isArray(result.data?.webhooks) ? result.data.webhooks : null;
      if (!hooks) throw new ChannelError('CHANNEL_WEBHOOKS_SHAPE_INVALID', 'webhooks 响应结构缺失');
      return { items: hooks.filter(isRecord).map((w) => ({ remoteId: String(w.id), topic: w.topic, address: w.address })) };
    } catch (error) { return fail(reply, error); }
  });

  app.post('/api/channels/:binding_id/remote-webhooks', async (request, reply) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const { binding_id: bindingId } = request.params as { binding_id: string };
    const body = isRecord(request.body) ? request.body : {};
    try {
      const binding = await requireBinding(tenant, bindingId);
      if (typeof body.topic !== 'string' || !SUPPORTED_TOPICS.has(body.topic)) {
        throw new ChannelError('CHANNEL_INVALID_PARAMETER', `不支持的 Webhook topic：${String(body.topic)}`, 422);
      }
      const publicUrl = (readSecret('ATLAS_PUBLIC_URL') || 'http://localhost:8000').replace(/\/+$/, '');
      const address = `${publicUrl}/api/channels/hooks/shopify/${binding.id}`;
      if (!address.startsWith('https://')) throw new ChannelError('CHANNEL_INVALID_PARAMETER', '回调地址必须为 HTTPS，请配置 ATLAS_PUBLIC_URL', 422);
      const token = await decryptedToken(binding.tenant_id, binding.connection_id);
      if (!token) { await markTokenMissing(binding); throw new ChannelError('CHANNEL_TOKEN_UNAVAILABLE', '绑定连接未完成授权或令牌不可用'); }
      const result = await shopRequest(binding, 'POST', '/webhooks.json');
      if (result.error) {
        if (result.status === 401 || result.status === 403) { binding.status = 'error'; binding.last_error = result.error; await save(binding); }
        throw new ChannelError(result.status === 422 ? 'CHANNEL_ALREADY_REGISTERED' : 'CHANNEL_UPSTREAM_STATUS_ERROR', result.error, result.status === 422 ? 409 : 400);
      }
      await audit(tenant, actor, request, 'channel.webhook.register', 201);
      const hook = isRecord(result.data?.webhook) ? result.data.webhook : {};
      return reply.code(201).send({ remoteId: String(hook.id ?? ''), topic: body.topic, address });
    } catch (error) {
      if (error instanceof ChannelError) await audit(tenant, actor, request, 'channel.webhook.register', error.statusCode);
      return fail(reply, error);
    }
  });

  app.delete('/api/channels/:binding_id/remote-webhooks/*', async (request, reply) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const params = request.params as { binding_id: string; '*': string };
    const bindingId = params.binding_id; const topic = params['*'];
    try {
      const binding = await requireBinding(tenant, bindingId);
      if (!SUPPORTED_TOPICS.has(topic)) throw new ChannelError('CHANNEL_INVALID_PARAMETER', `不支持的 Webhook topic：${topic}`, 422);
      const publicUrl = (readSecret('ATLAS_PUBLIC_URL') || 'http://localhost:8000').replace(/\/+$/, '');
      const address = `${publicUrl}/api/channels/hooks/shopify/${binding.id}`;
      const listed = await remoteWebhooks(binding);
      if (listed.error) throw new ChannelError('CHANNEL_REQUEST_FAILED', listed.error);
      const hooks = Array.isArray(listed.data?.webhooks) ? listed.data.webhooks.filter(isRecord) : [];
      const target = hooks.find((w) => w.topic === topic && w.address === address);
      if (!target) return { deleted: false };
      const removed = await shopRequest(binding, 'DELETE', `/webhooks/${String(target.id)}.json`);
      if (removed.error) throw new ChannelError('CHANNEL_REQUEST_FAILED', removed.error);
      await audit(tenant, actor, request, 'channel.webhook.unregister', 200);
      return { deleted: true };
    } catch (error) {
      if (error instanceof ChannelError) await audit(tenant, actor, request, 'channel.webhook.unregister', error.statusCode);
      return fail(reply, error);
    }
  });
}