import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';
import {
  DocumentParseError, decodeBase64Document, detectFormat, documentDigest, extractText, normalizeFilename,
} from './documents.js';
import { KNOWLEDGE_CATEGORIES, MemoryValidationError, PgMemoryStore } from './store.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireRecordBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw new ApiError(422, '请求体必须是 JSON 对象');
  return body;
}

function assertExtraKeys(body: Record<string, unknown>, allowed: string[]): void {
  const extra = Object.keys(body).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new ApiError(422, `不支持的字段：${extra.join(', ')}`);
}

function firstQuery(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function parseIntQuery(value: unknown, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  const raw = firstQuery(value);
  if (raw === undefined || !/^[+-]?\d+$/.test(raw.trim())) throw new ApiError(422, `${field} 必须是整数`);
  return Number.parseInt(raw.trim(), 10);
}

function parseFloatQuery(value: unknown, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  const raw = firstQuery(value);
  if (raw === undefined || raw.trim() === '' || !Number.isFinite(Number(raw))) {
    throw new ApiError(422, `${field} 必须是数字`);
  }
  return Number(raw);
}

function withCitation<T extends { kind: string; metadata: Record<string, string> }>(item: T): T & { citation?: Record<string, unknown> } {
  const meta = item.metadata ?? {};
  if (item.kind !== 'knowledge' || !meta.source) return item;
  const citation: Record<string, unknown> = {
    source: meta.source,
    format: meta.format ?? '',
    doc_id: meta.doc_id ?? '',
    chunk_index: meta.chunk_index ?? '',
    chunk_count: meta.chunk_count ?? '',
  };
  for (const key of ['chunk_index', 'chunk_count'] as const) {
    const raw = citation[key];
    if (typeof raw === 'number' && Number.isInteger(raw)) continue;
    if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) citation[key] = Number.parseInt(raw.trim(), 10);
  }
  return { ...item, citation };
}

const SEGMENT_MAX = 1200;
const IMPORT_LIMIT = 200;

function splitKnowledgeSegments(text: string): string[] {
  const segments: string[] = [];
  for (const paragraphRaw of text.split('\n\n')) {
    const paragraph = paragraphRaw.trim();
    if (!paragraph) continue;
    const chars = Array.from(paragraph);
    if (chars.length <= SEGMENT_MAX) {
      segments.push(paragraph);
      continue;
    }
    for (let start = 0; start < chars.length; start += SEGMENT_MAX) {
      const segment = chars.slice(start, start + SEGMENT_MAX).join('').trim();
      if (segment) segments.push(segment);
    }
  }
  return segments;
}

export function registerMemoryRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.post('/api/memories', { schema: { operationId: 'memory_create' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const body = requireRecordBody(request.body);
    assertExtraKeys(body, ['kind', 'content', 'scope', 'confidence', 'metadata']);
    if (typeof body.content !== 'string' || body.content.length < 1 || body.content.length > 2000) {
      throw new ApiError(422, 'content 长度必须在 1-2000 之间');
    }
    if (body.scope !== undefined && body.scope !== null && !isRecord(body.scope)) {
      throw new ApiError(422, 'scope 必须是字符串键值对象');
    }
    if (body.metadata !== undefined && body.metadata !== null && !isRecord(body.metadata)) {
      throw new ApiError(422, 'metadata 必须是字符串键值对象');
    }
    try {
      const item = await new PgMemoryStore(pool, tenant).remember(body);
      return reply.code(201).send(item);
    } catch (error) {
      if (error instanceof MemoryValidationError) throw new ApiError(422, error.message);
      throw error;
    }
  });

  app.put('/api/memories/:memory_id', { schema: { operationId: 'memory_update' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { memory_id: memoryId } = request.params as { memory_id: string };
    const body = requireRecordBody(request.body);
    assertExtraKeys(body, ['kind', 'content', 'scope', 'confidence', 'metadata']);
    if (Object.keys(body).length === 0) throw new ApiError(422, '请求体至少包含一个可改字段');
    if ('content' in body && body.content !== null
      && (typeof body.content !== 'string' || body.content.length < 1 || body.content.length > 2000)) {
      throw new ApiError(422, 'content 长度必须在 1-2000 之间');
    }
    if (body.scope !== undefined && body.scope !== null && !isRecord(body.scope)) {
      throw new ApiError(422, 'scope 必须是字符串键值对象');
    }
    if (body.metadata !== undefined && body.metadata !== null && !isRecord(body.metadata)) {
      throw new ApiError(422, 'metadata 必须是字符串键值对象');
    }
    try {
      const updated = await new PgMemoryStore(pool, tenant).update(memoryId, body);
      if (!updated) throw new ApiError(404, '记忆不存在');
      return updated;
    } catch (error) {
      if (error instanceof MemoryValidationError) throw new ApiError(422, error.message);
      throw error;
    }
  });

  app.get('/api/memories', { schema: { operationId: 'memory_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const kind = firstQuery(query.kind) ?? null;
    if (kind !== null && !['fact', 'preference', 'knowledge'].includes(kind)) {
      throw new ApiError(422, 'kind 必须是 fact/preference/knowledge 之一');
    }
    let limit = parseIntQuery(query.limit, 50, 'limit');
    limit = Math.max(1, Math.min(limit, 200));
    return { items: await new PgMemoryStore(pool, tenant).list(kind, limit) };
  });

  app.get('/api/memories/search', { schema: { operationId: 'memory_search' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const q = firstQuery(query.q) ?? '';
    if (!q.trim()) throw new ApiError(422, 'q 必须是非空检索词');
    const kind = firstQuery(query.kind) ?? null;
    if (kind !== null && !['fact', 'preference', 'knowledge'].includes(kind)) {
      throw new ApiError(422, 'kind 必须是 fact/preference/knowledge 之一');
    }
    const category = firstQuery(query.category) ?? null;
    if (category !== null && !(KNOWLEDGE_CATEGORIES as readonly string[]).includes(category)) {
      throw new ApiError(422, 'category 必须是 faq/sop/manual/rule/case 之一');
    }
    let topK = parseIntQuery(query.top_k, 5, 'top_k');
    topK = Math.max(1, Math.min(topK, 20));
    let minScore = parseFloatQuery(query.min_score, 0.0, 'min_score');
    minScore = Math.max(0, Math.min(minScore, 1));
    const results = await new PgMemoryStore(pool, tenant).recall({
      query: q.trim(), kind, category, topK, minScore,
    });
    return { results: results.map((item) => withCitation(item)) };
  });

  app.delete('/api/memories/:memory_id', { schema: { operationId: 'memory_delete' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { memory_id: memoryId } = request.params as { memory_id: string };
    const deleted = await new PgMemoryStore(pool, tenant).delete(memoryId);
    if (!deleted) throw new ApiError(404, '记忆不存在');
    return { deleted: true };
  });

  app.post('/api/knowledge/import', { schema: { operationId: 'knowledge_import' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const body = requireRecordBody(request.body);
    assertExtraKeys(body, ['category', 'text', 'content_base64', 'filename', 'scope']);
    if (typeof body.category !== 'string' || !(KNOWLEDGE_CATEGORIES as readonly string[]).includes(body.category)) {
      throw new ApiError(422, 'category 必须是 faq/sop/manual/rule/case 之一');
    }
    if (body.text !== undefined && body.text !== null) {
      if (typeof body.text !== 'string' || body.text.length < 1 || body.text.length > 200000) {
        throw new ApiError(422, 'text 长度必须在 1-200000 之间');
      }
    }
    if (body.content_base64 !== undefined && body.content_base64 !== null) {
      if (typeof body.content_base64 !== 'string' || body.content_base64.length > 20_000_000) {
        throw new ApiError(422, 'content_base64 不合法');
      }
    }
    if (body.filename !== undefined && body.filename !== null) {
      if (typeof body.filename !== 'string' || body.filename.length < 1 || body.filename.length > 255) {
        throw new ApiError(422, 'filename 长度必须在 1-255 之间');
      }
    }
    if (body.scope !== undefined && body.scope !== null && !isRecord(body.scope)) {
      throw new ApiError(422, 'scope 必须是字符串键值对象');
    }
    const hasText = body.text !== undefined && body.text !== null;
    const hasFile = body.content_base64 !== undefined && body.content_base64 !== null;
    if (hasText === hasFile) throw new ApiError(422, 'text 与 content_base64 必须二选一');
    let text: string;
    let sourceMeta: Record<string, string> = {};
    const filename = typeof body.filename === 'string' ? body.filename : '';
    if (hasFile) {
      if (!filename) throw new ApiError(422, '文件导入必须提供 filename');
      try {
        const decoded = decodeBase64Document(String(body.content_base64), filename);
        text = extractText(decoded.raw, decoded.fmt);
        sourceMeta = { source: decoded.name, format: decoded.fmt, doc_id: documentDigest(decoded.raw) };
      } catch (error) {
        if (error instanceof DocumentParseError) throw new ApiError(422, error.message);
        throw error;
      }
    } else {
      text = String(body.text);
      if (filename) {
        try {
          const name = normalizeFilename(filename);
          const fmt = detectFormat(name);
          if (fmt === 'docx') throw new ApiError(422, 'text 导入不支持 .docx；请用 content_base64 上传文件');
          sourceMeta = {
            source: name, format: fmt,
            doc_id: documentDigest(Buffer.from(text, 'utf8')),
          };
        } catch (error) {
          if (error instanceof DocumentParseError) throw new ApiError(422, error.message);
          throw error;
        }
      }
    }
    let segments = splitKnowledgeSegments(text);
    if (segments.length === 0) throw new ApiError(422, '导入内容没有可用的有效段落');
    const totalSegments = segments.length;
    const truncated = totalSegments > IMPORT_LIMIT;
    if (truncated) segments = segments.slice(0, IMPORT_LIMIT);
    const store = new PgMemoryStore(pool, tenant);
    const items = [];
    try {
      for (let index = 0; index < segments.length; index += 1) {
        const metadata: Record<string, string> = { category: String(body.category), ...sourceMeta };
        if (Object.keys(sourceMeta).length > 0) {
          metadata.chunk_index = String(index);
          metadata.chunk_count = String(totalSegments);
        }
        items.push(await store.remember({
          kind: 'knowledge', content: segments[index], scope: body.scope ?? {},
          confidence: 1.0, source: 'manual', metadata,
        }));
      }
    } catch (error) {
      if (error instanceof MemoryValidationError) throw new ApiError(422, error.message);
      throw error;
    }
    return reply.code(201).send({ imported: items.length, truncated, items });
  });
}
