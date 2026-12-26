import net from 'node:net';
import tls from 'node:tls';

export class SmtpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmtpError';
  }
}

export interface SmtpConfig {
  host: string;
  port: number;
  username: string | null;
  password: string | null;
  fromAddr: string;
  useTls: boolean;
}

export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const host = (env.ATLAS_SMTP_HOST ?? '').trim();
  if (!host) return null;
  let fromAddr = (env.ATLAS_SMTP_FROM ?? '').trim();
  const username = (env.ATLAS_SMTP_USERNAME ?? '').trim() || null;
  if (!fromAddr) {
    if (username && username.includes('@')) fromAddr = username;
    else throw new SmtpError('ATLAS_SMTP_FROM 未配置且无法从用户名推导发件地址');
  }
  const portText = (env.ATLAS_SMTP_PORT ?? '587').trim() || '587';
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new SmtpError(`ATLAS_SMTP_PORT 非法：${JSON.stringify(portText)}`);
  const password = env.ATLAS_SMTP_PASSWORD || null;
  const tlsFlag = (env.ATLAS_SMTP_USE_TLS ?? 'true').trim().toLowerCase();
  const useTls = !['0', 'false', 'no'].includes(tlsFlag);
  return { host, port, username, password, fromAddr, useTls };
}

class LineReader {
  private buffer = '';
  private readonly lines: string[] = [];
  private readonly waiters: Array<() => void> = [];
  private closedError: Error | null = null;
  private readonly onData: (chunk: Buffer) => void;
  private readonly onError: (error: Error) => void;
  private readonly onClose: () => void;

  constructor(private readonly socket: net.Socket) {
    this.onData = (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        this.lines.push(line);
        idx = this.buffer.indexOf('\n');
      }
      this.flush();
    };
    this.onError = (error) => { this.closedError = error; this.flush(); };
    this.onClose = () => { if (!this.closedError) this.closedError = new SmtpError('SMTP 连接已关闭'); this.flush(); };
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private flush(): void {
    while (this.waiters.length && this.lines.length) this.waiters.shift()!();
    if (this.closedError) while (this.waiters.length) this.waiters.shift()!();
  }

  async nextLine(): Promise<string> {
    if (this.lines.length) return this.lines.shift()!;
    if (this.closedError) throw this.closedError;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    if (this.lines.length) return this.lines.shift()!;
    throw this.closedError ?? new SmtpError('SMTP 连接已关闭');
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }
}

async function readReply(reader: LineReader): Promise<{ code: number; lines: string[] }> {
  const first = await reader.nextLine();
  const match = /^(\d{3})([ -])?/.exec(first);
  if (!match) throw new SmtpError(`SMTP 响应格式非法：${first}`);
  const code = Number(match[1]);
  const lines = [first];
  if (match[2] === '-') {
    for (;;) {
      const line = await reader.nextLine();
      lines.push(line);
      if (line.startsWith(`${code} `)) break;
    }
  }
  return { code, lines };
}

async function command(reader: LineReader, socket: net.Socket, text: string, expected: number[]): Promise<void> {
  socket.write(`${text}\r\n`);
  const reply = await readReply(reader);
  if (!expected.includes(reply.code)) throw new SmtpError(`SMTP 命令 ${text.split(' ')[0]} 失败：${reply.lines.join(' | ')}`);
}

function encodeHeaderWord(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function buildMessage(fromAddr: string, to: string[], subject: string, body: string): string {
  const bodyBase64 = Buffer.from(body, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${fromAddr}`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeHeaderWord(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    bodyBase64,
  ].join('\r\n');
}

function connectRaw(config: SmtpConfig): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: config.host, port: config.port });
    const timer = setTimeout(() => { socket.destroy(); reject(new SmtpError('SMTP 连接超时')); }, 15_000);
    const onError = (error: Error) => { clearTimeout(timer); reject(new SmtpError(`SMTP 连接失败：${error.message}`)); };
    socket.once('error', onError);
    socket.once('connect', () => { clearTimeout(timer); socket.off('error', onError); resolve(socket); });
  });
}

function upgradeTls(raw: net.Socket, host: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket: raw, servername: host });
    const timer = setTimeout(() => { secure.destroy(); reject(new SmtpError('SMTP TLS 握手超时')); }, 15_000);
    secure.once('error', (error) => { clearTimeout(timer); reject(new SmtpError(`SMTP TLS 握手失败：${error.message}`)); });
    secure.once('secureConnect', () => { clearTimeout(timer); resolve(secure); });
  });
}

export async function sendSmtpMessage(config: SmtpConfig, to: string[], subject: string, body: string): Promise<void> {
  let raw: net.Socket;
  try {
    raw = await connectRaw(config);
  } catch (error) {
    throw error instanceof SmtpError ? error : new SmtpError(`SMTP 连接失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let socket: net.Socket = raw;
  let reader = new LineReader(socket);
  try {
    const greeting = await readReply(reader);
    if (greeting.code !== 220) throw new SmtpError(`SMTP 服务未就绪：${greeting.lines.join(' | ')}`);
    await command(reader, socket, `EHLO ${config.host}`, [250]);
    if (config.useTls) {
      await command(reader, socket, 'STARTTLS', [220]);
      reader.detach();
      const secure = await upgradeTls(socket, config.host);
      socket = secure;
      reader = new LineReader(socket);
      await command(reader, socket, `EHLO ${config.host}`, [250]);
    }
    if (config.username && config.password !== null) {
      socket.write('AUTH LOGIN\r\n');
      let reply = await readReply(reader);
      if (reply.code !== 334) throw new SmtpError(`SMTP AUTH LOGIN 失败：${reply.lines.join(' | ')}`);
      socket.write(`${Buffer.from(config.username, 'utf8').toString('base64')}\r\n`);
      reply = await readReply(reader);
      if (reply.code !== 334) throw new SmtpError(`SMTP 用户名认证失败：${reply.lines.join(' | ')}`);
      socket.write(`${Buffer.from(config.password, 'utf8').toString('base64')}\r\n`);
      reply = await readReply(reader);
      if (reply.code !== 235) throw new SmtpError(`SMTP 密码认证失败：${reply.lines.join(' | ')}`);
    }
    await command(reader, socket, `MAIL FROM:<${config.fromAddr}>`, [250]);
    for (const recipient of to) await command(reader, socket, `RCPT TO:<${recipient}>`, [250, 251]);
    await command(reader, socket, 'DATA', [354]);
    socket.write(`${buildMessage(config.fromAddr, to, subject, body)}\r\n.\r\n`);
    const accepted = await readReply(reader);
    if (accepted.code !== 250) throw new SmtpError(`SMTP DATA 被拒绝：${accepted.lines.join(' | ')}`);
    socket.write('QUIT\r\n');
    await readReply(reader).catch(() => undefined);
  } catch (error) {
    if (error instanceof SmtpError) throw error;
    throw new SmtpError(`SMTP 投递失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    reader.detach();
    socket.end();
    if (socket !== raw) raw.destroy();
  }
}
