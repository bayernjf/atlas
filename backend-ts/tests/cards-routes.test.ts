import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';

describe('card catalog route', () => {
  const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });

  beforeAll(async () => {
    const login = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'viewer-a', password: 'viewer123' },
    });
    expect(login.statusCode).toBe(200);
    auth = { authorization: `Bearer ${login.json().token as string}` };
  });

  afterAll(async () => {
    await built.app.close();
    await built.db.destroy();
  });

  let auth: { authorization: string };

  it('requires login and returns the built-in refund approval card catalog', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/cards' })).statusCode).toBe(401);
    const resp = await built.app.inject({ method: 'GET', url: '/api/cards', headers: auth });
    expect(resp.statusCode).toBe(200);
    const body = resp.json() as { items: Array<Record<string, unknown>> };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual({
      id: 'refund-approval',
      name: '退款审批卡片',
      channels: ['web', 'im', 'email'],
      sections: [
        {
          type: 'fields',
          bindings: [
            { label: '订单号', value: '{{trigger-1.context.payload.order_id}}' },
            { label: '退款金额', value: '{{trigger-1.context.payload.amount}}' },
            { label: '退款原因', value: '{{trigger-1.context.payload.reason}}' },
            { label: 'AI 建议', value: '{{ai_decision-1.decision.reason}}' },
            { label: '审批限额', value: '{{global.approval_limit}}' },
          ],
        },
        {
          type: 'textarea', name: 'comment', label: '审批意见', required: false, default: '',
        },
      ],
      actions: [
        {
          id: 'approve', label: '同意退款', style: 'primary',
          output: { decision: 'approved', comment: '{{form.comment}}' }, channels: null,
        },
        {
          id: 'reject', label: '拒绝退款', style: 'danger',
          output: { decision: 'rejected', comment: '{{form.comment}}' }, channels: null,
        },
      ],
      fallback: {
        im: { detailUrl: '/approvals/{token}' },
        email: { timeoutHint: true },
      },
    });
  });
});
