import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { MailError, SmtpMailer, formatMessage, mailerFromEnv, type Mailer, type MailMessage } from '../src/mail/smtp-mailer.js';
import { inviteMail, sendInviteMail } from '../src/mail/invite-mail.js';

/** A throwaway self-signed certificate for localhost, or undefined where openssl is missing. */
function localCert(): { key: string; cert: string } | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'aeeis-smtp-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  } catch { return undefined; }
}
const cert = localCert();

interface Seen { commands: string[]; data?: string; auth?: string; tls: boolean }
type Mode = 'plain' | 'starttls' | 'implicit';
/** A tiny SMTP server that records what it is told. `rejectAuth` answers 535 to AUTH. */
async function fakeSmtp(mode: Mode, options: { rejectAuth?: boolean } = {}) {
  const seen: Seen = { commands: [], tls: mode === 'implicit' };
  const sockets = new Set<net.Socket>();
  const serve = (socket: net.Socket | tls.TLSSocket, greet = true) => {
    sockets.add(socket);
    let buffer = '', inData = false;
    const reply = (line: string) => socket.write(`${line}\r\n`);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') { inData = false; reply('250 2.0.0 queued'); } else seen.data = `${seen.data ?? ''}${line}\r\n`;
          continue;
        }
        seen.commands.push(line.startsWith('AUTH') ? 'AUTH' : line);
        const verb = line.split(' ')[0]!.toUpperCase();
        if (verb === 'EHLO') socket.write(`250-fake.smtp\r\n${mode === 'starttls' && !seen.tls ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN\r\n`);
        else if (verb === 'STARTTLS') {
          reply('220 2.0.0 ready');
          socket.removeListener('data', onData);
          const secure = new tls.TLSSocket(socket, { isServer: true, key: cert!.key, cert: cert!.cert });
          seen.tls = true;
          serve(secure, false);
          return;
        } else if (verb === 'AUTH') { seen.auth = line.slice('AUTH PLAIN '.length); reply(options.rejectAuth ? '535 5.7.8 bad credentials' : '235 2.7.0 accepted'); }
        else if (verb === 'MAIL' || verb === 'RCPT') reply('250 2.1.0 ok');
        else if (verb === 'DATA') { inData = true; reply('354 go ahead'); }
        else if (verb === 'QUIT') { reply('221 bye'); socket.end(); }
        else reply('502 not implemented');
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
    // After STARTTLS a server does not greet again: the client speaks first (EHLO).
    if (greet) reply('220 fake.smtp ESMTP');
  };
  const server = mode === 'implicit' ? tls.createServer({ key: cert!.key, cert: cert!.cert }, socket => serve(socket)) : net.createServer(socket => serve(socket));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });
const message: MailMessage = { to: 'pat@gmail.com', subject: '艾丽丝 邀请你使用 AEEIS', text: '你好，\n.以点开头的一行\n第三行', replyTo: 'alice@x2v.co' };
const decodeBody = (data: string) => Buffer.from(data.split('\r\n\r\n').slice(1).join('').replace(/\r\n/g, ''), 'base64').toString('utf8');

describe('invite mail', () => {
  it('formats one UTF-8 message: encoded subject and sender name, base64 body, no header injection', () => {
    const raw = formatMessage({ from: { address: 'service@x2v.co', name: 'AEEIS 邀请' } }, message, new Date('2026-11-30T08:00:00Z'));
    expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from(message.subject).toString('base64')}?=`);
    expect(raw).toMatch(/^From: =\?UTF-8\?B\?.+\?= <service@x2v\.co>\r\n/);
    expect(raw).toContain('To: pat@gmail.com\r\n');
    expect(raw).toContain('Reply-To: alice@x2v.co\r\n');
    expect(raw).toContain('Content-Transfer-Encoding: base64');
    expect(decodeBody(raw)).toBe('你好，\r\n.以点开头的一行\r\n第三行');
    expect(raw.split('\r\n').every(line => line.length <= 998 && !line.startsWith('.'))).toBe(true);
    expect(() => formatMessage({ from: { address: 'service@x2v.co' } }, { ...message, subject: 'hi\r\nBcc: x@y.z' })).toThrow(MailError);
    expect(() => formatMessage({ from: { address: 'service@x2v.co' } }, { ...message, to: 'pat@gmail.com\r\nBcc: x@y.z' })).toThrow(MailError);
    expect(() => formatMessage({ from: { address: 'service@x2v.co' } }, { ...message, to: 'not an address' })).toThrow(MailError);
  });

  it('says who invited, which Google account to use, where to sign in and until when', () => {
    const mail = inviteMail({ to: 'pat@gmail.com', inviterName: '艾丽丝', inviterEmail: 'alice@x2v.co', address: 'https://aeeis.com/', expiresAt: '2026-12-14T08:00:00.000Z' });
    expect(mail).toMatchObject({ to: 'pat@gmail.com', subject: '艾丽丝 邀请你使用 AEEIS', replyTo: 'alice@x2v.co' });
    expect(mail.text).toContain('请用这个 Google 账号（pat@gmail.com）登录：\nhttps://aeeis.com\n');
    expect(mail.text).toContain('2026-12-14（UTC）前有效');
    expect(mail.text).toContain('https://aeeis.com/privacy');
    expect(inviteMail({ to: 'pat@gmail.com', inviterName: 'a\r\nb', address: 'https://aeeis.com', expiresAt: '2026-12-14T08:00:00.000Z' }).subject).toBe('a b 邀请你使用 AEEIS');
  });

  it('sends through a server without TLS only on loopback, when the test allows it', async () => {
    const smtp = await fakeSmtp('plain'); closers.push(smtp.close);
    await new SmtpMailer({ host: '127.0.0.1', port: smtp.port, user: 'service@x2v.co', password: 'app-password', from: { address: 'service@x2v.co' }, allowPlaintextLoopback: true }).send(message);
    expect(smtp.seen.commands).toEqual(['EHLO aeeis', 'AUTH', 'MAIL FROM:<service@x2v.co>', 'RCPT TO:<pat@gmail.com>', 'DATA', 'QUIT']);
    expect(Buffer.from(smtp.seen.auth!, 'base64').toString('utf8')).toBe('\u0000service@x2v.co\u0000app-password');
    expect(decodeBody(smtp.seen.data!)).toBe('你好，\r\n.以点开头的一行\r\n第三行');
  });

  it('never sends the password to a server that offers no TLS', async () => {
    const smtp = await fakeSmtp('plain'); closers.push(smtp.close);
    await expect(new SmtpMailer({ host: '127.0.0.1', port: smtp.port, user: 'u@x2v.co', password: 'p', from: { address: 'u@x2v.co' } }).send(message)).rejects.toThrow(/does not offer TLS/);
    expect(smtp.seen.commands).not.toContain('AUTH');
    expect(() => new SmtpMailer({ host: 'smtp.example.com', port: 25, user: 'u@x2v.co', password: 'p', from: { address: 'u@x2v.co' }, allowPlaintextLoopback: true })).toThrow(/loopback/);
  });

  it.skipIf(!cert)('upgrades with STARTTLS before signing in', async () => {
    const smtp = await fakeSmtp('starttls'); closers.push(smtp.close);
    await new SmtpMailer({ host: 'localhost', port: smtp.port, user: 'u@x2v.co', password: 'p', from: { address: 'u@x2v.co' }, ca: cert!.cert }).send(message);
    expect(smtp.seen.tls).toBe(true);
    expect(smtp.seen.commands).toEqual(['EHLO aeeis', 'STARTTLS', 'EHLO aeeis', 'AUTH', 'MAIL FROM:<u@x2v.co>', 'RCPT TO:<pat@gmail.com>', 'DATA', 'QUIT']);
  });

  it.skipIf(!cert)('speaks TLS from the first byte when the server expects it, and checks its certificate', async () => {
    const smtp = await fakeSmtp('implicit'); closers.push(smtp.close);
    await new SmtpMailer({ host: 'localhost', port: smtp.port, secure: true, user: 'u@x2v.co', password: 'p', from: { address: 'u@x2v.co' }, ca: cert!.cert }).send(message);
    expect(smtp.seen.commands).toContain('DATA');
    await expect(new SmtpMailer({ host: 'localhost', port: smtp.port, secure: true, user: 'u@x2v.co', password: 'p', from: { address: 'u@x2v.co' } }).send(message)).rejects.toThrow();
  });

  it('reports a refused sign-in as not sent, and the invite page gets the reason', async () => {
    const smtp = await fakeSmtp('plain', { rejectAuth: true }); closers.push(smtp.close);
    const mailer = new SmtpMailer({ host: '127.0.0.1', port: smtp.port, user: 'u@x2v.co', password: 'wrong', from: { address: 'u@x2v.co' }, allowPlaintextLoopback: true });
    const result = await sendInviteMail(mailer, { to: 'pat@gmail.com', inviterName: '艾丽丝', address: 'https://aeeis.com', expiresAt: '2026-12-14T08:00:00.000Z' });
    expect(result).toEqual({ sent: false, error: expect.stringContaining('535') });
    expect(smtp.seen.commands).not.toContain('DATA');
  });

  it('reads its settings from the environment, without the spaces Google shows in app passwords', async () => {
    expect(mailerFromEnv({})).toBeUndefined();
    expect(() => mailerFromEnv({ AEEIS_SMTP_HOST: 'smtp.gmail.com' })).toThrow(/AEEIS_SMTP_USER/);
    const smtp = await fakeSmtp('plain'); closers.push(smtp.close);
    const mailer = mailerFromEnv({ AEEIS_SMTP_HOST: 'smtp.gmail.com', AEEIS_SMTP_USER: 'service@x2v.co', AEEIS_SMTP_PASSWORD: 'abcd efgh ijkl mnop' })!;
    expect(mailer).toBeInstanceOf(SmtpMailer);
    // Same settings pointed at the fake server, to see the password as sent.
    const env = { AEEIS_SMTP_HOST: '127.0.0.1', AEEIS_SMTP_PORT: String(smtp.port), AEEIS_SMTP_USER: 'service@x2v.co', AEEIS_SMTP_PASSWORD: 'abcd efgh ijkl mnop' };
    const local = mailerFromEnv(env)! as unknown as { config: { password: string; from: { address: string; name: string } } };
    expect(local.config.password).toBe('abcdefghijklmnop');
    expect(local.config.from).toEqual({ address: 'service@x2v.co', name: 'AEEIS' });
  });
});

export type { Mailer };
