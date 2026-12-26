import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { EgressDenied, localFixturePermit, validateEgressUrlAsync } from '../security/egress.js';
import type { Capability } from '../templates/routes.js';
import { chatCompletion, extractJson, LlmError } from '../llm/gateway.js';
import { randomUUID } from 'node:crypto';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface DraftRow {
  draft_id: string; definition: unknown; decision_status: string | null; reachability: unknown;
  created_at: string; decided_at: string | null; updated_at: string;
}

const ALLOWED_AUTH = new Set(['none', 'header', 'query']);
const ALLOWED_PERM = new Set(['read', 'write', 'delete', 'financial']);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const SELECT = 'draft_id, definition, decision_status, reachability, created_at, decided_at, updated_at';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function loads<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') { try { return JSON.parse(raw) as T; } catch { return fallback; } }
  return raw as T;
}

function rowView(row: DraftRow): Record<string, unknown> {
  return {
    draft_id: row.draft_id,
    definition: loads(row.definition, {}),
    decision_status: row.decision_status,
    reachability: loads(row.reachability, null),
    created_at: row.created_at,
    decided_at: row.decided_at,
    updated_at: row.updated_at,
  };
}

function validateSchemaSubset(schema: unknown, field: string, root: string): void {
  if (!isRecord(schema)) throw new Error(`${field} 必须是对象`);
  const type = schema.type;
  if (type === undefined || type !== root) throw new Error(`${field} 根 type 必须为 ${root}`);
  const allowed = new Set(['type', 'properties', 'required', 'items', 'enum', 'description', 'default', 'additionalProperties', 'anyOf', 'oneOf']);
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key)) throw new Error(`${field} 含非法 schema keyword：${key}`);
  }
  const supportedTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
  const checkNode = (node: unknown, name: string): void => {
    if (!isRecord(node)) throw new Error(`${name} 必须是对象`);
    for (const key of Object.keys(node)) if (!allowed.has(key)) throw new Error(`${name} 含非法 schema keyword：${key}`);
    if (node.type !== undefined && (typeof node.type !== 'string' || !supportedTypes.has(node.type))) {
      throw new Error(`${name}.type 非法`);
    }
    if (node.properties !== undefined) {
      if (!isRecord(node.properties)) throw new Error(`${name}.properties 必须是对象`);
      for (const [key, child] of Object.entries(node.properties)) checkNode(child, `${name}.properties.${key}`);
    }
    if (node.items !== undefined) checkNode(node.items, `${name}.items`);
  };
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) throw new Error(`${field}.properties 必须是对象`);
    for (const [key, child] of Object.entries(schema.properties)) checkNode(child, `${field}.properties.${key}`);
  }
  if (schema.items !== undefined) checkNode(schema.items, `${field}.items`);
}

function validateDefinition(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new ApiError(422, '适配器定义必须是对象');
  const requireField = (obj: Record<string, unknown>, key: string): string => {
    const value = obj[key];
    if (typeof value !== 'string' || !value.trim()) throw new ApiError(422, `适配器定义缺少字段：${key}`);
    return value;
  };
  const name = requireField(raw, 'name');
  const description = requireField(raw, 'description');
  const baseUrl = requireField(raw, 'base_url');
  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    throw new ApiError(422, 'base_url 必须以 http(s):// 开头');
  }
  const authType = String(raw.auth_type ?? 'none').toLowerCase();
  if (!ALLOWED_AUTH.has(authType)) throw new ApiError(422, `auth_type 非法：'${authType}'`);
  const permission = String(raw.permission ?? 'read').toLowerCase();
  if (!ALLOWED_PERM.has(permission)) throw new ApiError(422, `permission 非法：'${permission}'`);
  const caps = raw.capabilities;
  if (!Array.isArray(caps) || caps.length === 0) throw new ApiError(422, '适配器定义至少需要一条 capability（capabilities 不能为空）');
  const capabilities = caps.map((cap, index) => {
    if (!isRecord(cap)) throw new ApiError(422, `capabilities[${index}] 必须是对象`);
    const capName = requireField(cap, 'name');
    const capDesc = requireField(cap, 'description');
    const method = String(cap.method ?? 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) throw new ApiError(422, `capabilities[${index}].method 非法：'${method}'`);
    const path = requireField(cap, 'path');
    if (!path.startsWith('/')) throw new ApiError(422, `capabilities[${index}].path 必须以 / 开头：'${path}'`);
    const capPerm = String(cap.permission ?? 'read').toLowerCase();
    if (!ALLOWED_PERM.has(capPerm)) throw new ApiError(422, `capabilities[${index}].permission 非法：'${capPerm}'`);
    const inputSchema = cap.input_schema ?? {};
    const outputSchema = cap.output_schema ?? {};
    if (!isRecord(inputSchema) || !isRecord(outputSchema)) {
      throw new ApiError(422, `capabilities[${index}] 的 input/output schema 必须是对象`);
    }
    try {
      if (Object.keys(inputSchema).length) validateSchemaSubset(inputSchema, 'input_schema', 'object');
      if (Object.keys(outputSchema).length) validateSchemaSubset(outputSchema, 'output_schema', 'object');
    } catch (error) {
      throw new ApiError(422, `capabilities[${index}] schema 形状非法：${(error as Error).message}`);
    }
    return { name: capName, description: capDesc, method, path, input_schema: inputSchema, output_schema: outputSchema,
      permission: capPerm, is_idempotent: Boolean(cap.is_idempotent ?? false) };
  });
  return { name, description, base_url: baseUrl, auth_type: authType, permission, capabilities };
}

const DEFAULT_ADAPTERS = [
  { id: 'http', type: 'api', healthy: true, tools: [{
    name: 'request', description: '发起通用 HTTP 请求（任何 HTTP 响应均为成功，按 status 判分支）',
    permission: 'write', idempotent: false, input_schema: {}, output_schema: {} }] },
  { id: 'message', type: 'message', healthy: true, tools: [{
    name: 'send', description: '发送消息：email/webhook/dingtalk/wecom/feishu 真实投递（IM 与 webhook 单 URL、过 SSRF 校验），其余渠道仅进程内记录；群发上限 20',
    permission: 'write', idempotent: false, input_schema: {}, output_schema: {} }] },
  { id: 'memory', type: 'memory', healthy: true, tools: [
    { name: 'remember', description: '记住一条长期事实（fact）或用户偏好（preference），供后续运行语义检索',
      permission: 'write', idempotent: false, input_schema: {}, output_schema: {} },
    { name: 'recall', description: '按自然语言/关键词语义检索本租户长期记忆，返回最相关的若干条（无命中返空）',
      permission: 'read', idempotent: true, input_schema: {}, output_schema: {} },
  ] },
];

export function registerAdapterRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  const getDraft = async (tenant: string, draftId: string): Promise<DraftRow | null> => {
    const result = await pool.query<DraftRow>(`SELECT ${SELECT} FROM adapter_drafts WHERE tenant_id=$1 AND draft_id=$2`, [tenant, draftId]);
    return result.rows[0] ?? null;
  };

  app.post('/api/adapter-drafts', async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const body = request.body;
    if (!isRecord(body) || typeof body.prompt !== 'string' || body.prompt.length < 1) {
      throw new ApiError(422, [{ loc: ['body', 'prompt'], msg: 'String should have at least 1 character' }]);
    }
    let definition: Record<string, unknown>;
    try {
      const content = await chatCompletion([
        { role: 'system', content: '你是 Atlas HTTP 适配器生成器。根据描述输出 JSON 定义：{"name":"...","description":"...","base_url":"https://...","auth_type":"none|header|query","permission":"read|write|delete|financial","capabilities":[{"name":"...","description":"...","method":"GET|POST|PUT|PATCH|DELETE","path":"/...","permission":"read|write","is_idempotent":false,"input_schema":{"type":"object","properties":{}},"output_schema":{"type":"object","properties":{}}}]}。只输出 JSON。' },
        { role: 'user', content: body.prompt as string },
      ], { jsonMode: true });
      const parsed = extractJson(content);
      definition = validateDefinition(parsed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ApiError(422, `生成适配器草稿时 LLM 调用失败：${detail}`);
    }
    const draftId = `ad-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO adapter_drafts (tenant_id, draft_id, name, definition, decision_status, reachability, created_at, decided_at, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,NULL,NULL,$5,NULL,$5)`,
      [tenant, draftId, String(definition.name), JSON.stringify(definition), now],
    );
    await pool.query(`INSERT INTO audit_logs (tenant_id, actor, action, status_code, path, ip) VALUES ($1,$2,'adapter_draft.create',200,'/api/adapter-drafts','')`,
      [tenant, actor]).catch(() => undefined);
    return rowView((await getDraft(tenant, draftId))!);
  });

  app.post('/api/adapter-drafts/:draft_id/dry-run', async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const { draft_id: draftId } = request.params as { draft_id: string };
    const row = await getDraft(tenant, draftId);
    if (!row) throw new ApiError(404, `适配器草稿不存在：${draftId}`);
    const definition = loads<Record<string, unknown>>(row.definition, {});
    const baseUrl = typeof definition.base_url === 'string' ? definition.base_url : '';
    let ok = false; let reason = 'base_url 为空';
    if (baseUrl) {
      const target = new URL('/', baseUrl).toString();
      try {
        await validateEgressUrlAsync(target, { permitCidrs: localFixturePermit() });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const response = await fetch(target, { method: 'GET', signal: controller.signal, redirect: 'manual' });
          ok = response.status >= 200 && response.status < 300;
          reason = ok ? '' : `HTTP ${response.status}`;
        } finally { clearTimeout(timer); }
      } catch (error) {
        if (error instanceof EgressDenied) reason = `EgressBlocked: ${error.message}`;
        else reason = `HttpApiCallError: ${(error as Error).message}`;
      }
    }
    const payload = { checkedAt: new Date().toISOString(), ok, reason };
    await pool.query(
      `UPDATE adapter_drafts SET reachability=$3::jsonb, updated_at=$4 WHERE tenant_id=$1 AND draft_id=$2`,
      [tenant, draftId, JSON.stringify(payload), new Date().toISOString()],
    );
    await pool.query(`INSERT INTO audit_logs (tenant_id, actor, action, status_code, path, ip) VALUES ($1,$2,'adapter_draft.dry_run',200,$3,'')`,
      [tenant, actor, `/api/adapter-drafts/${draftId}/dry-run`]).catch(() => undefined);
    return rowView((await getDraft(tenant, draftId))!);
  });

  app.put('/api/adapter-drafts/:draft_id/decision', async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'administer');
    const { draft_id: draftId } = request.params as { draft_id: string };
    const body = request.body;
    if (!isRecord(body)) throw new ApiError(422, [{ loc: ['body'], msg: 'Input should be a valid dictionary' }]);
    if (body.decision !== 'adopted' && body.decision !== 'dismissed') {
      throw new ApiError(422, [{ loc: ['body', 'decision'], msg: "Input should be 'adopted' or 'dismissed'" }]);
    }
    if (body.authConfirmed !== undefined && typeof body.authConfirmed !== 'boolean') {
      throw new ApiError(422, [{ loc: ['body', 'authConfirmed'], msg: 'Input should be a valid boolean' }]);
    }
    const decision = body.decision;
    const authConfirmed = body.authConfirmed === true;
    const row = await getDraft(tenant, draftId);
    if (!row) throw new ApiError(404, `适配器草稿不存在：${draftId}`);
    const definition = loads<Record<string, unknown>>(row.definition, {});
    const authType = typeof definition.auth_type === 'string' ? definition.auth_type : 'none';
    if (decision === 'adopted' && authType !== 'none' && !authConfirmed) {
      throw new ApiError(422, 'auth_type 非 none 的适配器执行需要凭据，须 admin 显式确认（authConfirmed=true）');
    }
    const now = new Date().toISOString();
    await pool.query(
      `UPDATE adapter_drafts SET decision_status=$3, decided_at=$4, updated_at=$4 WHERE tenant_id=$1 AND draft_id=$2`,
      [tenant, draftId, decision, now],
    );
    await pool.query(`INSERT INTO audit_logs (tenant_id, actor, action, status_code, path, ip) VALUES ($1,$2,'adapter_draft.decide',200,$3,'')`,
      [tenant, actor, `/api/adapter-drafts/${draftId}/decision`]).catch(() => undefined);
    return rowView((await getDraft(tenant, draftId))!);
  });

  app.get('/api/adapter-drafts', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const rows = await pool.query<DraftRow>(
      `SELECT ${SELECT} FROM adapter_drafts WHERE tenant_id=$1 ORDER BY created_at DESC`, [tenant]);
    return { items: rows.rows.map(rowView) };
  });

  app.get('/api/adapters', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const adapters = DEFAULT_ADAPTERS.map((adapter) => ({ ...adapter, tools: adapter.tools.map((tool) => ({ ...tool })) }));
    const drafts = await pool.query<DraftRow>(
      `SELECT ${SELECT} FROM adapter_drafts WHERE tenant_id=$1 AND decision_status='adopted' ORDER BY created_at DESC`, [tenant]);
    for (const row of drafts.rows) {
      const definition = loads<Record<string, unknown>>(row.definition, {});
      const caps = Array.isArray(definition.capabilities) ? definition.capabilities : [];
      adapters.push({
        id: `generated:${row.draft_id}`,
        type: 'api',
        healthy: true,
        tools: caps.filter(isRecord).map((cap) => ({
          name: String(cap.name ?? ''), description: String(cap.description ?? ''),
          permission: String(cap.permission ?? 'read'), idempotent: Boolean(cap.is_idempotent ?? false),
          input_schema: cap.input_schema ?? {}, output_schema: cap.output_schema ?? {},
        })),
      });
    }
    return adapters;
  });
}
