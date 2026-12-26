import { createHmac, randomUUID } from 'node:crypto';

import {
  EgressDenied, EgressGuard, messageImLocalLoopbackPermit, messageWebhookLocalLoopbackPermit,
} from '../security/egress.js';
import { SmtpError, sendSmtpMessage, smtpConfigFromEnv } from './smtp.js';

export class MessageSendError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MessageSendError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const TIMEOUT_SECONDS = 10;
const MAX_MENTION_ITEMS = 20;
const IM_CHANNELS = new Set(['dingtalk', 'wecom', 'feishu']);

function normalizeMentions(raw: unknown): { userIds: string[]; mobiles: string[]; atAll: boolean } {
  if (raw === undefined || raw === null) return { userIds: [], mobiles: [], atAll: false };
  if (!isRecord(raw)) throw new MessageSendError('MESSAGE_MENTIONS_INVALID', 'mentions 必须是对象');
  const extra = Object.keys(raw).filter((k) => !['userIds', 'mobiles', 'atAll'].includes(k));
  if (extra.length) throw new MessageSendError('MESSAGE_MENTIONS_INVALID', `mentions 含未知字段：${extra.sort().join(',')}`);
  const normList = (key: 'userIds' | 'mobiles'): string[] => {
    const value = raw[key];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new MessageSendError('MESSAGE_MENTIONS_INVALID', `mentions.${key} 必须是数组`);
    const seen = new Set<string>(); const items: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') throw new MessageSendError('MESSAGE_MENTIONS_INVALID', `mentions.${key} 元素必须是字符串`);
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) { seen.add(trimmed); items.push(trimmed); }
    }
    if (items.length > MAX_MENTION_ITEMS) throw new MessageSendError('MESSAGE_MENTIONS_INVALID', `mentions.${key} 至多 ${MAX_MENTION_ITEMS} 个`);
    return items;
  };
  const atAllRaw = raw.atAll ?? false;
  if (typeof atAllRaw !== 'boolean') throw new MessageSendError('MESSAGE_MENTIONS_INVALID', 'mentions.atAll 必须是布尔值');
  return { userIds: normList('userIds'), mobiles: normList('mobiles'), atAll: atAllRaw };
}

type Mentions = { userIds: string[]; mobiles: string[]; atAll: boolean };

function dingtalkSuffix(mentions: Mentions): string {
  return [...mentions.mobiles.map((m) => `@${m}`), ...mentions.userIds.map((u) => `@${u}`)].join(' ');
}

function buildImPayload(channel: string, subject: string, body: string, timestamp: number, secret: string | undefined,
  msgFormat: string, mentions: Mentions): Record<string, unknown> {
  if (channel === 'dingtalk') {
    const at = { atMobiles: mentions.mobiles, atUserIds: mentions.userIds, isAtAll: mentions.atAll };
    if (msgFormat === 'markdown') {
      let text = body.replace(/\s+$/, '');
      if (!mentions.atAll) { const suffix = dingtalkSuffix(mentions); if (suffix) text = `${text}\n${suffix}`; }
      return { msgtype: 'markdown', markdown: { title: subject, text }, at };
    }
    let content = `${subject}\n${body}`.replace(/\s+$/, '');
    if (!mentions.atAll) { const suffix = dingtalkSuffix(mentions); if (suffix) content = `${content}\n${suffix}`; }
    return { msgtype: 'text', text: { content }, at };
  }
  if (channel === 'wecom') {
    if (msgFormat === 'markdown') {
      let content = body.replace(/\s+$/, '');
      const tags = [...mentions.userIds.map((u) => `<@${u}>`), ...(mentions.atAll ? ['<@all>'] : [])];
      if (tags.length) content = `${content} ${tags.join(' ')}`.trimEnd();
      return { msgtype: 'markdown', markdown: { content } };
    }
    const mentionedList = [...mentions.userIds]; const mentionedMobiles = [...mentions.mobiles];
    if (mentions.atAll) { mentionedList.push('@all'); mentionedMobiles.push('@all'); }
    return { msgtype: 'text', text: {
      content: `${subject}\n${body}`.replace(/\s+$/, ''), mentioned_list: mentionedList, mentioned_mobile_list: mentionedMobiles,
    } };
  }
  if (channel === 'feishu') {
    let payload: Record<string, unknown>;
    if (msgFormat === 'markdown') {
      const paragraphs: Array<Array<Record<string, unknown>>> = body.split('\n').filter((line) => line.trim())
        .map((line) => [{ tag: 'text', text: line }]);
      const atTags: Array<Record<string, unknown>> = mentions.userIds.map((uid) => ({ tag: 'at', user_id: uid }));
      if (mentions.atAll) atTags.push({ tag: 'at', user_id: 'all', user_name: '所有人' });
      if (atTags.length) paragraphs.push(atTags);
      payload = { msg_type: 'post', content: { post: { zh_cn: { title: subject, content: paragraphs } } } };
    } else {
      let text = `${subject}\n${body}`.replace(/\s+$/, '');
      const tags = mentions.userIds.map((uid) => `<at user_id="${uid}">${uid}</at>`);
      if (mentions.atAll) tags.push('<at user_id="all">所有人</at>');
      if (tags.length) text = `${text} ${tags.join(' ')}`.replace(/\s+$/, '');
      payload = { msg_type: 'text', content: { text } };
    }
    if (secret) {
      const sign = createHmac('sha256', '').update(`${timestamp}\n${secret}`).digest('base64');
      payload.timestamp = String(timestamp);
      payload.sign = sign;
    }
    return payload;
  }
  throw new MessageSendError('UNKNOWN_CHANNEL', `未知 IM 渠道：${channel}`);
}

function signDingtalkUrl(url: string, timestampMs: number, secret: string): string {
  const digest = createHmac('sha256', secret).update(`${timestampMs}\n${secret}`).digest('base64');
  const sign = encodeURIComponent(digest);
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const sep = beforeHash.includes('?') ? '&' : '?';
  return `${beforeHash}${sep}timestamp=${timestampMs}&sign=${sign}${hash}`;
}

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
  let msgFormat = 'text';
  let mentions: Mentions = { userIds: [], mobiles: [], atAll: false };
  if (IM_CHANNELS.has(channel)) {
    const rawFormat = obj.msgFormat ?? 'text';
    if (rawFormat !== 'text' && rawFormat !== 'markdown') {
      throw new MessageSendError('MESSAGE_FORMAT_INVALID', 'msgFormat 必须是 text 或 markdown');
    }
    msgFormat = rawFormat;
    mentions = normalizeMentions(obj.mentions);
  }
  const record: Record<string, unknown> = {
    id: randomUUID(), channel, to, subject, body, sent_at: new Date().toISOString(), delivered: 'in_process',
  };
  if (channel === 'email') {
    try {
      const smtpConfig = smtpConfigFromEnv();
      if (!smtpConfig) return record;
      await sendSmtpMessage(smtpConfig, to, subject, body);
      record.delivered = 'smtp';
      return record;
    } catch (error) {
      if (error instanceof SmtpError) throw new MessageSendError('SMTP_SEND_FAILED', `邮件投递失败：${error.message}`);
      throw new MessageSendError('SMTP_SEND_FAILED', `邮件投递失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (channel === 'webhook') {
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
      try { await guard.checkAsync(target); }
      catch (error) {
        if (error instanceof EgressDenied) throw new MessageSendError(error.code, `webhook 出向被拦截：${error.message}`);
        throw new MessageSendError('EGRESS_INVALID_URL', `webhook 出向被拦截：${error instanceof Error ? error.message : String(error)}`);
      }
      let response: Response;
      try {
        response = await fetch(target, { method: 'POST', headers, body: raw, redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000) });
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

  if (IM_CHANNELS.has(channel)) {
    const guard = EgressGuard.fromEnv({ permitCidrs: messageImLocalLoopbackPermit() });
    const now = Math.floor(Date.now() / 1000);
    const payload = buildImPayload(channel, subject, body, now, secret, msgFormat, mentions);
    for (const target of to) {
      try { await guard.checkAsync(target); }
      catch (error) {
        if (error instanceof EgressDenied) throw new MessageSendError(error.code, `${channel} 出向被拦截：${error.message}`);
        throw new MessageSendError('EGRESS_INVALID_URL', `${channel} 出向被拦截：${error instanceof Error ? error.message : String(error)}`);
      }
      const url = channel === 'dingtalk' && secret ? signDingtalkUrl(target, now * 1000, secret) : target;
      let response: Response;
      try {
        response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload), redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000) });
      } catch (error) {
        throw new MessageSendError('IM_SEND_FAILED', `${channel} 投递失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.status < 200 || response.status >= 300) {
        throw new MessageSendError('IM_SEND_FAILED', `${channel} 目标返回非 2xx 状态码：${response.status}`);
      }
      let data: unknown;
      try { data = await response.json(); }
      catch { throw new MessageSendError('IM_SEND_FAILED', 'IM 目标返回非 JSON'); }
      if (!isRecord(data)) throw new MessageSendError('IM_SEND_FAILED', 'IM 目标返回非 JSON 对象');
      if (channel === 'feishu') {
        if (data.code !== 0) throw new MessageSendError('IM_SEND_FAILED', `IM 目标平台错误码：${String(data.code)}（${String(data.msg ?? '')}）`);
      } else if (data.errcode !== 0) {
        throw new MessageSendError('IM_SEND_FAILED', `IM 目标平台错误码：${String(data.errcode)}（${String(data.errmsg ?? '')}）`);
      }
    }
    record.delivered = channel;
    return record;
  }
  return record;
}
