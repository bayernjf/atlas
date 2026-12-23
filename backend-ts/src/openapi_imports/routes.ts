import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { EgressDenied, localFixturePermit, validateEgressUrlAsync } from '../security/egress.js';
import { buildSecretProviderFromEnv } from '../security/secrets.js';
import type { Capability } from '../templates/routes.js';
import {
  ImportStoreError, OpenApiError, addImport, getImport, listImports, parseDocument, purgeImport,
  putCredentials, restoreImport, softDeleteImport, type ImportedSpec, type ParsedSpec,
} from './store.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function detailObject(code: string, message: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return { code, message, ...(extra ?? {}) };
}

function openApiHttpError(error: OpenApiError): ApiError {
  const detail: Record<string, unknown> = { code: error.code, message: error.message };
  if (error.params) detail.params = error.params;
  return new ApiError(422, detail);
}

async function fetchSpec(url: string): Promise<string> {
  try {
    await validateEgressUrlAsync(url, { permitCidrs: localFixturePermit() });
  } catch (error) {
    if (error instanceof EgressDenied) throw new OpenApiError('OPENAPI_FETCH_NETWORK_ERROR', `规格抓取失败：${error.message}`, { detail: error.message });
    throw new OpenApiError('OPENAPI_FETCH_NETWORK_ERROR', `规格抓取失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new OpenApiError('OPENAPI_FETCH_NETWORK_ERROR', `规格抓取失败：${detail}`, { detail });
  }
  if (response.status >= 400) throw new OpenApiError('OPENAPI_FETCH_HTTP_ERROR', `规格抓取失败：HTTP ${response.status}`, { status: response.status });
  return response.text();
}

async function parseSource(body: unknown): Promise<ParsedSpec> {
  const raw = isRecord(body) ? body : {};
  const content = raw.content; const url = raw.url;
  const hasContent = content !== undefined && content !== null;
  const hasUrl = url !== undefined && url !== null;
  if (hasContent === hasUrl) {
    throw new ApiError(422, detailObject('OPENAPI_DOCUMENT_SOURCE_EXCLUSIVE', 'content 与 url 必须二选一'));
  }
  let text: string;
  if (hasContent) {
    if (typeof content !== 'string') throw new ApiError(422, detailObject('OPENAPI_DOCUMENT_NOT_OPENAPI3', '仅支持 OpenAPI 3.x JSON 文档，请先将 YAML 转为 JSON'));
    text = content;
  } else {
    if (typeof url !== 'string' || !url.trim()) throw new ApiError(422, detailObject('OPENAPI_FETCH_NETWORK_ERROR', '规格抓取失败：url 必须是非空字符串'));
    try { text = await fetchSpec(url); } catch (error) { if (error instanceof OpenApiError) throw openApiHttpError(error); throw error; }
  }
  try { return parseDocument(text); } catch (error) { if (error instanceof OpenApiError) throw openApiHttpError(error); throw error; }
}

function credentialError(name: string, message = '未知鉴权方案', code = 'OPENAPI_CREDENTIAL_SCHEME_UNKNOWN'): ApiError {
  return new ApiError(422, detailObject(code, `${message}：${name}`, { params: { name } }));
}

function importError(error: ImportStoreError): ApiError {
  const detail: Record<string, unknown> = { code: error.code, message: error.message };
  if (error.existingSpecId) detail.existingSpecId = error.existingSpecId;
  if (error.params) detail.params = error.params;
  return new ApiError(error.statusCode, detail);
}

export function registerOpenApiImportRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  const provider = buildSecretProviderFromEnv();

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ApiError) { reply.code(error.statusCode); return { detail: error.detail }; }
    if (error instanceof ImportStoreError) { const mapped = importError(error); reply.code(mapped.statusCode); return { detail: mapped.detail }; }
    throw error;
  };

  app.post('/api/openapi/preview', async (request, reply) => {
    await deps.resolveActor(request, 'operate');
    try {
      const spec = await parseSource(request.body);
      return {
        title: spec.title, base_url: spec.base_url,
        operations: spec.operations,
        security_schemes: Object.values(spec.security_schemes).map((scheme) => ({
          name: scheme.name, kind: scheme.kind, location: scheme.location, param: scheme.param,
        })),
        imported_count: spec.operations.filter((op) => !op.skipped).length,
        skipped_count: spec.operations.filter((op) => op.skipped).length,
      };
    } catch (error) { return fail(reply, error); }
  });

  app.post('/api/openapi/imports', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    try {
      const spec = await parseSource(request.body);
      if (!spec.operations.some((op) => !op.skipped)) {
        throw new ApiError(422, detailObject('OPENAPI_NO_IMPORTABLE_OPERATION', '没有可导入的 operation（文档内操作全部被跳过）'));
      }
      const rawCredentials = isRecord(request.body) && isRecord(request.body.credentials) ? request.body.credentials : null;
      const envelopes: Record<string, string> = {};
      if (rawCredentials) {
        for (const [name, value] of Object.entries(rawCredentials)) {
          if (!(name in spec.security_schemes)) throw credentialError(name);
          if (typeof value === 'string' && value.trim()) envelopes[name] = provider.encrypt(value.trim());
        }
      }
      const imported = await addImport(pool, tenant, spec, envelopes, new Date().toISOString());
      return reply.code(201).send(imported);
    } catch (error) { return fail(reply, error); }
  });

  app.get('/api/openapi/imports', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const includeDeleted = String((request.query as { include_deleted?: string }).include_deleted ?? '').toLowerCase() === 'true';
    if (includeDeleted) {
      try { await deps.resolveActor(request, 'administer'); }
      catch (error) { if (error instanceof ApiError) { reply.code(403); return { detail: '无权查看已删除的 API 规格' }; } throw error; }
    }
    return { items: await listImports(pool, tenant, includeDeleted) };
  });

  app.get('/api/openapi/imports/:spec_id', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { spec_id: specId } = request.params as { spec_id: string };
    const imported = await getImport(pool, tenant, specId);
    if (!imported) throw new ApiError(404, '导入规格不存在');
    return imported;
  });

  app.delete('/api/openapi/imports/:spec_id', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { spec_id: specId } = request.params as { spec_id: string };
    const hard = String((request.query as { hard?: string }).hard ?? '').toLowerCase() === 'true';
    try {
      if (hard) {
        const purged = await purgeImport(pool, tenant, specId);
        if (!purged) throw new ApiError(404, '导入规格不存在');
        return reply.code(204).send();
      }
      if (!(await softDeleteImport(pool, tenant, specId))) throw new ApiError(404, '导入规格不存在');
      return { deleted: true };
    } catch (error) { return fail(reply, error); }
  });

  app.post('/api/openapi/imports/:spec_id/restore', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { spec_id: specId } = request.params as { spec_id: string };
    const result = await restoreImport(pool, tenant, specId);
    if (result.ok) return { restored: true };
    if (result.code === 'OPENAPI_RESTORE_CLASH') {
      throw new ApiError(409, detailObject('OPENAPI_RESTORE_CLASH', '恢复后与现有未删规格内容重复', { existingSpecId: result.existing }));
    }
    throw new ApiError(404, '导入规格不存在或未被删除');
  });

  app.put('/api/openapi/imports/:spec_id/credentials', async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { spec_id: specId } = request.params as { spec_id: string };
    try {
      const imported = await getImport(pool, tenant, specId);
      if (!imported) throw new ApiError(404, '导入规格不存在');
      const body = isRecord(request.body) ? request.body : {};
      if (!isRecord(body.credentials)) throw new ApiError(422, 'credentials 必须是对象');
      const envelopes = { ...imported.credential_envelopes };
      for (const [name, value] of Object.entries(body.credentials)) {
        if (!(name in imported.security_schemes)) throw credentialError(name);
        const scheme = imported.security_schemes[name]!;
        if (scheme.kind === 'basic') {
          if (!isRecord(value)) { delete envelopes[name]; continue; }
          const username = value.username; const password = value.password;
          if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password.trim()) {
            throw credentialError(name, 'Basic 鉴权需同时提供非空用户名与密码', 'OPENAPI_CREDENTIAL_BASIC_INCOMPLETE');
          }
          envelopes[name] = provider.encrypt(JSON.stringify({ username: username.trim(), password: password.trim() }));
        } else if (typeof value !== 'string' || !value.trim()) {
          delete envelopes[name];
        } else {
          envelopes[name] = provider.encrypt(value.trim());
        }
      }
      const updated = await putCredentials(pool, tenant, specId, envelopes);
      if (!updated) throw new ApiError(404, '导入规格不存在');
      return { configured: Object.keys(updated.security_schemes).filter((name) => name in envelopes) };
    } catch (error) { return fail(reply, error); }
  });
}

export type { ImportedSpec };