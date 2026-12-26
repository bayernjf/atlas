import { sendMessage } from '../message/service.js';
import { issueEmailToken } from './email_token.js';

const DEFAULT_PUBLIC_URL = 'http://localhost:5174';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

function publicUrl(): string {
  return ((process.env.ATLAS_PUBLIC_URL ?? '').trim() || DEFAULT_PUBLIC_URL).replace(/\/+$/, '');
}

function isProd(): boolean {
  return (process.env.ATLAS_ENV ?? 'dev').trim().toLowerCase() === 'prod';
}

function isLoopbackUrl(raw: string): boolean {
  try { return LOOPBACK_HOSTS.has(new URL(raw).hostname.toLowerCase()); }
  catch { return false; }
}

export interface PendingApprovalNotice {
  tenant: string;
  graphId: string;
  nodeId: string;
  token: string;
  summary: string;
  approver: string;
  timeoutSeconds: number;
  recipients: string[];
}

export async function notifyApprovalPending(input: PendingApprovalNotice): Promise<boolean> {
  const recipients = input.recipients.map((r) => r.trim()).filter(Boolean);
  if (recipients.length === 0) return false;
  try {
    const title = input.summary || input.nodeId;
    const signed = issueEmailToken(input.tenant, input.token, input.timeoutSeconds || 3600, recipients[0]);
    const baseUrl = publicUrl();
    const decisionUrl = `${baseUrl}/approvals/${signed}`;
    const lines = [
      '有一笔人机审批正在等待处理。', '',
      `审批节点：${input.nodeId}（图 ${input.graphId}）`,
      `审批说明：${input.summary || '（无）'}`,
    ];
    if (input.approver) lines.push(`指定审批人：${input.approver}`);
    lines.push(`超时时间：${input.timeoutSeconds} 秒（超时后按图中配置自动处理）`, '');
    if (isProd() && isLoopbackUrl(baseUrl)) {
      lines.push('一键处理链接本次未随邮件发出：应用入口仍是本地地址。请配置 ATLAS_PUBLIC_URL 为对外 HTTPS 地址；在那之前请直接在应用内处理本审批。');
    } else {
      lines.push(`一键处理：${decisionUrl}`);
      lines.push(`或前往应用：${baseUrl}`);
    }
    const record = await sendMessage({
      channel: 'email', to: recipients, subject: `[Atlas] 审批待处理：${title}`, body: lines.join('\n'),
    });
    return typeof record.delivered === 'string' && record.delivered !== '' && record.delivered !== 'in_process';
  } catch {
    return false;
  }
}

export interface DecidedApprovalNotice {
  graphId: string;
  nodeId: string;
  summary: string;
  decision: string;
  resolvedBy: string;
  comment: string;
  recipients: string[];
}

export async function notifyApprovalDecided(input: DecidedApprovalNotice): Promise<void> {
  const recipients = input.recipients.map((r) => r.trim()).filter(Boolean);
  if (recipients.length === 0) return;
  try {
    const title = input.summary || input.nodeId;
    const label = input.decision === 'approved' ? '通过' : input.decision === 'rejected' ? '拒绝' : input.decision;
    const lines = [
      `审批节点：${input.nodeId}（图 ${input.graphId}）`,
      `审批说明：${input.summary || '（无）'}`,
      `处理结果：${label}（${input.decision}）`,
      `处理人：${input.resolvedBy}`,
    ];
    if (input.comment) lines.push(`处理意见：${input.comment}`);
    await sendMessage({
      channel: 'email', to: recipients, subject: `[Atlas] 审批已处理：${title}`, body: lines.join('\n'),
    });
  } catch {
    /* fail-safe：结果邮件失败不影响审批结果 */
  }
}
