import net from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { sendMessage } from '../src/message/service.js';

const ENV_KEYS = [
  'ATLAS_SMTP_HOST', 'ATLAS_SMTP_PORT', 'ATLAS_SMTP_USERNAME', 'ATLAS_SMTP_PASSWORD',
  'ATLAS_SMTP_FROM', 'ATLAS_SMTP_USE_TLS',
] as const;

describe('message/send SMTP email delivery', () => {
  const saved = new Map<string, string | undefined>();

  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
    for (const key of ENV_KEYS) if (!saved.has(key)) saved.set(key, process.env[key]);
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
  }

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  it('delivers email through a plain SMTP relay when ATLAS_SMTP_HOST is set', async () => {
    const messages: string[] = [];
    const server = net.createServer((socket) => {
      let buffer = '';
      let inData = false;
      let data = '';
      socket.write('220 localhost ESMTP\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (inData) {
            if (line === '.') {
              inData = false;
              messages.push(data);
              data = '';
              socket.write('250 OK queued\r\n');
            } else {
              data += `${line}\r\n`;
            }
          } else if (line.startsWith('EHLO ')) {
            socket.write('250-localhost\r\n250 AUTH LOGIN\r\n');
          } else if (line.startsWith('MAIL FROM:')) {
            socket.write('250 OK\r\n');
          } else if (line.startsWith('RCPT TO:')) {
            socket.write('250 OK\r\n');
          } else if (line === 'DATA') {
            inData = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (line === 'QUIT') {
            socket.write('221 Bye\r\n');
            socket.end();
          }
          idx = buffer.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no address');
      setEnv({
        ATLAS_SMTP_HOST: '127.0.0.1', ATLAS_SMTP_PORT: String(address.port),
        ATLAS_SMTP_FROM: 'sender@example.com', ATLAS_SMTP_USE_TLS: '0',
      });
      const record = await sendMessage({
        channel: 'email', to: ['ops@example.com', 'ops2@example.com'], subject: '测试主题', body: '你好 Michael',
      });
      expect(record).toMatchObject({ channel: 'email', delivered: 'smtp' });
      expect(messages).toHaveLength(1);
      const raw = messages[0]!;
      expect(raw).toContain('From: sender@example.com');
      expect(raw).toContain('To: ops@example.com, ops2@example.com');
      expect(raw).toContain('Subject: =?UTF-8?B?');
      expect(raw).toContain(Buffer.from('你好 Michael', 'utf8').toString('base64'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails closed with SMTP_SEND_FAILED when host is set without a valid From', async () => {
    setEnv({ ATLAS_SMTP_HOST: '127.0.0.1', ATLAS_SMTP_PORT: '2525', ATLAS_SMTP_USE_TLS: '0' });
    await expect(sendMessage({
      channel: 'email', to: ['ops@example.com'], subject: 's', body: 'b',
    })).rejects.toMatchObject({ code: 'SMTP_SEND_FAILED' });
  });
});
