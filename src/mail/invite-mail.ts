import type { MailMessage, Mailer } from './smtp-mailer.js';
import { MailError } from './smtp-mailer.js';

/** What an invite mail says: who invited, which Google account to use, where to sign in, and until when. */
export interface InviteMailInput {
  to: string;
  inviterName: string;
  inviterEmail?: string | undefined;
  /** This deployment's public address, e.g. https://aeeis.com. */
  address: string;
  expiresAt: string;
}

/** The date an invite lasts until, as people read it (UTC, YYYY-MM-DD). */
const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);

export function inviteMail(input: InviteMailInput): MailMessage {
  const inviter = input.inviterName.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || '管理员';
  const address = input.address.replace(/\/+$/, '');
  const text = [
    '你好，',
    '',
    `${inviter} 邀请你加入 AEEIS。`,
    '',
    `请用这个 Google 账号（${input.to}）登录：`,
    address,
    '',
    `邀请在 ${day(input.expiresAt)}（UTC）前有效。过期了可以请 ${inviter} 再邀请一次。`,
    '',
    `AEEIS 存什么、谁能看、怎么删：${address}/privacy`,
    '',
    `这封邮件由 AEEIS 自动发出。如果你不认识 ${inviter}，可以忽略它。`,
  ].join('\n');
  return { to: input.to, subject: `${inviter} 邀请你使用 AEEIS`, text, ...(input.inviterEmail ? { replyTo: input.inviterEmail } : {}) };
}

/** Sent, or why not, in words the inviting page can show. The invite itself stands either way. */
export type InviteMailResult = { sent: true } | { sent: false; error: string };

export async function sendInviteMail(mailer: Mailer, input: InviteMailInput): Promise<InviteMailResult> {
  try {
    await mailer.send(inviteMail(input));
    return { sent: true };
  } catch (error) {
    const detail = error instanceof MailError ? error.message : error instanceof Error ? error.message : String(error);
    console.error('AEEIS invite mail was not sent', detail);
    return { sent: false, error: detail.slice(0, 200) };
  }
}
