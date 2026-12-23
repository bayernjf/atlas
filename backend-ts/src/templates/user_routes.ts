import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { validateEgressUrlAsync } from '../security/egress.js';
import type { Capability } from './routes.js';
import {
  CATALOG_TEMPLATES, getCatalogTemplate, localizeCatalog, matchesTemplateQuery,
  parseGraphForTemplate, resolveLocale, validateInstantiateValues, validateTemplateParams,
  type CatalogTemplate,
} from './user.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface UserTemplateRow {
  id: string; name: string; description: string; tags: unknown; category: unknown;
  graph: unknown; created_at: string; version: number; updated_at: unknown; usage_count: number; params: unknown;
}

const MAX_IMPORT_BYTES = 262144;
const SELECT_COLS = 'id, name, description, tags, category, graph, created_at, version, updated_at, usage_count, params';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(value: unknown): unknown {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return value; } }
  return value;
}

function toUserTemplate(row: UserTemplateRow): Record<string, unknown> {
  const tags = parseJson(row.tags);
  const category = row.category;
  const graph = parseJson(row.graph);
  const params = parseJson(row.params);
  return {
    id: row.id, name: row.name, description: row.description,
    tags: Array.isArray(tags) ? tags : [], category: category === null || category === undefined ? '' : String(category),
    graph: isRecord(graph) ? graph : {}, created_at: row.created_at, version: Number(row.version),
    updated_at: row.updated_at === null || row.updated_at === undefined ? '' : String(row.updated_at),
    usage_count: Number(row.usage_count), params: isRecord(params) ? params : {},
  };
}

async function getUserTemplate(pool: Pool, tenant: string, id: string): Promise<Record<string, unknown> | null> {
  const result = await pool.query<UserTemplateRow>(
    `SELECT ${SELECT_COLS} FROM user_templates WHERE tenant_id = $1 AND id = $2`, [tenant, id],
  );
  return result.rows[0] ? toUserTemplate(result.rows[0]) : null;
}

function validateNameAndMeta(nameRaw: unknown, descriptionRaw: unknown): { name: string; description: string } {
  if (typeof nameRaw !== 'string' || nameRaw.length < 1 || nameRaw.length > 60) {
    throw new ApiError(422, '模板名称长度须在 1-60 字符之间');
  }
  const name = nameRaw.trim();
  if (!name) throw new ApiError(422, '模板名称不能为空');
  const description = typeof descriptionRaw === 'string' ? descriptionRaw : '';
  if (description.length > 200) throw new ApiError(422, '模板描述长度须在 200 字符以内');
  return { name, description };
}

function normalizeTags(raw: unknown, max: number): string[] {
  const tagsRaw = raw === undefined || raw === null ? [] : raw;
  if (!Array.isArray(tagsRaw) || tagsRaw.length > max) throw new ApiError(422, `标签须为列表且不超过 ${max} 个`);
  const tags = tagsRaw.map((tag) => String(tag).trim());
  for (const tag of tags) if (tag.length < 1 || tag.length > 20) throw new ApiError(422, '标签长度须在 1-20 字符之间');
  return tags;
}

function normalizeCategory(raw: unknown): string {
  const category = typeof raw === 'string' ? raw.trim() : '';
  if (category.length > 30) throw new ApiError(422, '分类长度须在 30 字符以内');
  return category;
}

function checkGraph(raw: unknown): Record<string, unknown> {
  try {
    parseGraphForTemplate(raw);
  } catch (error) {
    throw new ApiError(422, error instanceof Error ? error.message : String(error));
  }
  return raw as Record<string, unknown>;
}

function validateParamsOrThrow(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new ApiError(422, '参数声明必须是对象');
  const errors = validateTemplateParams(raw);
  if (errors.length) throw new ApiError(422, errors.join('；'));
  return raw;
}

export function registerUserTemplateRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/templates', { schema: { operationId: 'template_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const q = String(query.q ?? '').trim().toLowerCase();
    const locale = resolveLocale(request.headers['accept-language']);
    const items: Array<Record<string, unknown>> = [];
    for (const template of CATALOG_TEMPLATES) {
      const localized = localizeCatalog(template, locale);
      if (!matchesTemplateQuery(localized as unknown as Record<string, unknown>, q)) continue;
      items.push({
        id: localized.id, name: localized.name, description: localized.description,
        tags: localized.tags, category: localized.category,
        node_count: Array.isArray(localized.graph.nodes) ? localized.graph.nodes.length : 0,
        source: 'catalog', deletable: false, version: 1,
      });
    }
    const result = await pool.query<UserTemplateRow>(
      `SELECT ${SELECT_COLS} FROM user_templates WHERE tenant_id = $1 ORDER BY seq DESC`, [tenant],
    );
    for (const row of result.rows) {
      const template = toUserTemplate(row);
      if (!matchesTemplateQuery(template, q)) continue;
      const graph = template.graph as Record<string, unknown>;
      items.push({
        id: template.id, name: template.name, description: template.description,
        tags: template.tags, category: template.category,
        node_count: Array.isArray(graph.nodes) ? graph.nodes.length : 0,
        source: 'user', deletable: true, created_at: template.created_at,
        version: template.version, updated_at: template.updated_at, usage_count: template.usage_count,
      });
    }
    return { items };
  });

  app.post('/api/templates', { schema: { operationId: 'template_create' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const body = isRecord(request.body) ? request.body : {};
    const { name, description } = validateNameAndMeta(body.name, body.description);
    const tags = normalizeTags(body.tags, 8);
    const category = normalizeCategory(body.category);
    const params = body.params === undefined ? {} : validateParamsOrThrow(body.params);
    const graph = checkGraph(body.graph);
    const paramsJson = JSON.stringify(params);
    const tagsJson = JSON.stringify(tags);
    const graphJson = JSON.stringify(graph);
    const now = new Date().toISOString();
    const client = await pool.connect();
    let id = '';
    try {
      await client.query('BEGIN');
      const last = await client.query<{ seq: number | string }>(
        `SELECT seq FROM user_templates WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1 FOR UPDATE`, [tenant],
      );
      const seq = (last.rows[0] ? Number(last.rows[0].seq) : 0) + 1;
      id = `utpl-${seq}`;
      await client.query(
        `INSERT INTO user_templates (tenant_id, id, seq, name, description, tags, category, graph,
           created_at, version, updated_at, usage_count, params)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, 1, $9, 0, $10::jsonb)`,
        [tenant, id, seq, name, description, tagsJson, category, graphJson, now, paramsJson],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const template = await getUserTemplate(pool, tenant, id);
    reply.code(201);
    return { ...(template ?? {}), source: 'user', deletable: true };
  });

  app.get('/api/templates/:template_id', { schema: { operationId: 'template_get' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { template_id: id } = request.params as { template_id: string };
    const builtin = getCatalogTemplate(id);
    if (builtin) {
      return { ...localizeCatalog(builtin, resolveLocale(request.headers['accept-language'])), source: 'catalog', deletable: false };
    }
    const user = await getUserTemplate(pool, tenant, id);
    if (!user) throw new ApiError(404, `模板不存在：${id}`);
    return { ...user, source: 'user', deletable: true };
  });

  app.put('/api/templates/:template_id', { schema: { operationId: 'template_update' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { template_id: id } = request.params as { template_id: string };
    if (getCatalogTemplate(id)) throw new ApiError(404, `模板不存在：${id}`);
    const current = await getUserTemplate(pool, tenant, id);
    if (!current) throw new ApiError(404, `模板不存在：${id}`);
    const body = isRecord(request.body) ? request.body : {};
    const { name, description } = validateNameAndMeta(body.name, body.description);
    const tags = body.tags === undefined || body.tags === null ? current.tags as string[] : normalizeTags(body.tags, 8);
    const category = body.category === undefined || body.category === null ? String(current.category) : normalizeCategory(body.category);
    let params = current.params as Record<string, unknown>;
    if (body.params !== undefined && body.params !== null) params = validateParamsOrThrow(body.params);
    const graph = checkGraph(body.graph);
    let ifMatch: number | null = null;
    if (body.if_match_version !== undefined && body.if_match_version !== null) {
      const value = body.if_match_version;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new ApiError(422, 'if_match_version 必须是 ≥1 的整数');
      }
      ifMatch = value;
    }
    const now = new Date().toISOString();
    const paramsClause = body.params !== undefined && body.params !== null ? `params = $8::jsonb,` : '';
    // Simpler explicit branches keep placeholder numbering auditable.
    const updateSql = paramsClause
      ? `UPDATE user_templates SET name = $1, description = $2, tags = $3::jsonb, category = $4,
           graph = $5::jsonb, updated_at = $6, params = $7::jsonb, version = version + 1
         WHERE tenant_id = $8 AND id = $9${ifMatch !== null ? ' AND version = $10' : ''}`
      : `UPDATE user_templates SET name = $1, description = $2, tags = $3::jsonb, category = $4,
           graph = $5::jsonb, updated_at = $6, version = version + 1
         WHERE tenant_id = $7 AND id = $8${ifMatch !== null ? ' AND version = $9' : ''}`;
    const finalValues: unknown[] = paramsClause
      ? [name, description, JSON.stringify(tags), category, JSON.stringify(graph), now, JSON.stringify(params), tenant, id]
      : [name, description, JSON.stringify(tags), category, JSON.stringify(graph), now, tenant, id];
    if (ifMatch !== null) finalValues.push(ifMatch);
    const updated = await pool.query(updateSql, finalValues);
    if (updated.rowCount === 0) {
      throw new ApiError(409, `模板已被他人更新（当前版本 ${String(current.version)}），请刷新后重试`);
    }
    const fresh = await getUserTemplate(pool, tenant, id);
    return { ...(fresh ?? {}), source: 'user', deletable: true };
  });

  app.delete('/api/templates/:template_id', { schema: { operationId: 'template_delete' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { template_id: id } = request.params as { template_id: string };
    if (getCatalogTemplate(id)) throw new ApiError(404, `模板不存在：${id}`);
    const deleted = await pool.query(`DELETE FROM user_templates WHERE tenant_id = $1 AND id = $2`, [tenant, id]);
    if (!deleted.rowCount) throw new ApiError(404, `模板不存在：${id}`);
    return { deleted: true };
  });

  app.post('/api/templates/:template_id/usage', { schema: { operationId: 'template_touch_usage' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { template_id: id } = request.params as { template_id: string };
    if (getCatalogTemplate(id)) throw new ApiError(404, `模板不存在：${id}`);
    const updated = await pool.query(
      `UPDATE user_templates SET usage_count = usage_count + 1 WHERE tenant_id = $1 AND id = $2 RETURNING usage_count`,
      [tenant, id],
    );
    if (!updated.rows[0]) throw new ApiError(404, `模板不存在：${id}`);
    return { usage_count: Number(updated.rows[0].usage_count) };
  });

  app.post('/api/templates/:template_id/instantiate', { schema: { operationId: 'template_instantiate' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { template_id: id } = request.params as { template_id: string };
    if (getCatalogTemplate(id)) throw new ApiError(404, `模板不存在：${id}`);
    const template = await getUserTemplate(pool, tenant, id);
    if (!template) throw new ApiError(404, `模板不存在：${id}`);
    const body = isRecord(request.body) ? request.body : {};
    const values = body.values === undefined ? {} : body.values;
    if (!isRecord(values)) throw new ApiError(422, 'values 必须是对象');
    const params = template.params as Record<string, unknown>;
    const errors = validateInstantiateValues(params, values);
    if (errors.length) throw new ApiError(422, errors.join('；'));
    const graph = structuredClone(template.graph as Record<string, unknown>);
    const variables = Array.isArray(graph.variables) ? [...graph.variables] as Array<Record<string, unknown>> : [];
    for (const [pname, rawDecl] of Object.entries(params)) {
      if (!(pname in values)) continue;
      const pdecl = isRecord(rawDecl) ? rawDecl : {};
      let found = false;
      for (const variable of variables) {
        if (isRecord(variable) && variable.name === pname) { variable.value = values[pname]; found = true; break; }
      }
      if (!found) {
        variables.push({ name: pname, type: pdecl.type ?? 'string', value: values[pname], scope: 'global' });
      }
    }
    graph.variables = variables;
    return { graph, template: { id: template.id, name: template.name, version: template.version } };
  });

  app.get('/api/templates/:template_id/export', { schema: { operationId: 'template_export' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { template_id: id } = request.params as { template_id: string };
    const builtin = getCatalogTemplate(id);
    let meta: Record<string, unknown>;
    let graph: Record<string, unknown>;
    if (builtin) {
      meta = { name: builtin.name, description: builtin.description, tags: builtin.tags, category: builtin.category };
      graph = builtin.graph;
    } else {
      const user = await getUserTemplate(pool, tenant, id);
      if (!user) throw new ApiError(404, `模板不存在：${id}`);
      meta = { name: user.name, description: user.description, tags: user.tags, category: user.category };
      graph = user.graph as Record<string, unknown>;
    }
    const payload = { format: 'atlas-template-v1', meta, graph };
    reply.header('content-disposition', `attachment; filename="${id}.atlas-template.json"`);
    reply.type('application/json');
    return reply.send(JSON.stringify(payload, null, 2));
  });

  app.post('/api/templates/import', { schema: { operationId: 'template_import' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const body = isRecord(request.body) ? request.body : {};
    const hasPackage = body.package !== undefined && body.package !== null;
    const hasUrl = body.url !== undefined && body.url !== null;
    if (hasPackage === hasUrl) throw new ApiError(422, '必须且只能提供 package 或 url 之一');
    let raw: Record<string, unknown>;
    if (hasUrl) {
      if (typeof body.url !== 'string' || !body.url.startsWith('https://')) throw new ApiError(422, '仅支持 https 远程导入');
      let response: Response;
      try {
        await validateEgressUrlAsync(body.url);
        response = await fetch(body.url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
      } catch (error) {
        throw new ApiError(422, `远程模板拉取失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.status >= 400) throw new ApiError(422, `远程模板拉取失败：HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_IMPORT_BYTES) throw new ApiError(422, '远程模板包超过 256KB 上限');
      try {
        const parsed = JSON.parse(buffer.toString('utf8')) as unknown;
        if (!isRecord(parsed)) throw new Error('not object');
        raw = parsed;
      } catch {
        throw new ApiError(422, '远程内容不是合法 JSON');
      }
    } else {
      if (!isRecord(body.package)) throw new ApiError(422, '模板包必须是对象');
      raw = body.package;
    }
    if (raw.format !== 'atlas-template-v1') throw new ApiError(422, '不认识的模板包格式（需 atlas-template-v1）');
    const meta = raw.meta;
    if (!isRecord(meta)) throw new ApiError(422, '模板包缺少 meta');
    const rawName = meta.name === undefined ? '' : String(meta.name).trim();
    if (!rawName) throw new ApiError(422, '模板名称不能为空');
    if (rawName.length < 1 || rawName.length > 60) throw new ApiError(422, '模板名称长度须在 1-60 字符之间');
    const description = meta.description === undefined ? '' : String(meta.description).trim();
    if (description.length > 200) throw new ApiError(422, '模板描述长度须在 200 字符以内');
    const tagsRaw = meta.tags === undefined ? [] : meta.tags;
    if (!Array.isArray(tagsRaw) || tagsRaw.length > 8) throw new ApiError(422, '标签须为列表且不超过 8 个');
    const tags = tagsRaw.map((tag) => String(tag).trim());
    for (const tag of tags) if (tag.length < 1 || tag.length > 20) throw new ApiError(422, '标签长度须在 1-20 字符之间');
    const category = meta.category === undefined ? '' : String(meta.category).trim();
    if (category.length > 30) throw new ApiError(422, '分类长度须在 30 字符以内');
    if (!isRecord(raw.graph)) throw new ApiError(422, '模板包缺少 graph');
    const graph = checkGraph(raw.graph);
    const now = new Date().toISOString();
    const client = await pool.connect();
    let id = '';
    try {
      await client.query('BEGIN');
      const last = await client.query<{ seq: number | string }>(
        `SELECT seq FROM user_templates WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1 FOR UPDATE`, [tenant],
      );
      const seq = (last.rows[0] ? Number(last.rows[0].seq) : 0) + 1;
      id = `utpl-${seq}`;
      await client.query(
        `INSERT INTO user_templates (tenant_id, id, seq, name, description, tags, category, graph,
           created_at, version, updated_at, usage_count, params)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, 1, $9, 0, '{}'::jsonb)`,
        [tenant, id, seq, rawName, description, JSON.stringify(tags), category, JSON.stringify(graph), now],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const template = await getUserTemplate(pool, tenant, id);
    reply.code(201);
    return { ...(template ?? {}), source: 'user', deletable: true };
  });
}

export type { CatalogTemplate };
