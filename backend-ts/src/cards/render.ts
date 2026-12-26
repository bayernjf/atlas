import { interpolate } from '../graph/runtime.js';
import type { CardCatalogEntry } from './catalog.js';

export class CardRenderError extends Error {
  constructor(message: string) { super(message); this.name = 'CardRenderError'; }
}

export interface CardRenderOptions {
  token: string;
  channel: 'web' | 'im' | 'email';
  approver?: string;
  timeoutSeconds?: number | null;
}

function escapeHtml(value: unknown): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function detailUrl(card: CardCatalogEntry, token: string): string {
  const im = card.fallback.im as Record<string, unknown> | undefined;
  const template = im && typeof im.detailUrl === 'string' && im.detailUrl ? im.detailUrl : '/approvals/{token}';
  return template.replaceAll('{token}', token);
}

function actionUrl(url: string, actionId: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}actionId=${actionId}`;
}

function fieldsRows(card: CardCatalogEntry, context: Record<string, unknown>): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  for (const section of card.sections) {
    if (section.type !== 'fields' || !Array.isArray(section.bindings)) continue;
    for (const binding of section.bindings as Array<Record<string, unknown>>) {
      const rendered = interpolate(binding.value ?? '', context);
      rows.push({ label: String(binding.label ?? ''), value: rendered === null || rendered === undefined ? '' : typeof rendered === 'object' ? JSON.stringify(rendered) : String(rendered) });
    }
  }
  return rows;
}

function formSpecs(card: CardCatalogEntry): Array<Record<string, unknown>> {
  return card.sections.filter((s) => s.type !== 'fields').map((s) => ({
    type: s.type, name: s.name, label: s.label, required: Boolean(s.required), default: s.default ?? '',
  }));
}

export function renderCard(card: CardCatalogEntry, context: Record<string, unknown> | null | undefined, options: CardRenderOptions): Record<string, unknown> {
  if (!['web', 'im', 'email'].includes(options.channel)) throw new CardRenderError(`非法渲染渠道：${JSON.stringify(options.channel)}（仅支持 web/im/email）`);
  if (!card.channels.includes(options.channel)) throw new CardRenderError(`卡片 ${card.id} 不支持渠道 ${options.channel}`);
  const ctx = context ?? {};
  const rows = fieldsRows(card, ctx);
  const approver = options.approver ?? '';
  const timeout = options.timeoutSeconds ?? null;
  if (options.channel === 'web') {
    return {
      channel: 'web', cardId: card.id, name: card.name, fields: rows, form: formSpecs(card),
      actions: card.actions.map((a) => ({ id: String(a.id), label: String(a.label ?? ''), style: String(a.style ?? '') })),
      token: options.token, approver: approver || '', timeoutSeconds: timeout,
    };
  }
  const url = detailUrl(card, options.token);
  if (options.channel === 'im') {
    const lines = [card.name, '', ...rows.map((r) => `${r.label}：${r.value}`)];
    if (approver) lines.push(`审批人：${approver}`);
    return {
      channel: 'im', name: card.name, text: lines.join('\n'),
      buttons: card.actions.map((a) => ({ id: String(a.id), label: String(a.label ?? ''), url: actionUrl(url, String(a.id)) })),
      detailUrl: url,
    };
  }
  const links = card.actions.map((a) => ({ id: String(a.id), label: String(a.label ?? ''), url: actionUrl(url, String(a.id)) }));
  const rowHtml = rows.map((r) => `<tr><th style='text-align:left'>${escapeHtml(r.label)}</th><td>${escapeHtml(r.value)}</td></tr>`).join('');
  const linkHtml = links.map((l) => `<a href='${escapeHtml(l.url)}'>${escapeHtml(l.label)}</a>`).join(' ');
  const emailFallback = card.fallback.email as Record<string, unknown> | undefined;
  const hint = emailFallback?.timeoutHint && timeout
    ? `<p style='color:#888'>若 ${Math.trunc(timeout)} 秒内未处理，将按流程超时策略自动处理。</p>` : '';
  const body = `<h2>${escapeHtml(card.name)}</h2><table>${rowHtml}</table><p>${linkHtml}</p>`
    + `<p style='color:#888'>详情与在线审批：${escapeHtml(url)}</p>${hint}`;
  return { channel: 'email', subject: `审批请求：${card.name}`, html: body, links };
}

export function mapActionOutput(card: CardCatalogEntry, actionId: string, formValues: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const action = card.actions.find((a) => String(a.id) === actionId);
  if (!action) throw new CardRenderError(`未知动作：${actionId}`);
  const form = formValues ?? {};
  for (const section of card.sections) {
    if (section.type === 'fields') continue;
    const required = Boolean(section.required);
    const name = String(section.name ?? '');
    const value = form[name];
    if (required && (value === undefined || value === null || String(value).trim() === '')) {
      throw new CardRenderError(`缺少必填表单字段：${name}`);
    }
  }
  const output = action.output as Record<string, unknown> | undefined;
  if (!output || (output.decision !== 'approved' && output.decision !== 'rejected')) {
    throw new CardRenderError(`动作 ${actionId} 的 decision 非法`);
  }
  const result: Record<string, unknown> = { decision: output.decision };
  for (const [key, raw] of Object.entries(output)) {
    if (key === 'decision') continue;
    if (typeof raw === 'string') {
      result[key] = raw.replace(/\{\{\s*form\.([A-Za-z0-9_]+)\s*\}\}/g, (_m, name: string) => {
        const v = form[name]; return v === undefined || v === null ? '' : String(v);
      });
    } else result[key] = raw;
  }
  return result;
}
