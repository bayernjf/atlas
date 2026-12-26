import { EgressDenied, EgressGuard } from '../security/egress.js';
import { CircuitOpenError, TRANSIENT_STATUSES, getHttpResilience } from './resilience.js';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_TIMEOUT = 30;
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key']);

export class HttpApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'HttpApiError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export async function executeHttpRequest(paramsRaw: unknown): Promise<Record<string, unknown>> {
  let obj: unknown;
  try {
    obj = typeof paramsRaw === 'string' ? (paramsRaw.trim() ? JSON.parse(paramsRaw) : {}) : paramsRaw;
  } catch {
    throw new HttpApiError('TOOL_PARAMS_NOT_JSON', 'params 不是合法 JSON');
  }
  if (!isRecord(obj)) throw new HttpApiError('TOOL_PARAMS_NOT_OBJECT', 'params 必须是 JSON 对象');
  const method = String(obj.method ?? 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) throw new HttpApiError('HTTPAPI_METHOD_UNSUPPORTED', `不支持的 HTTP 方法：${method}`);
  const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : '';
  if (!rawUrl) throw new HttpApiError('MISSING_PARAMETER', '缺少 url');
  let target = rawUrl;
  if (!rawUrl.includes('://')) {
    const base = (process.env.ATLAS_HTTPAPI_BASE_URL ?? '').trim();
    if (!base) throw new HttpApiError('MISSING_PARAMETER', 'url 为相对路径但未配置 ATLAS_HTTPAPI_BASE_URL');
    target = new URL(rawUrl, `${base.replace(/\/+$/, '')}/`).toString();
  }
  if (obj.headers !== undefined && obj.headers !== null && !isRecord(obj.headers)) {
    throw new HttpApiError('HTTPAPI_HEADERS_INVALID', 'headers 必须是 JSON 对象');
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(isRecord(obj.headers) ? obj.headers : {})) headers[key] = String(value);
  const timeoutRaw = obj.timeout ?? DEFAULT_TIMEOUT;
  const timeout = Number(timeoutRaw);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new HttpApiError('HTTPAPI_TIMEOUT_INVALID', 'timeout 必须是正数秒');
  if (obj.body !== undefined && obj.body !== null && !(typeof obj.body === 'string' || isRecord(obj.body) || Array.isArray(obj.body))) {
    throw new HttpApiError('HTTPAPI_BODY_INVALID', 'body 必须是 JSON 对象/数组或字符串');
  }
  let body: string | undefined;
  if (obj.body !== undefined && obj.body !== null) {
    if (typeof obj.body === 'string') body = obj.body;
    else body = JSON.stringify(obj.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
  }
  const guard = EgressGuard.fromEnv();
  try {
    await guard.checkAsync(target);
  } catch (error) {
    if (error instanceof EgressDenied) throw new HttpApiError(error.code, error.message);
    throw new HttpApiError('EGRESS_INVALID_URL', error instanceof Error ? error.message : String(error));
  }
  const { retry, breaker } = getHttpResilience();
  const host = new URL(target).hostname;
  try {
    breaker.beforeCall(host);
  } catch (error) {
    if (error instanceof CircuitOpenError) throw new HttpApiError(error.code, error.message);
    throw error;
  }
  const allowsRetry = retry.allowsRetry(method);
  const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  let response: Response | null = null;
  for (let attempt = 0; attempt < retry.maxAttempts; attempt += 1) {
    try {
      const init: RequestInit = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(Math.trunc(timeout * 1000)) };
      if (body !== undefined && method !== 'GET') init.body = body;
      response = await fetch(target, init);
    } catch (error) {
      if (allowsRetry && attempt < retry.maxAttempts - 1) {
        await sleepMs(retry.backoffDelay(attempt) * 1000);
        continue;
      }
      breaker.recordFailure(host);
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') throw new HttpApiError('HTTP_TIMEOUT', 'HTTP 请求超时');
      throw new HttpApiError('HTTP_CONNECT_ERROR', `HTTP 请求失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const transient = TRANSIENT_STATUSES.has(response.status);
    if (transient) breaker.recordFailure(host);
    else breaker.recordSuccess(host);
    if (transient && allowsRetry && attempt < retry.maxAttempts - 1) {
      const retryAfter = await retry.retryAfterDelay(response);
      await sleepMs((retryAfter ?? retry.backoffDelay(attempt)) * 1000);
      continue;
    }
    break;
  }
  if (!response) throw new HttpApiError('HTTP_CONNECT_ERROR', 'HTTP 请求失败');
  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => { responseHeaders[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? '***' : value; });
  const text = await response.text();
  let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: response.status, headers: responseHeaders, body: parsed };
}
