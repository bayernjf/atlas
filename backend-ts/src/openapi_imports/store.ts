import { createHash } from 'node:crypto';

export class OpenApiError extends Error {
  constructor(readonly code: string, message: string, readonly params?: Record<string, unknown>) {
    super(message);
  }
}

class UnsupportedSchema extends OpenApiError {
  constructor(readonly reason: string, message: string, params?: Record<string, unknown>) {
    super(reason, message, params);
  }
}

export interface SecurityScheme {
  name: string; kind: 'api_key' | 'bearer' | 'basic' | 'digest';
  location: 'header' | 'query' | null; param: string; prefix: string;
}

export interface OperationDescriptor {
  name: string; method: string; path: string; summary: string; description: string;
  permission: 'read' | 'write'; idempotent: boolean; input_schema: Record<string, unknown>;
  locations: Record<string, string>; security: string[][]; skipped: boolean; skip_reason: string | null;
}

export interface ParsedSpec {
  title: string; version: string; base_url: string; operations: OperationDescriptor[];
  security_schemes: Record<string, SecurityScheme>;
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const SAFE_METHODS = new Set(['get', 'head']);
const INVALID_MESSAGE = '仅支持 OpenAPI 3.x JSON 文档，请先将 YAML 转为 JSON';
const MAX_REF_DEPTH = 8;
const COMPONENTS_PREFIX = '#/components/';
const PASSTHROUGH_KEYS = ['enum', 'const', 'description', 'default', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern'];
const HARD_UNSUPPORTED = ['anyOf', 'not', 'multipleOf', 'uniqueItems', 'minProperties', 'maxProperties', 'contains', 'patternProperties', 'unevaluatedProperties', 'if', 'then', 'else'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveRef(ref: unknown, components: Record<string, unknown>): unknown {
  if (typeof ref !== 'string' || !ref.startsWith(COMPONENTS_PREFIX)) {
    throw new UnsupportedSchema('OPENAPI_REF_EXTERNAL', '不支持外部 $ref（仅解析本文档 #/components 内引用）');
  }
  let target: unknown = components;
  for (const segment of ref.slice(COMPONENTS_PREFIX.length).split('/')) {
    if (!isRecord(target) || !(segment in target)) throw new UnsupportedSchema('OPENAPI_REF_MISSING', `$ref 目标不存在：${ref}`);
    target = target[segment];
  }
  return target;
}

function convertType(node: Record<string, unknown>): string | null {
  let raw = node.type;
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    raw = raw.find((t) => t !== 'null');
    if (raw === undefined) throw new UnsupportedSchema('OPENAPI_TYPE_NULL_ONLY', '不支持仅为 null 的类型');
  }
  if (typeof raw !== 'string' || !['string', 'integer', 'number', 'boolean', 'object', 'array'].includes(raw)) {
    throw new UnsupportedSchema('OPENAPI_TYPE_UNSUPPORTED', `不支持的类型：${String(raw)}`);
  }
  return raw;
}

function convertSchema(
  node: unknown, components: Record<string, unknown>, seen: Set<string> = new Set(), depth = 0,
): Record<string, unknown> {
  if (!isRecord(node)) throw new UnsupportedSchema('OPENAPI_SCHEMA_NOT_OBJECT', 'schema 必须是对象');
  if ('$ref' in node) {
    const ref = node.$ref;
    if (typeof ref !== 'string' || !ref.startsWith(COMPONENTS_PREFIX)) throw new UnsupportedSchema('OPENAPI_REF_EXTERNAL', '不支持外部 $ref（仅解析本文档 #/components 内引用）');
    if (seen.has(ref)) throw new UnsupportedSchema('OPENAPI_REF_CYCLE', '$ref 引用环');
    if (depth >= MAX_REF_DEPTH) throw new UnsupportedSchema('OPENAPI_REF_TOO_DEEP', '$ref 深度超限');
    return convertSchema(resolveRef(ref, components), components, new Set([...seen, ref]), depth + 1);
  }
  if ('oneOf' in node) throw new UnsupportedSchema('OPENAPI_KEYWORD_ONEOF', '不支持的关键字 oneOf');
  const bad = HARD_UNSUPPORTED.find((key) => key in node);
  if (bad) throw new UnsupportedSchema('OPENAPI_KEYWORD_UNSUPPORTED', `不支持的关键字：${bad}`);
  if ('allOf' in node) return convertAllOf(node, components, seen, depth);
  const result: Record<string, unknown> = {};
  const nodeType = convertType(node);
  if (nodeType !== null) result.type = nodeType;
  for (const key of PASSTHROUGH_KEYS) if (key in node) result[key] = node[key];
  for (const key of ['exclusiveMinimum', 'exclusiveMaximum']) {
    if (!(key in node)) continue;
    let value = node[key];
    if (value === true) {
      const bound = node[key === 'exclusiveMinimum' ? 'minimum' : 'maximum'];
      if (bound === undefined || bound === null) throw new UnsupportedSchema('OPENAPI_BOUNDARY_MISSING', `${key} 为布尔值但缺少边界值`, { name: key });
      value = bound;
    }
    if (value !== false) result[key] = value;
  }
  if ('properties' in node) {
    if (!isRecord(node.properties)) throw new UnsupportedSchema('OPENAPI_PROPERTIES_NOT_OBJECT', 'properties 必须是对象');
    const props: Record<string, unknown> = {};
    for (const [name, sub] of Object.entries(node.properties)) props[name] = convertSchema(sub, components, seen, depth);
    result.properties = props;
  }
  if ('required' in node) {
    if (!Array.isArray(node.required) || !node.required.every((k) => typeof k === 'string')) throw new UnsupportedSchema('OPENAPI_REQUIRED_NOT_STRING_ARRAY', 'required 必须是字符串数组');
    result.required = node.required;
  }
  if ('items' in node) {
    const items = Array.isArray(node.items) ? (node.items[0] ?? {}) : node.items;
    result.items = convertSchema(items, components, seen, depth);
  }
  if (isRecord(node.additionalProperties)) result.additionalProperties = convertSchema(node.additionalProperties, components, seen, depth);
  else if (typeof node.additionalProperties === 'boolean') result.additionalProperties = node.additionalProperties;
  return result;
}

function convertAllOf(node: Record<string, unknown>, components: Record<string, unknown>, seen: Set<string>, depth: number): Record<string, unknown> {
  const branches = node.allOf;
  if (!Array.isArray(branches) || branches.length === 0) throw new UnsupportedSchema('OPENAPI_ALLOF_NOT_NONEMPTY_ARRAY', 'allOf 必须是非空数组');
  const converted = branches.map((sub) => convertSchema(sub, components, seen, depth));
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const branch of converted) {
    if ('type' in branch && branch.type !== 'object') throw new UnsupportedSchema('OPENAPI_ALLOF_BRANCH_NOT_OBJECT', 'allOf 含非对象分支');
    for (const [key, value] of Object.entries(branch)) {
      if (key === 'properties' && isRecord(value)) Object.assign(properties, value);
      else if (key === 'required' && Array.isArray(value)) { for (const k of value) if (typeof k === 'string' && !required.includes(k)) required.push(k); }
      else if (key !== 'type') throw new UnsupportedSchema('OPENAPI_ALLOF_UNSUPPORTED_CONSTRAINT', `allOf 分支含未合并约束：${key}`, { name: key });
    }
  }
  const result: Record<string, unknown> = { type: 'object' };
  if (Object.keys(properties).length) result.properties = properties;
  if (required.length) result.required = required;
  return result;
}

function securitySchemes(components: Record<string, unknown>): Record<string, SecurityScheme> {
  const rawSchemes = components.securitySchemes;
  if (!isRecord(rawSchemes)) return {};
  const result: Record<string, SecurityScheme> = {};
  for (const [name, original] of Object.entries(rawSchemes)) {
    let raw = original;
    if (isRecord(raw) && '$ref' in raw) {
      try { raw = resolveRef(raw.$ref, components); } catch { continue; }
    }
    if (!isRecord(raw)) continue;
    if (raw.type === 'apiKey') {
      const location = raw.in; const param = raw.name;
      if ((location === 'header' || location === 'query') && typeof param === 'string' && param) {
        result[name] = { name, kind: 'api_key', location, param, prefix: '' };
      }
    } else if (raw.type === 'http') {
      const scheme = String(raw.scheme ?? '').toLowerCase();
      if (scheme === 'bearer') result[name] = { name, kind: 'bearer', location: null, param: 'Authorization', prefix: 'Bearer ' };
      else if (scheme === 'basic') result[name] = { name, kind: 'basic', location: null, param: 'Authorization', prefix: 'Basic ' };
      else if (scheme === 'digest') result[name] = { name, kind: 'digest', location: null, param: 'Authorization', prefix: '' };
    }
  }
  return result;
}

function effectiveSecurity(operation: Record<string, unknown>, globalSecurity: unknown, schemes: Record<string, SecurityScheme>): string[][] {
  const raw = Array.isArray(operation.security) ? operation.security : globalSecurity;
  if (!Array.isArray(raw)) return [];
  const groups: string[][] = [];
  for (const requirement of raw) {
    if (!isRecord(requirement)) continue;
    const keys = Object.keys(requirement);
    if (keys.length === 0) { groups.push([]); continue; }
    const names = keys.filter((name) => name in schemes);
    if (names.length) groups.push(names);
  }
  return groups;
}

function baseUrl(document: Record<string, unknown>): string {
  const servers = document.servers;
  if (!Array.isArray(servers) || servers.length === 0) throw new OpenApiError('OPENAPI_DOCUMENT_MISSING_SERVERS', '文档缺少 servers，无法确定服务地址');
  const first = servers[0];
  const url = isRecord(first) ? first.url : undefined;
  if (typeof url !== 'string' || !url.trim()) throw new OpenApiError('OPENAPI_DOCUMENT_MISSING_SERVERS', '文档缺少 servers，无法确定服务地址');
  const trimmed = url.trim();
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new OpenApiError('OPENAPI_DOCUMENT_SERVER_URL_NOT_ABSOLUTE', 'servers[0].url 必须是包含 Host 的绝对地址'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host) throw new OpenApiError('OPENAPI_DOCUMENT_SERVER_URL_NOT_ABSOLUTE', 'servers[0].url 必须是包含 Host 的绝对地址');
  return trimmed.replace(/\/+$/, '');
}

function sanitize(raw: string): string {
  let cleaned = raw.replace(/([a-z0-9])(?=[A-Z])/g, '$1_').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return '';
  if (/^\d/.test(cleaned)) cleaned = `op_${cleaned}`;
  return cleaned.slice(0, 63);
}

function candidateName(operation: Record<string, unknown>, method: string, path: string): string {
  if (typeof operation.operationId === 'string' && operation.operationId.trim()) {
    const candidate = sanitize(operation.operationId.trim());
    if (candidate) return candidate;
  }
  const segments = [method, ...(path.match(/[A-Za-z0-9]+/g) ?? [])];
  return sanitize(segments.join('_')) || `${method}_root`;
}

function summaryOf(operation: Record<string, unknown>): string {
  return typeof operation.summary === 'string' ? operation.summary.trim() : '';
}

function descriptionOf(operation: Record<string, unknown>): string {
  if (typeof operation.description === 'string' && operation.description.trim()) return operation.description.trim();
  return summaryOf(operation);
}

function resolveParameter(raw: unknown, components: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(raw)) throw new UnsupportedSchema('OPENAPI_PARAM_NOT_OBJECT', '参数必须是对象');
  if ('$ref' in raw) {
    const target = resolveRef(raw.$ref, components);
    if (!isRecord(target)) throw new UnsupportedSchema('OPENAPI_PARAM_REF_NOT_OBJECT', '参数 $ref 目标必须是对象');
    return target;
  }
  return raw;
}

function mergeParameters(pathLevel: unknown[], opLevel: unknown[], components: Record<string, unknown>): Array<Record<string, unknown>> {
  const merged = new Map<string, Record<string, unknown>>();
  for (const raw of [...pathLevel, ...opLevel]) {
    const param = resolveParameter(raw, components);
    merged.set(`${String(param.name ?? '')}\u0000${String(param.in ?? '')}`, param);
  }
  return [...merged.values()];
}

function buildOperation(method: string, path: string, operation: Record<string, unknown>,
  pathParameters: unknown[], components: Record<string, unknown>, security: string[][]): OperationDescriptor {
  const opParameters = Array.isArray(operation.parameters) ? operation.parameters : [];
  try {
    const parameters = mergeParameters(pathParameters, opParameters, components);
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    const locations: Record<string, string> = {};
    for (const param of parameters) {
      const name = param.name; const location = param.in;
      if (typeof name !== 'string' || !['path', 'query', 'header'].includes(String(location))) throw new UnsupportedSchema('OPENAPI_PARAM_MISSING_NAME_IN', '参数缺少合法 name/in');
      if (!isRecord(param.schema)) throw new UnsupportedSchema('OPENAPI_PARAM_MISSING_SCHEMA', `参数 ${name} 缺少 JSON schema`, { name });
      const converted = convertSchema(param.schema, components);
      if (param.description && !('description' in converted)) converted.description = param.description;
      properties[name] = converted; locations[name] = String(location);
      if (location === 'path' || param.required === true) required.push(name);
    }
    let bodySchema: Record<string, unknown> | null = null; let bodyRequired = false;
    if (isRecord(operation.requestBody)) {
      let requestBody = operation.requestBody;
      if ('$ref' in requestBody) requestBody = resolveRef(requestBody.$ref, components) as Record<string, unknown>;
      const content = isRecord(requestBody) ? requestBody.content : undefined;
      if (!isRecord(content) || !('application/json' in content)) throw new UnsupportedSchema('OPENAPI_BODY_NOT_JSON', '请求体仅支持 application/json');
      const media = content['application/json'];
      const rawSchema = isRecord(media) ? media.schema : undefined;
      if (!isRecord(rawSchema)) throw new UnsupportedSchema('OPENAPI_BODY_MISSING_SCHEMA', '请求体缺少 JSON schema');
      bodySchema = convertSchema(rawSchema, components);
      bodyRequired = requestBody.required === true;
    }
    if (bodySchema !== null) {
      properties.body = bodySchema;
      if (bodyRequired) required.push('body');
    }
    const inputSchema: Record<string, unknown> = { type: 'object', properties };
    if (required.length) inputSchema.required = required;
    return {
      name: candidateName(operation, method, path), method, path, summary: summaryOf(operation),
      description: descriptionOf(operation), permission: SAFE_METHODS.has(method) ? 'read' : 'write',
      idempotent: SAFE_METHODS.has(method), input_schema: inputSchema, locations, security,
      skipped: false, skip_reason: null,
    };
  } catch (error) {
    if (!(error instanceof UnsupportedSchema)) throw error;
    return {
      name: candidateName(operation, method, path), method, path, summary: summaryOf(operation),
      description: descriptionOf(operation), permission: 'write', idempotent: false,
      input_schema: { type: 'object', properties: {} }, locations: {}, security,
      skipped: true, skip_reason: error.reason,
    };
  }
}

export function parseDocument(rawText: string): ParsedSpec {
  let document: unknown;
  try { document = JSON.parse(rawText); } catch { throw new OpenApiError('OPENAPI_DOCUMENT_NOT_OPENAPI3', INVALID_MESSAGE); }
  if (!isRecord(document)) throw new OpenApiError('OPENAPI_DOCUMENT_NOT_OPENAPI3', INVALID_MESSAGE);
  if (typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) {
    throw new OpenApiError('OPENAPI_UNSUPPORTED_VERSION', '仅支持 OpenAPI 3.0/3.1 文档（Swagger 2.0 暂不支持）');
  }
  const base = baseUrl(document);
  const info = isRecord(document.info) ? document.info : {};
  const title = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : '未命名 API';
  const version = typeof info.version === 'string' ? info.version : '';
  const components = isRecord(document.components) ? document.components : {};
  const schemes = securitySchemes(components);
  const globalSecurity = document.security;
  const operations: OperationDescriptor[] = [];
  if (isRecord(document.paths)) {
    for (const [rawPath, originalItem] of Object.entries(document.paths)) {
      if (!rawPath.startsWith('/') || !isRecord(originalItem)) continue;
      let item = originalItem;
      if ('$ref' in item) {
        try { const resolved = resolveRef(item.$ref, components); if (!isRecord(resolved)) continue; item = resolved; }
        catch { continue; }
      }
      const pathParams = Array.isArray(item.parameters) ? item.parameters : [];
      for (const method of HTTP_METHODS) {
        const operation = item[method];
        if (!isRecord(operation)) continue;
        operations.push(buildOperation(method, rawPath, operation, pathParams, components, effectiveSecurity(operation, globalSecurity, schemes)));
      }
    }
  }
  const used = new Set<string>();
  for (const operation of operations) {
    let name = operation.name; let counter = 2;
    while (used.has(name)) { const suffix = `_${counter}`; name = `${operation.name.slice(0, 63 - suffix.length)}${suffix}`; counter += 1; }
    operation.name = name; used.add(name);
  }
  return { title, version, base_url: base, operations, security_schemes: schemes };
}

export function contentFingerprint(spec: ParsedSpec): string {
  const security: Record<string, unknown> = {};
  for (const key of Object.keys(spec.security_schemes).sort()) {
    const scheme = spec.security_schemes[key]!;
    security[key] = { kind: scheme.kind, location: scheme.location, param: scheme.param, prefix: scheme.prefix };
  }
  const payload = {
    title: spec.title, base_url: spec.base_url, security,
    operations: spec.operations.map((op) => ({ method: op.method, path: op.path, name: op.name, skipped: op.skipped })),
  };
  return createHash('sha256').update(JSON.stringify(sortObject(payload))).digest('hex');
}

function sortObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObject);
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) result[key] = sortObject(value[key]);
    return result;
  }
  return value;
}

export interface ImportedSpec {
  spec_id: string; title: string; base_url: string; created_at: string;
  operations: OperationDescriptor[]; security_schemes: Record<string, SecurityScheme>;
  credential_envelopes: Record<string, string>; content_hash: string; deleted_at: string | null;
}

export class ImportStoreError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 422,
    readonly existingSpecId?: string, readonly params?: Record<string, unknown>) { super(message); }
}

const MAX_SPECS_PER_TENANT = 5;
const MAX_OPERATIONS_PER_SPEC = 200;
const COLS = `id, tenant_id, seq, title, base_url, created_at, operations, security_schemes,
  credential_envelopes, content_hash, deleted_at`;

interface ImportRow {
  id: string; title: string; base_url: string; created_at: string | Date; operations: unknown;
  security_schemes: unknown; credential_envelopes: unknown; content_hash: string; deleted_at: string | null;
}

function jsonValue<T>(raw: unknown, fallback: T): T {
  if (typeof raw === 'string') { try { return JSON.parse(raw) as T; } catch { return fallback; } }
  return (raw ?? fallback) as T;
}

function rowToSpec(row: ImportRow): ImportedSpec {
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
  return {
    spec_id: row.id, title: row.title, base_url: row.base_url, created_at: created,
    operations: jsonValue(row.operations, []), security_schemes: jsonValue(row.security_schemes, {}),
    credential_envelopes: jsonValue(row.credential_envelopes, {}),
    content_hash: row.content_hash || '', deleted_at: row.deleted_at,
  };
}

export async function addImport(pool: import('pg').Pool, tenant: string, spec: ParsedSpec,
  envelopes: Record<string, string>, now: string): Promise<ImportedSpec> {
  if (spec.operations.length > MAX_OPERATIONS_PER_SPEC) {
    throw new ImportStoreError('OPENAPI_SPEC_OPERATIONS_LIMIT', `单份规格最多包含 ${MAX_OPERATIONS_PER_SPEC} 个 operation`, 422, undefined, { max: MAX_OPERATIONS_PER_SPEC });
  }
  const operations = spec.operations.filter((op) => !op.skipped);
  const fingerprint = contentFingerprint(spec);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const duplicate = await client.query<{ id: string; title: string }>(
      'SELECT id, title FROM openapi_imports WHERE tenant_id=$1 AND deleted_at IS NULL AND content_hash=$2 LIMIT 1', [tenant, fingerprint]);
    if (duplicate.rows[0]) {
      throw new ImportStoreError('OPENAPI_SPEC_ALREADY_IMPORTED', `该 API 规格已导入（${duplicate.rows[0].id}：${duplicate.rows[0].title}）`, 409, duplicate.rows[0].id);
    }
    const countResult = await client.query<{ n: string }>('SELECT COUNT(*) AS n FROM openapi_imports WHERE tenant_id=$1 AND deleted_at IS NULL', [tenant]);
    if (Number(countResult.rows[0]?.n ?? 0) >= MAX_SPECS_PER_TENANT) {
      throw new ImportStoreError('OPENAPI_TENANT_SPECS_LIMIT', `每租户最多导入 ${MAX_SPECS_PER_TENANT} 份 API 规格`, 422, undefined, { max: MAX_SPECS_PER_TENANT });
    }
    const seqResult = await client.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
    const seq = Number(seqResult.rows[0]?.seq);
    const specId = `openapi-${seq}`;
    await client.query(
      `INSERT INTO openapi_imports (id, tenant_id, seq, title, base_url, created_at, operations,
         security_schemes, credential_envelopes, content_hash, deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7::jsonb,$8::jsonb,$9::jsonb,$10,NULL)`,
      [specId, tenant, seq, spec.title, spec.base_url, now, JSON.stringify(operations),
        JSON.stringify(spec.security_schemes), JSON.stringify(envelopes), fingerprint],
    );
    await client.query('COMMIT');
    return {
      spec_id: specId, title: spec.title, base_url: spec.base_url, created_at: new Date(now).toISOString(),
      operations, security_schemes: spec.security_schemes, credential_envelopes: envelopes,
      content_hash: fingerprint, deleted_at: null,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof ImportStoreError) throw error;
    if ((error as { code?: string }).code === '23505') {
      const duplicate = await pool.query<{ id: string; title: string }>(
        'SELECT id, title FROM openapi_imports WHERE tenant_id=$1 AND deleted_at IS NULL AND content_hash=$2 LIMIT 1', [tenant, fingerprint]);
      if (duplicate.rows[0]) throw new ImportStoreError('OPENAPI_SPEC_ALREADY_IMPORTED', `该 API 规格已导入（${duplicate.rows[0].id}：${duplicate.rows[0].title}）`, 409, duplicate.rows[0].id);
    }
    throw error;
  } finally { client.release(); }
}

export async function listImports(pool: import('pg').Pool, tenant: string, includeDeleted: boolean): Promise<ImportedSpec[]> {
  const result = await pool.query<ImportRow>(
    `SELECT ${COLS} FROM openapi_imports WHERE tenant_id=$1 ${includeDeleted ? '' : 'AND deleted_at IS NULL'} ORDER BY seq`, [tenant]);
  return result.rows.map(rowToSpec);
}

export async function getImport(pool: import('pg').Pool, tenant: string, specId: string): Promise<ImportedSpec | null> {
  const result = await pool.query<ImportRow>(`SELECT ${COLS} FROM openapi_imports WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenant, specId]);
  return result.rows[0] ? rowToSpec(result.rows[0]) : null;
}

export async function softDeleteImport(pool: import('pg').Pool, tenant: string, specId: string): Promise<boolean> {
  const result = await pool.query('UPDATE openapi_imports SET deleted_at=$3 WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL', [tenant, specId, new Date().toISOString()]);
  return (result.rowCount ?? 0) > 0;
}

export async function purgeImport(pool: import('pg').Pool, tenant: string, specId: string): Promise<boolean> {
  const row = await pool.query<{ deleted_at: string | null }>('SELECT deleted_at FROM openapi_imports WHERE tenant_id=$1 AND id=$2', [tenant, specId]);
  if (!row.rows[0]) return false;
  if (row.rows[0].deleted_at === null) {
    throw new ImportStoreError('OPENAPI_NOT_SOFT_DELETED', `API 规格 ${specId} 尚未软删除，请先删除再彻底删除`, 409, undefined, { specId });
  }
  const result = await pool.query('DELETE FROM openapi_imports WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NOT NULL', [tenant, specId]);
  return (result.rowCount ?? 0) > 0;
}

export async function restoreImport(pool: import('pg').Pool, tenant: string, specId: string): Promise<{ ok: boolean; code: string | null; existing: string | null }> {
  const row = await pool.query<ImportRow>(`SELECT ${COLS} FROM openapi_imports WHERE tenant_id=$1 AND id=$2`, [tenant, specId]);
  if (!row.rows[0] || row.rows[0].deleted_at === null) return { ok: false, code: null, existing: null };
  const target = rowToSpec(row.rows[0]);
  try {
    const clash = await pool.query<{ id: string }>(
      'SELECT id FROM openapi_imports WHERE tenant_id=$1 AND deleted_at IS NULL AND content_hash=$2 AND id != $3 LIMIT 1', [tenant, target.content_hash, specId]);
    if (clash.rows[0]) return { ok: false, code: 'OPENAPI_RESTORE_CLASH', existing: clash.rows[0].id };
    await pool.query('UPDATE openapi_imports SET deleted_at=NULL WHERE tenant_id=$1 AND id=$2', [tenant, specId]);
    return { ok: true, code: null, existing: null };
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      const clash = await pool.query<{ id: string }>(
        'SELECT id FROM openapi_imports WHERE tenant_id=$1 AND deleted_at IS NULL AND id != $2 AND content_hash=(SELECT content_hash FROM openapi_imports WHERE tenant_id=$1 AND id=$2) LIMIT 1', [tenant, specId]);
      if (clash.rows[0]) return { ok: false, code: 'OPENAPI_RESTORE_CLASH', existing: clash.rows[0].id };
    }
    throw error;
  }
}

export async function putCredentials(pool: import('pg').Pool, tenant: string, specId: string, envelopes: Record<string, string>): Promise<ImportedSpec | null> {
  const result = await pool.query('UPDATE openapi_imports SET credential_envelopes=$3::jsonb WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL', [tenant, specId, JSON.stringify(envelopes)]);
  if (!(result.rowCount ?? 0)) return null;
  return getImport(pool, tenant, specId);
}