import { createHmac } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { sendMessage } from '../src/message/service.js';

describe('message/send IM channels', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('delivers dingtalk text with URL signing and mentions', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const record = await sendMessage({
      channel: 'dingtalk',
      to: ['http://93.184.216.34/robot?access_token=x'],
      subject: '标题', body: '正文', secret: 'sec',
      mentions: { userIds: ['u1'], mobiles: ['138'], atAll: false },
    });
    expect(record).toMatchObject({ channel: 'dingtalk', delivered: 'dingtalk' });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(call[0]);
    const timestampMs = url.searchParams.get('timestamp')!;
    const rawSign = createHmac('sha256', 'sec').update(`${timestampMs}\nsec`).digest('base64');
    expect(url.searchParams.get('sign')).toBe(rawSign);
    expect(call[0]).toContain(`sign=${encodeURIComponent(rawSign)}`);
    const payload = JSON.parse(String(call[1].body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      msgtype: 'text',
      text: { content: '标题\n正文\n@138 @u1' },
      at: { atMobiles: ['138'], atUserIds: ['u1'], isAtAll: false },
    });
  });

  it('delivers wecom markdown mentions and fails on platform error code', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 19001, msg: 'bad' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const wecom = await sendMessage({
      channel: 'wecom', to: ['http://93.184.216.34/wecom'], subject: '标题', body: '第一行\n第二行',
      msgFormat: 'markdown', mentions: { userIds: ['u1'], atAll: true },
    });
    expect(wecom).toMatchObject({ delivered: 'wecom' });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(call[1].body))).toEqual({
      msgtype: 'markdown', markdown: { content: '第一行\n第二行 <@u1> <@all>' },
    });

    await expect(sendMessage({
      channel: 'feishu', to: ['http://93.184.216.34/feishu'], subject: '标题', body: '正文',
    })).rejects.toMatchObject({ code: 'IM_SEND_FAILED' });
  });
});
