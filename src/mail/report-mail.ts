import { HELD_REPORT_WORDS } from '../rejected-report.js';
import { Marked } from 'marked';
import { findDrafts } from '../drafts.js';
import type { MailMessage } from './smtp-mailer.js';

/** What happened to a routine that its owner is told by mail. */
export type RoutineMailKind = 'report' | 'rejected' | 'unfinished' | 'failed' | 'waiting' | 'start_failed' | 'late';
export interface RoutineMailInput {
  to: string;
  kind: RoutineMailKind;
  /** Left out of a private routine's mail, like its text. */
  name?: string | undefined;
  /** The report, or why it stopped. Never set for a private Run. */
  text?: string | undefined;
  /** Why the review turned the report down, or the steps that were left; they stand before the text. */
  reasons?: readonly string[] | undefined;
  /** When the work started (or should have). */
  at: string;
  timeZone?: string | undefined;
  url: string;
}

/** Mail programs cut long mails off; the page always has the whole report. */
export const MAX_REPORT_CHARS = 40_000;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const webLink = (href: string) => /^(https?:\/\/|mailto:)/i.test(href.trim());
/** A report quotes web pages, so it is untrusted: no raw HTML, no images (they would report the opening), web links only. */
const markdown = new Marked({ gfm: true, breaks: true, renderer: {
  html({ text }) { return escapeHtml(text); },
  image({ text, href }) { return escapeHtml(text || href); },
  link({ href, tokens }) { const label = this.parser.parseInline(tokens); return webLink(href) ? `<a href="${escapeHtml(href)}">${label}</a>` : label; },
} });
export function reportHtml(text: string): string { return markdown.parse(text, { async: false }); }

function day(at: string, timeZone = 'UTC'): string {
  const format = (zone: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: zone, month: 'long', day: 'numeric' }).format(new Date(at));
  try { return format(timeZone); } catch { return format('UTC'); }
}
const HEADLINES: Record<RoutineMailKind, string> = {
  report: '写好了', rejected: HELD_REPORT_WORDS.rejected.headline, unfinished: HELD_REPORT_WORDS.unfinished.headline, failed: '这次没做成', waiting: '停下来等你', start_failed: '这次没能开始', late: '没有按时开始',
};

/** Where the buttons under a report lead: a part of its page. Opening one changes nothing, as mail scanners open links too;
 * the page asks for one more press before it saves a rating. */
function reportButtons(text: string, url: string, rated: boolean): Array<{ label: string; url: string }> {
  const drafts = findDrafts(text).length;
  return [...(rated ? [{ label: '有用', url: `${url}#useful` }, { label: '没用', url: `${url}#useless` }] : []), ...(drafts ? [{ label: `${drafts} 篇稿件，逐篇复制`, url: `${url}#drafts` }] : [])];
}
const BUTTON = 'display:inline-block;margin:0 8px 8px 0;padding:6px 16px;border:1px solid #999;border-radius:6px;color:inherit;text-decoration:none';

export function routineMail(input: RoutineMailInput): MailMessage {
  const name = input.name?.replace(/\s+/g, ' ').trim() || '一个例程';
  const text = input.text?.trim() ?? '';
  const cut = text.length > MAX_REPORT_CHARS;
  const body = cut ? `${text.slice(0, MAX_REPORT_CHARS)}…` : text;
  // A finished report's name and date are the subject: the mail list reads as a list of reports.
  const subject = input.kind === 'report' && input.name ? `${name} · ${day(input.at, input.timeZone)}` : `${name}${HEADLINES[input.kind]} · ${day(input.at, input.timeZone)}`;
  const held = input.kind === 'rejected' || input.kind === 'unfinished' ? HELD_REPORT_WORDS[input.kind] : undefined;
  const lead = held ? `${name}${input.kind === 'rejected' ? '写了，但复核没通过' : '没做完就停下了'}。${body ? held.caution : '正文和原因请在 AEEIS 里看。'}`
    : input.kind !== 'report' ? `${name}${HEADLINES[input.kind]}。` : body ? '' : `${name}写好了，正文请在 AEEIS 里看。`;
  const open = `${cut ? '后面还有，完整内容在这里' : '在 AEEIS 里打开'}：`;
  // Without the report in the mail there is nothing to rate yet.
  const buttons = (input.kind === 'report' || held) && text ? reportButtons(text, input.url, input.kind === 'report') : [];
  const reasons = body && held ? input.reasons ?? [] : [];
  const foot = '这封邮件由 AEEIS 自动发出，因为你给这个例程开了「发到邮箱」。不想再收到，在这位 Bot 的「例程」里点「不再发邮件」。';
  return {
    to: input.to, subject,
    text: [lead, reasons.length ? `${held!.reasons}：\n${reasons.map(reason => `- ${reason}`).join('\n')}\n\n——` : '', body, buttons.map(item => `${item.label}：${item.url}`).join('\n'), `${open}\n${input.url}`, `——\n${foot}`].filter(Boolean).join('\n\n'),
    html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}pre{white-space:pre-wrap}</style></head>`
      + `<body style="margin:0 auto;max-width:680px;padding:16px;font:16px/1.7 -apple-system,'PingFang SC','Microsoft YaHei',sans-serif;overflow-wrap:anywhere">`
      + `${lead ? `<p>${escapeHtml(lead)}</p>` : ''}${reasons.length ? `<div style="margin:16px 0;padding:8px 16px;border-left:4px solid #b7791f"><strong>${held!.reasons}</strong><ul style="margin:8px 0;padding-left:20px">${reasons.map(reason => `<li>${escapeHtml(reason)}</li>`).join('')}</ul></div>` : ''}${body ? reportHtml(body) : ''}`
      + `${buttons.length ? `${input.kind === 'report' ? '<p>这份报告有用吗？</p>' : ''}<p>${buttons.map(item => `<a href="${escapeHtml(item.url)}" style="${BUTTON}">${item.label}</a>`).join('')}</p>` : ''}<p>${open}<a href="${escapeHtml(input.url)}">${escapeHtml(input.url)}</a></p>`
      + `<hr><p style="font-size:13px;color:#666">${foot}</p></body></html>`,
  };
}
