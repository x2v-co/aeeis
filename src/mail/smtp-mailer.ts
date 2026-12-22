import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

/**
 * A small SMTP client for the few mails AEEIS sends (an invite, a routine's report). It speaks only what a mail provider such as Google
 * Workspace (smtp.gmail.com) needs: implicit TLS on 465, or STARTTLS on 587; AUTH PLAIN; one recipient; a UTF-8
 * plain-text body, with an HTML version when there is one, sent as base64. It never authenticates without TLS, except to a loopback test server.
 */
export interface MailMessage { to: string; subject: string; text: string; html?: string | undefined; replyTo?: string | undefined }
export interface Mailer { send(message: MailMessage): Promise<void> }

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  from: { address: string; name?: string | undefined };
  /** TLS from the first byte (port 465 by default); otherwise STARTTLS. */
  secure?: boolean;
  /** Whole conversation, connect to QUIT. */
  timeoutMs?: number;
  /** Tests only: a loopback server without TLS. */
  allowPlaintextLoopback?: boolean;
  /** Tests only: trust this CA for the server's certificate. */
  ca?: string | Buffer;
}

/** An SMTP failure the page can show without exposing the server's whole reply. */
export class MailError extends Error {
  constructor(message: string, readonly code?: number) { super(message); this.name = 'MailError'; }
}

const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;
function headerSafe(value: string, what: string): string {
  if (/[\r\n\u0000]/.test(value)) throw new MailError(`${what} contains a line break`);
  return value;
}
function address(value: string, what: string): string {
  const trimmed = headerSafe(value.trim(), what);
  if (!ADDRESS.test(trimmed) || trimmed.length > 320) throw new MailError(`${what} is not a mail address`);
  return trimmed;
}
/** RFC 2047 encoded word: any non-ASCII header text goes as UTF-8 base64. */
function encodedWord(value: string): string {
  const safe = headerSafe(value, 'Header');
  return /^[\x20-\x7e]*$/.test(safe) ? safe : `=?UTF-8?B?${Buffer.from(safe, 'utf8').toString('base64')}?=`;
}
function wrap(base64: string): string { return base64.replace(/.{1,76}/g, line => `${line}\r\n`); }

/** The message as it goes after DATA, headers and body, ending with CRLF. Base64 never starts a line with a dot. */
export function formatMessage(config: Pick<SmtpConfig, 'from'>, message: MailMessage, now = new Date()): string {
  const from = address(config.from.address, 'From');
  const to = address(message.to, 'To');
  const domain = from.split('@')[1]!;
  const fromName = config.from.name?.trim();
  const headers = [
    `From: ${fromName ? `${encodedWord(fromName)} <${from}>` : from}`,
    `To: ${to}`,
    ...(message.replyTo ? [`Reply-To: ${address(message.replyTo, 'Reply-To')}`] : []),
    `Subject: ${encodedWord(message.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  const part = (type: string, body: string) => `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(Buffer.from(body.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64'))}`;
  const start = headers.join('\r\n');
  if (message.html === undefined) return `${start}\r\n${part('text/plain', message.text)}`;
  const boundary = `aeeis_${randomUUID()}`;
  return `${start}\r\nContent-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${part('text/plain', message.text)}--${boundary}\r\n${part('text/html', message.html)}--${boundary}--\r\n`;
}

/** Reads SMTP replies: lines `250-…` continue, `250 …` ends one reply. */
class ReplyReader {
  private buffer = '';
  private waiting: { resolve: (reply: { code: number; text: string }) => void; reject: (error: Error) => void } | undefined;
  private lines: string[] = [];
  private failure: Error | undefined;
  constructor(private socket: net.Socket | tls.TLSSocket) { this.attach(socket); }
  attach(socket: net.Socket | tls.TLSSocket): void {
    this.socket = socket;
    // No setEncoding: STARTTLS hands this same socket to TLS, which needs raw bytes. SMTP replies are ASCII.
    socket.on('data', (chunk: Buffer) => { this.buffer += chunk.toString('utf8'); this.drain(); });
    socket.on('error', error => this.fail(error));
    socket.on('close', () => this.fail(new MailError('The mail server closed the connection')));
  }
  detach(): void { this.socket.removeAllListeners('data'); this.socket.removeAllListeners('error'); this.socket.removeAllListeners('close'); }
  next(): Promise<{ code: number; text: string }> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; this.drain(); });
  }
  private drain(): void {
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const text = this.lines.map(item => item.slice(4)).join('\n');
        const code = Number(line.slice(0, 3));
        this.lines = [];
        const waiting = this.waiting; this.waiting = undefined;
        if (waiting) waiting.resolve({ code, text }); else this.failure ??= new MailError('Unexpected reply from the mail server', code);
        return;
      }
      if (this.buffer.length > 64_000 || this.lines.length > 200) { this.fail(new MailError('The mail server reply is too long')); return; }
    }
  }
  private fail(error: Error): void {
    this.failure ??= error;
    const waiting = this.waiting; this.waiting = undefined;
    waiting?.reject(this.failure);
  }
}

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '::1';

export class SmtpMailer implements Mailer {
  constructor(private readonly config: SmtpConfig) {
    if (!config.host.trim()) throw new MailError('SMTP host is required');
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new MailError('SMTP port is not valid');
    if (!config.user || !config.password) throw new MailError('SMTP user and password are required');
    address(config.from.address, 'From');
    if (config.allowPlaintextLoopback && !isLoopback(config.host)) throw new MailError('Plaintext SMTP is only for a loopback test server');
  }

  async send(message: MailMessage): Promise<void> {
    const data = formatMessage(this.config, message);
    const to = address(message.to, 'To');
    const from = address(this.config.from.address, 'From');
    const timeoutMs = this.config.timeoutMs ?? 20_000;
    let socket: net.Socket | tls.TLSSocket | undefined;
    const timer = setTimeout(() => socket?.destroy(new MailError('The mail server did not answer in time')), timeoutMs);
    try {
      const implicitTls = this.config.secure ?? this.config.port === 465;
      socket = implicitTls ? await this.connectTls() : await this.connectPlain();
      const reader = new ReplyReader(socket);
      const expect = async (codes: number[], what: string) => {
        const reply = await reader.next();
        if (!codes.includes(reply.code)) throw new MailError(`${what}: ${reply.code} ${reply.text.split('\n')[0]!.slice(0, 160)}`, reply.code);
        return reply;
      };
      const say = (line: string) => { socket!.write(`${line}\r\n`); };
      await expect([220], 'Greeting');
      say('EHLO aeeis');
      let hello = await expect([250], 'EHLO');
      if (!implicitTls) {
        if (/(^|\n)STARTTLS/i.test(hello.text)) {
          say('STARTTLS');
          await expect([220], 'STARTTLS');
          reader.detach();
          socket = await this.upgrade(socket as net.Socket);
          reader.attach(socket);
          say('EHLO aeeis');
          hello = await expect([250], 'EHLO');
        } else if (!(this.config.allowPlaintextLoopback && isLoopback(this.config.host))) {
          throw new MailError('The mail server does not offer TLS; refusing to send the password in the clear');
        }
      }
      say(`AUTH PLAIN ${Buffer.from(`\u0000${this.config.user}\u0000${this.config.password}`, 'utf8').toString('base64')}`);
      await expect([235], 'Sign-in to the mail server');
      say(`MAIL FROM:<${from}>`);
      await expect([250], 'MAIL FROM');
      say(`RCPT TO:<${to}>`);
      await expect([250, 251], 'RCPT TO');
      say('DATA');
      await expect([354], 'DATA');
      socket.write(`${data}.\r\n`);
      await expect([250], 'Message');
      say('QUIT');
      await reader.next().catch(() => undefined);
    } finally {
      clearTimeout(timer);
      socket?.destroy();
    }
  }

  private connectTls(): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host: this.config.host, port: this.config.port, servername: this.config.host, ...(this.config.ca ? { ca: this.config.ca } : {}) }, () => resolve(socket));
      socket.once('error', reject);
    });
  }
  private connectPlain(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.config.host, port: this.config.port }, () => resolve(socket));
      socket.once('error', reject);
    });
  }
  private upgrade(plain: net.Socket): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ socket: plain, servername: this.config.host, ...(this.config.ca ? { ca: this.config.ca } : {}) }, () => resolve(socket));
      socket.once('error', reject);
    });
  }
}

/** The mailer from the environment, or undefined when no SMTP host is set. */
export function mailerFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpMailer | undefined {
  const host = env.AEEIS_SMTP_HOST?.trim();
  if (!host) return undefined;
  const user = env.AEEIS_SMTP_USER?.trim() ?? '';
  // Google shows app passwords in groups of four; the spaces are not part of it.
  const password = (env.AEEIS_SMTP_PASSWORD ?? '').replace(/\s+/g, '');
  if (!user || !password) throw new Error('AEEIS_SMTP_HOST needs AEEIS_SMTP_USER and AEEIS_SMTP_PASSWORD (or AEEIS_SMTP_PASSWORD_FILE)');
  const port = Number(env.AEEIS_SMTP_PORT?.trim() || 465);
  return new SmtpMailer({ host, port, user, password, from: { address: env.AEEIS_MAIL_FROM?.trim() || user, name: env.AEEIS_MAIL_FROM_NAME?.trim() || 'AEEIS' } });
}
