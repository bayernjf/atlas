import { createHmac, randomUUID } from 'node:crypto';

import { EgressDenied, EgressGuard, messageWebhookLocalLoopbackPermit } from '../security/egress.js';

export class MessageSendError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MessageSendError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const WEBHOOK_TIMEOUT_SECONDS = 10;

export async function sendMessage(paramsRaw: unknown): Promise<Record<string, unknown>> {
  let obj: unknown;
  try {
    obj = typeof paramsRaw === 'string' ? (paramsRaw.trim() ? JSON.parse(paramsRaw) : {}) : paramsRaw;
  } catch {
    throw new MessageSendError('TOOL_PARAMS_NOT_JSON', 'params 不是合法 JSON');
  }
  if (!isRecord(obj)) throw new MessageSendError('TOOL_PARAMS_NOT_OBJECT', 'params 必须是 JSON 对象');
  const channel = typeof obj.channel === 'string' ? obj.channel.trim() : '';
  const subject = typeof obj.subject === 'string' ? obj.subject : '';
  const body = typeof obj.body === 'string' ? obj.body : '';
  const rawTo = obj.to;
  const to = typeof rawTo === 'string' ? [rawTo] : Array.isArray(rawTo) ? rawTo.map((v) => String(v)) : [];
  if (!channel) throw new MessageSendError('MESSAGE_CHANNEL_REQUIRED', 'channel 不能为空');
  if (!subject.trim()) throw new MessageSendError('MESSAGE_SUBJECT_REQUIRED', 'subject 不能为空');
  if (!body.trim()) throw new MessageSendError('MESSAGE_BODY_REQUIRED', 'body 不能为空');
  if (to.length === 0 || to.length > 20 || to.some((v) => !v.trim())) {
    throw new MessageSendError('MESSAGE_RECIPIENTS_INVALID', 'to 必须是 1-20 个非空收件人');
  }
  if (channel === 'email' && to.some((v) => !v.includes('@'))) {
    throw new MessageSendError('MESSAGE_EMAIL_ADDRESS_INVALID', 'email 渠道的收件地址必须包含 @');
  }
  let secret: string | undefined;
  if (obj.secret !== undefined && obj.secret !== null && typeof obj.secret === 'string' && obj.secret.trim()) {
    if (!['dingtalk', 'feishu', 'webhook'].includes(channel)) {
      throw new MessageSendError('MESSAGE_SECRET_CHANNEL_UNSUPPORTED', `${channel} 渠道不支持 secret（仅 dingtalk/feishu/webhook）`);
    }
    secret = obj.secret.trim();
  }
  const record: Record<string, unknown> = {
    id: randomUUID(), channel, to, subject, body, sent_at: new Date().toISOString(), delivered: 'in_process',
  };
  if (channel !== 'webhook') return record;

  const payload = { id: record.id, channel: 'webhook', subject, body, sent_at: record.sent_at };
  const raw = JSON.stringify(payload);
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', secret).update(`${timestamp}\n${raw}`).digest('hex');
    headers['X-Atlas-Timestamp'] = timestamp;
    headers['X-Atlas-Signature'] = `sha256=${signature}`;
  }
  const guard = EgressGuard.fromEnv({ permitCidrs: messageWebhookLocalLoopbackPermit() });
  for (const target of to) {
    try {
      await guard.checkAsync(target);
    } catch (error) {
      if (error instanceof EgressDenied) throw new MessageSendError(error.code, `webhook 出向被拦截：${error.message}`);
      throw new MessageSendError('EGRESS_INVALID_URL', `webhook 出向被拦截：${error instanceof Error ? error.message : String(error)}`);
    }
    let response: Response;
    try {
      response = await fetch(target, {
        method: 'POST', headers, body: raw, redirect: 'manual',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_SECONDS * 1000),
      });
    } catch (error) {
      throw new MessageSendError('WEBHOOK_SEND_FAILED', `webhook 投递失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new MessageSendError('WEBHOOK_SEND_FAILED', `webhook 目标返回非 2xx 状态码：${response.status}`);
    }
  }
  record.delivered = 'webhook';
  return record;
}
