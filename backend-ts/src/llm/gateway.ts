export interface LlmConfig { model: string; baseUrl: string; apiKey: string; timeoutMs: number; temperature: number; maxTokens: number }

export class LlmError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = 'LlmError'; }
}

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const model = env.LITELLM_MODEL ?? env.LLM_MODEL ?? env.OPENAI_MODEL ?? '';
  const apiKey = env.LITELLM_API_KEY ?? env.OPENAI_API_KEY ?? '';
  const baseUrl = (env.LITELLM_BASE_URL ?? env.OPENAI_BASE_URL ?? env.OPENAI_API_BASE ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (!model) return null;
  if (!apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(baseUrl)) return null;
  const temperatureRaw = Number(env.LLM_TEMPERATURE ?? 0.2);
  const timeoutRaw = Number(env.LLM_TIMEOUT_MS ?? 60000);
  const maxTokensRaw = Number(env.LLM_MAX_TOKENS ?? 2048);
  return {
    model, baseUrl, apiKey,
    temperature: Number.isFinite(temperatureRaw) ? temperatureRaw : 0.2,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 60000,
    maxTokens: Number.isFinite(maxTokensRaw) && maxTokensRaw > 0 ? maxTokensRaw : 2048,
  };
}

export async function chatCompletion(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  options: { jsonMode?: boolean; config?: LlmConfig | null; temperature?: number; maxTokens?: number } = {},
): Promise<string> {
  const config = options.config ?? resolveLlmConfig();
  if (!config) throw new LlmError('模型网关未配置（缺少 LITELLM_MODEL/OPENAI_MODEL 或 API Key）');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
      body: JSON.stringify({
        model: config.model, messages,
        temperature: options.temperature ?? config.temperature,
        max_tokens: options.maxTokens ?? config.maxTokens,
        ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new LlmError(`模型网关返回 ${response.status}：${text.slice(0, 300)}`, response.status);
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { throw new LlmError('模型网关响应不是合法 JSON'); }
    const choice = (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.trim()) return content;
    if (Array.isArray(content)) {
      const joined = content.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text: unknown }).text) : '')).join('');
      if (joined.trim()) return joined;
    }
    throw new LlmError('模型网关返回空 content');
  } catch (error) {
    if (error instanceof LlmError) throw error;
    if (error instanceof Error && error.name === 'AbortError') throw new LlmError(`模型网关调用超时（${config.timeoutMs}ms）`);
    throw new LlmError(`模型网关调用失败：${error instanceof Error ? error.message : String(error)}`);
  } finally { clearTimeout(timer); }
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try { return JSON.parse(candidate); } catch { /* fallthrough */ }
  const start = candidate.search(/[[{]/);
  if (start >= 0) {
    const open = candidate[start] === '{' ? '{' : '['; const close = open === '{' ? '}' : ']';
    let depth = 0; let inString = false; let escape = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i]!;
      if (inString) { if (escape) escape = false; else if (ch === '\\') escape = true; else if (ch === '"') inString = false; continue; }
      if (ch === '"') inString = true;
      else if (ch === open) depth += 1;
      else if (ch === close) { depth -= 1; if (depth === 0) { try { return JSON.parse(candidate.slice(start, i + 1)); } catch { break; } } }
    }
  }
  throw new LlmError('模型输出无法解析为 JSON');
}
