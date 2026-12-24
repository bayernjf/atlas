import { afterEach, describe, expect, it, vi } from 'vitest';

const { sendMessageMock } = vi.hoisted(() => ({
  sendMessageMock: vi.fn(async (_params: Record<string, unknown>) => ({ delivered: 'smtp' } as Record<string, unknown>)),
}));

vi.mock('../src/message/service.js', () => ({ sendMessage: sendMessageMock }));

import { notifyApprovalDecided, notifyApprovalPending } from '../src/approvals/notifications.js';
import { verifyEmailToken } from '../src/approvals/email_token.js';

describe('approval email notifications', () => {
  const saved = new Map<string, string | undefined>();
  function setEnv(key: string, value: string | undefined): void {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  afterEach(() => {
    sendMessageMock.mockReset();
    sendMessageMock.mockResolvedValue({ delivered: 'smtp' });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  it('sends pending approval mail with a signed one-click decision link', async () => {
    setEnv('ATLAS_PUBLIC_URL', 'https://atlas.example.com');
    setEnv('ATLAS_ENV', 'dev');
    const delivered = await notifyApprovalPending({
      tenant: 't1', graphId: 'g1', nodeId: 'approval-1', token: 'ir-123',
      summary: '退款审批', approver: 'user:michael', timeoutSeconds: 3600,
      recipients: ['ops@example.com'],
    });
    expect(delivered).toBe(true);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const params = sendMessageMock.mock.calls[0]![0];
    expect(params).toMatchObject({
      channel: 'email', to: ['ops@example.com'], subject: '[Atlas] 审批待处理：退款审批',
    });
    const body = String(params.body);
    const match = /https:\/\/atlas\.example\.com\/approvals\/([^\s]+)/.exec(body);
    expect(match).not.toBeNull();
    const payload = verifyEmailToken(match![1]!);
    expect(payload).toMatchObject({ tenant: 't1', at: 'ir-123', rcpt: 'ops@example.com' });
  });

  it('sends decided mail without token and fails safe', async () => {
    await notifyApprovalDecided({
      graphId: 'g1', nodeId: 'approval-1', summary: '退款审批', decision: 'approved',
      resolvedBy: 'michael', comment: '同意', recipients: ['ops@example.com'],
    });
    const params = sendMessageMock.mock.calls[0]![0];
    expect(params.subject).toBe('[Atlas] 审批已处理：退款审批');
    expect(String(params.body)).toContain('处理结果：通过（approved）');
    expect(String(params.body)).not.toContain('/approvals/');

    sendMessageMock.mockRejectedValueOnce(new Error('smtp down'));
    await expect(notifyApprovalDecided({
      graphId: 'g1', nodeId: 'approval-1', summary: 's', decision: 'rejected',
      resolvedBy: 'michael', comment: '', recipients: ['ops@example.com'],
    })).resolves.toBeUndefined();
    sendMessageMock.mockRejectedValueOnce(new Error('smtp down'));
    await expect(notifyApprovalPending({
      tenant: 't1', graphId: 'g1', nodeId: 'approval-1', token: 'ir-1', summary: 's',
      approver: '', timeoutSeconds: 10, recipients: ['ops@example.com'],
    })).resolves.toBe(false);
  });
});
