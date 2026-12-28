/**
 * The one call waiting for a yes, in the owner's words: where it goes and what it types or clicks. The multi-bot page
 * (`public/team/app.js`, a plain script outside this bundle) shows the same box: change the two together.
 */
export interface PendingCallRun {
  actionApproval?: { status: string; kind: 'tool' | 'agent'; ref: string; idempotencyKey: string } | undefined;
  pendingTool?: { toolId: string; input?: unknown; idempotencyKey?: string } | undefined;
  pendingDelegation?: { agentId: string; taskBrief?: unknown; idempotencyKey?: string } | undefined;
  steps?: Array<{ observations?: Array<{ tool: string; argument: string; result: unknown }> }>;
}
type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
const written = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);

/** Characters that show as nothing, or reorder the text around them, are written out: the owner approves what is really sent. */
export function plainly(value: unknown): string {
  return String(value).replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E0FFF}]/gu,
    char => `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
}

/** What the page itself calls a field or button: from the last time this Run read that same page. A selector like `button >> nth=5` says little. */
function labelsSeen(run: PendingCallRun, input: Fields): Map<string, string> {
  const labels = new Map<string, string>();
  for (const step of run.steps ?? []) for (const seen of step.observations ?? []) {
    if (seen.tool !== 'browser') continue;
    let asked: Fields | undefined;
    try { asked = fields(JSON.parse(seen.argument)); } catch { continue; }
    if (!asked || asked.url !== input.url || asked.session !== input.session) continue;
    const form = fields(fields(seen.result)?.output)?.form;
    for (const line of Array.isArray(form) ? form : []) {
      const [selector, , label] = String(line).split(' | ');
      if (selector && label?.trim()) labels.set(selector, label.trim());
    }
  }
  return labels;
}

const HUMAN_STEPS: Record<string, string> = { captcha: '人机验证', sms: '短信验证码', app_confirm: 'App 里确认', email: '邮件验证', other: '其他' };
const LOGIN_FIELDS: Record<string, string> = { username: '用户名', password: '密码', totp: '动态验证码' };
/** One browser step: what it does, and the exact text it types or chooses. A step this page does not know is shown as it is. */
function browserStep(value: unknown, labels: Map<string, string>): [what: string, text?: string] {
  const step = fields(value) ?? {};
  const where = (selector: unknown) => `${plainly(selector)}${labels.has(String(selector)) ? `（页面上写着「${plainly(labels.get(String(selector)))}」）` : ''}`;
  switch (step.action) {
    case 'type': return [`在 ${where(step.selector)} 里填：`, step.text === '' ? '（清空）' : written(step.text)];
    case 'click': return [`点击 ${where(step.selector)}`];
    case 'select': return [`在 ${where(step.selector)} 里选：`, [step.option].flat().join('\n')];
    case 'check': return [`${step.checked === false ? '取消勾选' : '勾选'} ${where(step.selector)}`];
    case 'press': return [`按键 ${plainly(step.key)}`];
    case 'wait': return [`等待${step.selector ? ` ${where(step.selector)} 出现` : ''}${step.ms === undefined ? '' : ` ${plainly(step.ms)} 毫秒`}`];
    case 'fill_credential': return [`在 ${where(step.selector)} 里填存下的${LOGIN_FIELDS[String(step.field)] ?? plainly(step.field)}（内容不会显示）`];
    case 'sign_in': return ['用存下的登录信息登录'];
    case 'ask_human': return step.reason ? [`请人处理：${HUMAN_STEPS[String(step.kind)] ?? plainly(step.kind)}`, written(step.reason)] : [`请人处理：${HUMAN_STEPS[String(step.kind)] ?? plainly(step.kind)}`];
    default: return ['其他步骤：', written(value)];
  }
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag); made.textContent = text; return made;
}
const exact = (text: string) => node('pre', plainly(text));

/** Fills `box` with the call waiting under `key`. A yes goes to the call with that key, so no other one is ever described. */
export function describePendingCall(box: HTMLElement, run: PendingCallRun | undefined, action: { kind: 'tool' | 'agent'; ref: string; idempotencyKey: string }): void {
  const call = action.kind === 'agent' ? run?.pendingDelegation : run?.pendingTool;
  if (!run || !call || call.idempotencyKey !== action.idempotencyKey) {
    box.replaceChildren(node('p', '读不到这次动作的具体内容。想先看清楚，请刷新页面再决定。'));
    return;
  }
  if ('agentId' in call) { box.replaceChildren(node('p', '交给它的内容：'), exact(written(call.taskBrief))); return; }
  const input = fields(call.input);
  if (call.toolId !== 'browser' || !input) { box.replaceChildren(node('p', '调用时带的内容：'), exact(written(call.input))); return; }
  const labels = labelsSeen(run, input), steps = Array.isArray(input.steps) ? input.steps as unknown[] : [];
  const parts: HTMLElement[] = [node('p', input.url ? '用浏览器打开：' : '在这个登录已打开的页面上继续：')];
  if (input.url) parts.push(exact(written(input.url)));
  if (input.session) parts.push(node('p', input.session === 'new' ? '用一个新的登录浏览器（注册账号）' : `用存下的登录 ${plainly(input.session)}`));
  if (steps.length) {
    const list = node('ol');
    for (const step of steps) {
      const [what, text] = browserStep(step, labels), item = node('li', what);
      if (text !== undefined) item.append(exact(text));
      list.append(item);
    }
    parts.push(list);
  } else parts.push(node('p', '只打开看，不填写、不点击。'));
  box.replaceChildren(...parts);
}
