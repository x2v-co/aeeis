import { describe, expect, it, vi } from 'vitest';
import { projectChannelBoard, taskActionLine, type BoardConversationView } from '../src/channel-task-action.js';
import { answerAsk, response, date, scope, runId, ownedBot, fixture, runFixture, harness, intervals, start, doc, el, fill, submit, clickText, sendReady, ready, messagePosts, dom, css } from './support/conversations-ui.js';

describe('single-entry conversation workbench', () => {
  it('routes the old quick composer through the selected OwnedBot conversation', async () => {
    const view = fixture('bot'), h = harness(view);
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } }); await ready(); await sendReady();
    expect(el('bot-note-copy').textContent).toContain('直接发送任务');
    expect(el('conversation-empty').textContent).toContain('直接交给我');
    expect(el('entry-defaults').hidden).toBe(false);
    fill('quick-goal', '核对发布风险');
    el('quick-run').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]).toMatchObject({ url: `/api/conversations/${view.id}/messages`, body: { intent: 'execute', text: '核对发布风险' } });
    expect(h.posts.some(post => post.url === '/api/runs')).toBe(false);
  });

  it('sends the owner\'s acceptance requirements with the next execution only', async () => {
    const view = fixture('bot'), h = harness(view);
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } }); await ready(); await sendReady();
    el<HTMLTextAreaElement>('acceptance').value = '标题是「番茄钟」\n\n  打开时显示 25:00  ';
    el('acceptance').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(el('entry-defaults-text').textContent).toContain('下一次执行带 2 条验收要求');
    fill('quick-goal', '做一个番茄钟网页');
    el('quick-run').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'execute', runOptions: { acceptance: ['标题是「番茄钟」', '打开时显示 25:00'] } });
    await vi.waitFor(() => expect(el<HTMLTextAreaElement>('acceptance').value).toBe(''));
    expect(el('entry-defaults-text').textContent).not.toContain('验收要求');
    await sendReady();
    fill('quick-goal', '再改一下颜色');
    el('quick-run').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.body.runOptions).not.toHaveProperty('acceptance');
  });

  it('keeps speaking as an OwnedBot as discussion even when its owner can execute', async () => {
    const h = harness(fixture('bot'));
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } }); await ready(); await sendReady();
    fill('life-speaker', ownedBot.id);
    fill('conversation-text', '我来补充讨论'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'discuss', speaker: { role: 'agent', id: ownedBot.id } });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
  });

  it('drops the old Bot cards and ignores its delayed refresh after switching Bot', async () => {
    const view = fixture('bot');
    view.tasks[0] = { ...view.tasks[0]!, status: 'needs_input', runId, latestRunId: runId, pendingQuestion: { text: '旧 Bot 的问题' } } as any;
    view.messages.push({ id: 'asked', role: 'user', text: '旧 Bot 的任务', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
    let delay = false, reply!: (value: unknown) => void;
    const h = harness(view, { handler(url, request) {
      if (delay && url === `/api/conversations/${view.id}` && request.method === 'GET') return new Promise(resolve => { reply = resolve; });
    } });
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } }); await ready();
    await vi.waitFor(() => expect(el('conversation-messages').textContent).toContain('旧 Bot 的问题'));
    delay = true; el('conversation-refresh').click();
    await vi.waitFor(() => expect(reply).toBeDefined());
    doc().querySelector<HTMLButtonElement>('[data-bot-id="aeeis"]')!.click();
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe('AEEIS'));
    reply(response(view));
    await vi.waitFor(() => expect(el<HTMLButtonElement>('conversation-refresh').disabled).toBe(false));
    expect(el('conversation-messages').textContent).not.toContain('旧 Bot');
    expect(doc().querySelector('#conversation-messages .decision-card')).toBeNull();
    expect(h.posts.some(post => /\/runs\//.test(post.url))).toBe(false);
  });
  it.each(['entry', 'bot'])('only records the message when the model is not ready, uses the authoritative focus and shows an honest acknowledgement (%s)', async surface => {
    const h = harness(fixture(surface), { model: false }); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    fill('conversation-text', '补充讨论背景'); submit();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执：已记录讨论'));
    expect(messagePosts(h)[0]?.body).toEqual({ text: '补充讨论背景', expectedRevision: 1, focus: 'keep', intent: 'discuss' });
    expect(el('conversation-messages').textContent).toContain('关联任务：发布方案');
    expect(el('conversation-messages').textContent).toContain('未调用模型');
    expect(el<HTMLAnchorElement>('entry-team').textContent).toBe('多 Bot 频道');
    expect(el<HTMLAnchorElement>('entry-team').getAttribute('href')).toBe('/team/');
    expect(el('conversation-send').textContent).toBe('记下来');
    expect(el('conversation-execution-note').textContent).toContain('只记下来');
    expect(h.posts.some(post => /\/runs$|\/approve$/.test(post.url))).toBe(false);
    expect(dom.window.getComputedStyle(el('quick-run')).display).toBe('none');
    expect(el('new-run')).not.toBeNull();
  });

  it('separates focus, notifications, reply and viewing Run details, retaining the single entry URL', async () => {
    const h = harness(); start(h.fetch); await ready();
    el('conversation-sync').click();
    await vi.waitFor(() => expect(el('conversation-messages').textContent).toContain('周报已完成'));
    expect(el('conversation-focus').textContent).toContain('发布方案');
    clickText('回复这条消息'); fill('conversation-text', '周报还有哪些问题？'); el('conversation-note').click();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ replyTo: 'notice', focus: 'keep', intent: 'discuss' });
    expect(el('conversation-focus').textContent).toContain('发布方案');
    clickText('查看此次运行');
    await vi.waitFor(() => expect(el('run-title').textContent).toBe('周报执行'));
    expect(dom.window.location.pathname).toBe('/');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.filter(post => post.url.endsWith('/focus'))).toHaveLength(0);
    clickText('设为讨论焦点', doc().querySelector('[data-task-id="task_b"]')!);
    await vi.waitFor(() => expect(el('conversation-focus').textContent).toContain('周报'));
    expect(h.posts.at(-1)?.body).toEqual({ taskId: 'task_b', expectedRevision: h.view.revision - 1 });
  });

  it('labels an unreadable task as 读不到', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'unreadable' };
    const h = harness(view);
    start(h.fetch); await ready();
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('读不到');
    expect(h.posts).toHaveLength(0);
  });

  it('shows ambiguous choices without executing or silently making a new task', async () => {
    const view = fixture();
    view.messages.push({ id: 'ambiguous', role: 'user', text: '继续那个任务', createdAt: date, route: { status: 'clarify', reason: 'ambiguous', taskIds: [], candidateTaskIds: ['task_a', 'task_b'], focusEffect: 'keep' } });
    const h = harness(view); start(h.fetch); await ready();
    expect(el('conversation-messages').textContent).toContain('待澄清：未执行');
    clickText('选择任务：周报');
    expect(h.posts).toHaveLength(0);
    expect(el<HTMLSelectElement>('conversation-target').value).toBe('task_b');
    expect(el('conversation-status').textContent).toContain('尚未执行');
    el('conversation-note').click(); await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ text: '继续那个任务', replyTo: 'ambiguous', taskIds: ['task_b'], focus: 'keep', intent: 'discuss' });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('newTask');
  });

  it('shows a suggested handoff to another Bot with 交给, puts a stalemate in 待处理, and never lists a Bot line there', async () => {
    const view = fixture('bot');
    const handoff = { offerId: 'handoff_1', from: ownedBot.id, to: 'bot_writer', toName: '阿写', note: '阿写熟悉报价', state: 'suggested', at: date };
    view.tasks.push({ id: 'task_q', title: '客户报价单', threadId: 'thread_q', status: 'discussion', handoff } as any);
    // An older Bot reply that was routed as waiting for a choice stays out of the inbox.
    view.messages.push({ id: 'bot_line', role: 'user', speaker: { role: 'agent', id: ownedBot.id }, text: '你好！', createdAt: date, route: { status: 'clarify', reason: 'ambiguous', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' } } as any);
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url === `/api/conversations/${view.id}/tasks/task_q/hand-off`) {
        (view.tasks.find(item => item.id === 'task_q') as any).handoff = { ...handoff, offerId: 'handoff_2', state: 'blocked', reason: '交接谈不拢：谈了 8 轮还没有结论' };
        view.revision++;
        return response(view);
      }
    } });
    start(h.fetch); await ready();
    const row = () => doc().querySelector<HTMLElement>('[data-task-id="task_q"]')!;
    await vi.waitFor(() => expect(row().textContent).toContain('建议交给阿写：阿写熟悉报价'));
    expect(el('attention-count').textContent).toBe('');
    expect(doc().querySelector('[data-message-id="bot_line"] [data-dismiss-message]')).toBeNull();
    const give = row().querySelector<HTMLButtonElement>('[data-hand-off]')!;
    expect(give.textContent).toBe('交给阿写');
    give.click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url.endsWith('/tasks/task_q/hand-off'))?.body).toEqual({ expectedRevision: 1 }));
    await vi.waitFor(() => expect(row().textContent).toContain('交给阿写没谈定，需要你决定'));
    await vi.waitFor(() => expect(el('attention-count').textContent).toBe('1 项待处理'));
    expect(row().querySelector('[data-hand-off]')?.textContent).toBe('再交给阿写');
    expect(messagePosts(h)).toHaveLength(0);
  });

  it('sets an unrouted message aside with 忽略: no message, no task, and it leaves the inbox', async () => {
    const view = fixture();
    view.messages.push({ id: 'ambiguous', role: 'user', text: '继续那个任务', createdAt: date, route: { status: 'clarify', reason: 'ambiguous', taskIds: [], candidateTaskIds: ['task_a', 'task_b'], focusEffect: 'keep' } });
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url === `/api/conversations/${view.id}/messages/ambiguous/dismiss`) {
        (view.messages.find(item => item.id === 'ambiguous') as any).dismissedAt = date; view.revision++;
        return response(view);
      }
    } });
    start(h.fetch); await ready();
    const row = () => doc().querySelector<HTMLElement>('[data-message-id="ambiguous"]')!;
    await vi.waitFor(() => expect(el('attention-count').textContent).toBe('1 项待处理'));
    expect(row().querySelector('[data-dismiss-message]')).not.toBeNull();
    row().querySelector<HTMLButtonElement>('[data-dismiss-message]')!.click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url.endsWith('/messages/ambiguous/dismiss'))?.body).toEqual({ expectedRevision: 1 }));
    await vi.waitFor(() => expect(el('attention-count').textContent).toBe(''));
    expect(row().textContent).toContain('已忽略');
    expect(row().textContent).not.toContain('选择任务：');
    expect(row().querySelector('[data-dismiss-message]')).toBeNull();
    expect(el('conversation-status').textContent).toContain('已忽略');
    // Nothing was said, chosen, or started.
    expect(messagePosts(h)).toHaveLength(0);
    expect(h.posts.filter(post => post.url.endsWith('/focus') || post.url.startsWith('/api/runs'))).toHaveLength(0);
  });

  it.each(['entry', 'bot'])('appends an explicit routing correction without executing, switching focus or rewriting the original route (%s)', async surface => {
    const view = fixture(surface);
    view.messages.push({ id: 'misrouted', role: 'user', text: '只属于周报的事实', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' } });
    const h = harness(view); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    clickText('纠正归属');
    expect(el<HTMLTextAreaElement>('conversation-text').readOnly).toBe(true);
    expect(el('conversation-correction-label').textContent).toContain('只属于周报的事实');
    expect(el<HTMLButtonElement>('conversation-note').disabled).toBe(true);
    expect(el('conversation-send').textContent).toBe('保存归属纠正');
    fill('conversation-target', 'task_b');
    el<HTMLButtonElement>('conversation-send').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(messagePosts(h)).toHaveLength(1);
    expect(messagePosts(h)[0]?.body).toEqual({ text: '纠正这条讨论的任务归属', expectedRevision: 1, taskIds: ['task_b'], correctsMessageId: 'misrouted', intent: 'discuss', focus: 'keep' });
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$/.test(post.url))).toBe(false);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(el('conversation-messages').textContent).toContain('原始关联任务（审计）：发布方案');
    expect(el('conversation-messages').textContent).toContain('当前有效归属（已纠正）：周报');
    expect(el('conversation-messages').textContent).toContain('归属纠正记录：misrouted');
    expect(el<HTMLTextAreaElement>('conversation-text').value).toBe('');
    expect(el<HTMLTextAreaElement>('conversation-text').readOnly).toBe(false);
  });

  it.each(['entry', 'bot'])('starts execution from the send button and forwards bounded options, never approval (%s)', async surface => {
    const h = harness(fixture(surface)); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    fill('conversation-target', '__new'); fill('conversation-task-title', '独立发布检查'); fill('conversation-text', '核查发布风险');
    fill('conversation-focus-effect', 'switch'); fill('materials', '资料 <script>unsafe</script>'); fill('allowed-tools', 'read'); fill('model-budget-tokens', '1200');
    expect((el('conversation-route') as HTMLDetailsElement).open).toBe(true);
    submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    // Sent: the routing part folds, so the messages and their cards get the room back.
    await vi.waitFor(() => expect((el('conversation-route') as HTMLDetailsElement).open).toBe(false));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'execute', focus: 'switch', newTask: { title: '独立发布检查' }, runOptions: { executionReview: 'auto', planning: 'dag', allowedTools: ['read'], modelBudget: { tokens: 1200 }, materials: [{ content: '资料 <script>unsafe</script>' }] } });
    expect(messagePosts(h)[0]?.body.runOptions).not.toHaveProperty('goal');
    expect(messagePosts(h)[0]?.body.runOptions).not.toHaveProperty('goalId');
    expect(messagePosts(h)[0]?.body.runOptions).not.toHaveProperty('taskExecution');
    expect(h.posts.some(post => post.url.endsWith('/approve'))).toBe(false);
  });

  it.each(['entry', 'bot'])('keeps the chosen execution review on the next run and does not execute a noted message (%s)', async surface => {
    const h = harness(fixture(surface)); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    fill('execution-review', 'yolo');
    expect(el('conversation-execution-note').textContent).toContain('YOLO');
    fill('conversation-text', '只是讨论');
    el('conversation-note').click();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body.intent).toBe('discuss');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    await sendReady();
    expect(el<HTMLSelectElement>('execution-review').value).toBe('yolo');
    fill('conversation-text', '现在执行');
    submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.body).toMatchObject({ intent: 'execute', runOptions: { executionReview: 'yolo', planning: 'direct' } });
    expect(el('conversation-execution-note').textContent).toContain('直接执行');
    await vi.waitFor(() => expect(el<HTMLSelectElement>('execution-review').value).toBe('yolo'));
    expect(h.posts.some(post => post.url.endsWith('/approve'))).toBe(false);
    dom.window.localStorage.removeItem('aeeis.execution-review');
  });

  it('switches the next explicit run to a task graph when the request leaves the read-only boundary', async () => {
    const h = harness(); start(h.fetch); await ready();
    fill('conversation-text', '今天天气怎么样');
    expect(el('conversation-execution-note').textContent).toContain('先出任务图');
    expect(el('conversation-execution-note').textContent).toContain('实时数据');
    await sendReady();
    submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'execute', runOptions: { planning: 'dag' } });
    fill('allowed-tools', '');
    fill('conversation-text', '读这张纸条');
    expect(el('conversation-execution-note').textContent).toContain('直接执行');
  });

  it.each(['entry', 'bot'])('blocks execution of nonterminal tasks but still accepts discussion (%s)', async surface => {
    const view = fixture(surface); view.tasks[0]!.status = 'needs_input';
    const h = harness(view); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    expect(el('conversation-send').textContent).toBe('记下来');
    expect(el('conversation-execution-note').textContent).toContain('批准、回答或取消');
    fill('conversation-text', '额外背景'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body.intent).toBe('discuss');
  });

  it('requires an explicit refreshed resend after stale revision conflicts', async () => {
    let fail = true;
    const h = harness(undefined, { handler(url) { if (url.endsWith('/messages') && fail) { fail = false; return response({ error: 'Discussion focus changed' }, 409); } } });
    start(h.fetch); await ready(); fill('conversation-text', '继续执行'); submit();
    await vi.waitFor(() => expect(el('conversation-error').textContent).toContain('刷新对话'));
    expect(el<HTMLButtonElement>('conversation-send').disabled).toBe(true);
    h.view.focusTaskId = 'task_b'; h.view.revision = 5; el('conversation-refresh').click();
    await vi.waitFor(() => expect(el('conversation-focus').textContent).toContain('周报'));
    expect(messagePosts(h)).toHaveLength(1);
    expect(el<HTMLTextAreaElement>('conversation-text').value).toBe('继续执行');
    submit(); await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.body.expectedRevision).toBe(5);
    expect(messagePosts(h)[1]?.key).not.toBe(messagePosts(h)[0]?.key);
    expect(messagePosts(h)[0]?.body.taskIds).toEqual(['task_a']);
    expect(messagePosts(h)[1]?.body.taskIds).toEqual(['task_b']);
  });

  it('keeps the idempotency key when preparation asks to retry the same request', async () => {
    const h = harness(undefined, { handler(url) { if (url.endsWith('/messages')) return response({ error: '结果尚未确认', retrySameRequest: true }, 409); } });
    start(h.fetch); await ready(); fill('conversation-text', '继续执行'); submit();
    await vi.waitFor(() => expect(el<HTMLButtonElement>('conversation-retry').disabled).toBe(false));
    expect(el('conversation-error').textContent).toContain('结果尚未确认');
    expect(el('conversation-retry-panel').hidden).toBe(false);
    expect(dom.window.sessionStorage.getItem('aeeis.conversation-pending')).toContain('继续执行');
    el('conversation-retry').click();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.key).toBe(messagePosts(h)[0]?.key);
    expect(messagePosts(h)[1]?.raw).toBe(messagePosts(h)[0]?.raw);
  });

  it('renders a cancelled execution as not created', async () => {
    const view = fixture();
    view.messages.push({ id: 'cancelled', role: 'user', text: '生成报告', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'cancelled' } });
    const h = harness(view); start(h.fetch); await ready();
    expect(el('conversation-messages').textContent).toContain('这次执行没有创建，请重新发送。');
    expect(el('conversation-messages').textContent).not.toContain(runId);
  });

  it('starts work from one message: a new task named after it, focused, with auto review and no money cap', async () => {
    const view = fixture(); view.focusTaskId = undefined;
    const h = harness(view); start(h.fetch);
    await vi.waitFor(() => expect(el<HTMLSelectElement>('conversation-select').value).toBe(view.id));
    await sendReady();
    expect(el<HTMLSelectElement>('execution-review').value).toBe('auto');
    fill('conversation-text', '把发布流程整理成每周可审批的自动化\n先看最近十次发布');
    submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    const body = messagePosts(h)[0]?.body;
    expect(body).toMatchObject({ intent: 'execute', focus: 'switch', newTask: { title: '把发布流程整理成每周可审批的自动化' }, runOptions: { executionReview: 'auto' } });
    expect(body).not.toHaveProperty('taskIds');
    expect(body.runOptions).not.toHaveProperty('modelBudget');
    expect(h.posts.some(post => post.url.endsWith('/approve'))).toBe(false);
    await vi.waitFor(() => expect(el('conversation-focus').textContent).toContain('把发布流程整理成每周可审批的自动化'));
  });

  it('answers a greeting as one quick step without the work settings, and leaves the focus alone', async () => {
    const h = harness(); start(h.fetch, { local: { 'aeeis.execution-review': 'required' } }); await ready();
    fill('allowed-tools', 'read'); fill('model-budget-tokens', '1200'); fill('materials', '项目资料'); fill('external-budget-calls', '2');
    fill('conversation-text', '你好！'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    const body = messagePosts(h)[0]?.body;
    expect(body).toMatchObject({ intent: 'execute', focus: 'keep', newTask: { title: '你好！' }, runOptions: { executionReview: 'auto', planning: 'direct', allowedTools: [], materials: [] } });
    expect(body).not.toHaveProperty('taskIds');
    for (const key of ['allowedAgents', 'modelBudget', 'externalBudget', 'builtinSkill', 'acceptance']) expect(body.runOptions).not.toHaveProperty(key);
    // Real work still carries the settings and goes to the focused task.
    await sendReady();
    fill('conversation-text', '你好，帮我核对发布'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.body).toMatchObject({ intent: 'execute', taskIds: ['task_a'], runOptions: { executionReview: 'required', allowedTools: ['read'], externalBudget: { calls: 2 } } });
  });

  it.each(['你好，你现在用的是什么模型？', '你用的什么模型', '您好，你是谁', 'hi, which model are you using?'])('answers a greeting with a question about the Bot as one quick step (%s)', async text => {
    const h = harness(); start(h.fetch); await ready();
    fill('conversation-text', text); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    const body = messagePosts(h)[0]?.body;
    expect(body).toMatchObject({ intent: 'execute', focus: 'keep', runOptions: { executionReview: 'auto', planning: 'direct', allowedTools: [] } });
    expect(body).not.toHaveProperty('taskIds');
  });

  it('checks a long run of repeated greeting words at once, without stalling the page', async () => {
    const h = harness(); start(h.fetch); await ready();
    const started = performance.now();
    fill('conversation-text', `${'嗯'.repeat(39)}x`); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'execute', taskIds: ['task_a'] });
  });

  it('starts a new task instead of reopening a finished focus task the conversation has moved on from', async () => {
    const linked = (id: string, taskId: string, createdAt: string) => ({ id, role: 'user', text: '做一个番茄钟网页', createdAt, route: { status: 'routed', reason: 'explicit', taskIds: [taskId], candidateTaskIds: [], focusEffect: 'keep' } });
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    const cases: Array<[string, any[], 'focus' | 'new']> = [
      ['idle for more than an hour', [linked('m1', 'task_a', new Date(Date.now() - 2 * 3_600_000).toISOString())], 'new'],
      ['a later message went to another task', [linked('m1', 'task_a', recent), linked('m2', 'task_b', recent)], 'new'],
      ['a later Run ran on another task', [linked('m1', 'task_a', recent), { ...linked('m2', 'task_b', recent), route: { status: 'general', reason: 'general', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' }, execution: { runId, taskId: 'task_b', state: 'running' } }], 'new'],
      ['just talked about', [linked('m1', 'task_a', recent)], 'focus'],
    ];
    for (const [, messages, expected] of cases) {
      const view = fixture(); view.tasks[0] = { ...view.tasks[0]!, status: 'failed' }; view.messages = messages;
      const h = harness(view); start(h.fetch); await ready(); await sendReady();
      fill('conversation-text', '核对发布'); submit();
      await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
      const body = messagePosts(h)[0]?.body;
      if (expected === 'focus') expect(body).toMatchObject({ intent: 'execute', taskIds: ['task_a'] });
      else { expect(body).toMatchObject({ intent: 'execute', focus: 'switch', newTask: { title: '核对发布' } }); expect(body).not.toHaveProperty('taskIds'); }
    }
  });

  it('keeps a focus task that is still waiting on you, however old', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId };
    view.messages = [{ id: 'm1', role: 'user', text: '发布', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' } }];
    const h = harness(view); start(h.fetch); await ready();
    await vi.waitFor(() => expect(el('conversation-send').textContent).toBe('记下来'));
  });

  it('says a Bot replies to a recorded message in its own conversation, unless the Bot is quiet', async () => {
    const note = () => el('conversation-send-note').textContent ?? '';
    const quiet = harness(fixture('bot')); start(quiet.fetch); await ready();
    await vi.waitFor(() => expect(note()).toContain('“只记下来”只保存记录，不生成模型回答。'));
    const original = ownedBot.autonomy;
    ownedBot.autonomy = 'reply';
    try {
      const replying = harness(fixture('bot')); start(replying.fetch); await ready();
      await vi.waitFor(() => expect(note()).toContain('“只记下来”不启动执行，Bot 只会在对话里简短回一句（设为安静的 Bot 不回）。'));
      expect(note()).not.toContain('不生成模型回答');
    } finally { ownedBot.autonomy = original; }
  });

  it('answers a greeting without the selected grant, which would fill in tools a one-step reply cannot have', async () => {
    const grantId = `wg_${'a'.repeat(32)}`;
    const grant = { grantId, title: '站点', tools: ['read'], agents: [], expiresAt: '2099-01-01T00:00:00.000Z', runCount: 0, state: 'active', remaining: { tokens: 5000 } };
    const h = harness(undefined, { handler: url => url === '/api/work-grants' ? response({ grants: [grant] }) : undefined });
    start(h.fetch, { local: { 'aeeis.execution-review': `grant:${grantId}` } }); await ready();
    await vi.waitFor(() => expect(el<HTMLSelectElement>('execution-review').value).toBe(`grant:${grantId}`));
    fill('conversation-text', '谢谢'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    const options = messagePosts(h)[0]?.body.runOptions;
    expect(options).toMatchObject({ executionReview: 'auto', planning: 'direct', allowedTools: [] });
    expect(options).not.toHaveProperty('workGrantId');
    // Work still goes under the grant.
    await sendReady();
    fill('conversation-text', '核对发布'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.body.runOptions).toMatchObject({ workGrantId: grantId });
  });

  it('only records a greeting sent with the record-only button', async () => {
    const h = harness(); start(h.fetch); await ready();
    fill('conversation-text', '你好');
    el<HTMLButtonElement>('conversation-note').click();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'discuss' });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('newTask');
  });

  it('keeps a saved review choice instead of the auto default', async () => {
    const h = harness(); start(h.fetch, { local: { 'aeeis.execution-review': 'required' } }); await ready();
    expect(el<HTMLSelectElement>('execution-review').value).toBe('required');
    fill('conversation-text', '核对发布'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'execute', taskIds: ['task_a'], runOptions: { executionReview: 'required' } });
  });

  it.each(['entry', 'bot'])('shows the plan in the transcript and starts, revises or drops it from the card (%s)', async surface => {
    const plannedView = () => {
      const view = fixture(surface);
      view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId,
        pendingApproval: { planVersion: 2, planHash: 'plan-hash-2', summary: '模型请求批准：会改动仓库。整理发布流程' },
        execution: { steps: [{ title: '读取发布脚本', state: 'waiting' }, { title: '修改 release.yml', state: 'waiting' }] } } as any;
      view.messages.push({ id: 'asked', role: 'user', text: '整理发布流程', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
      return view;
    };
    const h = harness(plannedView(), { owned: surface === 'bot' }); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    const card = () => doc().querySelector<HTMLElement>('#conversation-messages .plan-card[data-plan-task="task_a"]');
    await vi.waitFor(() => expect(card()).not.toBeNull());
    expect(card()!.dataset.state).toBe('awaiting');
    expect(card()!.querySelector('.plan-card-status')?.textContent).toBe('等你确认计划');
    expect(card()!.querySelector('.plan-card-activity')?.textContent).toBe('计划好了，点“开始”它就去做。');
    expect(card()!.textContent).toContain('模型请求批准：会改动仓库。');
    expect([...card()!.querySelectorAll('.plan-card-steps li')].map(item => item.textContent)).toEqual(['○读取发布脚本', '○修改 release.yml']);
    expect(el('conversation-send').textContent).toBe('记下来');
    expect(doc().querySelectorAll('#conversation-messages .plan-card')).toHaveLength(1);

    card()!.querySelector<HTMLButtonElement>('[data-plan-start]')!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === `/api/runs/${runId}/approve`)).toBe(true));
    expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve`)?.body).toEqual({ planHash: 'plan-hash-2', planVersion: 2 });

    const revise = harness(plannedView(), { owned: surface === 'bot' }); dom.window.close(); start(revise.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    const field = card()!.querySelector<HTMLTextAreaElement>('textarea[data-plan-feedback]')!;
    expect(field.closest<HTMLElement>('.plan-card-revision')!.hidden).toBe(true);
    card()!.querySelector<HTMLButtonElement>('[data-plan-revise]')!.click();
    expect(field.closest<HTMLElement>('.plan-card-revision')!.hidden).toBe(false);
    field.value = '先别改 release.yml，只出报告';
    card()!.querySelector<HTMLButtonElement>('[data-plan-revise-submit]')!.click();
    await vi.waitFor(() => expect(revise.posts.some(post => post.url === `/api/runs/${runId}/revise-plan`)).toBe(true));
    expect(revise.posts.find(post => post.url === `/api/runs/${runId}/revise-plan`)?.body).toEqual({ planVersion: 2, feedback: '先别改 release.yml，只出报告' });
    expect(revise.posts.some(post => post.url.endsWith('/approve'))).toBe(false);

    const drop = harness(plannedView(), { owned: surface === 'bot' }); dom.window.close(); start(drop.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    card()!.querySelector<HTMLButtonElement>('[data-plan-cancel]')!.click();
    await vi.waitFor(() => expect(drop.posts.some(post => post.url === `/api/runs/${runId}/cancel`)).toBe(true));
    expect(drop.posts.some(post => post.url.endsWith('/approve') || post.url.endsWith('/revise-plan'))).toBe(false);
  });

  it('says a finished answer in the chat and keeps routing and receipts under 详情', async () => {
    const answered = () => {
      const view = fixture();
      view.tasks[0] = { ...view.tasks[0]!, status: 'succeeded', runId, latestRunId: runId,
        execution: { steps: [{ title: '想标题', state: 'done' }], evidence: ['标题'] } } as any;
      view.messages.push({ id: 'asked', role: 'user', text: '帮我想三个周报标题', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'completed' },
        reply: { text: '**标题**：\n\n1. 按期上线\n2. 风险收敛', artifactId: 'artifact_titles', truncated: true } } as any);
      return view;
    };
    const h = harness(answered()); start(h.fetch); await ready();
    const row = () => doc().querySelector<HTMLElement>('#conversation-messages li[data-message-id="asked"]');
    await vi.waitFor(() => expect(row()?.querySelector('.bot-reply')).not.toBeNull());
    const reply = row()!.querySelector<HTMLElement>('.bot-reply')!;
    expect(reply.dataset.replyRun).toBe(runId);
    expect(reply.querySelector('.bot-reply-text strong')!.textContent).toBe('标题');
    expect([...reply.querySelectorAll('.bot-reply-text ol > li')].map(item => item.textContent)).toEqual(['按期上线', '风险收敛']);
    expect(row()!.querySelector('.plan-card')).toBeNull();
    // The receipt is still there for whoever opens 详情, but it is not what the chat shows.
    const details = row()!.querySelector<HTMLDetailsElement>('details.message-details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('路由：new-task');
    expect(details.textContent).toContain(`执行请求：completed · ${runId}`);
    expect(details.querySelector('button')!.textContent).toBe('回复这条消息');
    expect(reply.querySelector<HTMLButtonElement>(`[data-reply-open="${runId}"]`)!.textContent).toBe('看完整结果 ↗');
    reply.querySelector<HTMLButtonElement>(`[data-reply-open="${runId}"]`)!.click();
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url]) => String(url).startsWith(`/api/runs/${runId}`))).toBe(true));
    expect(h.posts).toHaveLength(0);
  });

  it('asks whether a routine\'s report was useful, saves at once and keeps a note being written', async () => {
    const report = (source: unknown) => {
      const view = fixture();
      view.tasks[0] = { ...view.tasks[0]!, status: 'succeeded', runId, latestRunId: runId } as any;
      view.messages.push({ id: 'asked', role: 'user', text: '写早报', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'completed' },
        source, reply: { text: '今日无重要变化', artifactId: 'artifact_daily' } } as any);
      return view;
    };
    const sent: Array<{ method: string; body?: any }> = [], reads: string[] = [];
    const wrap = (base: any): any => vi.fn(async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('/api/routine-reports?')) { reads.push(url); return response({ reports: { [runId]: {} } }); }
      if (url === `/api/routine-reports/${runId}/feedback`) { sent.push({ method: init.method, ...(init.body ? { body: JSON.parse(init.body) } : {}) }); return new Response(null, { status: 204 }); }
      return base(input, init);
    });
    const routine = { kind: 'routine', routineId: 'routine_one', deliveryId: 'schedule:one', trigger: 'schedule' };
    const h = harness(report(routine)); start(wrap(h.fetch)); await ready();
    const box = () => doc().querySelector<HTMLElement>('#conversation-messages .report-rating');
    await vi.waitFor(() => expect(box()?.hidden).toBe(false));
    expect(reads).toHaveLength(1);
    const choice = (name: string) => box()!.querySelector<HTMLButtonElement>(`[data-rate="${name}"]`)!, form = () => box()!.querySelector('form')!;
    expect(form().hidden).toBe(true);
    choice('useless').click();
    await vi.waitFor(() => expect(choice('useless').getAttribute('aria-pressed')).toBe('true'));
    expect(sent).toEqual([{ method: 'PUT', body: { useful: false } }]);
    expect(form().hidden).toBe(false);
    const field = form().querySelector('input')!;
    field.value = '太长了'; field.dispatchEvent(new (doc().defaultView as any).Event('input'));
    form().dispatchEvent(new (doc().defaultView as any).Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ method: 'PUT', body: { useful: false, note: '太长了' } }));
    await vi.waitFor(() => expect(box()!.textContent).toContain('记下了，下次会照这句话来。'));
    await vi.waitFor(() => expect(choice('useless').disabled).toBe(false));
    choice('useless').click();
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ method: 'DELETE' }));
    await vi.waitFor(() => expect(form().hidden).toBe(true));

    dom.window.close();
    const hook = harness(report({ ...routine, trigger: 'webhook' })); start(wrap(hook.fetch)); await ready();
    await vi.waitFor(() => expect(doc().querySelector('#conversation-messages .bot-reply')).not.toBeNull());
    expect(box()).toBeNull();
  });

  it('says only the answer: a partial one points at its details, and a reply to the message above it quotes nothing', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'succeeded', runId, latestRunId: runId } as any;
    view.messages.push({ id: 'asked', role: 'user', text: 'hello', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'completed' },
      reply: { text: '你好，我是 AEEIS。', artifactId: 'artifact_hello', partial: true } } as any);
    view.messages.push({ id: 'note', role: 'user', speaker: { id: 'aeeis', role: 'agent' }, text: '顺便说一句。', replyTo: 'asked', createdAt: date, route: { status: 'general', reason: 'agent', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' } } as any);
    view.messages.push({ id: 'said', role: 'user', speaker: { id: 'aeeis', role: 'agent' }, text: '还有别的吗？', replyTo: 'note', createdAt: date, route: { status: 'general', reason: 'agent', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' } } as any);
    view.messages.push({ id: 'later', role: 'user', speaker: { id: 'aeeis', role: 'agent' }, text: '接着上面那条说。', replyTo: 'asked', createdAt: date, route: { status: 'general', reason: 'agent', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' } } as any);
    const h = harness(view); start(h.fetch); await ready();
    const row = (id: string) => doc().querySelector<HTMLElement>(`#conversation-messages li[data-message-id="${id}"]`);
    await vi.waitFor(() => expect(row('asked')?.querySelector('.bot-reply')).not.toBeNull());
    expect(row('asked')!.querySelector('.bot-reply-text')!.textContent!.trim()).toBe('你好，我是 AEEIS。');
    expect(row('asked')!.querySelector(`[data-reply-open="${runId}"]`)!.textContent).toBe('有些没核实 · 详情 ↗');
    // A clipped partial answer still says part of it is unverified.
    view.messages.find(item => item.id === 'asked')!.reply!.truncated = true;
    const clipped = harness(view); dom.window.close(); start(clipped.fetch); await ready();
    await vi.waitFor(() => expect(row('asked')?.querySelector(`[data-reply-open="${runId}"]`)?.textContent).toBe('有些没核实 · 看完整结果 ↗'));
    // Right under the message it answers: no quote. Under a message that carries a Bot's answer: quoted, to say which.
    expect(row('said')!.querySelector('.message-reply-to')).toBeNull();
    expect(row('note')!.querySelector('.message-reply-to')!.textContent).toBe('回复：hello');
    expect(row('later')!.querySelector('.message-reply-to')!.textContent).toBe('回复：hello');
  });

  it('offers each draft of a report by itself: counted in the chat, copied from the report', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'succeeded', runId, latestRunId: runId } as any;
    view.messages.push({ id: 'asked', role: 'user', text: '出稿', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'dispatched' },
      reply: { text: '今天的稿…', artifactId: 'artifact_drafts', truncated: true, drafts: 2 } } as any);
    const content = '# 出稿包\n\n## 知乎短帖\n\n**标题：同价升级改了什么**\n\n推断：先拿评测集试，见[公告](https://example.com/a)。\n\n## X 短帖\n\n乙模型涨价，【未核实】明天生效。 [receipt_abc]\n\n## 核验清单\n- 链接都点过';
    const h = harness(view, { handler(url) {
      if (url === `/api/runs/${runId}`) return response({ id: runId, revision: 1, goal: '出稿', status: 'succeeded', canEdit: true, privacy: 'internal', plans: [], steps: [], events: [], calls: [], context: { sources: [] }, toolReceipts: [], agentReceipts: [],
        artifacts: [{ id: 'artifact_drafts', taskId: 'node_drafts', title: '出稿包', content, evidenceRefs: ['receipt_abc'] }] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const open = await vi.waitFor(() => { const found = doc().querySelector<HTMLButtonElement>(`[data-reply-drafts="${runId}"]`); expect(found).not.toBeNull(); return found!; });
    expect(open.textContent).toBe('2 篇稿件，逐篇复制 ↗');
    open.click();
    const box = await vi.waitFor(() => { const found = el('delivery-artifact').querySelector<HTMLElement>('.report-drafts'); expect(found).not.toBeNull(); return found!; });
    expect([...box.querySelectorAll('.report-draft-name')].map(item => item.textContent)).toEqual(['知乎', 'X']);
    expect([...box.querySelectorAll('.report-draft')].map(item => !item.querySelector<HTMLElement>('.report-draft-caution')!.hidden)).toEqual([false, true]);
    // The report itself keeps its labels.
    expect(el('delivery-artifact').querySelector('.delivery-answer')!.textContent).toContain('推断：先拿评测集试');
    const copied: string[] = [];
    let refuse = false;
    Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { if (refuse) throw new Error('refused'); copied.push(text); } } });
    const copy = (index: number) => box.querySelector<HTMLButtonElement>(`[data-copy-draft="${index}"]`)!;
    copy(0).click();
    await vi.waitFor(() => expect(copy(0).textContent).toBe('已复制'));
    expect(copied).toEqual(['同价升级改了什么\n\n先拿评测集试，见公告 https://example.com/a。']);
    // A browser that refuses still leaves the text to select.
    refuse = true; copy(1).click();
    await vi.waitFor(() => expect(box.querySelectorAll('details')[1]!.open).toBe(true));
    expect(copy(1).textContent).toBe('复制');
  });

  it('has one draft rewritten: the new version is shown and copied, the first one stays', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'succeeded', runId, latestRunId: runId } as any;
    view.messages.push({ id: 'asked', role: 'user', text: '出稿', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'dispatched' },
      reply: { text: '今天的稿…', artifactId: 'artifact_drafts', truncated: true, drafts: 2 } } as any);
    const content = '# 出稿包\n\n## 知乎短帖\n\n甲模型同价升级，先拿评测集试。\n\n## X 短帖\n\n乙模型涨价，明天生效，先算一遍成本。';
    const sent: any[] = [];
    let refuse = true;
    const h = harness(view, { handler(url, init) {
      if (url === `/api/runs/${runId}/draft-changes`) {
        if (init?.method !== 'POST') return response({ available: true, changes: [{ id: 'change_1', draft: 1, instruction: '短一点', text: '乙模型明天涨价。', createdAt: date }] });
        sent.push(JSON.parse(String(init.body)));
        if (refuse) return response({ error: '这次没改出来，原来的都还在，可以再试一次' }, 409);
        return response({ change: { id: 'change_2', draft: 1, instruction: '加数字', text: '乙模型明天涨价 35%。', added: ['35%'], createdAt: date } }, 201);
      }
      if (url === `/api/runs/${runId}`) return response({ id: runId, revision: 1, goal: '出稿', status: 'succeeded', canEdit: true, privacy: 'internal', plans: [], steps: [], events: [], calls: [], context: { sources: [] }, toolReceipts: [], agentReceipts: [],
        artifacts: [{ id: 'artifact_drafts', taskId: 'node_drafts', title: '出稿包', content, evidenceRefs: [] }] });
      return undefined;
    } });
    start(h.fetch); await ready();
    (await vi.waitFor(() => { const found = doc().querySelector<HTMLButtonElement>(`[data-reply-drafts="${runId}"]`); expect(found).not.toBeNull(); return found!; })).click();
    const row = await vi.waitFor(() => { const found = el('delivery-artifact').querySelectorAll<HTMLElement>('.report-draft')[1]; expect(found?.querySelector('form')).toBeTruthy(); return found!; });
    const versions = () => [...row.querySelectorAll<HTMLButtonElement>('.report-draft-versions button')];
    const pressed = () => versions().map(item => `${item.textContent}${item.getAttribute('aria-pressed') === 'true' ? '*' : ''}`);
    expect(pressed()).toEqual(['原稿', '第 1 次改*']);
    expect(row.querySelector('.report-draft-asked')!.textContent).toBe('你要的是：短一点');
    const copied: string[] = [];
    Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    const copy = row.querySelector<HTMLButtonElement>('[data-copy-draft="1"]')!;
    copy.click(); await vi.waitFor(() => expect(copied).toEqual(['乙模型明天涨价。']));
    const field = row.querySelector('textarea')!, send = row.querySelector<HTMLButtonElement>('[data-change-draft="1"]')!, status = row.querySelector('[role="status"]')!;
    send.click();
    expect([sent, status.textContent]).toEqual([[], '先写想怎么改。']);
    // A failed try leaves the words to send again.
    field.value = '加数字'; send.click();
    await vi.waitFor(() => expect(status.textContent).toContain('没改出来'));
    expect([field.value, send.disabled, pressed()]).toEqual(['加数字', false, ['原稿', '第 1 次改*']]);
    refuse = false; send.click();
    await vi.waitFor(() => expect(pressed()).toEqual(['原稿', '第 1 次改', '第 2 次改*']));
    expect(sent.at(-1)).toEqual({ draft: 1, instruction: '加数字', base: 'change_1' });
    expect(field.value).toBe('');
    expect(row.querySelector('.report-draft-caution')!.textContent).toBe('原报告里没有：35%。发之前先核对。');
    versions()[0]!.click();
    await vi.waitFor(() => expect(pressed()).toEqual(['原稿*', '第 1 次改', '第 2 次改']));
    expect(row.querySelector<HTMLElement>('.report-draft-caution')!.hidden).toBe(true);
    copy.click(); await vi.waitFor(() => expect(copied.at(-1)).toBe('乙模型涨价，明天生效，先算一遍成本。'));
    field.value = '重来'; send.click();
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ draft: 1, instruction: '重来' }));
  });

  it('opens a finished task on its answer, with how it got there behind one button', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'succeeded', runId, latestRunId: runId } as any;
    view.messages.push({ id: 'asked', role: 'user', text: 'hello', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'switch' }, execution: { taskId: 'task_a', runId, state: 'completed' },
      reply: { text: '你好，我是 AEEIS。', artifactId: 'artifact_hello', partial: true } } as any);
    const content = 'Partial answer — limited evidence: 没有资料.\n\n你好，我是 AEEIS。 [receipt_abc]\n\nUnknown:\n- Remaining work: unverified or omitted items listed below.\n- 没有资料';
    const h = harness(view, { handler(url) {
      if (url === `/api/runs/${runId}`) return response({ id: runId, revision: 1, goal: 'hello', status: 'succeeded', canEdit: true, privacy: 'internal', plans: [], steps: [], events: [], calls: [], context: { sources: [] }, toolReceipts: [],
        artifacts: [{ id: 'artifact_hello', taskId: 'node_hello', title: '问候', content, evidenceRefs: ['receipt_abc'] },
          // The summary step failed and left only a note; the page still opens on the answer above it.
          { id: 'artifact_note', taskId: 'node_sum', title: '汇总交付结果', content: 'Partial answer — repair exhausted for "汇总交付结果".\n\nUnknown: nothing verified.', evidenceRefs: [] }] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const open = await vi.waitFor(() => { const found = doc().querySelector<HTMLButtonElement>(`[data-reply-open="${runId}"]`); expect(found).not.toBeNull(); return found!; });
    open.click();
    await vi.waitFor(() => expect(el('detail').dataset.answerFirst).toBe('true'));
    expect(el('detail').dataset.processOpen).toBe('false');
    expect(el('delivery-artifact').querySelector('.delivery-answer')!.textContent).toContain('你好，我是 AEEIS。');
    expect(el('delivery-artifact').querySelector('.delivery-answer')!.textContent).not.toMatch(/Partial answer|Unknown:|receipt_/);
    expect(el('delivery-artifact').querySelector('.delivery-answer-caveat')).not.toBeNull();
    // The raw output with its caveats is still on the page, for whoever opens the process.
    expect(el('delivery-artifact').querySelector('.delivery-artifact-full')!.textContent).toContain('Unknown:');
    const toggle = el<HTMLButtonElement>('run-process-toggle');
    expect([toggle.hidden, toggle.textContent, toggle.getAttribute('aria-expanded')]).toEqual([false, '看过程与证据', 'false']);
    toggle.click();
    expect(el('detail').dataset.processOpen).toBe('true');
    expect([toggle.textContent, toggle.getAttribute('aria-expanded')]).toEqual(['收起过程与证据', 'true']);
    expect(css).toContain('#detail[data-answer-first="true"]:not([data-process-open="true"]) :is(#run-phases, #run-activity, #run-decision, #run-computer');
  });

  it.each(['entry', 'bot'])('asks for one action decision in the transcript: approve once, deny, why, and always or block under more (%s)', async surface => {
    const waitingView = () => {
      const view = fixture(surface);
      view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId,
        pendingAction: { kind: 'tool', ref: 'publish@1', reason: '会对外发布一篇文章', idempotencyKey: 'call-key-1', step: '发布公告' },
        execution: { steps: [{ title: '写公告', state: 'done' }, { title: '发布公告', state: 'current' }] } } as any;
      view.messages.push({ id: 'asked', role: 'user', text: '写好并发布公告', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
      return view;
    };
    const card = () => doc().querySelector<HTMLElement>('#conversation-messages .decision-card[data-decision-task="task_a"]');
    const decide = async (decision: string) => {
      const h = harness(waitingView(), { owned: surface === 'bot' }); if (dom) dom.window.close(); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
      await vi.waitFor(() => expect(card()).not.toBeNull());
      if (decision === 'always' || decision === 'block') card()!.querySelector<HTMLButtonElement>('[data-card-more]')!.click();
      card()!.querySelector<HTMLButtonElement>(`[data-card-decision="${decision}"]`)!.click();
      await vi.waitFor(() => expect(h.posts.some(post => post.url === `/api/runs/${runId}/approve-action`)).toBe(true));
      expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve-action`)?.body).toEqual({ idempotencyKey: 'call-key-1', decision });
      expect(h.posts.some(post => post.url.endsWith('/approve') || post.url.endsWith('/messages'))).toBe(false);
    };

    const h = harness(waitingView(), { owned: surface === 'bot' }); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    expect(card()!.dataset.kind).toBe('action');
    expect(card()!.textContent).toContain('想调用 publish@1');
    expect(card()!.querySelector('.decision-card-step')?.textContent).toBe('发布公告');
    expect(doc().querySelector('#conversation-messages .plan-card .plan-card-status')?.textContent).toBe('需要你');
    expect(doc().querySelector('#conversation-messages .plan-card .plan-card-activity')?.textContent).toBe('停在第 2 步 / 共 2 步，等你决定一个动作。');
    expect(doc().querySelector('#conversation-messages .plan-card [data-plan-start]')).toBeNull();
    const reason = card()!.querySelector<HTMLElement>('.decision-card-reason')!;
    expect(reason.hidden).toBe(true);
    card()!.querySelector<HTMLButtonElement>('[data-card-why]')!.click();
    expect(reason.hidden).toBe(false);
    expect(reason.textContent).toBe('会对外发布一篇文章');
    expect(card()!.querySelector('[data-card-why]')!.getAttribute('aria-expanded')).toBe('true');
    expect(card()!.querySelector<HTMLElement>('.decision-card-more')!.hidden).toBe(true);
    expect([...card()!.querySelectorAll('.decision-card-actions button')].map(item => item.textContent)).toEqual(['批准', '不要', '为什么？', '更多']);
    expect(h.posts).toHaveLength(0);

    for (const decision of ['once', 'deny', 'always', 'block']) await decide(decision);
  });

  it.each(['entry', 'bot'])('asks the Run question in the transcript and sends the answer (%s)', async surface => {
    const view = fixture(surface);
    view.tasks[0] = { ...view.tasks[0]!, status: 'needs_input', runId, latestRunId: runId, pendingQuestion: { text: '发布到哪个频道？' },
      execution: { steps: [{ title: '写公告', state: 'current' }] } } as any;
    view.messages.push({ id: 'asked', role: 'user', text: '写好并发布公告', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
    const h = harness(view, { owned: surface === 'bot' }); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    const card = await vi.waitFor(() => { const found = doc().querySelector<HTMLElement>('#conversation-messages .decision-card[data-kind="question"]'); expect(found).not.toBeNull(); return found!; });
    expect(card.textContent).toContain('发布到哪个频道？');
    expect(doc().querySelector('#conversation-messages .plan-card .plan-card-status')?.textContent).toBe('需要你');
    expect(doc().querySelector('#conversation-messages .plan-card .plan-card-activity')?.textContent).toBe('停在第 1 步 / 共 1 步，等你回答一个问题。');
    card.querySelector<HTMLButtonElement>('[data-question-submit]')!.click();
    await vi.waitFor(() => expect(el('conversation-error').textContent).toContain('请先写下回答'));
    expect(h.posts).toHaveLength(0);
    const field = doc().querySelector<HTMLTextAreaElement>('#conversation-messages textarea[data-question-answer]')!;
    field.value = '发到 #release';
    doc().querySelector<HTMLButtonElement>('#conversation-messages [data-question-submit]')!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === `/api/runs/${runId}/answer`)).toBe(true));
    expect(h.posts.find(post => post.url === `/api/runs/${runId}/answer`)?.body).toEqual({ answer: '发到 #release' });
    expect(messagePosts(h)).toHaveLength(0);
  });

  it('shows a running plan without decision buttons', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'running', runId, latestRunId: runId,
      execution: { steps: [{ title: '读取发布脚本', state: 'done' }, { title: '比对手动步骤', state: 'current' }, { title: '演练发布', state: 'waiting' }] } } as any;
    view.messages.push({ id: 'asked', role: 'user', text: '整理发布流程', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
    const h = harness(view); start(h.fetch); await ready();
    const card = await vi.waitFor(() => { const found = doc().querySelector<HTMLElement>('#conversation-messages .plan-card'); expect(found).not.toBeNull(); return found!; });
    expect(card.dataset.state).toBe('running');
    expect([...card.querySelectorAll<HTMLElement>('.plan-card-steps li')].map(item => item.dataset.state)).toEqual(['done', 'current', 'waiting']);
    // Once it runs, the steps are process: folded behind one line, not spread across the chat.
    const fold = card.querySelector<HTMLDetailsElement>('details.plan-card-steps-fold')!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('步骤 · 1 / 3');
    expect(fold.querySelector('.plan-card-steps')).not.toBeNull();
    expect(card.querySelector('[data-plan-start], [data-plan-cancel], textarea')).toBeNull();
    expect(card.querySelector('.plan-card-title')?.textContent).toBe('发布方案');
    expect(card.querySelector('.plan-card-status')?.textContent).toBe('执行中');
    expect(card.dataset.tone).toBe('ink');
    expect(card.querySelector('.plan-card-activity')?.textContent).toBe('正在做第 2 步 / 共 3 步：比对手动步骤。');
    const progress = card.querySelector<HTMLElement>('.plan-card-progress')!;
    expect(progress.getAttribute('role')).toBe('progressbar');
    expect([progress.getAttribute('aria-valuenow'), progress.getAttribute('aria-valuemax'), progress.getAttribute('aria-valuetext')]).toEqual(['1', '3', '1 / 3 步已完成']);
    expect(progress.querySelector('span')!.style.width).toBe('33%');
    expect(h.posts).toHaveLength(0);
  });

  it('says where each Run stands in one plain word and one sentence', async () => {
    const cases: Array<[string, string, string, string, any?]> = [
      ['planning', '起草中', 'quiet', '正在起草计划。'],
      ['waiting_external', '执行中', 'ink', '在等外部回执（第 1 步 / 共 2 步）。'],
      ['reviewing', '执行中', 'ink', '在复核结果。'],
      ['paused', '已暂停', 'quiet', '已暂停，停在第 1 步 / 共 2 步。'],
      ['succeeded', '已完成', 'done', '做完了，留下 2 份证据。', { evidence: ['清单', '演练日志'] }],
      ['failed', '卡住了', 'stuck', '在第 1 步 / 共 2 步卡住了。可以重试，或打开工作台看原因。'],
      ['unknown', '卡住了', 'stuck', '有一次调用结果未知，需要你核查后才能继续。'],
      ['cancelled', '已取消', 'quiet', '已取消，不会再执行。'],
    ];
    for (const [status, word, tone, sentence, extra] of cases) {
      const view = fixture();
      view.tasks[0] = { ...view.tasks[0]!, status, runId, latestRunId: runId,
        execution: { steps: status === 'planning' ? [] : [{ title: '读取', state: status === 'succeeded' ? 'done' : 'current' }, { title: '演练', state: status === 'succeeded' ? 'done' : 'waiting' }], ...(extra ?? {}) } } as any;
      view.messages.push({ id: 'asked', role: 'user', text: '整理发布流程', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
      const h = harness(view); if (dom) dom.window.close(); start(h.fetch); await ready();
      const card = await vi.waitFor(() => { const found = doc().querySelector<HTMLElement>('#conversation-messages .plan-card'); expect(found).not.toBeNull(); return found!; });
      expect([card.querySelector('.plan-card-status')?.textContent, card.dataset.tone, card.querySelector('.plan-card-activity')?.textContent], status).toEqual([word, tone, sentence]);
      expect(Boolean(card.querySelector('.plan-card-progress')), status).toBe(status !== 'planning');
    }
  });

  it('says why a Run failed when the reason is one the owner can fix', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'failed', runId, latestRunId: runId, failure: '模型服务拒绝了这个账号（InvalidSubscription）：订阅过期、欠费或密钥失效。请在模型服务那边续订或更换密钥，然后重试。',
      execution: { steps: [{ title: '你好', state: 'current' }] } } as any;
    view.messages.push({ id: 'asked', role: 'user', text: '你好', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
    const h = harness(view); start(h.fetch); await ready();
    const card = await vi.waitFor(() => { const found = doc().querySelector<HTMLElement>('#conversation-messages .plan-card'); expect(found).not.toBeNull(); return found!; });
    expect(card.querySelector('.plan-card-status')?.textContent).toBe('卡住了');
    expect(card.querySelector('.plan-card-activity')?.textContent).toContain('InvalidSubscription');
    expect(card.querySelector('.plan-card-activity')?.textContent).toContain('续订或更换密钥');
  });

  it('opens the workbench on a Run that finishes while you watch, without moving focus or remembering it', async () => {
    const running = () => {
      const view = fixture();
      view.tasks[0] = { ...view.tasks[0]!, status: 'running', runId, latestRunId: runId, execution: { steps: [{ title: '核对证据', state: 'current' }] } } as any;
      view.messages.push({ id: 'asked', role: 'user', text: '核对证据', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
      return view;
    };
    const h = harness(running()); start(h.fetch); await ready();
    await vi.waitFor(() => expect(doc().querySelector('#conversation-messages .plan-card')?.getAttribute('data-state')).toBe('running'));
    expect(doc().body.classList.contains('computer-open')).toBe(false);
    const typing = el<HTMLTextAreaElement>('conversation-text'); typing.focus();
    h.view.tasks[0] = { ...h.view.tasks[0]!, status: 'succeeded', execution: { steps: [{ title: '核对证据', state: 'done' }], evidence: ['核对结果'] } } as any;
    h.view.revision++;
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(doc().body.classList.contains('computer-open')).toBe(true));
    expect(el('gb-computer').dataset.tab).toBe('run');
    await vi.waitFor(() => expect(el('run-title').textContent).toBe('周报执行'));
    expect(doc().activeElement).toBe(typing);
    // The chat stays: the task is beside it, in the workbench.
    expect(doc().body.classList.contains('run-beside')).toBe(true);
    expect(dom.window.localStorage.getItem('aeeis.run-details-mode')).not.toBe('1');
    expect(h.posts).toHaveLength(0);

    const settled = running(); settled.tasks[0]!.status = 'succeeded';
    const again = harness(settled); dom.window.close(); start(again.fetch); await ready();
    await vi.waitFor(() => expect(doc().querySelector('#conversation-messages .plan-card')?.getAttribute('data-state')).toBe('succeeded'));
    expect(doc().body.classList.contains('computer-open')).toBe(false);
  });

  it.each(['button', 'row'])('gives an opened task the stage and goes back to the chat it covered (%s)', async way => {
    const view = fixture();
    view.messages.push({ id: 'asked', role: 'user', text: '写周报', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_b'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_b', runId, state: 'completed' },
      reply: { text: '周报写好了。', artifactId: 'artifact_report' } } as any);
    const h = harness(view, { handler: url => url === `/api/runs/${runId}` ? response(runFixture()) : undefined });
    start(h.fetch); await ready();
    const open = await vi.waitFor(() => { const found = doc().querySelector<HTMLButtonElement>(`[data-reply-open="${runId}"]`); expect(found).not.toBeNull(); return found!; });
    const shown = (id: string) => dom.window.getComputedStyle(el(id)).display !== 'none';
    open.click();
    await vi.waitFor(() => expect(el('run-title').textContent).toBe('周报执行'));
    expect([shown('conversation-panel'), shown('detail')]).toEqual([false, true]);
    if (way === 'button') el('run-back').click();
    else doc().querySelector<HTMLButtonElement>('[data-bot-id="aeeis"]')!.click();
    await vi.waitFor(() => expect(doc().body.classList.contains('run-open')).toBe(false));
    expect([shown('conversation-panel'), shown('detail')]).toEqual([true, false]);
    expect(dom.window.localStorage.getItem('aeeis.run')).toBeNull();
    expect(h.posts).toHaveLength(0);
  });

  it('keeps every setting on one Settings page and opens it from the old links', async () => {
    const h = harness(); start(h.fetch); await ready();
    expect([...doc().querySelectorAll('#gb-computer .gb-pane')].map(pane => (pane as HTMLElement).dataset.pane)).toEqual(['about', 'run', 'setup', 'status']);
    expect([...doc().querySelectorAll('#gb-computer [data-computer-tab]')].map(button => button.textContent)).toEqual(['关于它', '设置', '状态']);
    // The Bot's own settings sit in 关于它, out of the chat column.
    const about = doc().querySelector<HTMLElement>('#gb-computer .gb-pane[data-pane="about"]')!;
    for (const id of ['bot-note', 'standing-instruction', 'routines', 'last-delivery', 'accepted-practice', 'task-settings']) {
      expect(about.contains(el(id)), id).toBe(true);
      expect(doc().querySelector('.conversation-discussion')!.contains(el(id)), id).toBe(false);
    }
    expect(doc().querySelectorAll('[data-computer-tab="goals"], [data-computer-tab="govern"]')).toHaveLength(0);
    const setup = doc().querySelector<HTMLElement>('#gb-computer .gb-pane[data-pane="setup"]')!;
    expect([...setup.querySelectorAll('[data-settings-tab-button]')].map(button => button.textContent)).toEqual(['账号', '我的记忆', '密码与登录', '成员', '权限', '高级']);
    // Every section sits in one tab; the developer tools are all under 高级.
    const tabOf = (id: string) => el(id).closest<HTMLElement>('[data-settings-tab]')?.dataset.settingsTab;
    expect(Object.fromEntries(['settings-access', 'settings-notify', 'settings-memory', 'settings-logins', 'settings-members', 'settings-actions', 'settings-grants', 'new-run-panel', 'run-options', 'goals-panel', 'reminders-panel', 'rsi-panel', 'collaboration-panel'].map(id => [id, tabOf(id)]))).toEqual({
      'settings-access': 'account', 'settings-notify': 'account', 'settings-memory': 'memory', 'settings-logins': 'logins', 'settings-members': 'members', 'settings-actions': 'permissions', 'settings-grants': 'permissions',
      'new-run-panel': 'advanced', 'run-options': 'advanced', 'goals-panel': 'advanced', 'reminders-panel': 'advanced', 'rsi-panel': 'advanced', 'collaboration-panel': 'advanced',
    });
    // One tab at a time, 账号 first.
    const shown = () => [...setup.querySelectorAll<HTMLElement>('[data-settings-tab]')].filter(panel => !panel.hidden).map(panel => panel.dataset.settingsTab);
    expect(shown()).toEqual(['account']);
    setup.querySelector<HTMLButtonElement>('[data-settings-tab-button="permissions"]')!.click();
    expect(shown()).toEqual(['permissions']);
    expect(setup.querySelector('[data-settings-tab-button="permissions"]')!.getAttribute('aria-selected')).toBe('true');
    expect(dom.window.localStorage.getItem('aeeis.settings-tab')).toBe('permissions');
    // The old links still land on their section, in its tab.
    doc().querySelector<HTMLAnchorElement>('nav.workbench-nav a[href="#rsi-panel"]')!.click();
    expect(doc().body.classList.contains('computer-open')).toBe(true);
    expect(el('gb-computer').dataset.tab).toBe('setup');
    expect(el('gb-computer-title').textContent).toBe('设置');
    expect(shown()).toEqual(['advanced']);
    expect(h.posts).toHaveLength(0);
  });

  it('folds long Settings explanations under 详情 and keeps the first sentence in view', async () => {
    const h = harness(); start(h.fetch); await ready();
    const memory = el('settings-memory');
    expect(memory.querySelector(':scope > p.muted')!.textContent).toBe('关于你的事实、偏好和做事规矩，每条写成能单独读懂的一句话。');
    const more = memory.querySelector<HTMLDetailsElement>('details.settings-more')!;
    expect(more.open).toBe(false);
    expect(more.textContent).toContain('90 天没用过的会标「很久没用了」');
  });

  it('keeps the owner action lists on the Settings page and changes them by revision', async () => {
    let policy = { allow: ['web-fetch'], block: [] as string[], revision: 1 };
    const patches: any[] = [];
    const h = harness(undefined, { handler: (url, request) => {
      if (url !== '/api/action-policy') return undefined;
      if (request?.method === 'PATCH') {
        const body = JSON.parse(request.body);
        patches.push(body);
        if (body.expectedRevision !== policy.revision) return response({ error: '动作清单已经变化，请刷新后再改' }, 409);
        if (body.add) policy = { ...policy, [body.add.list]: [...policy[body.add.list as 'allow' | 'block'], body.add.ref].sort(), revision: policy.revision + 1 };
        if (body.remove) policy = { ...policy, [body.remove.list]: policy[body.remove.list as 'allow' | 'block'].filter((ref: string) => ref !== body.remove.ref), revision: policy.revision + 1 };
        return response(policy);
      }
      return response(policy);
    } });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(doc().querySelector('[data-action-policy-list="allow"]')?.textContent).toContain('web-fetch'));
    expect(doc().querySelector('[data-action-policy-list="block"]')?.textContent).toContain('阻止 0');
    fill('action-policy-ref', 'publish@1');
    fill('action-policy-list', 'block');
    el<HTMLFormElement>('action-policy-add').requestSubmit();
    await vi.waitFor(() => expect(doc().querySelector('[data-action-policy-list="block"]')?.textContent).toContain('publish@1'));
    expect(patches[0]).toEqual({ add: { list: 'block', ref: 'publish@1' }, expectedRevision: 1 });
    expect(el('action-policy-note').textContent).toContain('下一件 Run 开始生效');
    doc().querySelector<HTMLButtonElement>('[data-action-policy-remove="web-fetch"]')!.click();
    await vi.waitFor(() => expect(doc().querySelector('[data-action-policy-list="allow"]')?.textContent).toContain('允许 0'));
    expect(patches[1]).toEqual({ remove: { list: 'allow', ref: 'web-fetch' }, expectedRevision: 2 });
    expect(el('action-policy-note').textContent).toContain('已经开始的 Run 不受影响');
  });

  it.each(['entry', 'bot'])('shows the defaults the next run will use under the entry composer, and opens Settings to change them (%s)', async surface => {
    const h = harness(fixture(surface)); start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready();
    const line = () => el('entry-defaults-text').textContent;
    await vi.waitFor(() => expect(el('entry-defaults').hidden).toBe(false));
    expect(line()).toBe('默认：自动审核 · 不设金额上限 · 不调用工具 · 隐私：内部');
    fill('execution-review', 'required');
    expect(line()).toContain('每份计划都要你批准');
    fill('model-budget-usd', '2'); el('model-budget-usd').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    fill('model-budget-tokens', '50000');
    fill('allowed-tools', 'read, write, grep, glob');
    fill('privacy', 'confidential');
    expect(line()).toBe('默认：每份计划都要你批准 · 金额上限 $2 · 50,000 tokens 上限 · 工具：read、write 等 4 个 · 隐私：机密');
    fill('conversation-text', '按默认做'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body.runOptions).toMatchObject({ executionReview: 'required', modelBudget: { tokens: 50000, moneyUsd: 2 }, allowedTools: ['read', 'write', 'grep', 'glob'], privacy: 'confidential' });
    el('entry-defaults-edit').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(doc().body.classList.contains('computer-open')).toBe(true);
    expect(el('gb-computer').dataset.tab).toBe('setup');
    const target = surface === 'bot' ? 'aeeis' : 'demo.release';
    doc().querySelector<HTMLButtonElement>(`[data-bot-id="${target}"]`)!.click();
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe(surface === 'bot' ? 'AEEIS' : '发布'));
    // Built-in starter Bots execute on the same chain, so their defaults stay visible too.
    expect(el('entry-defaults').hidden).toBe(false);
    dom.window.localStorage.removeItem('aeeis.execution-review');
  });

  it('opens the home page on the chat, not on a Run remembered from an earlier visit', async () => {
    const h = harness();
    start(h.fetch, { local: { 'aeeis.run': runId } });
    await ready();
    expect(doc().body.classList.contains('run-open')).toBe(false);
    expect(el('detail').hidden).toBe(true);
    expect(dom.window.localStorage.getItem('aeeis.run')).toBeNull();
    expect(h.fetch.mock.calls.some(([url]: [string]) => url === `/api/runs/${runId}`)).toBe(false);
    expect(dom.window.location.pathname).toBe('/');
  });

  it('opens a bot\'s private chat when it is chosen on a Run link page', async () => {
    const run = `run_${'5'.repeat(8)}-5555-4555-8555-${'5'.repeat(12)}`;
    const linked = harness(undefined, { owned: true });
    start(linked.fetch, { path: `/runs/${run}` });
    const row = () => doc().querySelector<HTMLElement>(`[data-bot-id="${ownedBot.id}"]`);
    await vi.waitFor(() => expect(row()).toBeTruthy());
    row()!.click();
    // Chats are off on a link page, so the choice is carried to the chat home.
    expect(dom.window.localStorage.getItem('aeeis.pending-bot')).toBe(ownedBot.id);
    const h = harness(undefined, { owned: true });
    start(h.fetch, { local: { 'aeeis.pending-bot': ownedBot.id } });
    await vi.waitFor(() => expect(h.posts.some(post => post.url === '/api/conversations' && post.body.agentId === ownedBot.id)).toBe(true));
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe(ownedBot.name));
    expect(dom.window.localStorage.getItem('aeeis.pending-bot')).toBeNull();
  });

  it('sends on Enter, keeps Shift+Enter and IME composition as typing, and ignores Enter mid-send', async () => {
    const h = harness(); start(h.fetch); await ready(); await sendReady();
    const text = el<HTMLTextAreaElement>('conversation-text');
    const press = (init: KeyboardEventInit) => { const event = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }); text.dispatchEvent(event); return event.defaultPrevented; };
    fill('conversation-text', '第一行');
    expect(press({ shiftKey: true })).toBe(false);
    expect(press({ isComposing: true })).toBe(false);
    expect(messagePosts(h)).toHaveLength(0);
    expect(press({})).toBe(true);
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body.text).toBe('第一行');
    press({});
    await sendReady();
    expect(messagePosts(h)).toHaveLength(1);
    press({});
    expect(messagePosts(h)).toHaveLength(1);
  });

  it.each(['entry', 'bot'])('prevents double sends and replays the exact request and key after a lost response and reload (%s)', async surface => {
    let reject!: (error: Error) => void, attempts = 0;
    const h = harness(fixture(surface), { handler(url) { if (url.endsWith('/messages') && ++attempts === 1) return new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }); } });
    start(h.fetch, { local: { 'aeeis.bot': surface === 'bot' ? ownedBot.id : 'aeeis' } }); await ready(); fill('conversation-text', '原始执行请求'); submit(); submit(); el('conversation-note').click();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(el<HTMLTextAreaElement>('conversation-text').disabled).toBe(true);
    // While it is on its way, nothing is in doubt yet: no offer to retry flashes by.
    expect(el('conversation-status').textContent).toBe('正在发送…');
    expect(el('conversation-retry-panel').hidden).toBe(true);
    reject(new Error('Lost response'));
    await vi.waitFor(() => expect(el('conversation-error').textContent).toContain('结果尚未确认'));
    await vi.waitFor(() => expect(el('conversation-retry-panel').hidden).toBe(false));
    const local = Object.fromEntries(Object.keys(dom.window.localStorage).map(key => [key, dom.window.localStorage.getItem(key)!]));
    const session = Object.fromEntries(Object.keys(dom.window.sessionStorage).map(key => [key, dom.window.sessionStorage.getItem(key)!]));
    expect(session['aeeis.conversation-pending']).toContain('原始执行请求');
    h.view.revision = 20; h.view.focusTaskId = 'task_b';
    dom.window.close(); start(h.fetch, { local, session });
    await vi.waitFor(() => expect(el('conversation-retry-panel').hidden).toBe(false));
    fill('model-budget-tokens', '9999'); el('conversation-retry').click();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[1]?.raw).toBe(messagePosts(h)[0]?.raw);
    expect(messagePosts(h)[1]?.key).toBe(messagePosts(h)[0]?.key);
    await vi.waitFor(() => expect(dom.window.sessionStorage.getItem('aeeis.conversation-pending')).toBeNull());
  });

  it('restores the selected entry but never a client-side focus, and renders untrusted names as text', async () => {
    const view = fixture(); view.title = '<img src=x onerror=alert(1)>'; view.tasks[0]!.title = '<svg onload=alert(1)>发布方案'; view.hasEarlierMessages = true;
    const h = harness(view); start(h.fetch, { local: { 'aeeis.conversation': view.id, 'aeeis.conversation-scope': scope, 'aeeis.focus': 'task_b' } }); await ready();
    expect(el('conversation-focus').textContent).toContain('<svg onload=alert(1)>');
    expect(doc().querySelector('#conversation-panel img, #conversation-panel svg, #conversation-panel script')).toBeNull();
    expect(el('conversation-earlier').hidden).toBe(false);
    expect(h.posts).toHaveLength(0);
    expect(dom.window.localStorage.getItem('aeeis.conversation')).toBe(view.id);
  });

  it('clears private drafts and pending requests on identity changes and ignores old responses', async () => {
    let resolve!: (value: any) => void;
    const h = harness(undefined, { handler(url) { if (url.endsWith('/messages')) return new Promise(done => { resolve = done; }); } });
    start(h.fetch, { session: { 'aeeis.token': 'old-token' } }); await ready(); fill('conversation-text', '私人草稿'); submit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    fill('token', 'new-token'); h.setPrincipal('new-owner'); h.view.title = '另一身份'; h.view.tasks = []; h.view.focusTaskId = undefined;
    el('connect').click();
    await vi.waitFor(() => expect(el<HTMLTextAreaElement>('conversation-text').value).toBe(''));
    expect(dom.window.sessionStorage.getItem('aeeis.conversation-pending')).toBeNull();
    resolve(response({ conversation: fixture(), message: { id: 'old' }, response: '私人回执' }));
    await vi.waitFor(() => expect(el('conversation-select').textContent).toContain('另一身份'));
    expect(el('conversation-panel').textContent).not.toContain('私人');
    expect(el('conversation-panel').textContent).not.toContain('发布方案');
  });

  it('keeps legacy embeddings unchanged when the feature flag is absent or false', async () => {
    const h = harness(undefined, { enabled: false }); start(h.fetch);
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url]) => url === '/api/runs/page?limit=50')).toBe(true));
    expect(el('conversation-panel').hidden).toBe(true);
    expect(h.fetch.mock.calls.some(([url]) => url.startsWith('/api/conversations'))).toBe(false);
    expect(dom.window.getComputedStyle(el('quick-run')).display).not.toBe('none');
  });

  it('shows memory counts on the task card and opens readable summaries without moving focus', async () => {
    const view = fixture();
    view.tasks[1] = { ...view.tasks[1]!, memory: { originals: 2, activeSummaries: 1 } };
    const h = harness(view, { handler(url) {
      if (url.includes('/working-memory?')) return response({ index: { totalOriginals: 2, entries: [] }, summaries: [{ version: 1, items: [{ text: '<script>SECRET SUMMARY</script>', references: ['wm_slice_one'] }] }] });
    } });
    start(h.fetch); await ready();
    const card = doc().querySelector<HTMLElement>('[data-task-id="task_b"]')!;
    expect(card.textContent).toContain('1 份压缩摘要，2 份原文');
    expect(card.textContent).not.toContain('SECRET');
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).not.toContain('工作记忆');
    clickText('查看任务记忆', card);
    await vi.waitFor(() => expect(el('working-memory-content').textContent).toContain('<script>SECRET SUMMARY</script>'));
    expect(el<HTMLDetailsElement>('working-memory-details').open).toBe(true);
    expect(el('working-memory-content').textContent).toContain('引用切片：wm_slice_one');
    expect(doc().querySelector('#working-memory-content script')).toBeNull();
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts).toHaveLength(0);
  });

  it('reads memory by Run plan node, searches and paginates original text without changing focus', async () => {
    const h = harness(undefined, { handler(url) {
      if (url.includes('/working-memory/original')) return response({ originalId: 'original_one', text: '<script>untrusted page</script>', page: { characterOffset: url.includes('offset=1800') ? 1800 : 0, totalChars: 2000, nextCharacterOffset: url.includes('offset=1800') ? null : 1800 } });
      if (url.includes('/working-memory/search')) return response({ total: 1, results: [{ originalId: 'original_one', locator: 'tool.output', totalChars: 2000, excerpt: 'untrusted <img>' }] });
      if (url.includes('/working-memory?')) return response({ index: { totalOriginals: 1, entries: [{ id: 'original_one', locator: 'tool.output', phase: 'executor', totalChars: 2000 }] }, summaries: [] });
    } });
    start(h.fetch); await ready(); clickText('查看运行');
    await vi.waitFor(() => expect(el('working-memory-panel').hidden).toBe(false));
    expect(el<HTMLSelectElement>('working-memory-task').value).toBe('node_report');
    clickText('读取节点索引'); await vi.waitFor(() => expect(el('working-memory-content').textContent).toContain('tool.output'));
    clickText('查看原文'); await vi.waitFor(() => expect(el('working-memory-content').textContent).toContain('<script>untrusted page</script>'));
    expect(doc().querySelector('#working-memory-content script')).toBeNull();
    clickText('下一页原文'); await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url]) => url.includes('taskId=node_report&entryId=original_one&offset=1800'))).toBe(true));
    fill('working-memory-query', '*'); doc().querySelector('#working-memory-content form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('working-memory-content').textContent).toContain('untrusted <img>'));
    expect(doc().querySelector('#working-memory-content img')).toBeNull();
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts).toHaveLength(0);
  });

  it('names compaction in the run progress and refreshes memory counts without moving focus', async () => {
    const view = fixture();
    view.tasks[1] = { ...view.tasks[1]!, status: 'running', memory: { originals: 2, activeSummaries: 0 } };
    const events = [
      { seq: 1, type: 'model.started', at: date, data: { phase: 'compaction', callId: 'call_compact' } },
      { seq: 2, type: 'context.summary_rejected', at: date, data: { taskId: 'node_report', callId: 'call_compact' } },
      { seq: 3, type: 'context.summary_discarded', at: date, data: { taskId: 'node_report', callId: 'call_compact' } },
      { seq: 4, type: 'context.summary_failed', at: date, data: { taskId: 'node_report', callId: 'call_compact' } },
      { seq: 5, type: 'context.summary_active', at: date, data: { taskId: 'node_report', manifestId: 'manifest_1', version: 1, callId: 'call_compact' } },
    ];
    let push: ((frame: string) => void) | undefined;
    const h = harness(view, { handler(url) {
      if (url.includes('/events/stream')) {
        return { ok: true, status: 200, body: new ReadableStream({ start(controller) {
          const encoder = new TextEncoder();
          push = frame => controller.enqueue(encoder.encode(frame));
        } }) };
      }
      if (url === `/api/runs/${runId}`) return response({ ...runFixture(), status: 'running', events });
    } });
    start(h.fetch); await ready();
    expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('尚未压缩');
    clickText('查看运行', doc().querySelector('[data-task-id="task_b"]')!);
    await vi.waitFor(() => expect(el('activity-stage').textContent).toBe('已整理任务记忆'));
    expect(el('activity-meta').textContent).toContain('已写入压缩摘要（不是证据，不改变讨论焦点）');
    expect(el('activity-meta').textContent).toContain('它不是证据，也不改变讨论焦点');
    expect(el('activity-trail').textContent).toContain('压缩摘要已写入');
    expect(el('activity-trail').querySelector('li:last-child')!.getAttribute('title')).toContain('不是证据，不改变讨论焦点');
    expect(el('timeline').textContent).toContain('开始整理任务记忆（摘要不是证据）');
    expect(el('timeline').textContent).toContain('压缩摘要已丢弃（不是证据）');
    expect(el('timeline').textContent).toContain('压缩摘要未生成（不是证据）');
    const items = [...el('timeline').querySelectorAll('li')];
    expect(items.find(item => item.textContent?.includes('已写入压缩摘要'))?.className).toContain('timeline-neutral');
    expect(items.find(item => item.textContent?.includes('压缩摘要未采用'))?.className).toContain('timeline-failure');
    expect(items.find(item => item.textContent?.includes('压缩摘要已丢弃'))?.className).toContain('timeline-failure');
    expect(el('events').textContent).toContain('压缩摘要未采用（不是证据）');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    view.tasks[1]!.memory = { originals: 3, activeSummaries: 1 };
    view.tasks[1]!.status = 'succeeded';
    doc().dispatchEvent(new dom.window.Event('visibilitychange'));
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('1 份压缩摘要，3 份原文'));
    expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).not.toContain('SECRET');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts).toHaveLength(0);
    await vi.waitFor(() => expect(push).toBeTypeOf('function'));
    push!(`id: 6\nevent: model.started\ndata: ${JSON.stringify({ seq: 6, type: 'model.started', data: { phase: 'compaction', callId: 'call_compact_2' } })}\n\n`);
    // The pop-up activity toast is gone; the streamed phase still reaches the timeline above.
    expect(doc().getElementById('run-pulse')).toBeNull();
    expect(doc().getElementById('run-dock')).toBeNull();
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts).toHaveLength(0);
  });

  it('reorders the task dashboard and approves the visible plan without moving focus', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId, pendingApproval: { planVersion: 1, planHash: 'plan-hash', summary: '<img src=x onerror=alert(1)>发布计划' } };
    view.tasks[1] = { ...view.tasks[1]!, status: 'paused' };
    const h = harness(view, { handler(url, request) {
      if (url.includes('/priority')) {
        const id = url.split('/tasks/')[1]?.split('/')[0];
        const body = JSON.parse(request.body);
        const ordered = view.tasks.map((task, index) => ({ task, index })).sort((left, right) => (left.task.priority ?? Number.POSITIVE_INFINITY) - (right.task.priority ?? Number.POSITIVE_INFINITY) || left.index - right.index).map(item => item.task);
        const index = ordered.findIndex(task => task.id === id);
        const swap = body.direction === 'higher' ? index - 1 : index + 1;
        if (swap < 0 || swap >= ordered.length) return response({ error: '这项任务的优先级已经到头' }, 409);
        const next = ordered.slice();
        const moving = next[index]!; next[index] = next[swap]!; next[swap] = moving;
        next.forEach((task, rank) => { task.priority = rank + 1; });
        view.revision++;
        return response(view);
      }
      if (url.endsWith('/approve')) {
        const body = JSON.parse(request.body);
        if (body.planHash !== 'plan-hash' || body.planVersion !== 1) return response({ error: '计划已更新，请刷新后批准最新版本' }, 409);
        view.tasks[0]!.status = 'running';
        delete view.tasks[0]!.pendingApproval;
        view.revision++;
        return response({ id: runId, status: 'running' });
      }
    } });
    start(h.fetch); await ready();
    const ids = () => [...doc().querySelectorAll<HTMLElement>('#conversation-tasks [data-task-id]')].map(row => row.dataset.taskId);
    expect(ids()).toEqual(['task_a', 'task_b']);
    expect(doc().querySelector<HTMLButtonElement>('[data-task-id="task_a"] [data-priority="higher"]')!.disabled).toBe(true);
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('待批计划：<img src=x onerror=alert(1)>发布计划');
    expect(doc().querySelector('#conversation-tasks img, #conversation-tasks script')).toBeNull();
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('待批准');
    clickText('提高优先级', doc().querySelector('[data-task-id="task_b"]')!);
    await vi.waitFor(() => expect(ids()).toEqual(['task_b', 'task_a']));
    expect(h.posts.at(-1)?.body).toEqual({ expectedRevision: 1, direction: 'higher' });
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.some(post => post.url.endsWith('/approve') || post.url.endsWith('/messages'))).toBe(false);
    await vi.waitFor(() => expect(doc().querySelector<HTMLButtonElement>('[data-task-id="task_a"] [data-approve]')!.disabled).toBe(false));
    clickText('批准并执行', doc().querySelector('[data-task-id="task_a"]')!);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('执行中'));
    expect(h.posts.find(post => post.url.endsWith('/approve'))?.body).toEqual({ planHash: 'plan-hash', planVersion: 1 });
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).not.toContain('批准并执行');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(el('conversation-status').textContent).toContain('讨论焦点没有改变');
    expect(h.posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(0);
    expect(h.posts.filter(post => post.url.endsWith('/focus'))).toHaveLength(0);
  });

  it('approves once or rejects the plan from the task row without moving focus', async () => {
    const view = fixture();
    view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId, pendingApproval: { planVersion: 1, planHash: 'plan-hash', summary: '发布计划' } };
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url.endsWith('/approve')) {
        const body = JSON.parse(request.body);
        if (body.duration !== 'once') return response({ error: 'not once' }, 400);
        view.tasks[0]!.status = 'running';
        delete view.tasks[0]!.pendingApproval;
        view.revision++;
        return response({ id: runId, status: 'running' });
      }
      if (request.method === 'POST' && url.endsWith('/revise-plan')) {
        const body = JSON.parse(request.body);
        if (body.feedback !== '先不要外发') return response({ error: 'bad feedback' }, 400);
        view.tasks[0]!.status = 'planning';
        delete view.tasks[0]!.pendingApproval;
        view.revision++;
        return response({ id: runId, status: 'planning' });
      }
      return undefined;
    } });
    start(h.fetch); await ready();
    const row = doc().querySelector<HTMLElement>('[data-task-id="task_a"]')!;
    clickText('拒绝并说明', row);
    expect(el('conversation-error').textContent).toContain('请先写下拒绝原因');
    expect(h.posts.filter(post => post.url.endsWith('/revise-plan') || post.url.endsWith('/approve'))).toHaveLength(0);
    const field = row.querySelector<HTMLTextAreaElement>('textarea[data-reject]')!;
    field.value = '先不要外发';
    clickText('仅这一次', row);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('执行中'));
    expect(h.posts.find(post => post.url.endsWith('/approve'))?.body).toEqual({ planHash: 'plan-hash', planVersion: 1, duration: 'once' });
    expect(el('conversation-status').textContent).toContain('批准记录标为仅这一次');
    expect(el('conversation-status').textContent).toContain('以后的计划仍要再批');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.filter(post => post.url.endsWith('/messages') || post.url.endsWith('/focus') || post.url.endsWith('/revise-plan'))).toHaveLength(0);
    view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', pendingApproval: { planVersion: 2, planHash: 'plan-hash', summary: '第二版' } };
    view.revision++;
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_a"] textarea[data-reject]')).toBeTruthy());
    const again = doc().querySelector<HTMLTextAreaElement>('[data-task-id="task_a"] textarea[data-reject]')!;
    again.value = '先不要外发';
    clickText('拒绝并说明', doc().querySelector('[data-task-id="task_a"]')!);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('规划中'));
    expect(h.posts.find(post => post.url.endsWith('/revise-plan'))?.body).toEqual({ planVersion: 2, feedback: '先不要外发' });
    expect(el('conversation-focus').textContent).toContain('发布方案');
  });

  it('sends a browser notification once for each new approval or question, only when turned on and the page is away', async () => {
    const shown: Array<{ title: string; body: string; tag: string }> = [];
    let permission = 'default';
    class FakeNotification {
      static get permission() { return permission; }
      static async requestPermission() { permission = 'granted'; return permission; }
      onclick: (() => void) | null = null;
      constructor(title: string, options: { body: string; tag: string }) { shown.push({ title, body: options.body, tag: options.tag }); }
      close() {}
    }
    const runs = [{ id: 'run_old', goal: '整理旧计划', status: 'needs_approval', updatedAt: date }] as Array<{ id: string; goal: string; status: string; updatedAt: string }>;
    const h = harness(undefined, { handler(url) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: runs });
      return undefined;
    } });
    start(h.fetch, { setup: window => { window.Notification = FakeNotification; window.document.hasFocus = () => false; } });
    await ready();
    const tick = async () => { intervals.find(item => item.ms === 2000)!.callback(); await new Promise(resolve => setTimeout(resolve, 60)); };
    await vi.waitFor(() => expect(el('attention-notify-note').textContent).toBe('默认关闭。'));
    expect(el<HTMLInputElement>('attention-notify').checked).toBe(false);
    // Off by default: nothing is shown for a new approval.
    runs.push({ id: 'run_quiet', goal: '不提醒的这件', status: 'needs_input', updatedAt: date });
    await tick();
    expect(shown).toHaveLength(0);
    el<HTMLInputElement>('attention-notify').checked = true;
    el('attention-notify').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(el('attention-notify-note').textContent).toContain('同一件事只提醒一次'));
    expect(dom.window.localStorage.getItem('aeeis.notify-s1')).toBe('1');
    // Turning it on does not announce what was already waiting.
    await tick();
    expect(shown).toHaveLength(0);
    runs.push({ id: 'run_new', goal: '确认发版时间', status: 'needs_input', updatedAt: date });
    runs.push({ id: 'run_failed', goal: '失败的这件', status: 'failed', updatedAt: date });
    await tick();
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toMatchObject({ title: '提问：确认发版时间', tag: 'run:run_new:needs_input' });
    await tick(); await tick();
    expect(shown).toHaveLength(1);
    // It left the inbox and came back: a new event, told once more.
    runs.find(run => run.id === 'run_new')!.status = 'running';
    await tick();
    runs.find(run => run.id === 'run_new')!.status = 'needs_input';
    await tick();
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    // A focused page already shows the inbox.
    dom.window.document.hasFocus = () => true;
    runs.push({ id: 'run_seen', goal: '看得见的这件', status: 'needs_approval', updatedAt: date });
    await tick();
    expect(shown).toHaveLength(2);
  });
  it('keeps the notification switch off and explains why when the browser refuses or lacks notifications', async () => {
    start(harness().fetch, { setup: window => { window.Notification = class { static permission = 'denied'; static async requestPermission() { return 'denied'; } }; } });
    await ready();
    expect(el<HTMLInputElement>('attention-notify').disabled).toBe(true);
    expect(el('attention-notify-note').textContent).toBe('浏览器拒绝了通知，要在浏览器设置里打开。');
    start(harness().fetch);
    await ready();
    expect(el<HTMLInputElement>('attention-notify').disabled).toBe(true);
    expect(el('attention-notify-note').textContent).toBe('这个浏览器不支持通知。');
  });
  it('holds new inbox items while someone is typing and shows them once they stop', async () => {
    const runs = [] as Array<{ id: string; goal: string; status: string; updatedAt: string }>;
    const h = harness(undefined, { handler(url) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: runs });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const tick = async () => { intervals.find(item => item.ms === 2000)!.callback(); await new Promise(resolve => setTimeout(resolve, 60)); };
    const field = el<HTMLTextAreaElement>('conversation-text');
    field.focus();
    field.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    runs.push({ id: 'run_new', goal: '确认发版时间', status: 'needs_approval', updatedAt: date });
    await tick();
    expect(el('attention-toggle').hidden).toBe(true);
    expect(doc().activeElement).toBe(field);
    field.blur();
    await vi.waitFor(() => expect(el('attention-toggle').hidden).toBe(false), { timeout: 3000 });
    expect(el('attention-toggle').dataset.count).toBe('1');
  });
  it('names a life-thread Run by its task, not by the header the model reads', async () => {
    const goal = '私聊：agent:bot_0000aaaa\n说话人：agent:bot_0000bbbb\n任务：整理一份发布风险\n当前请求：我来做这件事。';
    const h = harness(undefined, { handler(url) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: [{ id: 'run_bot', goal, status: 'needs_approval', updatedAt: new Date().toISOString() }] });
      return undefined;
    } });
    start(h.fetch); await ready();
    el('attention-toggle').click();
    await vi.waitFor(() => expect(doc().querySelector('#attention-items [data-inbox="approval"] .attention-goal')?.textContent).toBe('整理一份发布风险'));
    expect(el('runs').textContent).toContain('整理一份发布风险');
    expect(el('runs').textContent).not.toContain('agent:bot_');
  });
  it('puts a routine that is not starting in the inbox, and can try a lost start again', async () => {
    const posts: string[] = [];
    const base = { agentId: 'aeeis', prompt: '写', executionReview: 'yolo', status: 'active', revision: 1, webhookEnabled: false, trigger: { kind: 'schedule', calendar: { frequency: 'daily', timeZone: 'Asia/Singapore', time: '08:10' } }, nextDueAt: date };
    const routines: any[] = [
      { ...base, id: 'routine_lost', name: '情报简报', problem: { kind: 'start_failed', key: 'routine:lost:failed:one', since: date, error: 'registry unreachable' } },
      { ...base, id: 'routine_late', name: '每日出稿', problem: { kind: 'late', key: 'routine:late:late:one', since: date, missed: 18, runId: 'run_old' } },
      { ...base, id: 'routine_fine', name: '周报' },
    ];
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (String(url).startsWith('/api/runs/page')) return response({ items: [] });
      if (request?.method === 'POST' && url === '/api/routines/routine_lost/run') { posts.push(url); delete routines[0].problem; return response({ status: 'started', deliveryId: 'manual:1', runId: 'run_new' }); }
      if (url === '/api/routines' || url.startsWith('/api/routines?')) return response({ routines });
      return undefined;
    } });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(el('attention-toggle').dataset.count).toBe('2'));
    el('attention-toggle').click();
    const items = () => [...doc().querySelectorAll<HTMLElement>('#attention-items [data-inbox="routine"]')];
    const late = items().find(item => item.textContent!.includes('每日出稿'))!, lost = items().find(item => item.textContent!.includes('情报简报'))!;
    expect(late.textContent).toContain('错过 18 次');
    expect(late.textContent).toContain('去看看');
    expect(lost.textContent).toContain('没能开始：registry unreachable');
    expect(el('routine-list').textContent).toContain('错过 18 次');
    clickText('现在做一次', lost);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    await vi.waitFor(() => expect(items()).toHaveLength(1));
  });
  it('sorts the inbox by the five kinds and opens a failure without retrying it', async () => {
    const view = fixture();
    view.messages = [{ id: 'clarify_1', role: 'user', text: '这句交给谁', createdAt: new Date(Date.now() - 3_600_000).toISOString(), route: { status: 'clarify', reason: 'ambiguous', taskIds: [], candidateTaskIds: ['task_a'], focusEffect: 'keep' } }];
    const old = new Date(Date.now() - 80 * 3_600_000).toISOString();
    const recent = new Date().toISOString();
    const h = harness(view, { handler(url) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: 'run_failed', goal: '失败的发布', status: 'failed', updatedAt: old },
        { id: 'run_unknown', goal: '不明的回执', status: 'unknown', updatedAt: recent },
        { id: 'run_approve', goal: '待批的发布', status: 'needs_approval', updatedAt: recent },
      ] });
      return undefined;
    } });
    start(h.fetch); await ready();
    el('attention-toggle').click();
    await vi.waitFor(() => expect(doc().querySelectorAll('#attention-items [data-inbox]').length).toBe(4));
    const kinds = [...doc().querySelectorAll<HTMLElement>('#attention-items [data-inbox]')].map(item => item.dataset.inbox);
    expect(kinds).toEqual(['approval', 'unknown', 'failure', 'mention']);
    expect(doc().querySelector('[data-inbox="approval"]')?.getAttribute('data-age')).toBe('normal');
    expect(doc().querySelector('[data-inbox="failure"]')?.getAttribute('data-age')).toBe('escalate');
    expect(doc().querySelector('[data-inbox="failure"] .attention-quick-action')?.textContent).toBe('查看原因');
    clickText('查看原因', doc().querySelector('[data-inbox="failure"]')!);
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/retry'))).toBe(false));
    expect(h.posts.filter(post => post.url.endsWith('/retry') || post.url.endsWith('/approve') || post.url.endsWith('/messages'))).toHaveLength(0);
  });

  it('answers and retries in the task row without moving focus or sending a discussion message', async () => {
    const failedRunId = 'run_00000000-0000-4000-8000-000000000002';
    const view = fixture();
    view.tasks[1] = { ...view.tasks[1]!, status: 'needs_input', pendingQuestion: { text: '<img src=x onerror=alert(1)>还缺预算' } };
    view.tasks.push({ id: 'task_c', title: '复盘', threadId: 'thread_c', status: 'failed', runId: failedRunId, latestRunId: failedRunId });
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url.endsWith('/answer')) {
        const body = JSON.parse(request.body);
        if (body.answer !== '预算 11 元') return response({ error: 'bad answer' }, 400);
        view.tasks[1]!.status = 'running';
        delete view.tasks[1]!.pendingQuestion;
        view.revision++;
        return response({ id: runId, status: 'running' });
      }
      if (request.method === 'POST' && url.endsWith('/retry')) {
        view.tasks[2]!.status = 'running';
        view.revision++;
        return response({ id: failedRunId, status: 'running' });
      }
      if (url.includes('/priority')) return response({ error: '这项任务的优先级已经到头' }, 409);
    } });
    start(h.fetch); await ready();
    const inputRow = doc().querySelector<HTMLElement>('[data-task-id="task_b"]')!;
    expect(inputRow.textContent).toContain('待回答：<img src=x onerror=alert(1)>还缺预算');
    expect(inputRow.textContent).toContain('待补充');
    expect(doc().querySelector('#conversation-tasks img, #conversation-tasks script')).toBeNull();
    const field = inputRow.querySelector<HTMLTextAreaElement>('textarea[data-answer]')!;
    field.value = '预算 11 元';
    clickText('提高优先级', inputRow);
    await vi.waitFor(() => expect(el('conversation-error').textContent).toContain('已经到头'));
    expect(h.posts.some(post => post.url.endsWith('/answer') || post.url.endsWith('/retry') || post.url.endsWith('/messages'))).toBe(false);
    expect(field.value).toBe('预算 11 元');
    await vi.waitFor(() => expect(inputRow.querySelector<HTMLButtonElement>('[data-answer-submit]')!.disabled).toBe(false));
    clickText('提交回答', inputRow);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('执行中'));
    expect(h.posts.find(post => post.url.endsWith('/answer'))?.body).toEqual({ answer: '预算 11 元' });
    expect(doc().querySelector('[data-task-id="task_b"] textarea')).toBeNull();
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(el('conversation-status').textContent).toContain('讨论焦点没有改变');
    const failedRow = doc().querySelector<HTMLElement>('[data-task-id="task_c"]')!;
    clickText('重试', failedRow);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_c"]')!.textContent).toContain('执行中'));
    expect(h.posts.find(post => post.url.endsWith('/retry'))?.body).toEqual({});
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.filter(post => post.url.endsWith('/messages') || post.url.endsWith('/focus'))).toHaveLength(0);
  });

  it('folds finished tasks into a closed 已完成 section and counts only the ones still in hand', async () => {
    const view = fixture();
    const task = (id: string, status: string, more: object = {}) => ({ id, title: id, threadId: `thread_${id}`, status, runId, latestRunId: runId, ...more }) as any;
    view.tasks = [task('t_done', 'succeeded', { createdAt: '2026-01-01T00:00:00.000Z' }), task('task_a', 'running', { title: '发布方案' }), task('t_cancelled', 'cancelled', { createdAt: '2026-01-02T00:00:00.000Z' }), task('t_failed', 'failed'),
      task('t_down', 'failed', { putDown: true, createdAt: '2026-01-03T00:00:00.000Z' }), task('t_again', 'succeeded', { pendingMessageId: 'm_1' })];
    const h = harness(view); start(h.fetch); await ready();
    const ids = (table: string) => [...doc().querySelectorAll<HTMLElement>(`#${table} [data-task-id]`)].map(row => row.dataset.taskId);
    await vi.waitFor(() => expect(ids('conversation-tasks')).toEqual(['task_a', 't_failed', 't_again']));
    expect(ids('conversation-finished-tasks')).toEqual(['t_down', 't_cancelled', 't_done']);
    const section = el<HTMLDetailsElement>('conversation-finished');
    expect(section.hidden).toBe(false);
    expect(section.open).toBe(false);
    expect(el('conversation-finished-count').textContent).toBe('3 件');
    expect(el('conversation-task-count').textContent).toBe('3 件 · 1 件等你');
    const done = doc().querySelector<HTMLElement>('[data-task-id="t_done"]')!;
    expect(done.textContent).toContain('查看运行');
    expect(done.querySelector('[data-priority]')).toBeNull();
    expect(doc().querySelector('[data-task-id="t_down"] [data-retry]')).not.toBeNull();
  });

  it('keeps the finished section, but no count of tasks, when everything is done', async () => {
    const view = fixture();
    view.tasks = view.tasks.map(task => ({ ...task, status: 'succeeded', runId, latestRunId: runId }));
    const h = harness(view); start(h.fetch); await ready();
    await vi.waitFor(() => expect(el('conversation-finished-count').textContent).toBe('2 件'));
    expect(el('conversation-task-count').textContent).toBe('0 件');
    expect(el('conversation-tasks-strip').dataset.empty).toBe('false');
    expect(el('conversation-tasks-empty').hidden).toBe(false);
    expect(el('conversation-tasks-empty').textContent).toBe('现在没有正在做的事。');
    expect(el('chats').textContent).not.toContain('件事');
  });

  it('puts a failed task down from its row: it reads 已放下 and stops counting as waiting, while retry stays', async () => {
    const failedRunId = 'run_00000000-0000-4000-8000-000000000009';
    const view = fixture();
    view.tasks.push({ id: 'task_c', title: '复盘', threadId: 'thread_c', status: 'failed', runId: failedRunId, latestRunId: failedRunId } as any);
    view.messages = [{ id: 'm_c', role: 'user', text: '复盘一下', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_c'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { runId: failedRunId, taskId: 'task_c', state: 'failed' } }];
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url.endsWith('/tasks/task_c/put-down')) {
        (view.tasks[2] as any).putDown = true;
        view.revision++;
        return response(view);
      }
    } });
    start(h.fetch); await ready();
    const row = () => doc().querySelector<HTMLElement>('[data-task-id="task_c"]')!;
    await vi.waitFor(() => expect(row().querySelector('[data-put-down]')).not.toBeNull());
    expect(el('conversation-task-count').textContent).toContain('1 件等你');
    expect(doc().querySelector('[data-plan-task="task_c"]')?.textContent).toContain('卡住了');
    clickText('放下', row());
    await vi.waitFor(() => expect(row().textContent).toContain('已放下'));
    expect(h.posts.find(post => post.url.endsWith('/put-down'))?.body).toEqual({ expectedRevision: 1 });
    expect(row().querySelector('[data-put-down]')).toBeNull();
    expect(row().querySelector('[data-retry]')).not.toBeNull();
    expect(el('conversation-task-count').textContent).not.toContain('等你');
    const card = doc().querySelector('[data-plan-task="task_c"]')!;
    expect(card.textContent).toContain('已放下');
    expect(card.textContent).not.toContain('卡住了');
    expect(el('conversation-status').textContent).toContain('已放下');
    expect(h.posts.filter(post => post.url.endsWith('/retry') || post.url.endsWith('/messages') || post.url.endsWith('/focus'))).toHaveLength(0);
  });

  it('labels a put-down Run 已放下 in the sidebar task list and keeps it out of 待处理', async () => {
    const down = 'run_00000000-0000-4000-8000-00000000000c', other = 'run_00000000-0000-4000-8000-00000000000d';
    const view = fixture();
    view.tasks.push({ id: 'task_c', title: '复盘', threadId: 'thread_c', status: 'failed', runId: down, latestRunId: down } as any);
    const h = harness(view, { handler(url, request) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: down, goal: '复盘', status: 'failed', updatedAt: date },
        { id: other, goal: '番茄钟网页', status: 'failed', updatedAt: date },
      ] });
      if (request.method === 'POST' && url.endsWith('/tasks/task_c/put-down')) { (view.tasks[2] as any).putDown = true; view.revision++; return response(view); }
    } });
    start(h.fetch); await ready();
    const sidebar = (id: string) => [...doc().querySelectorAll<HTMLElement>('#runs .task-row')].find(item => item.textContent?.includes(id === down ? '复盘' : '番茄钟网页'));
    await vi.waitFor(() => expect(sidebar(down)?.textContent).toContain('失败'));
    const row = doc().querySelector<HTMLElement>('[data-task-id="task_c"]')!;
    await vi.waitFor(() => expect(row.querySelector('[data-put-down]')).not.toBeNull());
    clickText('放下', row);
    await vi.waitFor(() => expect(sidebar(down)?.textContent).toContain('已放下'));
    expect(sidebar(down)?.querySelector<HTMLElement>('.task-dot')?.dataset.state).toBe('idle');
    // A failure that was not put down still reads as failed.
    expect(sidebar(other)?.textContent).toContain('失败');
    doc().querySelector<HTMLButtonElement>('#run-filters [data-run-filter="attention"]')!.click();
    await vi.waitFor(() => expect(sidebar(down)).toBeUndefined());
    expect(sidebar(other)).toBeDefined();
  });

  it('trusts a put-down mark only while its Run stays failed and unchanged, even after switching away, and leaves it out of the inbox', async () => {
    const down = 'run_00000000-0000-4000-8000-00000000000e', kept = 'run_00000000-0000-4000-8000-00000000000f';
    const view = fixture();
    view.tasks.push(
      { id: 'task_d', title: '复盘', threadId: 'thread_d', status: 'failed', runId: down, latestRunId: down, putDown: true } as any,
      { id: 'task_k', title: '番茄钟网页', threadId: 'thread_k', status: 'failed', runId: kept, latestRunId: kept, putDown: true } as any,
    );
    const other = { id: 'conv_00000000-0000-4000-8000-0000000000b2', title: '另一段', revision: 1, tasks: [] as any[], messages: [] as any[], hasEarlierMessages: false };
    const runs = [
      { id: down, goal: '复盘', status: 'failed', updatedAt: '2026-11-12T01:00:00.000Z' },
      { id: kept, goal: '番茄钟网页', status: 'failed', updatedAt: '2026-11-12T01:00:00.000Z' },
    ];
    const h = harness(view, { handler(url, request) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: runs });
      if (url === '/api/conversations' && request.method !== 'POST') return response([view, other]);
      if (url === `/api/conversations/${other.id}`) return response(other);
    } });
    start(h.fetch); await ready();
    const sidebar = (title: string) => [...doc().querySelectorAll<HTMLElement>('#runs .task-row')].find(item => item.querySelector('strong')?.textContent === title);
    // A fresh load already reads both as put down, and neither waits in the inbox.
    await vi.waitFor(() => expect(sidebar('复盘')?.textContent).toContain('已放下'));
    expect(sidebar('番茄钟网页')?.textContent).toContain('已放下');
    expect(el('attention-count').textContent).toBe('');
    // Switch away, so refreshing no longer reads the conversation that put them down.
    await vi.waitFor(() => expect(el('conversation-select').textContent).toContain('另一段'));
    el<HTMLSelectElement>('conversation-select').value = other.id;
    el('conversation-select').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(el('conversation-panel').textContent).toContain('另一段'));
    // One Run was retried and failed again, so its conversation no longer holds it down;
    // the other only had a housekeeping write, so its conversation still does.
    runs[0] = { ...runs[0]!, updatedAt: '2026-11-12T02:00:00.000Z' };
    runs[1] = { ...runs[1]!, updatedAt: '2026-11-12T02:00:00.000Z' };
    delete (view.tasks[2] as any).putDown; view.revision++;
    const reads = () => h.fetch.mock.calls.filter(([url]) => String(url) === `/api/conversations/${view.id}`).length;
    const before = reads();
    intervals.find(item => item.ms === 2000)!.callback();
    await vi.waitFor(() => expect(sidebar('复盘')?.textContent).toContain('失败'));
    await vi.waitFor(() => expect(sidebar('番茄钟网页')?.textContent).toContain('已放下'));
    expect(reads()).toBe(before + 1);
    await vi.waitFor(() => expect(el('attention-count').textContent).toBe('1 项待处理'));
  });

  it('hides archived Runs from the task list and inbox, lists them under 已归档, and archives or restores from the open Run', async () => {
    const old = 'run_00000000-0000-4000-8000-0000000000a1', stuck = 'run_00000000-0000-4000-8000-0000000000a2';
    const runs: Array<Record<string, unknown>> = [
      { id: old, goal: '北京天气', status: 'failed', updatedAt: date, archived: { at: date, actor: 'local' } },
      { id: stuck, goal: '旧表单', status: 'failed', updatedAt: date },
      { id: 'run_00000000-0000-4000-8000-0000000000a3', goal: '停下的链', status: 'succeeded', updatedAt: date, archived: { at: date, actor: 'local' }, derivationBlocked: { kind: 'collaboration_trigger', limit: 8, reason: 'over the limit', at: date } },
      { id: 'run_00000000-0000-4000-8000-0000000000a4', goal: '又开工了', status: 'running', updatedAt: date, archived: { at: date, actor: 'local' } },
    ];
    let revision = 1;
    const detail = (id: string) => ({ ...runs.find(item => item.id === id)!, revision, canEdit: true, privacy: 'internal', plans: [], steps: [], events: [], calls: [], context: { sources: [] }, artifacts: [] });
    const h = harness(undefined, { handler(url, request) {
      if (String(url).startsWith('/api/runs/page')) return response({ items: runs });
      const match = url.match(/^\/api\/runs\/(run_[\w-]+)$/);
      if (match && request.method !== 'POST') return response(detail(match[1]!));
      const archive = url.match(/^\/api\/runs\/(run_[\w-]+)\/archive$/);
      if (archive) {
        const item = runs.find(entry => entry.id === archive[1])!;
        if (JSON.parse(request.body).archived) item.archived = { at: date, actor: 'local' }; else delete item.archived;
        revision++;
        return response(item);
      }
    } });
    start(h.fetch); await ready();
    const sidebar = (title: string) => [...doc().querySelectorAll<HTMLElement>('#runs .task-row')].find(item => item.querySelector('strong')?.textContent === title);
    await vi.waitFor(() => expect(sidebar('旧表单')).toBeDefined());
    expect(sidebar('北京天气')).toBeUndefined();
    expect(sidebar('停下的链')).toBeUndefined();
    // A stale mark never hides a Run that is working again.
    expect(sidebar('又开工了')).toBeDefined();
    expect(el('run-count').textContent).toBe('2 / 2 项任务');
    // Neither the failure nor the stopped chain of an archived Run waits in the inbox.
    await vi.waitFor(() => expect(el('attention-count').textContent).toBe('1 项待处理'));
    expect(el('minimal-recent-runs').textContent).not.toContain('北京天气');
    expect(el('minimal-recent-runs').textContent).not.toContain('停下的链');
    expect(el('minimal-recent-runs').textContent).toContain('又开工了');
    // The archived filter is the way back to them.
    doc().querySelector<HTMLButtonElement>('#run-filters [data-run-filter="archived"]')!.click();
    await vi.waitFor(() => expect(sidebar('北京天气')).toBeDefined());
    expect(sidebar('停下的链')).toBeDefined();
    expect(sidebar('旧表单')).toBeUndefined();
    expect(sidebar('又开工了')).toBeUndefined();
    doc().querySelector<HTMLButtonElement>('#run-filters [data-run-filter="all"]')!.click();
    // Archive the other one from its open Run.
    sidebar('旧表单')!.click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>('archive-run').hidden).toBe(false));
    expect(el('archive-run').textContent).toBe('归档');
    el('archive-run').click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url === `/api/runs/${stuck}/archive`)?.body).toEqual({ archived: true }));
    await vi.waitFor(() => expect(sidebar('旧表单')).toBeUndefined());
    await vi.waitFor(() => expect(el('attention-count').textContent).toBe(''));
    await vi.waitFor(() => expect(el('archive-run').textContent).toBe('取消归档'));
    el('archive-run').click();
    await vi.waitFor(() => expect(h.posts.filter(post => post.url === `/api/runs/${stuck}/archive`).at(-1)?.body).toEqual({ archived: false }));
    await vi.waitFor(() => expect(sidebar('旧表单')).toBeDefined());
  });

  it('takes a put-down task out of the Bot status in the header and roster, keeping any other failure', async () => {
    const one = 'run_00000000-0000-4000-8000-00000000000a', two = 'run_00000000-0000-4000-8000-00000000000b';
    const view = fixture('bot');
    view.tasks = [
      view.tasks[0]!,
      { id: 'task_x', title: '你好', threadId: 'thread_x', status: 'failed', runId: one, latestRunId: one },
      { id: 'task_y', title: '复盘', threadId: 'thread_y', status: 'failed', runId: two, latestRunId: two },
    ] as any;
    const h = harness(view, { handler(url, request) {
      const match = request.method === 'POST' && url.match(/\/tasks\/(task_[xy])\/put-down$/);
      if (match) { (view.tasks.find(task => task.id === match[1]) as any).putDown = true; view.revision++; return response(view); }
    } });
    start(h.fetch); await ready();
    const header = () => doc().querySelector(`[data-bot-id="${ownedBot.id}"]`)?.textContent ?? '';
    await vi.waitFor(() => expect(header()).toContain('卡住'));
    const row = (id: string) => doc().querySelector<HTMLElement>(`[data-task-id="${id}"]`)!;
    await vi.waitFor(() => expect(row('task_x').querySelector('[data-put-down]')).not.toBeNull());
    clickText('放下', row('task_x'));
    await vi.waitFor(() => expect(row('task_x').textContent).toContain('已放下'));
    // The other failure still holds the status.
    await vi.waitFor(() => expect(header()).toContain('卡住 · 复盘'));
    expect(header()).not.toContain('你好');
    await vi.waitFor(() => expect(row('task_y').querySelector<HTMLButtonElement>('[data-put-down]')?.disabled).toBe(false));
    clickText('放下', row('task_y'));
    await vi.waitFor(() => expect(header()).not.toContain('卡住'));
    // The conversation header (entry and shell) reads the same status as the roster.
    for (const id of ['entry-presence', 'gb-presence']) expect(el(id).textContent).not.toContain('卡住');
  });

  it('pauses, resumes and reconciles the existing run from the task row without moving focus', async () => {
    const activeId = 'run_00000000-0000-4000-8000-000000000003';
    const pausedId = 'run_00000000-0000-4000-8000-000000000004';
    const unknownId = 'run_00000000-0000-4000-8000-000000000005';
    const view = fixture();
    view.tasks = [
      { id: 'task_a', title: '发布方案', threadId: 'thread_a', status: 'running', runId: activeId, latestRunId: activeId },
      { id: 'task_b', title: '周报', threadId: 'thread_b', status: 'paused', runId: pausedId, latestRunId: pausedId },
      { id: 'task_c', title: '回执', threadId: 'thread_c', status: 'unknown', runId: unknownId, latestRunId: unknownId },
    ];
    view.focusTaskId = 'task_a';
    const h = harness(view, { handler(url, request) {
      if (request.method !== 'POST') return undefined;
      if (url.endsWith('/pause')) { view.tasks[0]!.status = 'paused'; view.revision++; return response({ id: activeId, status: 'paused' }); }
      if (url.endsWith('/resume')) { view.tasks[1]!.status = 'running'; view.revision++; return response({ id: pausedId, status: 'running' }); }
      if (url.endsWith('/reconcile')) {
        const body = JSON.parse(request.body);
        if (body.reason !== '供应商已完成') return response({ error: 'bad reason' }, 400);
        view.tasks[2]!.status = 'running'; view.revision++; return response({ id: unknownId, status: 'running' });
      }
      return undefined;
    } });
    start(h.fetch); await ready();
    const active = doc().querySelector<HTMLElement>('[data-task-id="task_a"]')!;
    const paused = doc().querySelector<HTMLElement>('[data-task-id="task_b"]')!;
    const unknown = doc().querySelector<HTMLElement>('[data-task-id="task_c"]')!;
    expect(active.textContent).toContain('执行中');
    expect(active.querySelector('[data-run-pause]')).not.toBeNull();
    expect(paused.textContent).toContain('已暂停');
    expect(paused.querySelector('[data-run-resume]')).not.toBeNull();
    expect(unknown.querySelector('textarea[data-reconcile]')).not.toBeNull();
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).not.toContain('提交核查并继续');
    expect(unknown.querySelector('textarea[data-reconcile]')?.getAttribute('placeholder')).toContain('这件 Run 会继续');
    expect(unknown.querySelector('textarea[data-reconcile]')?.getAttribute('placeholder')).toContain('再发一遍');
    clickText('提交核查并继续', unknown);
    expect(el('conversation-error').textContent).toContain('请先写下核查说明');
    expect(h.posts).toHaveLength(0);
    clickText('暂停', active);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).toContain('已暂停'));
    expect(h.posts.find(post => post.url.endsWith('/pause'))?.body).toEqual({});
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(el('conversation-status').textContent).toContain('讨论焦点没有改变');
    clickText('继续', doc().querySelector('[data-task-id="task_b"]')!);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('执行中'));
    expect(h.posts.find(post => post.url.endsWith('/resume'))?.body).toEqual({});
    const field = doc().querySelector<HTMLTextAreaElement>('[data-task-id="task_c"] textarea[data-reconcile]')!;
    field.value = '供应商已完成';
    clickText('提交核查并继续', doc().querySelector('[data-task-id="task_c"]')!);
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_c"]')!.textContent).toContain('执行中'));
    expect(h.posts.find(post => post.url.endsWith('/reconcile'))?.body).toEqual({ reason: '供应商已完成' });
    expect(el('conversation-status').textContent).toContain('并继续这件 Run');
    expect(el('conversation-status').textContent).toContain('再发一遍');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.filter(post => post.url.endsWith('/messages') || post.url.endsWith('/focus') || post.url.endsWith('/approve'))).toHaveLength(0);
  });

  it('ends a task that was only discussed from its row, and folds it away', async () => {
    const view = fixture();
    view.tasks = [{ id: 'task_a', title: '发布方案', threadId: 'thread_a', status: 'discussion' }];
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url.endsWith('/tasks/task_a/put-down')) { (view.tasks[0] as any).putDown = true; delete view.focusTaskId; view.revision++; return response(view); }
      return undefined;
    } });
    start(h.fetch); await ready();
    const row = () => doc().querySelector<HTMLElement>('[data-task-id="task_a"]')!;
    row().querySelector<HTMLButtonElement>('[data-end-task]')!.click();
    await vi.waitFor(() => expect(row().closest('#conversation-finished-tasks')).not.toBeNull());
    expect(row().textContent).toContain('已结束');
    expect(row().querySelector('[data-end-task]')).toBeNull();
    expect(el('conversation-status').textContent).toContain('已结束');
  });

  it('pauses or cancels a running task from its card in the chat', async () => {
    const view = fixture();
    view.tasks = [{ id: 'task_a', title: '发布方案', threadId: 'thread_a', status: 'running', runId, latestRunId: runId }];
    view.messages = [{ id: 'message_a', role: 'user', text: '开始做', createdAt: '2026-09-28T10:00:00.000Z', route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } }] as any;
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url.endsWith('/pause')) { view.tasks[0]!.status = 'paused'; view.revision++; return response({ id: runId, status: 'paused' }); }
      if (request.method === 'POST' && url.endsWith('/cancel')) { view.tasks[0]!.status = 'cancelled'; view.revision++; return response({ id: runId, status: 'cancelled' }); }
      return undefined;
    } });
    start(h.fetch); await ready();
    const card = () => doc().querySelector<HTMLElement>('[data-plan-task="task_a"]')!;
    card().querySelector<HTMLButtonElement>('[data-run-pause]')!.click();
    await vi.waitFor(() => expect(card().querySelector('[data-run-resume]')).not.toBeNull());
    await vi.waitFor(() => expect(card().querySelector<HTMLButtonElement>('[data-run-cancel]')!.disabled).toBe(false));
    card().querySelector<HTMLButtonElement>('[data-run-cancel]')!.click();
    expect(await answerAsk()).toContain('发布方案');
    await vi.waitFor(() => expect(card().textContent).toContain('已取消'));
    expect(card().querySelector('button')).toBeNull();
    expect(h.posts.some(post => post.url === `/api/runs/${runId}/cancel`)).toBe(true);
  });

  it('cancels any task whose run has not ended from the task row, after asking', async () => {
    const waitingId = 'run_00000000-0000-4000-8000-000000000006';
    const doneId = 'run_00000000-0000-4000-8000-000000000007';
    const view = fixture();
    view.tasks = [
      { id: 'task_a', title: '发布方案', threadId: 'thread_a', status: 'needs_approval', runId: waitingId, latestRunId: waitingId, pendingApproval: { summary: '回一句问候' } },
      { id: 'task_b', title: '番茄钟', threadId: 'thread_b', status: 'succeeded', latestRunId: doneId },
    ];
    view.focusTaskId = 'task_a';
    const h = harness(view, { handler(url, request) {
      if (request.method === 'POST' && url.endsWith('/cancel')) { view.tasks[0]!.status = 'cancelled'; delete view.tasks[0]!.pendingApproval; view.revision++; return response({ id: waitingId, status: 'cancelled' }); }
      return undefined;
    } });
    start(h.fetch); await ready();
    const row = () => doc().querySelector<HTMLElement>('[data-task-id="task_a"]')!;
    expect(row().querySelector('[data-run-cancel]')).not.toBeNull();
    expect(doc().querySelector('[data-task-id="task_b"] [data-run-cancel]')).toBeNull();
    row().querySelector<HTMLButtonElement>('[data-run-cancel]')!.click();
    expect(await answerAsk(false)).toContain('发布方案');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.posts.some(post => post.url.endsWith('/cancel'))).toBe(false);
    row().querySelector<HTMLButtonElement>('[data-run-cancel]')!.click();
    await answerAsk();
    await vi.waitFor(() => expect(row().querySelector('[data-run-cancel]')).toBeNull());
    expect(h.posts.find(post => post.url === `/api/runs/${waitingId}/cancel`)?.body).toEqual({ reason: '在任务列表里选择了“取消任务”' });
    expect(el('conversation-status').textContent).toContain('已取消「发布方案」');
  });
});

describe('entry bots and group chats', () => {
  it('shows another person waiting on the roster from the life list without opening them', async () => {
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/conversations' && request.method !== 'POST') {
        return response([
          fixture(),
          { id: 'conv_release', title: '发布', revision: 2, agentId: 'demo.release', taskCount: 1, presence: { state: 'waiting', label: '等你', taskId: 'task_r', taskTitle: '发布口径' } },
          { id: 'conv_research', title: '研究', revision: 1, agentId: 'demo.research', taskCount: 1, presence: { state: 'blocked', label: '卡住', taskId: 'task_s', taskTitle: '公开资料' } },
        ]);
      }
      return undefined;
    } });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('发布'));
    const release = doc().querySelector<HTMLElement>('[data-bot-id="demo.release"]')!;
    const research = doc().querySelector<HTMLElement>('[data-bot-id="demo.research"]')!;
    expect(release.textContent).toContain('等你 · 发布口径');
    expect(release.querySelector('.roster-avatar')?.getAttribute('data-state')).toBe('waiting');
    expect(research.textContent).toContain('卡住 · 公开资料');
    expect(research.querySelector('.roster-avatar')?.getAttribute('data-state')).toBe('blocked');
    expect(h.posts.some(post => post.url.includes('/messages') || post.url.startsWith('/api/runs'))).toBe(false);
  });
  it('does not show a Bot as stuck on a handed-over task its conversation put down', async () => {
    const holding = (taskId: string, title: string, putDown: boolean) => ({ roomId: 'room_team', roomTitle: '发布协作', conversationId: 'conv_research', taskId, holderId: 'demo.release', fromId: 'demo.research', title, status: 'failed', ...(putDown ? { putDown: true } : {}) });
    let items = [holding('task_hi', '你好', true)];
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/conversations' && request.method !== 'POST') {
        return response([fixture(), { id: 'conv_release', title: '发布', revision: 2, agentId: 'demo.release', taskCount: 0, presence: { state: 'idle', label: '空闲' } }]);
      }
      if (url === '/api/board-holdings') return response({ items });
      return undefined;
    } });
    start(h.fetch); await ready();
    const release = () => doc().querySelector('[data-bot-id="demo.release"]')?.textContent ?? '';
    await vi.waitFor(() => expect(release()).toContain('空闲'));
    expect(release()).not.toContain('卡住');
    // The same failure, not put down, still holds its receiver.
    items = [holding('task_hi', '你好', true), holding('task_review', '复盘', false)];
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(release()).toContain('卡住 · 复盘'));
    expect(release()).not.toContain('你好');
  });

  it('counts a task a group handed over with its new holder on the roster', async () => {
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/conversations' && request.method !== 'POST') {
        return response([
          fixture(),
          { id: 'conv_release', title: '发布', revision: 2, agentId: 'demo.release', taskCount: 0, presence: { state: 'idle', label: '空闲' } },
          { id: 'conv_research', title: '研究', revision: 1, agentId: 'demo.research', taskCount: 2, presence: { state: 'waiting', label: '等你', taskId: 'task_moved', taskTitle: '风险摘要' } },
        ]);
      }
      if (url === '/api/board-holdings') return response({ items: [{ roomId: 'room_team', conversationId: 'conv_research', taskId: 'task_moved', holderId: 'demo.release', fromId: 'demo.research', title: '风险摘要', status: 'needs_approval' }] });
      return undefined;
    } });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(doc().querySelector('[data-bot-id="demo.release"]')?.textContent).toContain('等你 · 风险摘要'));
    const research = doc().querySelector<HTMLElement>('[data-bot-id="demo.research"]')!;
    expect(research.textContent).not.toContain('风险摘要');
    expect(research.textContent).toContain('空闲 · 1 件事');
  });
  it('puts a task blocked in a channel in the inbox and shows its holder as stuck', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/conversations' && request.method !== 'POST') {
        return response([fixture(), { id: 'conv_research', title: '研究', revision: 1, agentId: 'demo.research', taskCount: 1, presence: { state: 'idle', label: '空闲' } }]);
      }
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'member_research', roomId: 'room_team', principalId: 'demo.research', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [] });
      if (url === '/api/board-holdings') return response({ items: [{ roomId: 'room_team', roomTitle: '发布协作', conversationId: 'conv_research', taskId: 'task_s', holderId: 'demo.research', fromId: 'demo.research', title: '公开资料', status: 'discussion', blocked: '交接谈不拢：需要你决定', blockedAt: date }] });
      return undefined;
    } });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(doc().querySelector('[data-bot-id="demo.research"]')?.textContent).toContain('卡住 · 公开资料'));
    el('attention-toggle').click();
    await vi.waitFor(() => expect(doc().querySelector('#attention-items [data-inbox="question"]')?.textContent).toContain('阻塞：交接谈不拢：需要你决定 · 发布协作'));
    doc().querySelector<HTMLButtonElement>('#attention-items [data-inbox="question"] .attention-quick-action')!.click();
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(true));
    await vi.waitFor(() => expect(el('channel-board').hidden).toBe(false));
    expect(h.posts.filter(post => post.url.includes('/task-actions') || post.url.endsWith('/messages'))).toHaveLength(0);
  });
  it('records a demonstration from the teach panel, replays it step by step, adopts it as a routine and revokes it', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'auto' };
    const research = { id: 'conv_research', title: '阿研', revision: 1, agentId: bot.id, hasEarlierMessages: false, messages: [] as any[],
      tasks: [{ id: 'task_q', title: '确认发版时间', threadId: 'thread_q', status: 'needs_input', runId: 'run_q', latestRunId: 'run_q', pendingQuestion: { text: '哪天发？' } }] };
    const cite = { id: 'evt_q', sequence: 1, operation: 'publish', owner: 'owner', classification: 'internal', contextManifestId: 'ctx_team', audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date,
      type: 'system', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议由阿研做：确认发版时间', evidenceRefs: ['conv_research', 'task_q', bot.id], idempotencyKey: 'bot-propose-receipt:evt_ask:aeeis' };
    let teaching: any;
    const draft = { steps: [
      { at: date, text: '@阿研 上线前先查数据', source: 'message', decision: false },
      { at: date, text: '查上线数据：核对清单', source: 'run', decision: false },
      { at: date, text: '阻塞：等运维给数据', source: 'action', decision: true },
    ], decisions: ['阻塞：等运维给数据'], tools: ['web-search'], prompt: '按「发布协作」里的一次示范来做。', executionReview: 'required' };
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [cite] });
      if (url === '/api/conversations/conv_research') return response(research);
      if (url === '/api/rooms/room_team/teachings' && method === 'GET') return response({ items: teaching ? [teaching] : [] });
      if (url === '/api/rooms/room_team/teachings' && method === 'POST') { teaching = { id: 'teach_one', agentId: bot.id, agentName: '阿研', startedAt: date, state: 'recording' }; return response(teaching); }
      if (url === '/api/rooms/room_team/teachings/teach_one/stop') { teaching = { ...teaching, state: 'recorded', stoppedAt: date, draft }; return response(teaching); }
      if (url === '/api/rooms/room_team/teachings/teach_one/adopt') { teaching = { ...teaching, state: 'adopted', routineId: 'routine_one' }; return response(teaching); }
      if (url === '/api/rooms/room_team/teachings/teach_one/revoke') { teaching = { ...teaching, state: 'revoked' }; delete teaching.draft; return response(teaching); }
      if (url === '/api/routines/routine_one/run') return response({ status: 'started', deliveryId: 'manual:1', runId: 'run_new' });
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: 'run_q', goal: '确认发版时间', status: 'needs_input', updatedAt: date },
        { id: 'run_other', goal: '别处的计划', status: 'needs_approval', updatedAt: date },
      ] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const groupRow = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    await vi.waitFor(() => expect(groupRow()).toBeTruthy());
    groupRow()!.click();
    await vi.waitFor(() => expect(el('group-members').textContent).toContain('阿研'));
    el('channel-teach-open').click();
    await vi.waitFor(() => expect(el('channel-teachings').textContent).toContain('还没有录过示范'));
    await vi.waitFor(() => expect([...el<HTMLSelectElement>('channel-teach-person').options].some(option => option.value === bot.id)).toBe(true));
    el<HTMLSelectElement>('channel-teach-person').value = bot.id;
    el('channel-teach-start').click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url === '/api/rooms/room_team/teachings')?.body).toEqual({ agentId: bot.id }));
    await vi.waitFor(() => expect(el('channel-teach-stop').hidden).toBe(false));
    expect(el('channel-teach-start').hidden).toBe(true);
    expect(el('channel-teach-stop').textContent).toBe('结束示范（教给阿研）');
    expect(el('channel-teachings').textContent).toContain('正在录');
    el('channel-teach-stop').click();
    const card = () => doc().querySelector<HTMLElement>('#channel-teachings [data-teaching="teach_one"]')!;
    await vi.waitFor(() => expect(card().dataset.state).toBe('recorded'));
    expect(el('channel-teach-start').hidden).toBe(false);
    const caption = () => card().querySelector<HTMLElement>('[data-teaching-step]')!;
    expect(caption().textContent).toContain('第 1 / 3 步');
    expect(caption().textContent).toContain('@阿研 上线前先查数据');
    clickText('下一步', card()); clickText('下一步', card());
    await vi.waitFor(() => expect(caption().textContent).toContain('第 3 / 3 步'));
    expect(caption().textContent).toContain('要人确认：阻塞：等运维给数据');
    expect(card().querySelector<HTMLButtonElement>('.teaching-replay button:last-child')!.disabled).toBe(true);
    expect(card().textContent).toContain('用到的工具：web-search');
    expect(card().querySelector<HTMLTextAreaElement>('[data-teaching-prompt]')!.value).toBe('按「发布协作」里的一次示范来做。');
    expect(card().querySelector<HTMLSelectElement>('[data-teaching-review]')!.value).toBe('required');
    card().querySelector<HTMLInputElement>('[data-teaching-name]')!.value = '上线检查';
    card().querySelector<HTMLButtonElement>('[data-teaching-action="adopt"]')!.click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url.endsWith('/teach_one/adopt'))?.body).toEqual({ name: '上线检查', prompt: '按「发布协作」里的一次示范来做。', executionReview: 'required' }));
    await vi.waitFor(() => expect(card().dataset.state).toBe('adopted'));
    card().querySelector<HTMLButtonElement>('[data-teaching-action="run"]')!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === '/api/routines/routine_one/run')).toBe(true));
    card().querySelector<HTMLButtonElement>('[data-teaching-action="revoke"]')!.click();
    await vi.waitFor(() => expect(el('error').textContent).toContain('撤销前写下原因'));
    expect(h.posts.some(post => post.url.endsWith('/revoke'))).toBe(false);
    card().querySelector<HTMLTextAreaElement>('[data-teaching-reason]')!.value = '流程改了';
    card().querySelector<HTMLButtonElement>('[data-teaching-action="revoke"]')!.click();
    await vi.waitFor(() => expect(card().dataset.state).toBe('revoked'));
    expect(h.posts.find(post => post.url.endsWith('/revoke'))?.body).toEqual({ reason: '流程改了' });
    expect(card().querySelector('[data-teaching-action]')).toBeNull();
  });
  it('folds more than three upgrades into one line that says how many wait on you, keeping the talk in view', async () => {
    const room = { id: 'room_team', title: '东云', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: 'cto', mark: 'letter', color: '#176b45', background: '技术负责人', role: '技术', autonomy: 'reply' };
    const full = (id: string, status: string, evaluated: boolean) => ({ kind: 'full', id, target: 'prompt', baseVersion: 'prompt/1', version: 'prompt/2', status, updatedAt: date, change: `改 ${id}`, reason: '评测', risk: 'low',
      evaluations: [], evaluated, shadow: { passed: 0, failed: 0, needed: 1 }, canary: { passed: 0, failed: 0, needed: 1 }, sources: 1, fromThisChannel: false, affectedChannels: 1, active: false, canActivate: true });
    const upgrades: any[] = [full('evo_a', 'evaluating', true), full('evo_b', 'approved', false), ...Array.from({ length: 61 }, (_, index) => full(`evo_${index}`, 'proposed', false))];
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [] });
      if (url === '/api/rooms/room_team/upgrades') return response({ items: upgrades });
    } });
    start(h.fetch); await ready();
    const groupRow = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('东云'));
    await vi.waitFor(() => expect(groupRow()).toBeTruthy());
    groupRow()!.click();
    const fold = () => doc().querySelector<HTMLDetailsElement>('#channel-upgrades > details.upgrade-fold');
    await vi.waitFor(() => expect(fold()).not.toBeNull());
    expect(fold()!.open).toBe(false);
    expect(fold()!.querySelector('summary')!.textContent).toBe('团队升级 · 63 件，2 件等你决定');
    // The cards are all still there, one click away, with their actions.
    expect(fold()!.querySelectorAll('[data-upgrade]')).toHaveLength(63);
    fold()!.querySelector('summary')!.click();
    expect(fold()!.open).toBe(true);
    expect(fold()!.querySelector('[data-upgrade="evo_a"] [data-upgrade-action="approve"]')).not.toBeNull();
  });

  it('shows Bot upgrades as cards in the group, acts on them by state, and gives a member only a summary', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'auto' };
    const research = { id: 'conv_research', title: '阿研', revision: 1, agentId: bot.id, hasEarlierMessages: false, messages: [] as any[],
      tasks: [{ id: 'task_q', title: '确认发版时间', threadId: 'thread_q', status: 'needs_input', runId: 'run_q', latestRunId: 'run_q', pendingQuestion: { text: '哪天发？' } }] };
    const cite = { id: 'evt_q', sequence: 1, operation: 'publish', owner: 'owner', classification: 'internal', contextManifestId: 'ctx_team', audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date,
      type: 'system', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议由阿研做：确认发版时间', evidenceRefs: ['conv_research', 'task_q', bot.id], idempotencyKey: 'bot-propose-receipt:evt_ask:aeeis' };
    const upgrades: any[] = [
      { kind: 'full', id: 'evo_one', target: 'prompt', baseVersion: 'prompt/1', version: 'prompt/2', status: 'evaluating', updatedAt: date, change: '先写结论', reason: '三次被要求先写结论', risk: 'low',
        evaluations: [{ kind: 'replay', passed: true, score: 0.9 }], evaluated: true, shadow: { passed: 0, failed: 0, needed: 1 }, canary: { passed: 0, failed: 0, needed: 1 }, sources: 2, fromThisChannel: true, affectedChannels: 3, active: false, canActivate: true },
      { kind: 'full', id: 'evo_two', target: 'skill', baseVersion: 's/1', version: 's/2', status: 'promoted', updatedAt: date, change: '换检索', reason: '更快', risk: 'medium',
        evaluations: [], evaluated: true, shadow: { passed: 3, failed: 0, needed: 3 }, canary: { passed: 3, failed: 0, needed: 3 }, sources: 1, fromThisChannel: false, affectedChannels: 3, active: true, canActivate: true },
      { kind: 'summary', id: 'evo_three', target: 'model-policy', version: 'm/2', status: 'shadowing', updatedAt: date },
    ];
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [cite] });
      if (url === '/api/conversations/conv_research') return response(research);
      if (url === '/api/rooms/room_team/upgrades') return response({ items: upgrades });
      if (method === 'POST' && String(url).startsWith('/api/evolution/candidates/')) {
        const [, , , , id, action] = String(url).split('/');
        const item = upgrades.find(candidate => candidate.id === id)!;
        item.status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : action === 'rollback' ? 'rolled_back' : action === 'promote' ? 'promoted' : item.status;
        return response({ id, status: item.status });
      }
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: 'run_q', goal: '确认发版时间', status: 'needs_input', updatedAt: date },
        { id: 'run_other', goal: '别处的计划', status: 'needs_approval', updatedAt: date },
      ] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const groupRow = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    await vi.waitFor(() => expect(groupRow()).toBeTruthy());
    groupRow()!.click();
    const card = (id: string) => doc().querySelector<HTMLElement>(`#channel-upgrades [data-upgrade="${id}"]`);
    await vi.waitFor(() => expect(card('evo_one')).not.toBeNull());
    expect(el('channel-upgrades').hidden).toBe(false);
    expect(card('evo_one')!.textContent).toContain('升级：提示词从 prompt/1 到 prompt/2');
    expect(card('evo_one')!.textContent).toContain('改什么：先写结论');
    expect(card('evo_one')!.textContent).toContain('为什么：三次被要求先写结论');
    expect(card('evo_one')!.textContent).toContain('回放通过 0.9 · 2 条来源 · 由这个群里的一件事引出');
    expect(card('evo_one')!.textContent).toContain('上线并启用后，你的 3 个群聊里 Bot 新开的 Run 用这个版本；正在做的事不受影响');
    expect(card('evo_two')!.textContent).toContain('已用到新 Run');
    expect(card('evo_two')!.textContent).toContain('影子运行 3/3 通过');
    expect(card('evo_two')!.querySelector('[data-upgrade-action="reject"]')).toBeNull();
    expect(card('evo_two')!.querySelector('[data-upgrade-action="rollback"]')).not.toBeNull();
    expect(card('evo_three')!.dataset.upgradeKind).toBe('summary');
    expect(card('evo_three')!.textContent).toBe('团队升级模型选择升到 m/2 · 影子运行中');
    card('evo_one')!.querySelector<HTMLButtonElement>('[data-upgrade-action="approve"]')!.click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url === '/api/evolution/candidates/evo_one/approve')?.body).toEqual({ approvalRef: 'room:room_team' }));
    await vi.waitFor(() => expect(card('evo_one')!.querySelector('[data-upgrade-action="promote"]')).not.toBeNull());
    expect(card('evo_one')!.querySelector('[data-upgrade-action="start-shadow"]')).not.toBeNull();
    card('evo_one')!.querySelector<HTMLButtonElement>('[data-upgrade-action="reject"]')!.click();
    await vi.waitFor(() => expect(el('error').textContent).toContain('拒绝前写下原因'));
    expect(h.posts.some(post => post.url.endsWith('/reject'))).toBe(false);
    card('evo_one')!.querySelector<HTMLTextAreaElement>('textarea[data-upgrade-reason]')!.value = '先不改语气';
    card('evo_one')!.querySelector<HTMLButtonElement>('[data-upgrade-action="reject"]')!.click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url === '/api/evolution/candidates/evo_one/reject')?.body).toEqual({ reason: '先不改语气' }));
    await vi.waitFor(() => expect(card('evo_one')!.dataset.status).toBe('rejected'));
    expect(card('evo_one')!.textContent).toContain('新开的 Run 不用这个版本');
    expect(card('evo_one')!.querySelector('[data-upgrade-action]')).toBeNull();
    card('evo_two')!.querySelector<HTMLTextAreaElement>('textarea[data-upgrade-reason]')!.value = '回答变长了';
    card('evo_two')!.querySelector<HTMLButtonElement>('[data-upgrade-action="rollback"]')!.click();
    await answerAsk(false);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.posts.some(post => post.url.endsWith('/rollback'))).toBe(false);
    card('evo_two')!.querySelector<HTMLButtonElement>('[data-upgrade-action="rollback"]')!.click();
    await answerAsk();
    await vi.waitFor(() => expect(h.posts.find(post => post.url === '/api/evolution/candidates/evo_two/rollback')?.body).toEqual({ reason: '回答变长了' }));
  });
  it('counts what only the browser sees, opens cited evidence in place, and shows the channel\'s indicators in the digest', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'auto' };
    const research = { id: 'conv_research', title: '阿研', revision: 1, agentId: bot.id, hasEarlierMessages: false, messages: [] as any[],
      tasks: [{ id: 'task_q', title: '确认发版时间', threadId: 'thread_q', status: 'succeeded', runId: 'run_q', latestRunId: 'run_q', execution: { steps: [], evidence: ['清单'] } }] };
    const cite = { id: 'evt_q', sequence: 1, operation: 'publish', owner: 'owner', classification: 'internal', contextManifestId: 'ctx_team', audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date,
      type: 'system', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议由阿研做：确认发版时间', evidenceRefs: ['conv_research', 'task_q', bot.id], idempotencyKey: 'bot-propose-receipt:evt_ask:aeeis' };
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [cite] });
      if (url === '/api/conversations/conv_research') return response(research);
      if (url === '/api/runs/run_q') return response({ id: 'run_q', revision: 1, goal: '确认发版时间', status: 'succeeded', canEdit: true, privacy: 'internal', plans: [], steps: [], events: [], calls: [],
        context: { sources: [{ id: 'source_1', title: '发版清单', content: '周三晚上发。', source: 'local', hash: 'h' }] },
        artifacts: [{ id: 'artifact_q', title: '发版时间', content: 'Partial answer — limited evidence: 只看了清单.\n\n定在周三。[toolkit-receipt:6b29fa498ff9f7b25e89ed42]', evidenceRefs: ['source_1', 'outside_ref'] }] });
      if (url === '/api/rooms/room_team/metrics?days=7') return response({ tasks: { created: 3, done: 1 }, indicators: [
        { key: 'first_reply', unit: 'ms', value: 12_000, samples: 4, ok: true },
        { key: 'blocked_time', unit: 'ms', value: 5 * 3_600_000, samples: 1, ok: false },
        { key: 'handoff_depth', unit: 'count', value: 1, samples: 3, ok: true, detail: { max: 2 } },
        { key: 'parallel_use', unit: 'ratio', value: 0.25, samples: 2 },
        { key: 'cycle_time', unit: 'ms', samples: 0 },
      ] });
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: 'run_q', goal: '确认发版时间', status: 'needs_input', updatedAt: date },
        { id: 'run_other', goal: '别处的计划', status: 'needs_approval', updatedAt: date },
      ] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const groupRow = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    await vi.waitFor(() => expect(groupRow()).toBeTruthy());
    groupRow()!.click();
    await vi.waitFor(() => expect(h.uiEvents).toContainEqual({ name: 'ui.channel.open', roomId: 'room_team' }));
    await vi.waitFor(() => expect(doc().querySelector('#group-transcript [data-read-artifact="run_q"]')).not.toBeNull());
    doc().querySelector<HTMLButtonElement>('#group-transcript [data-read-artifact="run_q"]')!.click();
    await vi.waitFor(() => expect(el('channel-artifact-body').textContent).toContain('定在周三。'));
    expect(el('channel-artifact-body').textContent).not.toMatch(/Partial answer|toolkit-receipt/);
    expect(h.uiEvents).toContainEqual({ name: 'ui.artifact.view', roomId: 'room_team' });
    const toggle = el('channel-artifact-body').querySelector<HTMLButtonElement>('[data-evidence-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    await vi.waitFor(() => expect(el('channel-artifact-body').textContent).toContain('周三晚上发。'));
    expect(el('channel-artifact-body').textContent).toContain('发版清单');
    expect(el('channel-artifact-body').textContent).toContain('这条证据不是本次 Run 读取的资料');
    expect(toggle.textContent).toBe('收起证据');
    expect(h.uiEvents.filter(event => event.name === 'ui.evidence.open')).toHaveLength(1);
    toggle.click(); toggle.click();
    expect(h.uiEvents.filter(event => event.name === 'ui.evidence.open')).toHaveLength(1);
    el('channel-digest-open').click();
    await vi.waitFor(() => expect(el('channel-metrics').textContent).toContain('近 7 天：记下 3 件，验收 1 件。'));
    expect(h.uiEvents).toContainEqual({ name: 'ui.digest.view', roomId: 'room_team' });
    const value = (key: string) => doc().querySelector<HTMLElement>(`#channel-metrics [data-indicator="${key}"]`)!;
    expect(value('first_reply').textContent).toContain('12 秒 · 达标');
    expect(value('first_reply').textContent).toContain('目标 < 30 秒 · 4 个样本');
    expect(value('blocked_time').textContent).toContain('5.0 小时 · 未达标');
    expect(value('blocked_time').dataset.state).toBe('attention');
    expect(value('handoff_depth').textContent).toContain('1，最多 2 · 达标');
    expect(value('parallel_use').textContent).toContain('25%');
    expect(value('parallel_use').textContent).not.toContain('达标');
    expect(value('cycle_time').textContent).toContain('还没有数据');
    expect(el('channel-metrics').textContent).toContain('不读消息正文');
    el('channel-studio-open').click();
    await vi.waitFor(() => expect(h.uiEvents).toContainEqual({ name: 'ui.studio.open', roomId: 'room_team' }));
    expect(h.posts).toHaveLength(0);
  });
  it('says in the group that a person has taken over a Run, without offering to resume it', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'auto' };
    const research = { id: 'conv_research', title: '阿研', revision: 1, agentId: bot.id, hasEarlierMessages: false, messages: [] as any[],
      tasks: [{ id: 'task_q', title: '确认发版时间', threadId: 'thread_q', status: 'paused', runId: 'run_q', latestRunId: 'run_q', takenOver: { at: date } }] };
    const cite = { id: 'evt_q', sequence: 1, operation: 'publish', owner: 'owner', classification: 'internal', contextManifestId: 'ctx_team', audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date,
      type: 'system', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议由阿研做：确认发版时间', evidenceRefs: ['conv_research', 'task_q', bot.id], idempotencyKey: 'bot-propose-receipt:evt_ask:aeeis' };
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [cite] });
      if (url === '/api/conversations/conv_research') return response(research);
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: 'run_q', goal: '确认发版时间', status: 'needs_input', updatedAt: date },
        { id: 'run_other', goal: '别处的计划', status: 'needs_approval', updatedAt: date },
      ] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const groupRow = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    await vi.waitFor(() => expect(groupRow()).toBeTruthy());
    groupRow()!.click();
    await vi.waitFor(() => expect(doc().querySelector('#group-transcript [data-card="takeover"]')?.textContent).toContain('人已接管'));
    expect(doc().querySelector('#group-transcript [data-card="takeover"]')?.textContent).toContain('在工作台交还。这里只读');
    expect(doc().querySelector('#group-transcript [data-card="takeover"]')?.textContent).not.toContain('在这个人的对话里处理');
    expect([...doc().querySelectorAll('#group-transcript button')].some(button => button.textContent === '继续')).toBe(false);
  });
  it('answers a Run from the inbox on the open group\'s own card, and leaves the group for a Run that is not in it', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'auto' };
    const research = { id: 'conv_research', title: '阿研', revision: 1, agentId: bot.id, hasEarlierMessages: false, messages: [] as any[],
      tasks: [{ id: 'task_q', title: '确认发版时间', threadId: 'thread_q', status: 'needs_input', runId: 'run_q', latestRunId: 'run_q', pendingQuestion: { text: '哪天发？' } }] };
    const cite = { id: 'evt_q', sequence: 1, operation: 'publish', owner: 'owner', classification: 'internal', contextManifestId: 'ctx_team', audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date,
      type: 'system', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议由阿研做：确认发版时间', evidenceRefs: ['conv_research', 'task_q', bot.id], idempotencyKey: 'bot-propose-receipt:evt_ask:aeeis' };
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [cite] });
      if (url === '/api/conversations/conv_research') return response(research);
      if (String(url).startsWith('/api/runs/page')) return response({ items: [
        { id: 'run_q', goal: '确认发版时间', status: 'needs_input', updatedAt: date },
        { id: 'run_other', goal: '别处的计划', status: 'needs_approval', updatedAt: date },
      ] });
      return undefined;
    } });
    start(h.fetch); await ready();
    const groupRow = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    await vi.waitFor(() => expect(groupRow()).toBeTruthy());
    groupRow()!.click();
    await vi.waitFor(() => expect(doc().querySelector('#group-transcript [data-card="question"][data-run="run_q"]')).not.toBeNull());
    el('channel-inbox').click();
    const quick = (goal: string) => [...doc().querySelectorAll<HTMLElement>('#attention-items .attention-item')].find(item => item.textContent?.includes(goal))?.querySelector<HTMLButtonElement>('.attention-quick-action');
    await vi.waitFor(() => expect(quick('确认发版时间')?.textContent).toBe('补充'));
    quick('确认发版时间')!.click();
    await vi.waitFor(() => expect(doc().activeElement?.getAttribute('aria-label')).toBe('回答「确认发版时间」'));
    expect(doc().body.classList.contains('group-open')).toBe(true);
    expect(el('attention-inbox').hidden).toBe(true);
    el('channel-inbox').click();
    await vi.waitFor(() => expect(quick('别处的计划')).toBeTruthy());
    quick('别处的计划')!.click();
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(false));
    expect(h.posts.filter(post => post.url.endsWith('/answer') || post.url.endsWith('/approve'))).toHaveLength(0);
  });
  it('opens a roster bot on that person\'s life thread and keeps the Run explicit', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: `room_direct_${rooms.length}`, title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') return response({ id: 'member_direct', roomId: rooms[0]?.id, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date });
      if (String(url).endsWith('/members')) return response([]);
      if (String(url).includes('/session-events')) return response({ items: [] });
      if (String(url).endsWith('/goals')) return response([]);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('发布'));
    const bots = el('chats');
    expect(el('chat-filters').textContent).toContain('工作');
    expect(bots.textContent).toContain('研究');
    expect(bots.textContent).toContain('纪要');
    expect(bots.textContent).toContain('空闲');
    expect(bots.textContent).toContain('1 件事');
    expect(bots.textContent).not.toContain('开始对话');
    const draft = el<HTMLTextAreaElement>('conversation-text');
    draft.value = '先别发出去';
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.release"]')!.click();
    await vi.waitFor(() => {
      expect(el('entry-title').textContent).toBe('发布');
      expect(el('conversation-tasks').textContent ?? '').not.toContain('发布方案');
    });
    expect(el('bot-note-title').textContent).toBe('发布');
    expect(el('bot-profile-role').textContent).toContain('对照发布清单');
    expect(el('bot-profile-boundary').textContent).toContain('不授予权限');
    expect(el('bot-note-copy').textContent).toContain('直接发送任务就能开工');
    expect(el('bot-note-copy').textContent).not.toContain('不支持本地执行');
    expect(el('conversation-empty').textContent ?? '').not.toContain('仅支持讨论');
    expect(el<HTMLButtonElement>('conversation-send').disabled).toBe(false);
    expect(el('conversation-execution-note').textContent).not.toContain('不支持本地执行');
    expect(el('conversation-focus').textContent).not.toContain('发布方案');
    expect(h.posts.some(post => post.url.endsWith('/messages') || post.url.startsWith('/api/runs') || post.url === '/api/rooms')).toBe(false);
    expect(h.posts.find(post => post.url === '/api/conversations')?.body).toEqual({ title: '发布', agentId: 'demo.release' });
    expect(JSON.stringify(h.posts)).not.toContain('先别发出去');
    expect(draft.value).toBe('');
    expect(el('entry-presence').textContent).toBe('空闲');
    expect(el('bot-status').textContent).toContain('空闲');
    expect(el('bot-status').textContent).toContain('看一眼不会执行');
    expect(el('group-panel').hidden).toBe(true);
    const postsBeforeComputer = h.posts.length;
    el('entry-computer').click();
    expect(doc().body.classList.contains('computer-open')).toBe(true);
    expect(el('entry-computer').textContent).toBe('关上工作台');
    expect(el('entry-computer').getAttribute('aria-pressed')).toBe('true');
    expect(h.posts).toHaveLength(postsBeforeComputer);
    el('entry-computer').click();
    expect(doc().body.classList.contains('computer-open')).toBe(false);
    expect(el('chats').textContent).not.toContain('私聊');
    expect([...doc().querySelectorAll('#chats .group-row')].map(row => row.textContent).join('')).not.toContain('发布');
    (el<HTMLInputElement>('bot-group-name')).value = '值班';
    el<HTMLFormElement>('bot-group-draft').requestSubmit();
    const duty = [...doc().querySelectorAll<HTMLButtonElement>('#bot-placement button')].find(button => button.textContent === '值班');
    duty?.click();
    const heading = [...doc().querySelectorAll<HTMLButtonElement>('#chat-filters .bot-group-label')].find(item => item.textContent?.startsWith('值班'));
    expect(heading?.textContent).toBe('值班 · 1');
    heading!.click();
    expect([...doc().querySelectorAll('#chats .chat-row')].map(row => row.querySelector('strong')?.textContent)).toEqual(['发布']);
    doc().querySelector<HTMLButtonElement>('#chat-filters [data-filter=""]')!.click();
    el('gb-bot').click();
    await vi.waitFor(() => expect(el('conversation-focus').textContent).toContain('发布方案'));
    expect(el('bot-note').hidden).toBe(true);
    expect(el<HTMLButtonElement>('conversation-send').textContent).toBe('发送');
    expect(draft.value).toBe('');
    expect(doc().querySelector('[data-task-id="task_a"]')?.textContent).toContain('发布方案');
    expect(h.posts.find(post => post.body?.claimId)?.body).toEqual({ title: 'AEEIS', agentId: 'aeeis', claimId: h.view.id });
    expect(h.posts.some(post => post.url === '/api/rooms')).toBe(false);
  });

  it('replaces the demo roster when an agent is admitted', async () => {
    const h = harness(undefined, { handler: (url) => {
      if (String(url).startsWith('/api/agents')) return response([{
        agentId: 'agent.release', status: 'admitted', discoveredAt: date,
        card: { name: '发布核对', owner: 'demo', capabilities: [], cardVersion: '1' },
        reputation: { samples: 0, dimensions: {} },
      }]);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('发布核对'));
    const text = el('chats').textContent ?? '';
    expect(text).not.toContain('纪要');
    expect(text).toContain('AEEIS');
    // An admitted external agent still only discusses.
    doc().querySelector<HTMLButtonElement>('[data-bot-id="agent.release"]')!.click();
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe('发布核对'));
    expect(el('bot-note-copy').textContent).toContain('不支持本地执行');
    expect(el('bot-profile-boundary').textContent).toContain('外部准入成员仅支持讨论');
  });

  it('starts with AEEIS and saves a Bot designed from scratch', async () => {
    const h = harness();
    start(h.fetch, { local: { 'aeeis.demo-roster': '' } });
    await ready();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('AEEIS'));
    expect(el('chats').textContent).toContain('纪要');
    expect(el('bot-create').hidden).toBe(true);
    el('gb-new-bot').click();
    expect(el('bot-create').hidden).toBe(false);
    el<HTMLInputElement>('bot-create-name').value = '阿核';
    el<HTMLTextAreaElement>('bot-create-background').value = '核对清单上的每一项，自己不发对外消息。';
    doc().querySelector<HTMLButtonElement>('#bot-create-colors button[data-color="#176b45"]')!.click();
    el<HTMLFormElement>('bot-create-form').requestSubmit();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('阿核'));
    expect(el('bot-create').hidden).toBe(true);
    expect(dom.window.localStorage.getItem('aeeis.custom-bots')).toBeNull();
    expect(h.posts.find(post => post.url === '/api/bots')?.body).toMatchObject({ name: '阿核', color: '#176b45', background: '核对清单上的每一项，自己不发对外消息。', mark: 'letter' });
    await vi.waitFor(() => expect(el('bot-profile-role').textContent).toContain('核对清单上的每一项'));
    expect(el('bot-profile-actions').hidden).toBe(false);
    el('bot-profile-edit').click();
    expect(el('bot-create').hidden).toBe(false);
    el<HTMLInputElement>('bot-create-name').value = '阿核二';
    el<HTMLFormElement>('bot-create-form').requestSubmit();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('阿核二'));
    const patch = h.fetch.mock.calls.find(call => String(call[0]).startsWith('/api/bots/bot_') && call[1]?.method === 'PATCH');
    expect(patch).toBeTruthy();
    expect(JSON.parse(patch?.[1].body).name).toBe('阿核二');
    expect(h.posts.some(post => post.url === '/api/bots/background')).toBe(false);
    expect(el('chats').textContent).not.toContain('纪要');
    el('gb-new-group').click();
    expect(el('group-candidates').textContent ?? '').toContain('阿核二');
    el('group-reuse').click();
    expect(el('group-count-live').textContent).toContain('2 / 10');
    expect(el('group-candidates').textContent ?? '').toContain('阿核二');
    el('bot-profile-remove').click();
    await answerAsk();
    await vi.waitFor(() => expect(el('chats').textContent).not.toContain('阿核'));
    const deletion = h.fetch.mock.calls.find(call => String(call[0]).startsWith('/api/bots/') && call[1]?.method === 'DELETE');
    expect(deletion?.[1].headers['content-type']).toBeUndefined();
  });

  it('writes a browser Bot onto this account when asked, and stops after the server refuses', async () => {
    const h = harness();
    start(h.fetch, { local: { 'aeeis.demo-roster': '0', 'aeeis.run': runId, 'aeeis.custom-bots': JSON.stringify([{ id: 'bot_migrated1', name: '阿迁', mark: 'letter', color: '#171717', background: '从这台浏览器迁到账号。' }]) } });
    await ready();
    expect(h.posts.some(post => post.url === '/api/bots')).toBe(false);
    expect(el('chats').textContent).not.toContain('阿迁');
    expect(el('bot-local-note').textContent).toContain('阿迁');
    el('bot-local-claim').click();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('阿迁'));
    expect(h.posts.filter(post => post.url === '/api/bots')).toHaveLength(1);
    expect(h.posts.find(post => post.url === '/api/bots')?.body).toMatchObject({ id: 'bot_migrated1', name: '阿迁' });
    expect(dom.window.localStorage.getItem('aeeis.custom-bots')).toBeNull();
    const calls = h.fetch.mock.calls.length;
    intervals.find(item => item.ms === 2000)!.callback();
    await vi.waitFor(() => expect(h.fetch.mock.calls.length).toBeGreaterThan(calls));
    expect(h.posts.filter(post => post.url === '/api/bots')).toHaveLength(1);
    el('gb-new-group').click();
    expect(el('group-candidates').textContent ?? '').toContain('阿迁');
  });

  it('keeps a refused browser Bot off the roster and does not send it again', async () => {
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/bots' && request?.method === 'POST') return response({ error: '这个名字已经在名单上。' }, 409);
      return undefined;
    } });
    start(h.fetch, { local: { 'aeeis.demo-roster': '0', 'aeeis.run': runId, 'aeeis.custom-bots': JSON.stringify([{ id: 'bot_samename1', name: '纪要', mark: 'letter', color: '#171717', background: '和账号上的重名。' }]) } });
    await ready();
    el('bot-local-claim').click();
    await vi.waitFor(() => expect(el('bot-local-note').textContent).toContain('这个名字已经在名单上'));
    expect(h.posts.filter(post => post.url === '/api/bots')).toHaveLength(1);
    expect(el('chats').textContent).not.toContain('纪要');
    const calls = h.fetch.mock.calls.length;
    intervals.find(item => item.ms === 2000)!.callback();
    await vi.waitFor(() => expect(h.fetch.mock.calls.length).toBeGreaterThan(calls));
    expect(h.posts.filter(post => post.url === '/api/bots')).toHaveLength(1);
  });

  it('leaves a previous account Bot off this account', async () => {
    const h = harness();
    start(h.fetch, { local: { 'aeeis.demo-roster': '0', 'aeeis.run': runId, 'aeeis.custom-bots-account': 'someone-else', 'aeeis.custom-bots': JSON.stringify([{ id: 'bot_leftover1', name: '阿留', mark: 'letter', color: '#171717', background: '上一个账号留下的。' }]) } });
    await ready();
    expect(h.posts.some(post => post.url === '/api/bots')).toBe(false);
    expect(el('chats').textContent).not.toContain('阿留');
    expect(el('bot-local-note').textContent).toContain('上一个账号');
    expect(el('bot-local-claim').hidden).toBe(true);
    const calls = h.fetch.mock.calls.length;
    intervals.find(item => item.ms === 2000)!.callback();
    await vi.waitFor(() => expect(h.fetch.mock.calls.length).toBeGreaterThan(calls));
    expect(h.posts.filter(post => post.url === '/api/bots')).toHaveLength(0);
  });

  it('asks AEEIS to draft a background from a role and saves that text', async () => {
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/bots/background' && request.method === 'POST') {
        const body = JSON.parse(request.body);
        return response({ background: `负责${body.role}。自己不代替人做决定。` });
      }
      return undefined;
    } });
    start(h.fetch, { local: { 'aeeis.demo-roster': '0' } });
    await ready();
    el('gb-new-bot').click();
    el<HTMLInputElement>('bot-create-name').value = '纪要';
    el<HTMLInputElement>('bot-create-role').value = '把讨论收成可以核对的纪要';
    el('bot-create-generate').click();
    await vi.waitFor(() => expect(el<HTMLTextAreaElement>('bot-create-background').value).toContain('把讨论收成可以核对的纪要'));
    expect(el('bot-create-status').textContent).toContain('看过之后再保存');
    expect(el('chats').textContent).not.toContain('纪要');
    el<HTMLFormElement>('bot-create-form').requestSubmit();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('纪要'));
    expect(dom.window.localStorage.getItem('aeeis.custom-bots')).toBeNull();
    expect(h.posts.find(post => post.url === '/api/bots')?.body).toMatchObject({ name: '纪要', role: '把讨论收成可以核对的纪要', background: '负责把讨论收成可以核对的纪要。自己不代替人做决定。' });
    expect(h.posts.filter(post => post.url === '/api/bots/background')).toHaveLength(1);
  });

  it('keeps a role on the form until the owner generates and saves the background', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const h = harness(undefined, { handler(url, request) {
      if (url === '/api/bots/background' && request.method === 'POST') return pending.then(() => response({ background: '生成后的背景。' }));
      return undefined;
    } });
    start(h.fetch, { local: { 'aeeis.demo-roster': '0' } });
    await ready();
    el('gb-new-bot').click();
    el<HTMLInputElement>('bot-create-name').value = '阿核';
    el<HTMLInputElement>('bot-create-role').value = '核对发布清单';
    el<HTMLFormElement>('bot-create-form').requestSubmit();
    expect(el('bot-create-status').textContent).toContain('先写下背景');
    expect(h.posts.some(post => post.url === '/api/bots/background')).toBe(false);
    expect(el('chats').textContent).not.toContain('阿核');
    el<HTMLInputElement>('bot-create-name').value = '所有人';
    el<HTMLTextAreaElement>('bot-create-background').value = '点名会重叠。';
    el<HTMLFormElement>('bot-create-form').requestSubmit();
    expect(el('bot-create-status').textContent).toContain('请换一个名字');
    expect(dom.window.localStorage.getItem('aeeis.custom-bots')).toBeNull();
    el<HTMLInputElement>('bot-create-name').value = '阿核';
    el<HTMLTextAreaElement>('bot-create-background').value = '';
    el('bot-create-generate').click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>('bot-create-generate').disabled).toBe(true));
    expect(el<HTMLButtonElement>('bot-create-save').disabled).toBe(true);
    expect(el<HTMLButtonElement>('bot-create-cancel').disabled).toBe(false);
    el('bot-create-generate').click();
    el('bot-create-cancel').click();
    expect(el('bot-create').hidden).toBe(true);
    release?.();
    await vi.waitFor(() => expect(h.posts.filter(post => post.url === '/api/bots/background')).toHaveLength(1));
    expect(dom.window.localStorage.getItem('aeeis.custom-bots')).toBeNull();
    el('gb-new-bot').click();
    expect(el<HTMLTextAreaElement>('bot-create-background').value).toBe('');
    expect(el('chats').textContent).not.toContain('阿核');
  });

  it('starts a new group at ten people and keeps a chosen limit', async () => {
    const h = harness();
    start(h.fetch, { local: { 'aeeis.group-cap': '3' } });
    await ready();
    el('gb-new-group').click();
    expect(el<HTMLInputElement>('group-cap').value).toBe('3');
    expect(el('group-count-live').textContent).toContain('1 / 3');
    el<HTMLInputElement>('group-person').value = '甲';
    el('group-add-person').click();
    el<HTMLInputElement>('group-person').value = '乙';
    el('group-add-person').click();
    expect(el('group-count-live').textContent).toContain('3 / 3');
    el<HTMLInputElement>('group-person').value = '丙';
    el('group-add-person').click();
    expect(el('error').textContent).toContain('最多 3 人');
    expect(el('group-people').textContent).not.toContain('丙');
    fill('group-cap', '10');
    expect(el('group-count-live').textContent).toContain('3 / 10');
    expect(dom.window.localStorage.getItem('aeeis.group-cap')).toBe('10');
    fill('group-cap', '99');
    expect(el<HTMLInputElement>('group-cap').value).toBe('10');
    expect(el('error').textContent).toContain('2 到 30');
    expect(h.posts.some(post => post.url === '/api/rooms')).toBe(false);
  });

  it('refuses a group that is only AEEIS and sends a room message without moving focus', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [
      { id: 'room_backend', title: '后台房间', description: '长期协作', status: 'active', createdAt: date, updatedAt: date },
    ];
    const events: Array<{ id: string; operation: string; actorType: string; actorId: string; content: string; createdAt: string }> = [];
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const roomIdOf = (requestUrl: string) => decodeURIComponent(String(requestUrl).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (String(url).startsWith('/api/rooms') || String(url).includes('/goals') || String(url).includes('context-manifests') || String(url).includes('session-events')) calls.push({ url: String(url), method, body });
      if (method === 'PATCH' && String(url).startsWith('/api/rooms/')) {
        const room = rooms.find(item => String(url).includes(item.id));
        if (room) Object.assign(room, body, { id: room.id });
        return response(room ?? {});
      }
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: body.description === '私聊' ? 'room_direct' : 'room_group', title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const roomId = roomIdOf(String(url));
        const member = { id: 'member_1', roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomIdOf(String(url))) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: 'goal_group', title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_group' });
      if (String(url).includes('/session-events') && method === 'POST') {
        events.push({ id: 'evt_1', operation: 'publish', actorType: 'principal', actorId: 'owner', content: body.content, createdAt: date });
        return response(events[0]);
      }
      if (String(url).includes('/session-events')) return response({ items: events });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    expect(el('chats').textContent ?? '').not.toContain('后台房间');
    el('gb-new-group').click();
    expect(el('group-draft').hidden).toBe(false);
    expect(el('group-count-live').textContent).toContain('1 / 10');
    el<HTMLInputElement>('group-title').value = '发布协作';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(el('error').textContent).toContain('至少'));
    expect(calls.some(call => call.url === '/api/rooms' && call.method === 'POST')).toBe(false);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    el<HTMLInputElement>('group-person').value = 'member.editor';
    el('group-add-person').click();
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(el('group-panel').hidden).toBe(false));
    expect(calls.find(call => call.url === '/api/rooms' && call.method === 'POST')?.body).toMatchObject({ title: '发布协作', description: '群聊' });
    expect(calls.find(call => call.url.endsWith('/members') && call.method === 'POST')?.body).toEqual({ principalId: 'member.editor', role: 'editor' });
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.filter(post => post.url.endsWith('/messages') || post.url.endsWith('/focus'))).toHaveLength(0);
    const typed = el<HTMLTextAreaElement>('conversation-text');
    typed.value = '还留在入口';
    el<HTMLTextAreaElement>('group-text').value = '请 @发布 看一下';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('请 @发布 看一下'));
    const manifest = calls.find(call => call.url.includes('/context-manifests'));
    expect(manifest?.body).toEqual({ purpose: '群聊消息', audienceMode: 'room' });
    const message = calls.find(call => call.url.endsWith('/session-events') && call.method === 'POST');
    expect(message?.body).toMatchObject({ goalId: 'goal_group', type: 'message', content: '请 @发布 看一下', contextManifestId: 'ctx_group' });
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已送到AEEIS 👍。'));
    expect(messagePosts(h)).toHaveLength(1);
    expect(messagePosts(h)[0]?.url).toBe(`/api/conversations/${h.view.id}/messages`);
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'discuss', focus: 'keep', unassigned: true });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('newTask');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    expect(h.posts.filter(post => post.url.endsWith('/focus'))).toHaveLength(0);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(typed.value).toBe('还留在入口');
    expect(doc().querySelector('[data-task-id="task_a"]')?.textContent).toContain('发布方案');
    await vi.waitFor(() => expect(el('group-members').textContent).toContain('member.editor'));
    clickText('member.editor', el('group-members'));
    await vi.waitFor(() => expect(el('entry-presence').textContent).toBe('私聊'));
    expect(el('entry-title').textContent).toBe('member.editor');
    expect(el('chat-note').textContent).toContain('会话记录');
    expect(el<HTMLButtonElement>('conversation-send').disabled).toBe(true);
    expect(calls.find(call => call.url === '/api/rooms' && call.method === 'POST' && call.body?.description === '私聊')?.body).toMatchObject({ title: 'member.editor', description: '私聊' });
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(1);
    expect(h.posts.filter(post => post.url.endsWith('/focus'))).toHaveLength(0);
    const groupRow = [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    groupRow?.click();
    await vi.waitFor(() => expect(el('entry-presence').textContent).toBe('群聊'));
    el('chat-archive').click();
    expect(await answerAsk(false)).toContain('归档群聊「发布协作」');
    expect(el('group-panel').hidden).toBe(false);
    expect(calls.some(call => call.method === 'PATCH')).toBe(false);
    el('chat-archive').click();
    await answerAsk();
    await vi.waitFor(() => expect(el('group-panel').hidden).toBe(true));
    expect(el('chats').textContent ?? '').not.toContain('发布协作');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(typed.value).toBe('还留在入口');
    expect(h.posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(1);
    expect(h.posts.filter(post => post.url.endsWith('/focus'))).toHaveLength(0);
  });

  it('records every group sentence on the entry and keeps a private mention separate', async () => {
    const view = fixture();
    view.tasks = view.tasks.map(task => task.id === 'task_a' ? { ...task, status: 'running', runId, latestRunId: runId } : task);
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const h = harness(view, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomMatch = String(url).match(/\/rooms\/([^/?]+)/);
      const roomId = roomMatch ? decodeURIComponent(roomMatch[1] ?? '') : '';
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: `room_${rooms.length}`, title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: 'member_1', roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: `goal_${roomId}`, title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: `ctx_${roomId}` });
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${list.length}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const typed = el<HTMLTextAreaElement>('conversation-text');
    typed.value = '还留在入口';
    el('gb-new-group').click();
    el<HTMLInputElement>('group-title').value = '发布协作';
    el<HTMLInputElement>('group-person').value = 'member.editor';
    el('group-add-person').click();
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(el('group-panel').hidden).toBe(false));
    expect(el<HTMLTextAreaElement>('group-text').placeholder).toContain('@AEEIS');
    el<HTMLTextAreaElement>('group-text').value = '请 @所有人 看一下';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('请 @所有人 看一下'));
    el<HTMLTextAreaElement>('group-text').value = '请 @AEEIS发布 看一下';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('请 @AEEIS发布 看一下'));
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(2));
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'discuss', focus: 'keep', unassigned: true });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('newTask');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    expect(messagePosts(h)[1]?.body).toMatchObject({ intent: 'discuss', focus: 'keep', unassigned: true, expectedRevision: 2 });
    expect(messagePosts(h)[1]?.body).not.toHaveProperty('newTask');
    expect(messagePosts(h)[1]?.body).not.toHaveProperty('runOptions');
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已送到AEEIS 👍。'));
    el<HTMLTextAreaElement>('group-text').value = '@AEEIS 整理发布风险';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已记为入口讨论「整理发布风险」'));
    const mention = messagePosts(h);
    expect(mention).toHaveLength(3);
    expect(mention[2]?.body).toEqual({
      text: '来自群聊「发布协作」：@AEEIS 整理发布风险',
      expectedRevision: 3,
      newTask: { title: '整理发布风险' },
      focus: 'keep',
      intent: 'discuss',
    });
    expect(mention[2]?.body).not.toHaveProperty('runOptions');
    const roomEvents = [...events.values()].flat().filter(event => event.content.includes('整理发布风险') || event.content.includes('入口讨论'));
    expect(roomEvents.map(event => event.type)).toEqual(['message', 'system']);
    const receipt = [...doc().querySelectorAll<HTMLElement>('#group-transcript [data-type="system"]')].find(item => item.textContent?.includes('整理发布风险'));
    expect(receipt?.textContent).toContain('记录');
    expect(receipt?.textContent).toContain('未执行，讨论焦点不变');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    const created = doc().querySelector<HTMLElement>('[data-task-id="task_new_2"]');
    expect(created?.textContent).toContain('整理发布风险');
    expect(created?.textContent).toContain('仅讨论，未执行');
    expect(created?.dataset.focused).toBe('false');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_a"]')?.textContent).toContain('执行中');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_a"]')?.dataset.focused).toBe('true');
    expect(typed.value).toBe('还留在入口');
    expect(el<HTMLTextAreaElement>('group-text').value).toBe('');
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$|\/cancel$/.test(post.url))).toBe(false);
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.release"]')!.click();
    await vi.waitFor(() => {
      expect(el('entry-title').textContent).toBe('发布');
      expect(el('conversation-tasks').textContent ?? '').not.toContain('整理发布风险');
    });
    expect(el('entry-presence').textContent).toBe('空闲');
    expect(h.posts.find(post => post.body?.agentId === 'demo.release')?.body).toEqual({ title: '发布', agentId: 'demo.release' });
    expect(h.posts.some(post => post.url === '/api/rooms' && post.body?.description === '私聊')).toBe(false);
    el<HTMLTextAreaElement>('conversation-text').value = '发布口径先记在这里';
    el('conversation-composer').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el('conversation-messages').textContent).toContain('发布口径先记在这里'));
    expect(messagePosts(h)).toHaveLength(4);
    expect(messagePosts(h)[3]?.url).toBe('/api/conversations/conv_life_1/messages');
    // A built-in starter Bot takes the message as work, the same as AEEIS and account Bots.
    expect(messagePosts(h)[3]?.body).toMatchObject({ text: '发布口径先记在这里', expectedRevision: 0, intent: 'execute' });
    expect(messagePosts(h)[3]?.body).not.toHaveProperty('speaker');
    expect(el('conversation-tasks').textContent ?? '').not.toContain('整理发布风险');
    const groupRow = [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    groupRow?.click();
    await vi.waitFor(() => expect(el('group-members').textContent).toContain('member.editor'));
    clickText('member.editor', el('group-members'));
    await vi.waitFor(() => expect(el('entry-presence').textContent).toBe('私聊'));
    expect(el('entry-title').textContent).toBe('member.editor');
    expect(el('conversation-tasks').textContent ?? '').not.toContain('整理发布风险');
    el<HTMLTextAreaElement>('group-text').value = '@AEEIS 记下私聊';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已记为入口讨论「记下私聊」'));
    expect(messagePosts(h)).toHaveLength(5);
    expect(messagePosts(h)[4]?.url).toBe(`/api/conversations/${view.id}/messages`);
    expect(messagePosts(h)[4]?.body).toMatchObject({
      text: '来自私聊「member.editor」：@AEEIS 记下私聊',
      expectedRevision: 4,
      newTask: { title: '记下私聊' },
      focus: 'keep',
      intent: 'discuss',
    });
    expect(messagePosts(h)[4]?.body).not.toHaveProperty('runOptions');
    expect(el('conversation-tasks').textContent ?? '').not.toContain('记下私聊');
    expect(el('conversation-messages').textContent).toContain('发布口径先记在这里');
    el('gb-bot').click();
    await vi.waitFor(() => expect(el('conversation-focus').textContent).toContain('发布方案'));
    expect(doc().querySelector('[data-task-id="task_new_2"]')?.textContent).toContain('整理发布风险');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_new_2"]')?.dataset.focused).toBe('false');
    expect(doc().querySelector('[data-task-id="task_new_3"]')?.textContent).toContain('记下私聊');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_new_3"]')?.dataset.focused).toBe('false');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_a"]')?.dataset.focused).toBe('true');
    expect(el('conversation-messages').textContent).not.toContain('发布口径先记在这里');
    expect(typed.value).toBe('');
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$|\/cancel$/.test(post.url))).toBe(false);
  });
  it('hands a group sentence to a roster person and shows that task read-only in the channel', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; evidenceRefs?: string[]; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', focusTaskId: undefined as string | undefined, tasks: [] as any[], messages: [] as any[], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomId = decodeURIComponent(String(url).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: 'room_handoff', title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: `member_${(membersByRoom.get(roomId) ?? []).length}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: 'goal_handoff', title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_handoff' });
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${list.length}`, operation: 'publish', actorType: body.actor?.type === 'agent' ? 'agent' : 'principal', actorId: body.actor?.id ?? 'owner', type: body.type, content: body.content, ...(body.taskAction ? { taskAction: body.taskAction } : {}), ...(body.evidenceRefs ? { evidenceRefs: body.evidenceRefs } : {}), createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      if (url === '/api/conversations' && method === 'POST' && body?.agentId === 'demo.release') return response(release);
      if (url === `/api/runs/${runId}` && method === 'GET') return response({
        id: runId, revision: 1, goal: '核对发布说明', status: 'needs_approval', canEdit: true, privacy: 'internal',
        plans: [], steps: [], events: [], calls: [], context: { sources: [] },
        artifacts: [{ id: 'artifact_note', title: '工作区清单', content: '周三那一版可以发。', evidenceRefs: ['清单'] }],
      });
      if (String(url).startsWith('/api/rooms/room_handoff/tasks/conv_release/task_new_0/timeline')) return response({ items: [
        { at: date, who: '你', text: '已交给发布，记为讨论「请核对发布说明」', source: 'room', human: true },
        { at: date, who: '发布', text: '开了一件 Run', source: 'run', human: false },
        { at: date, who: '你', text: '批准了计划', source: 'run', human: true },
      ] });
      if (url === '/api/conversations/conv_release' && method !== 'POST') return response(release);
      if (method === 'POST' && String(url).endsWith('/answer')) {
        const task = release.tasks.find(item => item.pendingQuestion);
        if (body.answer !== '用周三那一版') return response({ error: 'bad answer' }, 400);
        if (task) delete task.pendingQuestion;
        return response({ id: runId, status: 'needs_approval' });
      }
      if (url === '/api/conversations/conv_release/messages' && method === 'POST') {
        const created = body.newTask ? { id: `task_new_${release.tasks.length}`, title: body.newTask.title, threadId: `thread_new_${release.tasks.length}`, status: 'discussion' } : undefined;
        if (created) release.tasks.push(created);
        const route = { status: 'routed', reason: 'new-task', taskIds: created ? [created.id] : [], candidateTaskIds: [], focusEffect: body.focus };
        const message = { id: `message_${release.messages.length}`, role: 'user', text: body.text, createdAt: date, route, ...(body.speaker ? { speaker: body.speaker } : {}) };
        release.messages.push(message);
        release.revision++;
        return response({ conversation: release, message, response: '已记录讨论，未触发执行。' });
      }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    el('gb-new-group').click();
    const releaseBox = [...doc().querySelectorAll('#group-candidates label')].find(label => label.textContent?.includes('发布'));
    releaseBox?.querySelector('input')?.click();
    el<HTMLInputElement>('group-title').value = '发布协作';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect([...el<HTMLSelectElement>('group-handoff').options].map(option => option.textContent)).toEqual(['只留在会话里', '交给AEEIS', '交给发布']));
    expect([...el<HTMLSelectElement>('group-handoff').options].map(option => option.textContent).join('')).not.toContain('研究');
    expect(el<HTMLSelectElement>('group-handoff').value).toBe('');
    const handoff = el<HTMLSelectElement>('group-handoff');
    handoff.value = 'demo.release';
    el<HTMLTextAreaElement>('group-text').value = '@AEEIS 不要记两次';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已交给发布，记为讨论「不要记两次」。这句话也留在入口。'));
    expect(messagePosts(h)).toHaveLength(2);
    expect(messagePosts(h)[0]?.url).toBe(`/api/conversations/${h.view.id}/messages`);
    expect(messagePosts(h)[0]?.body).toMatchObject({ intent: 'discuss', focus: 'keep', unassigned: true, expectedRevision: 1 });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('newTask');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    expect(messagePosts(h)[1]?.url).toBe('/api/conversations/conv_release/messages');
    expect(messagePosts(h)[1]?.body).toMatchObject({ intent: 'discuss', focus: 'keep', newTask: { title: '不要记两次' } });
    expect(messagePosts(h)[1]?.body).not.toHaveProperty('runOptions');
    expect(messagePosts(h)[0]?.body.text).toContain('不要记两次');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(el('conversation-tasks').textContent ?? '').not.toContain('不要记两次');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_a"]')?.dataset.focused).toBe('true');
    handoff.value = 'demo.release';
    el<HTMLTextAreaElement>('group-text').value = '请核对发布说明';
    el<HTMLFormElement>('group-composer').requestSubmit();
    const cards = () => [...doc().querySelectorAll<HTMLElement>('.group-run-card')];
    await vi.waitFor(() => expect(cards().find(item => item.dataset.card === 'task' && item.dataset.handoff === 'task_new_1')?.textContent).toContain('仅讨论，未执行'));
    const posted = messagePosts(h);
    expect(posted).toHaveLength(4);
    expect(h.posts.find(post => post.url === '/api/conversations' && post.body?.agentId === 'demo.release')?.body).toEqual({ title: '发布', agentId: 'demo.release' });
    expect(posted[2]?.url).toBe(`/api/conversations/${h.view.id}/messages`);
    expect(posted[2]?.body).toMatchObject({ text: '来自群聊「发布协作」：请核对发布说明', expectedRevision: 2, intent: 'discuss', focus: 'keep', unassigned: true });
    expect(posted[2]?.body).not.toHaveProperty('newTask');
    expect(posted[3]?.url).toBe('/api/conversations/conv_release/messages');
    expect(posted[3]?.body).toEqual({
      text: '来自群聊「发布协作」：请核对发布说明',
      expectedRevision: 1,
      newTask: { title: '请核对发布说明' },
      focus: 'keep',
      intent: 'discuss',
    });
    expect(posted[3]?.body).not.toHaveProperty('runOptions');
    expect(posted[3]?.body).not.toHaveProperty('speaker');
    const system = h.posts.filter(post => post.url.endsWith('/session-events') && post.body?.type === 'system');
    expect(system.at(-1)?.body).toMatchObject({
      content: '已交给发布，记为讨论「请核对发布说明」。这句话也留在入口。',
      evidenceRefs: ['conv_release', 'task_new_1', 'demo.release'],
    });
    const card = cards().find(item => item.dataset.handoff === 'task_new_1');
    expect(card?.dataset.handoff).toBe('task_new_1');
    expect(card?.textContent).toContain('交给发布');
    expect(card?.textContent).toContain('请核对发布说明');
    expect(card?.querySelector('[data-approve]')).toBeNull();
    expect(card?.querySelector('textarea')).toBeNull();
    expect(card?.querySelector('button')?.textContent).toBe('打开发布');
    expect(el<HTMLSelectElement>('group-handoff').value).toBe('');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    el<HTMLTextAreaElement>('group-text').value = '@发布 看一下清单';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已请发布回应，记为讨论「@发布 看一下清单」。这句话也留在入口。'));
    const named = messagePosts(h);
    expect(named).toHaveLength(6);
    expect(named[4]?.body).toMatchObject({ text: '来自群聊「发布协作」：@发布 看一下清单', expectedRevision: 3, intent: 'discuss', focus: 'keep', unassigned: true });
    expect(named[4]?.body).not.toHaveProperty('newTask');
    expect(named[4]?.body).not.toHaveProperty('runOptions');
    expect(named[5]?.url).toBe('/api/conversations/conv_release/messages');
    expect(named[5]?.body).toMatchObject({ text: '来自群聊「发布协作」：@发布 看一下清单', expectedRevision: 2, intent: 'discuss', focus: 'keep' });
    expect(named[4]?.body.text).toContain('@发布 看一下清单');
    expect(el('conversation-focus').textContent).toContain('发布方案');
    release.tasks[1] = {
      ...release.tasks[1],
      status: 'needs_approval',
      runId,
      latestRunId: runId,
      pendingApproval: { planVersion: 1, planHash: 'plan-hash', summary: '核对发布说明' },
      pendingQuestion: { text: '哪一版说明？' },
      execution: { steps: [{ title: '核对清单', state: 'waiting' }, { title: '写下结论', state: 'current' }], evidence: ['工作区清单'] },
    };
    const groupRow = [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    groupRow?.click();
    await vi.waitFor(() => expect(cards().find(item => item.dataset.card === 'approval')?.textContent).toContain('待批准：核对发布说明'));
    const updated = cards().find(item => item.dataset.handoff === 'task_new_1' && item.dataset.card === 'handoff');
    const taskCard = cards().find(item => item.dataset.card === 'task' && item.dataset.handoff === 'task_new_1');
    const artifact = cards().find(item => item.dataset.card === 'artifact' && item.dataset.handoff === 'task_new_1');
    const approval = cards().find(item => item.dataset.card === 'approval');
    const question = cards().find(item => item.dataset.card === 'question');
    expect(taskCard?.textContent).toContain('执行步骤：核对清单 还没到 · 写下结论 正在做');
    expect(artifact?.textContent).toContain('工作区清单');
    expect(artifact?.textContent).toContain('在频道里阅读');
    clickText('阅读全文', artifact!);
    await vi.waitFor(() => expect(el('channel-artifact-body').textContent).toContain('周三那一版可以发。'));
    expect(el('channel-artifact').hidden).toBe(false);
    expect(el('channel-artifact-body').textContent).toContain('证据：清单');
    expect(el('detail').hidden).toBe(true);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    el('channel-artifact-close').click();
    expect(el('channel-artifact').hidden).toBe(true);
    expect(approval?.textContent).toContain('不会改讨论焦点');
    expect(approval?.querySelector('[data-approve]')).not.toBeNull();
    expect(approval?.querySelector('[data-approve-once]')).not.toBeNull();
    expect(approval?.querySelector('[data-reject]')).not.toBeNull();
    expect(question?.textContent).toContain('待回答：哪一版说明？');
    expect(question?.textContent).toContain('不会改讨论焦点');
    expect(question?.querySelector('[data-answer]')).not.toBeNull();
    expect(question?.querySelector('[data-answer-submit]')).not.toBeNull();
    clickText('提交回答', question!);
    expect(el('conversation-error').textContent).toContain('请先写下回答');
    expect(h.posts.some(post => post.url.endsWith('/answer'))).toBe(false);
    question!.querySelector<HTMLTextAreaElement>('textarea[data-answer]')!.value = '用周三那一版';
    clickText('提交回答', question!);
    await vi.waitFor(() => expect(cards().some(item => item.dataset.card === 'question')).toBe(false));
    expect(h.posts.find(post => post.url.endsWith('/answer'))?.body).toEqual({ answer: '用周三那一版' });
    expect(h.posts.find(post => post.url.endsWith('/answer'))?.url).toBe(`/api/runs/${runId}/answer`);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(el('conversation-status').textContent).toContain('讨论焦点没有改变');
    expect(updated?.querySelector('[data-approve]')).toBeNull();
    expect(updated?.querySelector('textarea')).toBeNull();
    const handoffCard = cards().find(item => item.dataset.handoff === 'task_new_1' && item.dataset.card === 'handoff');
    release.tasks[0] = { ...release.tasks[0], status: 'running', createdAt: new Date(Date.now() - 26 * 3_600_000).toISOString() };
    release.tasks[1] = { ...release.tasks[1], createdAt: new Date(Date.now() - 26 * 3_600_000).toISOString() };
    release.tasks.push({ id: 'task_failed', title: '清单写失败', threadId: 'thread_failed', status: 'failed', createdAt: date });
    release.tasks.push({ id: 'task_done_plain', title: '没有证据的完成', threadId: 'thread_plain', status: 'succeeded', createdAt: date });
    release.tasks.push({ id: 'task_done_evidence', title: '有证据的完成', threadId: 'thread_evidence', status: 'succeeded', createdAt: date, execution: { steps: [], evidence: ['清单'] } });
    release.tasks.push({ id: 'task_private', title: '生命线上的私事', threadId: 'thread_private', status: 'discussion', createdAt: date });
    for (let index = 0; index < 3; index += 1) release.tasks.push({ id: `task_run_${index}`, title: `并行 ${index}`, threadId: `thread_run_${index}`, status: 'running', createdAt: date });
    const roomEvents = events.get('room_handoff') ?? [];
    for (const taskId of ['task_failed', 'task_done_plain', 'task_done_evidence', 'task_run_0', 'task_run_1', 'task_run_2']) {
      roomEvents.push({ id: `evt_${taskId}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: `引用 ${taskId}`, evidenceRefs: ['conv_release', taskId, 'demo.release'], createdAt: date });
    }
    events.set('room_handoff', roomEvents);
    groupRow?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('引用 task_failed'));
    const postsBeforeBoard = h.posts.length;
    el('channel-board-open').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-column="doing"]')?.textContent ?? '').toContain('不要记两次'));
    expect(el('channel-board').hidden).toBe(false);
    const doing = doc().querySelector('[data-column="doing"]');
    expect(doing?.textContent).toContain('从记下起已停留 1 天');
    expect(doing?.textContent).toContain('进行中 4');
    const blocked = doc().querySelector('[data-column="blocked"]');
    expect(blocked?.textContent).toContain('请核对发布说明');
    expect(blocked?.textContent).toContain('需要你');
    expect(blocked?.textContent).toContain('从记下起已停留 1 天');
    expect(blocked?.textContent).not.toContain('阻塞已超过 4 小时');
    const review = doc().querySelector('[data-column="review"]');
    expect(review?.textContent).toContain('没有证据的完成');
    expect(review?.textContent).toContain('有证据的完成');
    expect(doc().querySelector('[data-column="done"]')?.textContent).toContain('完成 0');
    expect(el('channel-board').textContent).not.toContain('生命线上的私事');
    expect(el('channel-board').textContent).not.toContain('发布方案');
    expect(el('channel-board-failures').textContent).toContain('清单写失败');
    expect(el('channel-board-note').textContent).toContain('发布进行中已有 4 件。先完成或转交。');
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_new_0"]')!.click();
    expect(el('channel-task').hidden).toBe(false);
    expect(el('channel-task-body').textContent).toContain('看一眼不会执行，也不会改讨论焦点。');
    expect(el('channel-task-body').textContent).toContain('未验证');
    const replay = () => el('channel-task-body').querySelector<HTMLElement>('[data-task-replay="task_new_0"]')!;
    expect(replay().querySelector('[data-replay-step]')).toBeNull();
    replay().querySelector<HTMLButtonElement>('[data-task-replay-load]')!.click();
    await vi.waitFor(() => expect(replay().querySelector('[data-replay-step]')?.textContent).toContain('1 / 3'));
    expect(replay().querySelector('[data-replay-step]')!.textContent).toContain('你（人做的决定）：已交给发布');
    clickText('下一步', replay());
    expect(replay().querySelector('[data-replay-step]')!.textContent).toContain('2 / 3');
    expect(replay().querySelector('[data-replay-step]')!.textContent).toContain('发布：开了一件 Run');
    expect(replay().querySelector('[data-current="true"]')?.textContent).toContain('开了一件 Run');
    clickText('下一步', replay());
    expect([...replay().querySelectorAll('button')].find(button => button.textContent === '下一步')!.disabled).toBe(true);
    expect(h.posts).toHaveLength(postsBeforeBoard);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    el('channel-board-close').click();
    expect(el('channel-board').hidden).toBe(true);
    expect(el('group-transcript').hidden).toBe(false);
    clickText('打开发布', handoffCard!);
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe('发布'));
    expect(el('conversation-tasks').textContent).toContain('请核对发布说明');
    expect(el('conversation-tasks').textContent).toContain('待批准');
    expect(h.posts.filter(post => /\/approve$|\/focus$|\/cancel$|\/retry$|\/revise-plan$/.test(post.url))).toHaveLength(0);
    expect(h.posts.filter(post => post.url.endsWith('/answer'))).toHaveLength(1);
    el('gb-bot').click();
    await vi.waitFor(() => expect(el('conversation-focus').textContent).toContain('发布方案'));
    expect(el('conversation-tasks').textContent ?? '').not.toContain('请核对发布说明');
    expect(doc().querySelector('[data-task-id="task_new_3"]')).toBeNull();
    expect(doc().querySelector('[data-task-id="task_a"]')?.textContent).toContain('发布方案');
    expect(doc().querySelector<HTMLElement>('[data-task-id="task_a"]')?.dataset.focused).toBe('true');
  });
  it('keeps each room board to the tasks that room handed off', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; evidenceRefs?: string[]; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [
      { id: 'task_alpha', title: '甲房间的事', threadId: 'thread_alpha', status: 'discussion', createdAt: date },
      { id: 'task_beta', title: '乙房间的事', threadId: 'thread_beta', status: 'discussion', createdAt: date },
      { id: 'task_private', title: '生命线上的私事', threadId: 'thread_private', status: 'running', createdAt: date },
    ], messages: [] as Array<{ id: string; role: string; text: string; createdAt: string; route: { status: string; reason: string; taskIds: string[]; candidateTaskIds: string[]; focusEffect: string } }>, hasEarlierMessages: false };
    let roomSerial = 0;
    const h = harness(undefined, { handler(url, request) {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomId = decodeURIComponent(String(url).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
      if (url === '/api/rooms' && method === 'POST') {
        roomSerial += 1;
        const room = { id: `room_board_${roomSerial}`, title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: `member_${roomId}_${(membersByRoom.get(roomId) ?? []).length}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: `goal_${roomId}`, title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: `ctx_${roomId}` });
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${roomId}_${list.length}`, operation: 'publish', actorType: body.actor?.type === 'agent' ? 'agent' : 'principal', actorId: body.actor?.id ?? 'owner', type: body.type, content: body.content, ...(body.taskAction ? { taskAction: body.taskAction } : {}), ...(body.evidenceRefs ? { evidenceRefs: body.evidenceRefs } : {}), createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      if (url === '/api/conversations' && method === 'POST' && body?.agentId === 'demo.release') return response(release);
      if (url === '/api/conversations/conv_release' && method !== 'POST') return response(release);
      if (url === '/api/conversations/conv_release/messages' && method === 'POST') {
        const title = String(body.newTask?.title ?? '');
        const created = release.tasks.find(task => task.title === title) ?? { id: `task_new_${release.tasks.length}`, title, threadId: `thread_new_${release.tasks.length}`, status: 'discussion', createdAt: date };
        if (!release.tasks.some(task => task.id === created.id)) release.tasks.push(created);
        release.revision += 1;
        const route = { status: 'routed', reason: 'new-task', taskIds: [created.id], candidateTaskIds: [] as string[], focusEffect: body.focus };
        const message = { id: `message_${release.messages.length}`, role: 'user', text: body.text, createdAt: date, route };
        release.messages.push(message);
        return response({ conversation: release, message, response: '已记录讨论，未触发执行。' });
      }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const makeRoom = async (title: string, sentence: string) => {
      el('gb-new-group').click();
      const box = [...doc().querySelectorAll('#group-candidates label')].find(label => label.textContent?.includes('发布'));
      box?.querySelector('input')?.click();
      el<HTMLInputElement>('group-title').value = title;
      el<HTMLFormElement>('group-create').requestSubmit();
      await vi.waitFor(() => expect([...el<HTMLSelectElement>('group-handoff').options].map(option => option.textContent)).toContain('交给发布'));
      el<HTMLSelectElement>('group-handoff').value = 'demo.release';
      el<HTMLTextAreaElement>('group-text').value = sentence;
      el<HTMLFormElement>('group-composer').requestSubmit();
      await vi.waitFor(() => expect(el('group-transcript').textContent).toContain(sentence));
    };
    const boardText = () => el('channel-board').textContent ?? '';
    await makeRoom('甲房间', '甲房间的事');
    el('channel-board-open').click();
    await vi.waitFor(() => expect(boardText()).toContain('甲房间的事'));
    expect(boardText()).not.toContain('乙房间的事');
    expect(boardText()).not.toContain('生命线上的私事');
    expect(boardText()).not.toContain('发布方案');
    await makeRoom('乙房间', '乙房间的事');
    el('channel-board-open').click();
    await vi.waitFor(() => expect(boardText()).toContain('乙房间的事'));
    expect(boardText()).not.toContain('甲房间的事');
    expect(boardText()).not.toContain('生命线上的私事');
    const alpha = [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('甲房间'));
    alpha?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('甲房间的事'));
    el('channel-board-open').click();
    await vi.waitFor(() => expect(boardText()).toContain('甲房间的事'));
    expect(boardText()).not.toContain('乙房间的事');
    expect(boardText()).not.toContain('生命线上的私事');
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$/.test(post.url))).toBe(false);
  });

  it('leaves no emoji for a group member who does not receive a directed sentence', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; type: string; content: string; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const research = { id: 'conv_research', title: '研究', revision: 0, agentId: 'demo.research', tasks: [] as any[], messages: [] as any[], hasEarlierMessages: false, hasStandingInstruction: true };
    const roomHandler = (standing: boolean) => (url: string, request: any) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomId = decodeURIComponent(String(url).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: `room_${rooms.length}`, title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: `member_${(membersByRoom.get(roomId) ?? []).length}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: `goal_${roomId}`, title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: `ctx_${roomId}` });
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${list.length}`, type: body.type, content: body.content, createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      if (standing && url === '/api/conversations' && method !== 'POST') return response([fixture(), research]);
      if (standing && url === '/api/conversations/conv_research/messages' && method === 'POST') {
        const message = { id: `message_${research.messages.length}`, role: 'user', text: body.text, createdAt: date, route: { status: 'routed', reason: 'unassigned', taskIds: [] as string[], candidateTaskIds: [] as string[], focusEffect: body.focus } };
        research.messages.push(message);
        research.revision++;
        return response({ conversation: research, message, response: '已记录讨论，未触发执行。' });
      }
      return undefined;
    };
    const openBoth = async () => {
      el('gb-new-group').click();
      for (const name of ['发布', '研究']) {
        [...doc().querySelectorAll('#group-candidates label')].find(label => label.textContent?.includes(name))?.querySelector('input')?.click();
      }
      el<HTMLInputElement>('group-title').value = '发布协作';
      el<HTMLFormElement>('group-create').requestSubmit();
      await vi.waitFor(() => expect([...el<HTMLSelectElement>('group-handoff').options].map(option => option.textContent)).toEqual(['只留在会话里', '交给AEEIS', '交给发布', '交给研究']));
    };
    const quiet = harness(undefined, { handler: roomHandler(false) });
    start(quiet.fetch);
    await ready();
    await openBoth();
    el<HTMLTextAreaElement>('group-text').value = '@发布 看一下';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已请发布回应，记为讨论「@发布 看一下」。这句话也留在入口。'));
    const quietReceipt = quiet.posts.filter(post => post.url.endsWith('/session-events') && post.body?.type === 'system').at(-1);
    expect(quietReceipt?.body.content).toBe('已请发布回应，记为讨论「@发布 看一下」。这句话也留在入口。');
    expect(messagePosts(quiet).some(post => post.body?.agentId === 'demo.research' || String(post.url).includes('conv_research'))).toBe(false);
    dom?.window.close();
    const reminded = harness(undefined, { handler: roomHandler(true) });
    start(reminded.fetch);
    await ready();
    await openBoth();
    el<HTMLTextAreaElement>('group-text').value = '@发布 看一下';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('提醒研究按常驻要求看一下。'));
    const remindedReceipt = reminded.posts.filter(post => post.url.endsWith('/session-events') && post.body?.type === 'system').at(-1);
    expect(remindedReceipt?.body.content).toBe('已请发布回应，记为讨论「@发布 看一下」。这句话也留在入口。提醒研究按常驻要求看一下。');
    expect(remindedReceipt?.body.content).not.toContain('研究 👍');
    expect(messagePosts(reminded).some(post => post.url === '/api/conversations/conv_research/messages' && String(post.body?.text).includes('@发布 看一下'))).toBe(true);
  });

  it('lets a group message name a member bot and copies that speaker onto the AEEIS discussion', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomId = decodeURIComponent(String(url).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: 'room_speaker', title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: `member_${(membersByRoom.get(roomId) ?? []).length}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: 'goal_speaker', title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_speaker' });
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${list.length}`, operation: 'publish', actorType: body.actor?.type === 'agent' ? 'agent' : 'principal', actorId: body.actor?.id ?? 'owner', type: body.type, content: body.content, createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    expect(el<HTMLSelectElement>('group-speaker').hidden).toBe(true);
    el('gb-new-group').click();
    const release = [...doc().querySelectorAll('#group-candidates label')].find(label => label.textContent?.includes('发布'));
    release?.querySelector('input')?.click();
    el<HTMLInputElement>('group-title').value = '发布协作';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect([...el<HTMLSelectElement>('group-speaker').options].map(option => option.textContent)).toContain('发布'));
    expect(el<HTMLSelectElement>('group-speaker').hidden).toBe(false);
    const speaker = el<HTMLSelectElement>('group-speaker');
    speaker.value = 'demo.release';
    el<HTMLTextAreaElement>('group-text').value = '我来对照清单';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('发布'));
    expect(el('group-transcript').textContent).toContain('我来对照清单');
    const roomMessage = h.posts.find(post => post.url.endsWith('/session-events'));
    expect(roomMessage?.body).toMatchObject({ type: 'message', content: '我来对照清单', actor: { type: 'agent', id: 'demo.release' } });
    expect(roomMessage?.body).not.toHaveProperty('runOptions');
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已送到AEEIS 👍。'));
    expect(messagePosts(h)).toHaveLength(1);
    expect(messagePosts(h)[0]?.body).toMatchObject({
      text: '来自群聊「发布协作」：我来对照清单',
      intent: 'discuss',
      focus: 'keep',
      speaker: { role: 'agent', id: 'demo.release' },
    });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    expect(messagePosts(h)[0]?.body).toMatchObject({ unassigned: true });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('newTask');
    expect(messagePosts(h).some(post => String(post.url).includes('conv_life'))).toBe(false);
    expect(el('group-transcript').textContent).toContain('已送到AEEIS 👍。');
    el<HTMLTextAreaElement>('group-text').value = '@AEEIS 整理发布风险';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(messagePosts(h).some(post => post.body?.newTask?.title === '整理发布风险')).toBe(true));
    const mention = messagePosts(h).find(post => post.body?.newTask?.title === '整理发布风险');
    expect(mention?.body).toMatchObject({
      text: '来自群聊「发布协作」：@AEEIS 整理发布风险',
      intent: 'discuss',
      focus: 'keep',
      speaker: { role: 'agent', id: 'demo.release' },
    });
    expect(mention?.body).not.toHaveProperty('unassigned');
    expect(mention?.body).not.toHaveProperty('runOptions');
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已记为入口讨论「整理发布风险」。未执行，讨论焦点不变。'));
    expect(el('conversation-focus').textContent).toContain('发布方案');
    speaker.value = '';
    el<HTMLTextAreaElement>('group-text').value = '这句是我的';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已送到AEEIS 👍、发布 👍。'));
    const own = h.posts.filter(post => post.url.endsWith('/session-events') && post.body?.type === 'message');
    expect(own.at(-1)?.body).not.toHaveProperty('actor');
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$|\/cancel$/.test(post.url))).toBe(false);
    el('gb-bot').click();
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe('AEEIS'));
    expect(el<HTMLSelectElement>('group-speaker').hidden).toBe(true);
    expect(el('conversation-messages').textContent).toContain('发布');
    expect(el('conversation-messages').textContent).toContain('整理发布风险');
    expect(el<HTMLSelectElement>('life-speaker').hidden).toBe(false);
  });
  it('lets a life thread name this person and keeps the default speaker as the owner', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    const home = el<HTMLSelectElement>('life-speaker');
    expect(home.hidden).toBe(false);
    expect([...home.options].map(option => option.textContent)).toContain('AEEIS');
    expect(home.value).toBe('');
    fill('conversation-text', '这句是我的');
    el('conversation-note').click();
    await vi.waitFor(() => {
      expect(messagePosts(h)).toHaveLength(1);
      expect(el('conversation-status').textContent).toContain('系统回执');
    });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('speaker');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.release"]')!.click();
    await vi.waitFor(() => expect([...el<HTMLSelectElement>('life-speaker').options].map(option => option.value)).toContain('demo.release'));
    expect(el('entry-title').textContent).toBe('发布');
    expect(el<HTMLSelectElement>('life-speaker').hidden).toBe(false);
    expect(el<HTMLSelectElement>('group-speaker').hidden).toBe(true);
    const person = el<HTMLSelectElement>('life-speaker');
    person.value = 'demo.release';
    el<HTMLTextAreaElement>('conversation-text').value = '发布自己说的';
    submit();
    await vi.waitFor(() => expect(el('conversation-messages').textContent).toContain('发布自己说的'));
    const spoken = messagePosts(h).at(-1);
    expect(spoken?.url).toBe('/api/conversations/conv_life_1/messages');
    expect(spoken?.body).toMatchObject({ text: '发布自己说的', intent: 'discuss', focus: 'keep', speaker: { role: 'agent', id: 'demo.release' } });
    expect(spoken?.body).not.toHaveProperty('runOptions');
    const spokenRow = [...doc().querySelectorAll<HTMLElement>('#conversation-messages li')].find(row => row.textContent?.includes('发布自己说的'));
    expect(spokenRow?.dataset.speaker).toBe('agent');
    expect(spokenRow?.dataset.speakerId).toBe('demo.release');
    // A Bot's own line reads from the left; only the owner's lines are bubbles on the right.
    const side = (row: HTMLElement | undefined) => dom.window.getComputedStyle(row!).alignItems;
    expect(side(spokenRow)).toBe('flex-start');
    expect(spokenRow?.querySelector('small')?.textContent ?? '').toMatch(/^发布 · /);
    expect(spokenRow?.querySelector('small')?.textContent ?? '').not.toContain('对');
    person.value = '';
    el<HTMLTextAreaElement>('conversation-text').value = '我补充一句';
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-messages').textContent).toContain('我补充一句'));
    expect(messagePosts(h).at(-1)?.body).not.toHaveProperty('speaker');
    const ownRow = [...doc().querySelectorAll<HTMLElement>('#conversation-messages li')].find(row => row.textContent?.includes('我补充一句'));
    expect(ownRow?.querySelector('small')?.textContent).toContain('你 · 对发布');
    expect(side(ownRow)).toBe('flex-end');
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$|\/cancel$/.test(post.url))).toBe(false);
  });
  it('lets a private chat name the other person and keeps that identity off execution', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomId = decodeURIComponent(String(url).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: body.description === '私聊' ? 'room_direct' : 'room_group', title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: `member_${(membersByRoom.get(roomId) ?? []).length}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: 'goal_direct', title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_direct' });
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${list.length}`, operation: 'publish', actorType: body.actor?.type === 'agent' ? 'agent' : 'principal', actorId: body.actor?.id ?? 'owner', type: body.type, content: body.content, createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    el('gb-new-group').click();
    el<HTMLInputElement>('group-person').value = 'member.editor';
    el('group-add-person').click();
    el<HTMLInputElement>('group-title').value = '发布协作';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(el('group-members').textContent).toContain('member.editor'));
    expect(el<HTMLSelectElement>('group-speaker').hidden).toBe(false);
    expect([...el<HTMLSelectElement>('group-speaker').options].map(option => option.value)).toEqual(['']);
    clickText('member.editor', el('group-members'));
    await vi.waitFor(() => expect([...el<HTMLSelectElement>('group-speaker').options].map(option => option.value)).toContain('member.editor'));
    expect(el('entry-presence').textContent).toBe('私聊');
    expect(el('chat-note').textContent).toContain('说话人');
    expect(el<HTMLSelectElement>('group-speaker').hidden).toBe(false);
    expect(el<HTMLSelectElement>('life-speaker').hidden).toBe(true);
    const speaker = el<HTMLSelectElement>('group-speaker');
    speaker.value = 'member.editor';
    el<HTMLTextAreaElement>('group-text').value = '对方先说';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('对方先说'));
    expect(el('group-transcript').textContent).toContain('member.editor');
    const roomMessage = h.posts.find(post => post.url.endsWith('/session-events') && post.body?.content === '对方先说');
    expect(roomMessage?.body).toMatchObject({ type: 'message', content: '对方先说', actor: { type: 'principal', id: 'member.editor' } });
    expect(roomMessage?.body).not.toHaveProperty('runOptions');
    expect(messagePosts(h)).toHaveLength(0);
    el<HTMLTextAreaElement>('group-text').value = '@AEEIS 记下私聊';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(messagePosts(h)).toHaveLength(1));
    expect(messagePosts(h)[0]?.body).toMatchObject({
      text: '来自私聊「member.editor」：@AEEIS 记下私聊',
      intent: 'discuss',
      focus: 'keep',
    });
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('speaker');
    expect(messagePosts(h)[0]?.body).not.toHaveProperty('runOptions');
    const mention = h.posts.filter(post => post.url.endsWith('/session-events') && post.body?.type === 'message').at(-1);
    expect(mention?.body.actor).toEqual({ type: 'principal', id: 'member.editor' });
    expect(el('conversation-focus').textContent).toContain('发布方案');
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$|\/cancel$/.test(post.url))).toBe(false);
  });
  it('labels a Feishu message and keeps routines on this person, showing a webhook secret once', async () => {
    const view = fixture();
    view.messages.push({ id: 'message_feishu', role: 'user', speaker: { role: 'user', id: 'owner' }, text: '明天的稿子先列提纲', createdAt: date, route: { status: 'general', reason: 'unassigned', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' }, source: { kind: 'channel', channel: 'feishu', externalEventId: 'evt_1', receivedAt: date } });
    const routines: any[] = [];
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const h = harness(view, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (!url.startsWith('/api/routines')) return undefined;
      const body = request?.body ? JSON.parse(request.body) : undefined;
      calls.push({ url, method, body });
      if (url.startsWith('/api/routines?') && method === 'GET') return response({ routines: routines.filter(item => url.includes(`agentId=${encodeURIComponent(item.agentId)}`)) });
      if (url === '/api/routines' && method === 'POST') {
        const routine = { id: `routine_${routines.length + 1}`, webhookEnabled: false, ...body, status: 'active', revision: 0, ...(body.trigger.kind === 'schedule' ? { nextDueAt: '2026-10-30T01:00:00.000Z' } : { webhookConfigured: true }) };
        routines.push(routine);
        return response({ routine, ...(body.trigger.kind === 'webhook' ? { webhookSecret: 'secret-shown-once-0123456789abcdef0123' } : {}) }, 201);
      }
      const id = url.split('/api/routines/')[1]?.split('/')[0];
      const routine = routines.find(item => item.id === id);
      if (method === 'PATCH') { const { expectedRevision: _, ...change } = body; Object.assign(routine, change, { revision: routine.revision + 1 }); return response({ routine }); }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('conversation-messages').textContent).toContain('你 · 对AEEIS · 来自飞书'));
    expect(el('routines').hidden).toBe(false);
    await vi.waitFor(() => expect(calls.some(call => call.url === '/api/routines?agentId=aeeis')).toBe(true));
    fill('routine-name', '早报');
    fill('routine-prompt', '整理今天的待办');
    fill('routine-time', '08:30');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('早报'));
    const created = calls.find(call => call.url === '/api/routines' && call.method === 'POST')!.body;
    expect(created).toMatchObject({ agentId: 'aeeis', name: '早报', prompt: '整理今天的待办', executionReview: 'required', trigger: { kind: 'schedule', calendar: { frequency: 'daily', time: '08:30' } } });
    expect(created.trigger.calendar.timeZone).toBeTruthy();
    expect(el('routine-list').textContent).toContain('每天 08:30');
    expect(el('routine-secret').hidden).toBe(true);
    clickText('暂停', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('已暂停'));
    expect(calls.find(call => call.method === 'PATCH')?.body).toEqual({ expectedRevision: 0, status: 'paused' });

    fill('routine-name', '新工单');
    fill('routine-prompt', '读新工单写摘要');
    fill('routine-kind', 'webhook');
    expect(el('routine-time').hidden).toBe(true);
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(el('routine-secret').hidden).toBe(false));
    expect(el('routine-secret').textContent).toContain('secret-shown-once-0123456789abcdef0123');
    expect(el('routine-list').textContent).toContain('/webhooks/routines/routine_2');
    expect(el('routine-list').textContent).toContain('Webhook 已关闭');
    clickText('开启 Webhook', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('关闭 Webhook'));
    expect(calls.at(-1)?.body).toEqual({ expectedRevision: 0, webhookEnabled: true });
    expect(routines[1].status).toBe('active');
    clickText('关闭 Webhook', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('Webhook 已关闭'));
    expect(calls.at(-1)?.body).toEqual({ expectedRevision: 1, webhookEnabled: false });
    expect(h.posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(0);
  });

  it('mails a routine\'s reports only after the owner agreed to the address, and says when one did not go out', async () => {
    const daily = { kind: 'schedule', calendar: { frequency: 'daily', timeZone: 'Asia/Singapore', time: '07:50' } };
    const base = { agentId: 'aeeis', prompt: '写', executionReview: 'yolo', status: 'active', revision: 0 };
    const routines = [{ ...base, id: 'routine_1', name: '简报', trigger: daily, webhookEnabled: false }, { ...base, id: 'routine_2', name: '外部', trigger: { kind: 'webhook' }, webhookEnabled: true }];
    let mail: any = { to: 'louis@example.com', on: {} };
    const puts: any[] = [];
    const h = harness(fixture(), { handler: (url, request) => {
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/routines/routine_1/mail' && request?.method === 'PUT') { const body = JSON.parse(request.body); puts.push(body); mail = { ...mail, on: body.on ? { routine_1: { error: '550 mailbox full' } } : {} }; return response({ mail }); }
      if (url.startsWith('/api/routines?')) return response({ routines, mail });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const row = (id: string) => el('routine-list').querySelector<HTMLElement>(`[data-routine-id="${id}"]`)!;
    await vi.waitFor(() => expect(row('routine_1').textContent).toContain('发到邮箱'));
    expect(row('routine_2').textContent).not.toContain('发到邮箱');
    // A browser that never shows its own pop-ups and answers no: the page asks for itself.
    const native = vi.fn(() => false);
    dom.window.confirm = native as never;
    clickText('发到邮箱', row('routine_1'));
    expect(await answerAsk(false)).toContain('louis@example.com');
    expect(puts).toEqual([]);
    await vi.waitFor(() => expect(row('routine_1').querySelector<HTMLButtonElement>('[data-routine-mail]')!.disabled).toBe(false));
    clickText('发到邮箱', row('routine_1'));
    await answerAsk();
    await vi.waitFor(() => expect(row('routine_1').textContent).toContain('报告会发到 louis@example.com。最近一封没发出去：550 mailbox full'));
    clickText('不再发邮件', row('routine_1'));
    await vi.waitFor(() => expect(row('routine_1').textContent).not.toContain('报告会发到'));
    expect(puts).toEqual([{ on: true }, { on: false }]);
    expect(native).not.toHaveBeenCalled();
  });

  it('schedules a routine on several weekdays with a model-call cap and the default tools, and runs a scheduled routine once on request', async () => {
    const routines: any[] = [];
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const h = harness(fixture(), { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/tools') return response({ tools: [{ id: 'web-search' }, { id: 'web-fetch' }], defaultAllowedTools: ['web-search@1', 'web-fetch@1'] });
      if (!url.startsWith('/api/routines')) return undefined;
      const body = request?.body ? JSON.parse(request.body) : undefined;
      calls.push({ url, method, body });
      if (url.startsWith('/api/routines?') && method === 'GET') return response({ routines });
      if (url === '/api/routines' && method === 'POST') {
        const routine = { id: `routine_${routines.length + 1}`, webhookEnabled: false, ...body, status: 'active', revision: 0, nextDueAt: '2026-10-30T01:00:00.000Z' };
        routines.push(routine);
        return response({ routine }, 201);
      }
      if (url === '/api/routines/routine_1/run' && method === 'POST') return response({ status: 'started', deliveryId: 'manual:1', runId: 'run_now' });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('routines').hidden).toBe(false));
    const posted = () => calls.filter(call => call.url === '/api/routines' && call.method === 'POST');
    // A routine starts with the server's default tools, like the composer does.
    await vi.waitFor(() => expect(el<HTMLInputElement>('routine-tools').value).toBe('web-search@1, web-fetch@1'));

    fill('routine-kind', 'weekly');
    expect(el('routine-weekdays').hidden).toBe(false);
    const boxes = [...el('routine-weekdays').querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes.filter(box => box.checked).map(box => box.value)).toEqual(['1', '2', '3', '4', '5']);
    fill('routine-name', '工作日简报');
    fill('routine-prompt', '写今天的简报');
    fill('routine-time', '07:50');
    fill('routine-max-calls', '12');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('工作日简报'));
    expect(posted()[0]!.body).toMatchObject({ trigger: { kind: 'schedule', calendar: { frequency: 'weekly', time: '07:50', daysOfWeek: [1, 2, 3, 4, 5] } } });
    expect(posted()[0]!.body.runOptions).toEqual({ maxModelCalls: 12, allowedTools: ['web-search@1', 'web-fetch@1'] });
    expect(el('routine-list').textContent).toContain('周一、周二、周三、周四、周五 07:50');
    expect(el('routine-list').textContent).toContain('每次最多 12 次模型调用');
    expect(el('routine-list').textContent).toContain('工具：web-search@1、web-fetch@1');
    // Resetting the form after adding keeps the default tools for the next routine.
    expect(el<HTMLInputElement>('routine-tools').value).toBe('web-search@1, web-fetch@1');

    clickText('现在做一次', el('routine-list'));
    await vi.waitFor(() => expect(calls.some(call => call.url === '/api/routines/routine_1/run' && call.method === 'POST')).toBe(true));

    fill('routine-kind', 'weekly');
    for (const box of el('routine-weekdays').querySelectorAll<HTMLInputElement>('input[type=checkbox]')) box.checked = false;
    fill('routine-name', '没选日子');
    fill('routine-prompt', '不该提交');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(el('routine-error').textContent).toContain('每周至少选一天'));
    el<HTMLInputElement>('routine-weekdays').querySelector<HTMLInputElement>('input[value="1"]')!.checked = true;
    fill('routine-max-calls', '200');
    // The field's own range stops an out-of-range cap before anything is sent.
    expect(el<HTMLInputElement>('routine-max-calls').validity.rangeOverflow).toBe(true);
    el<HTMLFormElement>('routine-form').requestSubmit();
    expect(posted()).toHaveLength(1);
    fill('routine-max-calls', '');
    fill('routine-tools', '');
    fill('routine-kind', 'daily');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(posted()).toHaveLength(2));
    expect(posted()[1]!.body).not.toHaveProperty('runOptions');
    expect(posted()[1]!.body.trigger.calendar).not.toHaveProperty('daysOfWeek');
    await vi.waitFor(() => expect(el('routine-list').children).toHaveLength(2));
    expect(el('routine-list').lastElementChild!.textContent).toContain('不用工具');
  });

  it('edits a routine in place, keeping its time zone and unshown options, and cancels an edit', async () => {
    const routines: any[] = [{ id: 'routine_1', agentId: 'aeeis', name: '工作日简报', prompt: '写今天的简报', executionReview: 'yolo', status: 'active', revision: 3, webhookEnabled: false,
      trigger: { kind: 'schedule', calendar: { frequency: 'weekly', timeZone: 'Asia/Singapore', time: '07:50', daysOfWeek: [1, 2, 3, 4, 5] } },
      runOptions: { maxModelCalls: 20, allowedTools: ['web-search@1', 'web-fetch@1'], privacy: 'internal' }, nextDueAt: '2026-11-26T23:50:00.000Z' }];
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const h = harness(fixture(), { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/tools') return response({ tools: [{ id: 'web-search' }], defaultAllowedTools: ['web-search@1'] });
      if (!url.startsWith('/api/routines')) return undefined;
      const body = request?.body ? JSON.parse(request.body) : undefined;
      calls.push({ url, method, body });
      if (url.startsWith('/api/routines?') && method === 'GET') return response({ routines });
      if (url === '/api/routines/routine_1' && method === 'GET') return response({ routine: routines[0], deliveries: [] });
      if (url === '/api/routines/routine_1' && method === 'PATCH') {
        const { expectedRevision: _, runOptions, ...change } = body;
        Object.assign(routines[0], change, { revision: routines[0].revision + 1 });
        if (runOptions === null) delete routines[0].runOptions; else if (runOptions) routines[0].runOptions = runOptions;
        return response({ routine: routines[0] });
      }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('每次最多 20 次模型调用'));
    const patches = () => calls.filter(call => call.method === 'PATCH');

    // Editing loads the routine into the form; cancelling sends nothing and puts the add form back.
    clickText('修改', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-add').textContent).toBe('保存修改'));
    expect(el<HTMLInputElement>('routine-name').value).toBe('工作日简报');
    expect(el<HTMLSelectElement>('routine-kind').value).toBe('weekly');
    expect(el<HTMLInputElement>('routine-time').value).toBe('07:50');
    expect(el<HTMLInputElement>('routine-max-calls').value).toBe('20');
    expect(el<HTMLInputElement>('routine-tools').value).toBe('web-search@1, web-fetch@1');
    expect(el<HTMLSelectElement>('routine-review').value).toBe('yolo');
    expect(el('routine-add').textContent).toBe('保存修改');
    // A schedule cannot become a webhook.
    expect(el<HTMLSelectElement>('routine-kind').querySelector<HTMLOptionElement>('option[value="webhook"]')!.disabled).toBe(true);
    clickText('取消修改');
    expect(el('routine-add').textContent).toBe('添加例程');
    expect(el('routine-cancel').hidden).toBe(true);
    expect(el<HTMLInputElement>('routine-name').value).toBe('');
    expect(patches()).toHaveLength(0);

    // Only the call cap changes: the schedule is not resent, and options the form does not show are kept.
    clickText('修改', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-add').textContent).toBe('保存修改'));
    fill('routine-max-calls', '100');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]!.body).toEqual({ expectedRevision: 3, name: '工作日简报', prompt: '写今天的简报', executionReview: 'yolo',
      runOptions: { privacy: 'internal', maxModelCalls: 100, allowedTools: ['web-search@1', 'web-fetch@1'] } });
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('每次最多 100 次模型调用'));
    expect(el('routine-add').textContent).toBe('添加例程');

    // A new time is sent in the routine's own time zone, not the browser's.
    clickText('修改', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-add').textContent).toBe('保存修改'));
    fill('routine-time', '08:05');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]!.body).toMatchObject({ expectedRevision: 4, trigger: { kind: 'schedule', calendar: { frequency: 'weekly', timeZone: 'Asia/Singapore', time: '08:05', daysOfWeek: [1, 2, 3, 4, 5] } } });
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('08:05'));
  });

  it('makes the Bot whose conversation reopens the selected one, so its name and routines match', async () => {
    const calls: string[] = [];
    const h = harness(fixture('bot'), { handler: (url) => {
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url.startsWith('/api/routines?')) { calls.push(url); return response({ routines: [] }); }
      return undefined;
    } });
    // The saved Bot is AEEIS, but the saved conversation is 阿研's.
    start(h.fetch, { local: { 'aeeis.bot': 'aeeis', 'aeeis.conversation': fixture().id } });
    await ready();
    await vi.waitFor(() => expect(dom.window.localStorage.getItem('aeeis.bot')).toBe(ownedBot.id));
    await vi.waitFor(() => expect(el('bot-note-title').textContent).toBe('阿研'));
    await vi.waitFor(() => expect(calls).toContain(`/api/routines?agentId=${ownedBot.id}`));
    expect(calls.some(url => url.endsWith('agentId=aeeis'))).toBe(false);
  });

  it('goes to AEEIS from a Bot chat through the command palette and stays there', async () => {
    const h = harness(fixture('bot'));
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
    await ready();
    await vi.waitFor(() => expect(el('bot-note-title').textContent).toBe('阿研'));
    doc().querySelector<HTMLButtonElement>('#command-list [data-command="new-run"]')!.click();
    // The entry opens AEEIS's own conversation, so later refreshes have nothing to pull it back to the Bot.
    await vi.waitFor(() => expect(dom.window.localStorage.getItem('aeeis.bot')).toBe('aeeis'));
    await vi.waitFor(() => expect(h.posts.some(post => post.url === '/api/conversations' && post.body?.agentId === 'aeeis')).toBe(true));
    for (const { callback } of intervals) callback();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(dom.window.localStorage.getItem('aeeis.bot')).toBe('aeeis');
  });

  it('explains instead of half-switching when AEEIS is chosen while a message is still sending', async () => {
    const h = harness(fixture('bot'), { handler: (url, request) => url.endsWith('/messages') && request?.method === 'POST' ? new Promise(() => {}) : undefined });
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
    await ready(); await sendReady();
    fill('conversation-text', '整理一下周报'); submit();
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url, request]: any) => String(url).endsWith('/messages') && request?.method === 'POST')).toBe(true));
    doc().querySelector<HTMLButtonElement>('#command-list [data-command="new-run"]')!.click();
    expect(el('error').textContent).toContain('上一条消息还在发送');
    expect(dom.window.localStorage.getItem('aeeis.bot')).toBe(ownedBot.id);
    expect(el('bot-note-title').textContent).toBe('阿研');
    expect(h.posts.some(post => post.url === '/api/conversations' && post.body?.agentId === 'aeeis')).toBe(false);
  });

  it('says an earlier action is unfinished, not that a message is sending, when the chat is busy otherwise', async () => {
    // Opening another chat keeps the conversation busy without sending anything.
    const h = harness(fixture('bot'), { handler: (url, request) => url === '/api/conversations' && request?.method === 'POST' ? new Promise(() => {}) : undefined });
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
    await ready();
    await vi.waitFor(() => expect(el('bot-note-title').textContent).toBe('阿研'));
    doc().querySelector<HTMLButtonElement>('#command-list [data-command="new-run"]')!.click();
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url, request]: any) => url === '/api/conversations' && request?.method === 'POST')).toBe(true));
    doc().querySelector<HTMLButtonElement>('#command-list [data-command="new-run"]')!.click();
    expect(el('error').textContent).toContain('上一个操作还没做完');
    expect(el('error').textContent).not.toContain('发送');
  });

  it('returns to AEEIS after archiving a group opened from a Bot chat, and stays there', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date, revision: 0 };
    const h = harness(fixture('bot'), { handler(url, request) {
      if (url === '/api/rooms') return response(room.status === 'active' ? [room] : []);
      if (url === '/api/rooms/room_team' && request?.method === 'PATCH') { Object.assign(room, JSON.parse(request.body)); return response(room); }
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'member_1', roomId: 'room_team', principalId: ownedBot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: [] });
      return undefined;
    } });
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
    await ready();
    await vi.waitFor(() => expect(el('bot-note-title').textContent).toBe('阿研'));
    await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('发布协作'))).toBe(true));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'))!.click();
    await vi.waitFor(() => expect(el('entry-presence').textContent).toBe('群聊'));
    el('chat-archive').click();
    await answerAsk();
    await vi.waitFor(() => expect(room.status).toBe('archived'));
    await vi.waitFor(() => expect(h.posts.some(post => post.url === '/api/conversations' && post.body?.agentId === 'aeeis')).toBe(true));
    await vi.waitFor(() => expect(dom.window.localStorage.getItem('aeeis.bot')).toBe('aeeis'));
    // The open conversation is AEEIS's now, so refreshes leave AEEIS selected.
    for (const { callback } of intervals) callback();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(dom.window.localStorage.getItem('aeeis.bot')).toBe('aeeis');
  });

  it('edits the routine as it is now, after a run moved its revision past the listed one', async () => {
    const listed = { id: 'routine_1', agentId: 'aeeis', name: '每日出稿', prompt: '出今天的稿', executionReview: 'yolo', status: 'active', revision: 3, webhookEnabled: false,
      trigger: { kind: 'schedule', calendar: { frequency: 'daily', timeZone: 'Asia/Singapore', time: '08:10' } }, runOptions: { maxModelCalls: 20 } };
    // A run since the list loaded: the server's copy is two revisions on.
    const current = { ...listed, revision: 5, lastRunId: 'run_now' };
    const patches: any[] = [];
    const listCalls: string[] = [];
    const h = harness(fixture(), { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url.startsWith('/api/routines?')) { listCalls.push(url); return response({ routines: [listCalls.length === 1 ? listed : current] }); }
      if (url === '/api/routines/routine_1/run' && method === 'POST') return response({ status: 'started', deliveryId: 'manual:1', runId: 'run_now' });
      if (url === '/api/routines/routine_1' && method === 'GET') return response({ routine: current, deliveries: [] });
      if (url === '/api/routines/routine_1' && method === 'PATCH') {
        const body = JSON.parse(request.body);
        patches.push(body);
        if (body.expectedRevision !== current.revision) return response({ error: '例程已经变化，请刷新后再改' }, 409);
        Object.assign(current, { revision: current.revision + 1, runOptions: body.runOptions });
        return response({ routine: current });
      }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('每日出稿'));
    clickText('修改', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-add').textContent).toBe('保存修改'));
    fill('routine-max-calls', '100');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].expectedRevision).toBe(5);
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('每次最多 100 次模型调用'));
    expect(el('routine-error').textContent).toBe('');
    // Running it now also re-reads the list, so the card's own buttons carry the new revision.
    clickText('现在做一次', el('routine-list'));
    await vi.waitFor(() => expect(listCalls.length).toBeGreaterThan(1));
  });

  it('resends a schedule only when it changed, whatever order its weekdays were stored in', async () => {
    const routines: any[] = [{ id: 'routine_1', agentId: 'aeeis', name: '周报', prompt: '写周报', executionReview: 'required', status: 'active', revision: 0, webhookEnabled: false,
      trigger: { kind: 'schedule', calendar: { frequency: 'weekly', timeZone: 'Asia/Singapore', time: '09:00', daysOfWeek: [5, 1] } } }];
    const patches: any[] = [];
    const h = harness(fixture(), { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url.startsWith('/api/routines?')) return response({ routines });
      if (url === '/api/routines/routine_1' && method === 'GET') return response({ routine: routines[0], deliveries: [] });
      if (url === '/api/routines/routine_1' && method === 'PATCH') { const body = JSON.parse(request.body); patches.push(body); Object.assign(routines[0], { prompt: body.prompt, revision: routines[0].revision + 1 }); return response({ routine: routines[0] }); }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('routine-list').textContent).toContain('周报'));
    clickText('修改', el('routine-list'));
    await vi.waitFor(() => expect(el('routine-add').textContent).toBe('保存修改'));
    expect([...el('routine-weekdays').querySelectorAll<HTMLInputElement>('input:checked')].map(box => box.value)).toEqual(['1', '5']);
    fill('routine-prompt', '写周报，附上下周计划');
    el<HTMLFormElement>('routine-form').requestSubmit();
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).not.toHaveProperty('trigger');
    expect(patches[0].prompt).toBe('写周报，附上下周计划');
  });

  it('remembers that the routine list was left open', async () => {
    const h = harness(fixture(), { handler: (url) => {
      if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url.startsWith('/api/routines?')) return response({ routines: [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    expect(el<HTMLDetailsElement>('routines').open).toBe(false);
    el<HTMLDetailsElement>('routines').open = true;
    el('routines').dispatchEvent(new dom.window.Event('toggle'));
    expect(dom.window.localStorage.getItem('aeeis.routines-open')).toBe('1');
    const saved = dom.window.localStorage.getItem('aeeis.routines-open')!;
    dom.window.close();
    start(harness(fixture(), { handler: (url) => url === '/api/status' ? response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true }) : url.startsWith('/api/routines?') ? response({ routines: [] }) : undefined }).fetch,
      { local: { 'aeeis.routines-open': saved } });
    await ready();
    expect(el<HTMLDetailsElement>('routines').open).toBe(true);
  });

  it('pins, clears, and keeps a standing sentence on this person without sending it as execution authority', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    const sentence = '口径先内部确认';
    expect(el('standing-instruction').hidden).toBe(false);
    expect(el('standing-note').textContent).toContain('不可信');
    expect(el<HTMLTextAreaElement>('standing-text').value).toBe('');
    expect(el<HTMLButtonElement>('standing-save').disabled).toBe(false);
    fill('standing-text', sentence);
    el<HTMLFormElement>('standing-form').requestSubmit();
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/standing'))).toBe(true));
    expect(h.posts.find(post => post.url.endsWith('/standing'))?.body).toEqual({ expectedRevision: 1, text: sentence });
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已记住这句话'));
    fill('conversation-text', '先讨论，不改嘱咐');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(h.posts.filter(post => post.url.endsWith('/standing'))).toHaveLength(1);
    expect(JSON.stringify(messagePosts(h).at(-1)?.body)).not.toContain(sentence);
    expect(messagePosts(h).at(-1)?.body.intent).toBe('discuss');
    fill('conversation-text', '开始做这一件');
    submit();
    await vi.waitFor(() => {
      expect(messagePosts(h)).toHaveLength(2);
      expect(el('conversation-status').textContent).toContain('系统回执');
      expect(el<HTMLButtonElement>('standing-save').disabled).toBe(false);
    });
    const executed = messagePosts(h).at(-1);
    expect(executed?.body.intent).toBe('execute');
    expect(JSON.stringify(executed?.body)).not.toContain(sentence);
    expect(executed?.body.runOptions.materials ?? []).toEqual([]);
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.release"]')!.click();
    await vi.waitFor(() => {
      expect(el('entry-title').textContent).toBe('发布');
      expect(el<HTMLButtonElement>('standing-save').disabled).toBe(false);
    });
    expect(el('standing-instruction').hidden).toBe(false);
    expect(el<HTMLTextAreaElement>('standing-text').value).toBe('');
    fill('standing-text', '发布单独记住');
    el<HTMLFormElement>('standing-form').requestSubmit();
    await vi.waitFor(() => {
      expect(h.posts.filter(post => post.url.endsWith('/standing'))).toHaveLength(2);
      expect(el('conversation-status').textContent).toContain('已记住这句话');
      expect(el<HTMLButtonElement>('standing-save').disabled).toBe(false);
    });
    expect(h.posts.filter(post => post.url.endsWith('/standing')).at(-1)).toMatchObject({ url: '/api/conversations/conv_life_1/standing', body: { expectedRevision: 0, text: '发布单独记住' } });
    expect(h.view.standingInstruction).toBe(sentence);
    el('gb-new-group').click();
    expect(el('standing-instruction').hidden).toBe(true);
    el('gb-bot').click();
    await vi.waitFor(() => {
      expect(el('standing-instruction').hidden).toBe(false);
      expect(el<HTMLTextAreaElement>('standing-text').value).toBe(sentence);
      expect(el<HTMLButtonElement>('standing-clear').disabled).toBe(false);
    });
    clickText('忘掉');
    await vi.waitFor(() => {
      expect(h.posts.filter(post => post.url.endsWith('/standing')).at(-1)?.body.text).toBe('');
      expect(el<HTMLTextAreaElement>('standing-text').value).toBe('');
      expect(el('conversation-status').textContent).toContain('已忘掉这句话');
    });
    expect(h.view.standingInstruction).toBeUndefined();
    const field = el<HTMLTextAreaElement>('standing-text');
    field.focus();
    field.value = '草稿还没保存';
    el('conversation-status').textContent = '';
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已刷新'));
    expect(field.value).toBe('草稿还没保存');
    field.blur();
    el('conversation-status').textContent = '';
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已刷新'));
    expect(field.value).toBe('');
  });
  it('shows the latest delivery and places it into the standing draft only when asked', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    expect(el('last-delivery').hidden).toBe(true);
    h.view.lastDelivery = { taskId: 'task_b', taskTitle: '周报', runId, planSummary: '先列已完成的条目', artifactTitles: ['周报稿'] };
    el('conversation-status').textContent = '';
    el('conversation-refresh').click();
    await vi.waitFor(() => {
      expect(el('last-delivery').hidden).toBe(false);
      expect(el('last-delivery-copy').textContent).toBe('周报。先列已完成的条目。周报稿');
      expect(el<HTMLButtonElement>('last-delivery-pin').disabled).toBe(false);
    });
    clickText('放进嘱咐');
    expect(el<HTMLTextAreaElement>('standing-text').value).toBe('周报。先列已完成的条目。周报稿');
    expect(el('conversation-status').textContent).toContain('还没记住');
    expect(h.posts.filter(post => post.url.endsWith('/standing'))).toHaveLength(0);
    el<HTMLFormElement>('standing-form').requestSubmit();
    await vi.waitFor(() => {
      expect(h.posts.filter(post => post.url.endsWith('/standing'))).toHaveLength(1);
      expect(el('conversation-status').textContent).toContain('已记住这句话');
      expect(el<HTMLButtonElement>('standing-save').disabled).toBe(false);
    });
    expect(h.posts.find(post => post.url.endsWith('/standing'))?.body).toEqual({ expectedRevision: 1, text: '周报。先列已完成的条目。周报稿' });
    fill('conversation-text', '讨论不改嘱咐');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(h.posts.filter(post => post.url.endsWith('/standing'))).toHaveLength(1);
    expect(JSON.stringify(messagePosts(h).at(-1)?.body)).not.toContain('先列已完成的条目');
    el('gb-new-group').click();
    expect(el('last-delivery').hidden).toBe(true);
  });
  it('accepts one practice sentence from the latest delivery and keeps discussion from saving it', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    expect(el('last-delivery').hidden).toBe(true);
    expect(el('accepted-practice').hidden).toBe(true);
    h.view.lastDelivery = { taskId: 'task_b', taskTitle: '周报', runId, planSummary: '先列已完成的条目', artifactTitles: ['周报稿'] };
    el('conversation-refresh').click();
    await vi.waitFor(() => {
      expect(el('last-delivery').hidden).toBe(false);
      expect(el<HTMLTextAreaElement>('practice-text').value).toBe('周报。先列已完成的条目。周报稿');
      expect(el<HTMLButtonElement>('practice-accept').disabled).toBe(false);
    });
    fill('practice-text', '先核对栏目再交周报');
    el('practice-accept').click();
    await vi.waitFor(() => {
      expect(el('conversation-status').textContent).toContain('已收下这句做法');
      expect(el('accepted-practice').hidden).toBe(false);
      expect(el('accepted-practice-copy').textContent).toBe('先核对栏目再交周报');
      expect(el<HTMLButtonElement>('practice-accept').disabled).toBe(false);
    });
    const accepted = h.posts.find(post => post.url.endsWith('/practice'));
    expect(accepted?.body).toEqual({ expectedRevision: 1, text: '先核对栏目再交周报', runId });
    expect(accepted?.body).not.toHaveProperty('runOptions');
    fill('conversation-text', '讨论不改做法');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(h.posts.filter(post => post.url.endsWith('/practice'))).toHaveLength(1);
    expect(JSON.stringify(messagePosts(h).at(-1)?.body)).not.toContain('先核对栏目再交周报');
    await vi.waitFor(() => expect(doc().querySelector('[data-bot-id="demo.research"]')).toBeTruthy());
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.research"]')!.click();
    await vi.waitFor(() => {
      expect(el('entry-title').textContent).toBe('研究');
      expect(el<HTMLButtonElement>('conversation-send').disabled).toBe(false);
    });
    expect(el('accepted-practice').hidden).toBe(true);
    expect(el('last-delivery').hidden).toBe(true);
    el('gb-new-group').click();
    expect(el('entry-title').textContent).toBe('新建群聊');
    expect(el('accepted-practice').hidden).toBe(true);
    doc().querySelector<HTMLButtonElement>('[data-bot-id="aeeis"]')!.click();
    await vi.waitFor(() => {
      expect(el('entry-title').textContent).toBe('AEEIS');
      expect(el('accepted-practice').hidden).toBe(false);
      expect(el<HTMLButtonElement>('accepted-practice-retract').disabled).toBe(false);
    });
    clickText('撤回这句');
    await vi.waitFor(() => {
      expect(el('conversation-status').textContent).toContain('已撤回这句做法');
      expect(el('accepted-practice').hidden).toBe(true);
    });
    expect(h.posts.find(post => post.url.endsWith('/practice/retract'))?.body).toEqual({ expectedRevision: 2, claimId: 'brain_practice' });
    expect(h.view.acceptedPractice).toBeUndefined();
  });
  it('keeps a skill profile and a model on the task kind', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    expect(el('task-settings').hidden).toBe(false);
    expect(el<HTMLButtonElement>('skill-promote').disabled).toBe(true);
    h.view.lastDelivery = { taskId: 'task_b', taskTitle: '周报', runId, planSummary: '先列已完成的条目', artifactTitles: ['周报稿'] };
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(el('last-delivery').hidden).toBe(false));
    fill('task-kind', '周报');
    await vi.waitFor(() => expect(el<HTMLButtonElement>('skill-promote').disabled).toBe(false));
    el('skill-promote').click();
    await vi.waitFor(() => expect(el('skill-profile-copy').textContent).toContain('project-pulse · 1'));
    expect(h.posts.find(post => post.url.endsWith('/skill-profile'))?.body).toEqual({ expectedRevision: 1, taskKind: '周报', runId });
    el('skill-promote').click();
    await vi.waitFor(() => expect(el('skill-profile-copy').textContent).toContain('project-pulse · 2'));
    fill('skill-rollback-reason', '口径不稳');
    el('skill-rollback').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已回滚到上一版'));
    expect(el('skill-profile-copy').textContent).toContain('project-pulse · 1');
    expect(h.posts.find(post => post.url.endsWith('/skill-profile/rollback'))?.body).toEqual({ expectedRevision: 1, taskKind: '周报', reason: '口径不稳' });
    fill('task-model', 'fixture');
    el('task-model-save').click();
    await vi.waitFor(() => expect(el('task-model-copy').textContent).toContain('fixture'));
    const saved = h.posts.find(post => post.url.endsWith('/task-model'));
    expect(saved?.body).toEqual({ expectedRevision: 1, taskKind: '周报', model: 'fixture' });
    expect(saved?.body).not.toHaveProperty('runOptions');
    fill('conversation-text', '讨论不晋升');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(h.posts.filter(post => post.url.includes('/skill-profile'))).toHaveLength(3);
    expect(h.posts.filter(post => post.url.endsWith('/task-model'))).toHaveLength(1);
    expect(messagePosts(h).at(-1)?.body.taskKind).toBeUndefined();
    fill('conversation-target', '__new');
    fill('conversation-task-title', '下一版周报');
    fill('conversation-text', '按这个种类做');
    submit();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    const executed = messagePosts(h).at(-1)?.body;
    expect(executed.taskKind).toBe('周报');
    expect(executed.intent).toBe('execute');
    expect(executed.runOptions.preferredModel).toBeUndefined();
    expect(JSON.stringify(executed.runOptions)).not.toContain('fixture');
    await vi.waitFor(() => expect(doc().querySelector('[data-bot-id="demo.research"]')).toBeTruthy());
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.research"]')!.click();
    await vi.waitFor(() => expect(el<HTMLButtonElement>('conversation-send').disabled).toBe(false));
    expect(el('task-settings').hidden).toBe(false);
    expect(el('skill-profile-copy').textContent).not.toContain('project-pulse');
    el('gb-new-group').click();
    expect(el('task-settings').hidden).toBe(true);
  });
  it('lines up a later success with the saved profile and keeps that profile', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    const later = 'run_00000000-0000-4000-8000-000000000002';
    h.view.taskSettings = {
      skills: [{ claimId: 'brain_skill', taskKind: '周报', methodId: 'project-pulse', version: '1', runId, evidenceRefs: ['artifact_pulse'] }],
      models: [{ claimId: 'brain_model', taskKind: '周报', model: 'fixture' }],
      comparisons: [
        { taskKind: '周报', runId: later, taskTitle: '第二份周报', methodId: 'brief-method', version: '2', model: 'other-model', profileMethodId: 'project-pulse', profileVersion: '1', profileRunId: runId, profileModel: 'fixture', differs: true, kept: false },
        { taskKind: '纪要', runId: 'run_00000000-0000-4000-8000-000000000003', taskTitle: '一份纪要', methodId: 'project-pulse', version: '1', model: 'fixture', profileMethodId: 'project-pulse', profileVersion: '1', profileModel: 'other-model', differs: true, kept: false },
      ],
    };
    el('conversation-refresh').click();
    fill('task-kind', '纪要');
    await vi.waitFor(() => {
      expect(el('task-kind-compare').textContent).toContain('other-model');
      expect(el<HTMLButtonElement>('task-kind-propose').disabled).toBe(true);
      expect(el<HTMLButtonElement>('task-kind-keep').disabled).toBe(false);
    });
    expect(el('task-kind-compare').textContent).not.toContain('可以送去评测');
    fill('task-kind', '周报');
    await vi.waitFor(() => {
      expect(el('task-kind-compare').textContent).toContain('brief-method · 2');
      expect(el<HTMLButtonElement>('skill-promote').disabled).toBe(false);
      expect(el<HTMLButtonElement>('task-kind-keep').disabled).toBe(false);
      expect(el<HTMLButtonElement>('task-kind-propose').disabled).toBe(false);
    });
    expect(el('task-kind-compare').textContent).toContain('brief-method · 2');
    expect(el('task-kind-compare').textContent).toContain('project-pulse · 1');
    expect(el('task-kind-compare').textContent).toContain('可以送去评测');
    expect(el('task-kind-compare').textContent).toContain('不点就不动');
    el('task-kind-propose').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已送去评测'));
    expect(h.posts.find(post => post.url.endsWith('/task-kind/propose'))?.body).toEqual({ expectedRevision: 1, taskKind: '周报' });
    expect(el('task-kind-compare').textContent).toContain('候选停在 proposed');
    expect(el<HTMLButtonElement>('task-kind-propose').disabled).toBe(true);
    el('skill-promote').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已晋升这次技能'));
    expect(h.posts.find(post => post.url.endsWith('/skill-profile'))?.body).toEqual({ expectedRevision: 1, taskKind: '周报', runId: later });
    await vi.waitFor(() => expect(el<HTMLButtonElement>('task-kind-keep').disabled).toBe(false));
    el('task-kind-keep').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已留下这份档案'));
    expect(h.posts.find(post => post.url.endsWith('/task-kind/keep'))?.body).toEqual({ expectedRevision: 1, taskKind: '周报' });
    expect(el('task-kind-compare').textContent).toContain('已留下这份档案');
    expect(el<HTMLButtonElement>('task-kind-keep').disabled).toBe(true);
    fill('conversation-text', '讨论不留下');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(h.posts.filter(post => post.url.endsWith('/task-kind/keep'))).toHaveLength(1);
    expect(h.posts.filter(post => post.url.endsWith('/task-kind/propose'))).toHaveLength(1);
    expect(messagePosts(h).at(-1)?.body.taskKind).toBeUndefined();
    doc().querySelector<HTMLButtonElement>('[data-bot-id="demo.research"]')!.click();
    await vi.waitFor(() => expect(el('entry-title').textContent).toBe('研究'));
    expect(el('task-kind-compare').hidden).toBe(true);
    expect(el('task-kind-compare').textContent).not.toContain('brief-method');
  });

  it('shows this task machine and does not start it', async () => {
    const view = fixture();
    const absent = 'run_00000000-0000-4000-8000-000000000002';
    view.tasks.push({ id: 'task_c', title: '还没机器', threadId: 'thread_c', status: 'running', runId: absent, latestRunId: absent, machine: { state: 'absent', ready: false } });
    view.tasks[1] = { ...view.tasks[1]!, machine: { state: 'present', ready: true } };
    const h = harness(view);
    start(h.fetch); await ready();
    const week = doc().querySelector('[data-task-id="task_b"]')!;
    expect(week.querySelector('.conversation-machine')?.textContent).toBe('这件工作有一台机器，还在。看一眼不会执行。');
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).not.toContain('机器');
    expect(doc().querySelector('[data-task-id="task_c"]')!.textContent).toContain('这件工作还没有机器。');
    expect(doc().querySelector('[data-task-id="task_b"] button')?.textContent).not.toContain('机器');
    view.tasks[1]!.machine = { state: 'present', ready: false };
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('这件工作的机器还没准备好。看一眼不会启动它。'));
    view.tasks[1]!.machine = { state: 'released', ready: false };
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('这件工作的机器已经收掉。'));
    view.tasks[1]!.machine = { state: 'unknown', ready: false };
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('这件工作的机器记录读不出来。看一眼不会执行。'));
    expect(h.posts).toEqual([]);
    expect(h.fetch.mock.calls.some(([url]) => /sandbox|docker|ensure/.test(String(url)))).toBe(false);
    fill('conversation-text', '讨论不启动机器');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(messagePosts(h).at(-1)?.body.intent).toBe('discuss');
    expect(h.posts.every(post => !/sandbox|docker|ensure/.test(post.url))).toBe(true);
    expect(doc().querySelector('[data-task-id="task_b"]')!.textContent).toContain('这件工作的机器记录读不出来。看一眼不会执行。');
  });

  it('shows this Run steps and evidence and does not start work', async () => {
    const view = fixture();
    view.tasks[1] = { ...view.tasks[1]!, status: 'needs_approval', execution: { steps: [{ title: '核对证据', state: 'waiting' }, { title: '写下结论', state: 'waiting' }] } };
    const h = harness(view);
    start(h.fetch); await ready();
    const week = doc().querySelector('[data-task-id="task_b"]')!;
    expect(week.querySelector('.conversation-steps')?.textContent).toBe('执行步骤：核对证据 还没到 · 写下结论 还没到');
    expect(week.querySelector('.conversation-evidence')).toBeNull();
    expect(week.textContent).not.toContain('Complete task');
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).not.toContain('执行步骤');
    view.tasks[1]!.execution = { steps: [{ title: '核对证据', state: 'done' }, { title: '写下结论', state: 'current' }], evidence: ['工作区清单', '已收到补充信息'] };
    el('conversation-refresh').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-task-id="task_b"] .conversation-steps')?.textContent).toBe('执行步骤：核对证据 已完成 · 写下结论 正在做'));
    expect(doc().querySelector('[data-task-id="task_b"] .conversation-evidence')?.textContent).toBe('证据：工作区清单、已收到补充信息');
    expect(h.posts).toEqual([]);
    expect(h.fetch.mock.calls.some(([url]) => /sandbox|docker|ensure|approve/.test(String(url)))).toBe(false);
    fill('conversation-text', '讨论不推进步骤');
    el('conversation-note').click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('系统回执'));
    expect(messagePosts(h).at(-1)?.body.intent).toBe('discuss');
    expect(doc().querySelector('[data-task-id="task_b"] .conversation-steps')?.textContent).toContain('正在做');
    expect(doc().querySelector('[data-task-id="task_a"]')!.textContent).not.toContain('执行步骤');
  });

  it('keeps a saved automatic-execution choice on the select while goal schedule and run stay on required review', async () => {
    const goal = { id: 'goal_saved', title: '发布目标', status: 'active', createdAt: date };
    const plan = { id: 'plan_saved', version: 1, nodes: [{ id: 'node_ready', title: '核对发布', status: 'ready', dependsOn: [] as string[] }] };
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, taskSchedulerConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/goals/page?limit=50') return response({ goals: [goal] });
      if (url === '/api/goals/goal_saved/plans/page?limit=50') return response({ plans: [plan] });
      if (url === '/api/plans/plan_saved/scheduler') return response([]);
      if (url === '/api/goals/goal_saved/memories?limit=50') return response([]);
      if (url === '/api/plans/plan_saved/schedule' && method === 'POST') return response({ id: 'run_goal' });
      if (url === '/api/plans/plan_saved/tasks/node_ready/schedule' && method === 'POST') return response({ id: 'run_goal' });
      if (url === '/api/plans/plan_saved/tasks/node_ready/run' && method === 'POST') return response({ id: 'run_goal' });
      if (url === '/api/runs/run_goal') return response({ ...runFixture(), id: 'run_goal' });
      return undefined;
    } });
    start(h.fetch, { local: { 'aeeis.execution-review': 'yolo' } });
    await ready();
    // Goals are listed once 高级 settings is on screen.
    doc().querySelector<HTMLButtonElement>('[data-computer-tab="setup"]')!.click();
    doc().querySelector<HTMLButtonElement>('[data-settings-tab-button="advanced"]')!.click();
    await vi.waitFor(() => expect([...doc().querySelectorAll('#goals button')].map(button => button.textContent)).toEqual(expect.arrayContaining(['调度整张 DAG', '调度此任务', '直接执行此任务'])));
    expect(el<HTMLSelectElement>('execution-review').value).toBe('yolo');
    clickText('调度整张 DAG');
    clickText('调度此任务');
    clickText('直接执行此任务');
    await vi.waitFor(() => expect(h.posts.filter(post => /\/plans\/plan_saved\//.test(post.url))).toHaveLength(3));
    const goalPosts = h.posts.filter(post => /\/plans\/plan_saved\//.test(post.url));
    expect(goalPosts.map(post => post.url)).toEqual([
      '/api/plans/plan_saved/schedule',
      '/api/plans/plan_saved/tasks/node_ready/schedule',
      '/api/plans/plan_saved/tasks/node_ready/run',
    ]);
    expect(goalPosts.map(post => post.body.executionReview)).toEqual(['required', 'required', 'required']);
    expect(el<HTMLSelectElement>('execution-review').value).toBe('yolo');
  });

  it('draws a channel card only for an event the room owner actually wrote', async () => {
    const room = { id: 'room_forged', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const cited = (id: string, content: string, type: string, actorId: string, taskId: string, recordedBy?: { id: string; type: string }) => ({
      id, operation: 'publish', sequence: 1, actorType: 'principal', actorId, ...(recordedBy ? { recordedBy } : {}), owner: 'owner', type, content,
      evidenceRefs: ['conv_release', taskId, 'demo.release'], classification: 'internal', contextManifestId: 'ctx_forged',
      audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date,
    });
    const events = [
      cited('evt_editor_system', '编辑伪造的系统交接', 'system', 'member.editor', 'task_forged'),
      cited('evt_editor_message', '编辑伪造的普通消息', 'message', 'member.editor', 'task_forged'),
      cited('evt_spoofed', '冒充房主的回执', 'system', 'owner', 'task_forged', { id: 'member.editor', type: 'principal' }),
      cited('evt_owner', '房主自己的交接', 'system', 'owner', 'task_real'),
    ];
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [
      { id: 'task_forged', title: '伪造任务', threadId: 'thread_forged', status: 'discussion' },
      { id: 'task_real', title: '真实交接', threadId: 'thread_real', status: 'discussion' },
    ], messages: [] as any[], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_forged/members')) return response([{ id: 'member_editor', roomId: 'room_forged', principalId: 'member.editor', role: 'editor', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_forged/session-events')) return response({ items: events });
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const groupRow = [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'));
    expect(groupRow).toBeDefined();
    groupRow!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('房主自己的交接'));
    const row = (content: string) => [...doc().querySelectorAll<HTMLElement>('#group-transcript .group-message')].find(item => item.textContent?.includes(content));
    const editorSystem = row('编辑伪造的系统交接');
    expect(editorSystem?.querySelector('strong')?.textContent).toBe('member.editor');
    expect(editorSystem?.querySelector('.group-run-card')).toBeNull();
    expect(row('编辑伪造的普通消息')?.querySelector('.group-run-card')).toBeNull();
    const spoofed = row('冒充房主的回执');
    expect(spoofed?.querySelector('strong')?.textContent).toBe('member.editor');
    expect(spoofed?.querySelector('.group-run-card')).toBeNull();
    const owner = row('房主自己的交接');
    expect(owner?.querySelector('strong')?.textContent).toBe('记录');
    await vi.waitFor(() => expect(owner?.querySelector('.group-run-card')?.textContent).toContain('真实交接'));
    expect(owner?.querySelectorAll('.group-run-card')).toHaveLength(2);
    expect(owner?.querySelector('[data-card="task"]')?.textContent).toContain('仅讨论，未执行');
    expect(doc().querySelectorAll('.group-run-card')).toHaveLength(2);
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/messages$/.test(post.url))).toBe(false);
  });
  it('leaves an @ for a Bot that replies to that Bot, without a second discussion card', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'reply' };
    const events: any[] = [];
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (String(url).endsWith('/goals') && method === 'POST') return response({ id: 'goal_team', title: body.title, status: 'active', createdAt: date, roomId: 'room_team' });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_team' });
      if (String(url).includes('/rooms/room_team/session-events') && method === 'POST') {
        const event = { id: `evt_${events.length}`, operation: 'publish', sequence: events.length + 1, actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, evidenceRefs: body.evidenceRefs ?? [], createdAt: date };
        events.push(event);
        return response(event);
      }
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: events });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'))!.click();
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(true));
    // The note under the composer describes Bot replies, not the old 👍 receipts.
    expect(el('group-send-note').textContent).toContain('没有点名时 AEEIS 回复');
    expect(el('group-send-note').textContent).not.toContain('👍');
    el<HTMLTextAreaElement>('group-text').value = '@阿研 整理一份发布风险';
    el('group-composer').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'message' && event.content === '@阿研 整理一份发布风险')).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 300));
    // 阿研 replies and proposes on its own; the browser does not open a discussion on its thread.
    expect(events.some(event => event.content.includes('已请阿研回应'))).toBe(false);
    expect(h.posts.some(post => post.url === '/api/conversations' && post.body.agentId === bot.id)).toBe(false);
    // An undirected line gets AEEIS's reply, not a row of 👍.
    el<HTMLTextAreaElement>('group-text').value = '下周发布：查竞品、写说明';
    el('group-composer').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'message' && event.content === '下周发布：查竞品、写说明')).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(events.some(event => event.content.includes('👍'))).toBe(false);
  });
  it('shows Bots that act on their own: automatic replies, proposals, side threads and the autonomy setting', async () => {
    const room = { id: 'room_team', title: '发布协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const side = { id: 'room_side', title: '阿研 ↔ AEEIS', description: '侧线程', status: 'active', createdAt: date, updatedAt: date };
    const bot = { id: 'bot_00000001', name: '阿研', mark: 'letter', color: '#176b45', background: '阿研负责研究。', role: '研究', autonomy: 'reply' };
    const base = { operation: 'publish', owner: 'owner', classification: 'internal', contextManifestId: 'ctx_team', audienceSnapshot: { digest: 'abcdef1234567890', members: [] }, createdAt: date };
    const events = [
      { ...base, id: 'evt_ask', sequence: 1, type: 'message', actorType: 'principal', actorId: 'owner', content: '下周发布，要一份风险摘要', evidenceRefs: [], idempotencyKey: 'say-1' },
      { ...base, id: 'evt_reply', sequence: 2, type: 'message', actorType: 'agent', actorId: 'aeeis', recordedBy: { id: 'owner', type: 'principal' }, content: '我请阿研整理风险。', evidenceRefs: ['evt_ask'], idempotencyKey: 'bot-reply:evt_ask:aeeis' },
      { ...base, id: 'evt_receipt', sequence: 3, type: 'system', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议由阿研做：风险摘要', evidenceRefs: ['conv_research', 'task_risk', bot.id], idempotencyKey: 'bot-propose-receipt:evt_ask:aeeis' },
      { ...base, id: 'evt_propose', sequence: 4, type: 'task_update', actorType: 'principal', actorId: 'owner', content: 'AEEIS提议这件事：发布前要', evidenceRefs: ['conv_research', 'task_risk', 'aeeis'], idempotencyKey: 'bot-propose-mark:evt_ask:aeeis',
        taskAction: { schemaVersion: 'channel-task-action/1', kind: 'propose', conversationId: 'conv_research', taskId: 'task_risk', agentId: 'aeeis', reason: '发布前要' } },
    ];
    const research = { id: 'conv_research', title: '阿研', revision: 0, agentId: bot.id, tasks: [{ id: 'task_risk', title: '风险摘要', threadId: 'thread_risk', status: 'discussion' }], messages: [] as any[], hasEarlierMessages: false };
    const patches: any[] = [];
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/status') return response({ modelConfigured: true, botTeamConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
      if (url === '/api/rooms') return response([room, side]);
      if (url === '/api/bots' && method === 'GET') return response([bot]);
      if (url === `/api/bots/${bot.id}` && method === 'PATCH') { const body = JSON.parse(request.body); patches.push(body); Object.assign(bot, body); return response(bot); }
      if (String(url).includes('/rooms/room_team/members')) return response([{ id: 'm1', roomId: 'room_team', principalId: bot.id, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_side/members')) return response([bot.id, 'aeeis'].map((principalId, index) => ({ id: `s${index}`, roomId: 'room_side', principalId, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date })));
      if (String(url).includes('/rooms/room_side/session-events')) return response({ items: [{ ...base, id: 'evt_side', sequence: 1, type: 'message', actorType: 'agent', actorId: bot.id, content: '我先看数据再接。', evidenceRefs: [], idempotencyKey: 'handoff:evt_offer:0' }] });
      if (String(url).includes('/rooms/room_team/session-events')) return response({ items: events });
      if (url === '/api/conversations/conv_research') return response(research);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const groups = [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].map(button => button.textContent ?? '');
    expect(groups.some(text => text.includes('发布协作'))).toBe(true);
    expect(groups.some(text => text.includes('阿研 ↔ AEEIS'))).toBe(false);
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'))!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('我请阿研整理风险。'));
    const reply = [...doc().querySelectorAll<HTMLElement>('#group-transcript .group-message')].find(item => item.textContent?.includes('我请阿研整理风险。'))!;
    expect(reply.dataset.auto).toBe('true');
    expect(reply.querySelector('.bot-auto')?.textContent).toBe('自动回复');
    // The board's own mark is not repeated under the receipt, so the proposer is never shown as the doer.
    expect(el('group-transcript').textContent).not.toContain('AEEIS提议这件事');
    expect([...el('group-transcript').querySelectorAll('[data-card="handoff"] strong')].map(node => node.textContent)).toEqual(['交给阿研']);
    el('channel-board-open').click();
    await vi.waitFor(() => expect(el('channel-board').textContent).toContain('提议 · AEEIS：发布前要'));
    doc().querySelector<HTMLButtonElement>(`[data-bot-id="${bot.id}"]`)!.click();
    await vi.waitFor(() => expect(el('bot-autonomy-row').hidden).toBe(false));
    expect(el('bot-note-copy').textContent).toContain('是否自主回复');
    const select = el<HTMLSelectElement>('bot-autonomy');
    expect(select.value).toBe('reply');
    select.value = 'auto';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toMatchObject({ name: '阿研', autonomy: 'auto' });
    const threads = el<HTMLDetailsElement>('bot-side-threads');
    expect(threads.hidden).toBe(false);
    threads.open = true;
    threads.dispatchEvent(new dom.window.Event('toggle'));
    await vi.waitFor(() => expect(el('bot-side-thread-list').textContent).toContain('阿研：我先看数据再接。'));
    expect(h.posts.some(post => /\/messages$|\/runs(?:\/|$)/.test(post.url))).toBe(false);
  });
  it('claims, accepts, and remembers inside the channel without starting a run', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events = new Map<string, Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; evidenceRefs?: string[]; createdAt: string }>>();
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const goals: Array<{ id: string; title: string; status: string; createdAt: string; roomId?: string }> = [];
    const memories: Array<{ id: string; kind: string; scope: string; classification: string; content: string; source: string; confidence: number; state: string }> = [];
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', focusTaskId: undefined as string | undefined, tasks: [] as any[], messages: [] as any[], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      const roomId = decodeURIComponent(String(url).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: 'room_phase', title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const member = { id: `member_${(membersByRoom.get(roomId) ?? []).length}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomId) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response(goals);
      if (url === '/api/goals' && method === 'POST') {
        const goal = { id: 'goal_phase', title: body.title, status: 'active', createdAt: date, roomId: body.roomId };
        goals.push(goal);
        return response(goal);
      }
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_phase' });
      if (String(url).includes('/memories/') && String(url).endsWith('/correct') && method === 'POST') {
        const memory = memories.find(item => String(url).includes(item.id));
        if (memory) { memory.content = body.content; memory.state = 'active'; }
        return response(memory ?? {});
      }
      if (String(url).includes('/memories/') && String(url).endsWith('/retract') && method === 'POST') {
        const memory = memories.find(item => String(url).includes(item.id));
        if (memory) memory.state = 'retracted';
        return response(memory ?? {});
      }
      if (String(url).includes('/memories') && method === 'POST') {
        const memory = { id: `memory_${memories.length}`, kind: body.kind, scope: body.scope, classification: body.classification, content: body.content, source: body.source, confidence: body.confidence, state: 'active' };
        memories.push(memory);
        return response(memory);
      }
      if (String(url).includes('/memories')) return response(memories);
      if (String(url).includes('/session-events') && method === 'POST') {
        const list = events.get(roomId) ?? [];
        const event = { id: `evt_${list.length}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, ...(body.taskAction ? { taskAction: body.taskAction } : {}), ...(body.evidenceRefs ? { evidenceRefs: body.evidenceRefs } : {}), createdAt: date };
        list.push(event);
        events.set(roomId, list);
        return response(event);
      }
      if (String(url).includes('/session-events')) return response({ items: events.get(roomId) ?? [] });
      if (url === '/api/conversations' && method === 'POST' && body?.agentId === 'demo.release') return response(release);
      if (url === '/api/conversations/conv_release' && method !== 'POST') return response(release);
      if (url === '/api/conversations/conv_aeeis' && method !== 'POST') return response({ id: 'conv_aeeis', title: 'AEEIS', revision: 1, agentId: 'aeeis', tasks: [{ id: 'task_entry', title: '交给入口的纪要', threadId: 'thread_entry', status: 'discussion', createdAt: date }], messages: [], hasEarlierMessages: false });
      if (url === '/api/conversations/conv_release/messages' && method === 'POST') {
        const created = body.newTask ? { id: `task_new_${release.tasks.length}`, title: body.newTask.title, threadId: `thread_new_${release.tasks.length}`, status: 'discussion' } : undefined;
        if (created) release.tasks.push(created);
        const route = { status: 'routed', reason: 'new-task', taskIds: created ? [created.id] : [], candidateTaskIds: [], focusEffect: body.focus };
        release.messages.push({ id: `message_${release.messages.length}`, role: 'user', text: body.text, createdAt: date, route });
        release.revision++;
        return response({ conversation: release, message: release.messages.at(-1), response: '已记录讨论，未触发执行。' });
      }
      if (url === '/api/runs/run_pause/pause' && method === 'POST') {
        const task = release.tasks.find(item => item.id === 'task_run');
        if (task) task.status = 'paused';
        return response({ id: 'run_pause', status: 'paused' });
      }
      if (url === `/api/runs/${runId}` && method === 'GET') return response({
        id: runId, status: 'succeeded', calls: [], plans: [], artifacts: [], context: { sources: [] }, toolReceipts: [],
        modelUsage: { tokens: 7, unreportedCalls: 0 },
      });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    expect(css).toContain('#channel-inbox');
    // An open group hides AEEIS's own conversation panel, so the channel talk gets the stage.
    expect(css).toMatch(/body\.gb\.group-open #conversation-panel \{ display: none !important; \}/);
    expect(css).toContain('.attention-quick-action');
    el('gb-new-group').click();
    for (const name of ['发布', '研究']) [...doc().querySelectorAll('#group-candidates label')].find(label => label.textContent?.includes(name))?.querySelector('input')?.click();
    el<HTMLInputElement>('group-title').value = '阶段二';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(el('group-members').textContent).toContain('发布'));
    release.tasks.push(
      { id: 'task_ready', title: '待领取的对照', threadId: 'thread_ready', status: 'queued', createdAt: date },
      { id: 'task_done', title: '待验收的清单', threadId: 'thread_done', status: 'succeeded', createdAt: date, runId, latestRunId: runId, execution: { steps: [], evidence: ['清单'] } },
      { id: 'task_run', title: '正在核对', threadId: 'thread_run', status: 'running', createdAt: date, runId: 'run_pause', latestRunId: 'run_pause' },
    );
    release.tasks.push({ id: 'task_back', title: '退回的纪要', threadId: 'thread_back', status: 'discussion', createdAt: date });
    release.tasks.push({ id: 'task_up', title: '交给入口的纪要', threadId: 'thread_up', status: 'discussion', createdAt: date });
    events.set('room_phase', [
      ...['task_ready', 'task_done', 'task_run'].map(taskId => ({ id: `evt_${taskId}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: `引用 ${taskId}`, evidenceRefs: ['conv_release', taskId, 'demo.release'], createdAt: date })),
      { id: 'evt_back', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: '交给纪要', evidenceRefs: ['conv_release', 'task_back', 'demo.release'], createdAt: date },
      { id: 'evt_back_return', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'task_update', content: '退回待领取：退回的纪要', evidenceRefs: ['conv_release', 'task_back'], createdAt: date },
      { id: 'evt_up', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: '交给入口', evidenceRefs: ['conv_release', 'task_up', 'demo.release'], createdAt: date },
      { id: 'evt_up_hand', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: '已交给AEEIS，记为讨论「交给入口的纪要」。原来的事还在。', evidenceRefs: ['conv_aeeis', 'task_entry', 'aeeis', 'conv_release', 'task_up'], createdAt: date },
    ]);
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('阶段二'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('引用 task_ready'));
    el('channel-board-open').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-column="ready"]')?.textContent).toContain('待领取的对照'));
    expect(doc().querySelector('[data-column="ready"]')?.textContent).toContain('退回的纪要');
    expect(doc().querySelector('[data-column="capture"]')?.textContent).not.toContain('退回的纪要');
    expect(doc().querySelector('[data-column="capture"] [data-board-task="task_entry"]')?.textContent).toContain('交给入口的纪要');
    expect(doc().querySelector('[data-column="capture"] [data-board-task="task_entry"]')?.textContent).toContain('AEEIS');
    expect(doc().querySelector('[data-board-task="task_up"]')).toBeNull();
    const postsBefore = h.posts.length;
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_ready"]')!.click();
    clickText('领取', el('channel-task-body'));
    await vi.waitFor(() => expect(doc().querySelector('[data-column="ready"]')?.textContent).toContain('发布已领取'));
    expect(h.posts.filter(post => post.url.endsWith('/task-actions')).map(post => post.body)).toEqual([expect.objectContaining({ kind: 'claim', conversationId: 'conv_release', taskId: 'task_ready', agentId: 'demo.release' })]);
    expect(h.posts.filter(post => post.url.endsWith('/session-events') && post.body?.type === 'task_update')).toEqual([]);
    expect(h.posts.some(post => /\/runs(?:\/|$)|\/approve$|\/focus$|\/cancel$/.test(post.url))).toBe(false);
    const picker = el('channel-task-body').querySelector<HTMLSelectElement>('select')!;
    picker.value = 'demo.research';
    clickText('领取', el('channel-task-body'));
    expect(el('error').textContent).toContain('发布已领取');
    expect(h.posts.filter(post => post.url.endsWith('/task-actions') && post.body?.kind === 'claim')).toHaveLength(1);
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_done"]')!.click();
    await vi.waitFor(() => expect(el('channel-task-body').textContent).toContain('花费：7 已报告 tokens'));
    expect(el('channel-task-body').textContent).toContain('交接：交给发布');
    expect(el('channel-task-body').textContent).toContain('证据：清单');
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-revise-task]')!.value = '补上回滚';
    clickText('要求修改', el('channel-task-body'));
    await vi.waitFor(() => expect(doc().querySelector('[data-column="capture"]')?.textContent).toContain('补上回滚'));
    expect(doc().querySelector('[data-column="review"]')?.textContent).toContain('待验收的清单');
    expect(h.posts.find(post => post.url.endsWith('/messages'))?.body).toMatchObject({ focus: 'keep', intent: 'discuss' });
    expect(h.posts.find(post => post.url.endsWith('/messages'))?.body).not.toHaveProperty('runOptions');
    clickText('验收', el('channel-task-body'));
    await vi.waitFor(() => expect(doc().querySelector('[data-column="done"]')?.textContent).toContain('待验收的清单'));
    expect(doc().querySelector('[data-column="review"]')?.textContent).toContain('待验收 0');
    expect(h.posts.some(post => post.url.endsWith('/task-actions') && post.body?.kind === 'accept')).toBe(true);
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_run"]')!.click();
    const blockField = el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-block-task]')!;
    expect(blockField.placeholder).toContain('这会暂停这件 Run');
    blockField.value = '等权限';
    clickText('暂停并标成阻塞', el('channel-task-body'));
    await vi.waitFor(() => expect(doc().querySelector('[data-column="blocked"]')?.textContent).toContain('正在核对'));
    expect(el('error').textContent).toContain('已暂停「正在核对」这件 Run');
    expect(h.posts.some(post => post.url.endsWith('/pause'))).toBe(true);
    expect(el('conversation-focus').textContent).toContain('发布方案');
    for (let index = 0; index < 4; index += 1) {
      release.tasks.push({ id: `task_busy_${index}`, title: `忙碌 ${index}`, threadId: `thread_busy_${index}`, status: 'running', createdAt: date });
      events.get('room_phase')!.push({ id: `evt_busy_${index}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: `忙碌 ${index}`, evidenceRefs: ['conv_release', `task_busy_${index}`, 'demo.release'], createdAt: date });
    }
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('阶段二'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('忙碌 2'));
    el('channel-board-open').click();
    await vi.waitFor(() => expect(el('channel-board-note').textContent).toContain('发布进行中已有'));
    const beforeAssign = h.posts.filter(post => post.url.endsWith('/messages')).length;
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_ready"]')!.click();
    const assignPicker = el('channel-task-body').querySelector<HTMLSelectElement>('select')!;
    assignPicker.value = 'demo.release';
    clickText('分派', el('channel-task-body'));
    expect(el('error').textContent).toContain('进行中已有');
    expect(h.posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(beforeAssign);
    const goalsBeforeMemory = h.posts.filter(post => post.url === '/api/goals').length;
    doc().querySelector<HTMLButtonElement>('[data-bot-profile="demo.release"]')!.click();
    await vi.waitFor(() => expect(el('channel-bot-body').textContent).toContain('职责：对照发布清单'));
    expect(el('channel-bot-body').textContent).toContain('权限仍是现在这套');
    expect(el('channel-bot-body').textContent).toContain('待领取的对照');
    el('channel-memory-open').click();
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('这个频道还没有记下的事实'));
    expect(h.posts.filter(post => post.url === '/api/goals')).toHaveLength(goalsBeforeMemory);
    el<HTMLTextAreaElement>('channel-memory-text').value = '供应商只签年付';
    el<HTMLInputElement>('channel-memory-source').value = '这次讨论';
    el<HTMLFormElement>('channel-memory-form').requestSubmit();
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('供应商只签年付'));
    expect(el('channel-memory-list').textContent).toContain('来源：这次讨论');
    expect(el('channel-memory-list').textContent).toContain('内部');
    let row = el('channel-memory-list').querySelector('article')!;
    row.querySelector('textarea')!.value = '供应商改成季付';
    clickText('修正', row);
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('供应商改成季付'));
    row = el('channel-memory-list').querySelector('article')!;
    row.querySelector('input')!.value = '写错了';
    clickText('撤回', row);
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('这个频道还没有记下的事实'));
    el('channel-inbox').click();
    expect(el('error').textContent).toContain('现在没有待处理的事');
    expect(h.posts.some(post => /\/approve$|\/focus$|\/retry$/.test(post.url))).toBe(false);
    expect(h.posts.length).toBeGreaterThan(postsBefore);
  });
  it('reads handoffs past the first page of channel events', async () => {
    const first = Array.from({ length: 50 }, (_, index) => ({ id: `evt_old_${index}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'message', content: `旧消息 ${index}`, createdAt: date }));
    const later = { id: 'evt_later', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: '后面的交接', evidenceRefs: ['conv_release', 'task_later', 'demo.release'], createdAt: date };
    const room = { id: 'room_page', title: '翻页', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_later', title: '后面才记下', threadId: 'thread_later', status: 'discussion', createdAt: date }], messages: [], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_page/members')) return response([{ id: 'member_release', roomId: 'room_page', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_page/session-events')) {
        if (String(url).includes('cursor=')) return response({ items: [later] });
        if (String(url).includes('limit=50')) return response({ items: first, nextCursor: '50' });
        return response({ items: [] });
      }
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('翻页'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('后面的交接'));
    expect(el('group-transcript').textContent).not.toContain('旧消息 0');
    expect(el('group-transcript').textContent).toContain('旧消息 49');
    const earlier = doc().querySelector<HTMLButtonElement>('[data-earlier-messages]')!;
    expect(earlier.textContent).toBe('查看更早的消息 · 还有 1 条');
    earlier.click();
    expect(el('group-transcript').textContent).toContain('旧消息 0');
    expect(el('group-transcript').textContent).toContain('后面的交接');
    expect(doc().querySelector('[data-earlier-messages]')).toBeNull();
    el('channel-board-open').click();
    await vi.waitFor(() => expect(el('channel-board').textContent).toContain('后面才记下'));
    expect(el('channel-board-note').textContent).not.toContain('还有没读到的交接');
    expect(h.posts).toHaveLength(0);
  });
  it('keeps the roster after going back from an open group, through the next refresh', async () => {
    const room = { id: 'room_back', title: '回到名册', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_back/members')) return response([{ id: 'member_release', roomId: 'room_back', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_back/session-events')) return response({ items: [] });
      return undefined;
    } });
    const roomReads = () => h.fetch.mock.calls.filter(call => String(call[0]) === '/api/rooms').length;
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('回到名册'))!.click();
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(true));
    el('gb-back').click();
    expect(doc().body.classList.contains('roster-focus')).toBe(true);
    const before = roomReads();
    dom.window.dispatchEvent(new dom.window.Event('online'));
    await vi.waitFor(() => expect(roomReads()).toBeGreaterThan(before));
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(true));
    expect(doc().body.classList.contains('roster-focus')).toBe(true);
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('回到名册'))!.click();
    await vi.waitFor(() => expect(doc().body.classList.contains('roster-focus')).toBe(false));
  });

  it('keeps the group page to one line of members, two buttons and 更多, with Bot lines formatted', async () => {
    const room = { id: 'room_tidy', title: '总部', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const member = (principalId: string, role: string) => ({ id: `m_${principalId}`, roomId: 'room_tidy', principalId, role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date });
    const line = (id: string, sequence: number, actorType: string, actorId: string, content: string) => ({ id, operation: 'publish', sequence, actorType, actorId, type: 'message', content, evidenceRefs: [], createdAt: date });
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_tidy/members')) return response([member('demo.release', 'agent'), member('demo.research', 'agent'), member('member.editor', 'editor')]);
      if (String(url).includes('/rooms/room_tidy/session-events')) return response({ items: String(url).includes('limit=20') ? [] : [
        line('evt_mine', 1, 'principal', 'owner', '**原样**'), line('evt_bot', 2, 'agent', 'demo.release', '**结论**：可以发\n\n- 第一条\n\n<img src=x onerror=alert(1)>'), line('evt_other', 3, 'principal', 'member.editor', '收到')] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('总部'))!.click();
    await vi.waitFor(() => expect(doc().querySelectorAll('#group-transcript .group-message')).toHaveLength(3));
    expect(el('group-members-summary').textContent).toMatch(/^4 位 · AEEIS、.+、.+、member\.editor$/);
    expect(doc().querySelectorAll('#group-members-list li')).toHaveLength(4);
    expect(el('group-members').textContent).not.toMatch(/档案、/);
    const head = doc().querySelector('.group-head-actions')!;
    expect([...head.children].map(item => item.querySelector('summary')?.textContent ?? item.textContent)).toEqual(['任务板', '频道记忆', '更多']);
    expect(el('group-more').querySelectorAll('button')).toHaveLength(8);
    // Bot lines are formatted and safe; what a person typed stays as typed.
    const row = (id: string) => doc().querySelector<HTMLElement>(`#group-transcript [data-message-id="${id}"]`)!;
    expect(row('evt_bot').querySelector('.bot-reply-text strong')?.textContent).toBe('结论');
    expect(row('evt_bot').querySelector('img')).toBeNull();
    expect(row('evt_mine').querySelector('p')?.textContent).toBe('**原样**');
    expect([row('evt_mine'), row('evt_bot'), row('evt_other')].map(item => item.dataset.own)).toEqual(['true', undefined, undefined]);
    // 更多 closes when something in it is chosen, on a click elsewhere, and on Escape.
    const more = el<HTMLDetailsElement>('group-more');
    more.open = true; el('channel-credentials-open').click();
    expect(more.open).toBe(false);
    expect(el('channel-credentials').hidden).toBe(false);
    more.open = true; el('group-transcript').click();
    expect(more.open).toBe(false);
    more.open = true; doc().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(more.open).toBe(false);
  });

  it('still has the message box when a group is opened again after leaving it', async () => {
    const room = { id: 'room_back', title: '回来的群', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_back/members')) return response([]);
      if (String(url).includes('/rooms/room_back/session-events')) return response({ items: [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const open = async () => {
      [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('回来的群'))!.click();
      await vi.waitFor(() => expect(el('group-panel').hidden).toBe(false));
    };
    await open();
    expect(el('group-composer').hidden).toBe(false);
    // Going to the current task leaves the group, as opening one from the list does.
    doc().querySelector<HTMLButtonElement>('#command-list [data-command="current"]')!.click();
    await vi.waitFor(() => expect(el('group-panel').hidden).toBe(true));
    await open();
    expect(el('group-composer').hidden).toBe(false);
  });

  it('opens the chat clicked last, even while an earlier one is still loading', async () => {
    const room = { id: 'room_slow', title: '慢的群', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    let holding = false;
    const held: Array<() => void> = [];
    const h = harness(undefined, { handler: (url, options) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_slow/members')) return response([]);
      if (String(url).includes('/rooms/room_slow/session-events')) return response({ items: [] });
      if (url === '/api/conversations' && options?.method === 'POST') {
        const { agentId, title } = JSON.parse(options.body);
        const view = response({ id: `conv_${agentId}`, title, revision: 0, agentId, tasks: [], messages: [], hasEarlierMessages: false });
        return holding ? new Promise(resolve => held.push(() => resolve(view))) : view;
      }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    const bot = (id: string) => doc().querySelector<HTMLButtonElement>(`#chats [data-bot-id="${id}"]`)!;
    const group = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('慢的群'))!;
    group().click();
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(true));
    holding = true;
    bot('demo.release').click();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // The click shows at once, and a second one is kept instead of dropped.
    expect(bot('demo.release').getAttribute('aria-busy')).toBe('true');
    bot('demo.research').click();
    held[0]!();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]!();
    await vi.waitFor(() => expect(doc().body.classList.contains('group-open')).toBe(false));
    await vi.waitFor(() => expect(bot('demo.research').getAttribute('aria-pressed')).toBe('true'));
    expect(bot('demo.research').hasAttribute('aria-busy')).toBe(false);
    // A group picked while a Bot's chat loads stays open.
    bot('demo.release').click();
    await vi.waitFor(() => expect(held).toHaveLength(3));
    group().click();
    held[2]!();
    await vi.waitFor(() => expect(bot('demo.release').hasAttribute('aria-busy')).toBe(false));
    expect(doc().body.classList.contains('group-open')).toBe(true);
  });

  it('shows a task\'s approval once in the channel, under the latest event that cites it', async () => {
    const room = { id: 'room_once', title: '一张审批', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const cite = (id: string, sequence: number, content: string) => ({ id, operation: 'publish', sequence, actorType: 'principal', actorId: 'owner', type: 'system', content, evidenceRefs: ['conv_release', 'task_once', 'demo.release'], createdAt: date });
    const events = [cite('evt_first', 1, '交给发布'), cite('evt_second', 2, '发布提议这件事'), cite('evt_third', 3, '发布接下了')];
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_once', title: '写发布说明', threadId: 'thread_once', status: 'needs_approval', runId: 'run_once', pendingApproval: { planVersion: 1, planHash: 'hash_once', summary: '两步' }, createdAt: date }], messages: [], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_once/members')) return response([{ id: 'member_release', roomId: 'room_once', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_once/session-events')) return response({ items: String(url).includes('limit=20') ? [] : events });
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('一张审批'))!.click();
    await vi.waitFor(() => expect(doc().querySelectorAll('#group-transcript [data-card="approval"]')).toHaveLength(1));
    const items = [...doc().querySelectorAll<HTMLElement>('#group-transcript .group-message')];
    expect(items.map(item => item.querySelectorAll('[data-card="handoff"]').length)).toEqual([1, 1, 1]);
    expect(items.at(-1)!.querySelector('[data-card="approval"]')).not.toBeNull();
    expect(doc().querySelectorAll('#group-transcript [data-card="task"]')).toHaveLength(1);
  });

  it('keeps the background tick light and reads rarely-changing lists every 30 seconds', async () => {
    const h = harness();
    start(h.fetch);
    await ready();
    const tick = intervals.find(item => item.ms === 2000)!;
    const reads = (path: string) => h.fetch.mock.calls.filter(call => String(call[0]).startsWith(path)).length;
    await vi.waitFor(() => expect(reads('/api/evolution/candidates')).toBe(1));
    const runsBefore = reads('/api/runs/page');
    tick.callback();
    await vi.waitFor(() => expect(reads('/api/runs/page')).toBe(runsBefore + 1));
    await vi.waitFor(() => expect(doc().querySelector('#attention-toggle')).not.toBeNull());
    expect(reads('/api/evolution/candidates')).toBe(1);
    expect(reads('/api/collaborations/')).toBe(5);
    expect(reads('/api/agents')).toBe(1);
    const realNow = dom.window.Date.now;
    dom.window.Date.now = () => realNow() + 31_000;
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      tick.callback();
      await vi.waitFor(() => expect(reads('/api/evolution/candidates')).toBe(2));
    } finally { dom.window.Date.now = realNow; }
  });

  it('does not reread earlier channel pages on the next refresh', async () => {
    const first = Array.from({ length: 50 }, (_, index) => ({ id: `evt_old_${index}`, operation: 'publish', sequence: index + 1, actorType: 'principal', actorId: 'owner', type: 'message', content: `旧消息 ${index}`, createdAt: date }));
    const later = { id: 'evt_later', operation: 'publish', sequence: 51, actorType: 'principal', actorId: 'owner', type: 'system', content: '后面的交接', evidenceRefs: ['conv_release', 'task_later', 'demo.release'], createdAt: date };
    const arrived = { id: 'evt_new', operation: 'publish', sequence: 52, actorType: 'principal', actorId: 'owner', type: 'message', content: '新消息', createdAt: date };
    const room = { id: 'room_keep', title: '翻页保持', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_later', title: '后面才记下', threadId: 'thread_later', status: 'discussion', createdAt: date }], messages: [], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_keep/members')) return response([{ id: 'member_release', roomId: 'room_keep', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_keep/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        if (String(url).includes('cursor=51')) return response({ items: [arrived] });
        if (String(url).includes('cursor=')) return response({ items: [later] });
        if (String(url).includes('limit=50')) return response({ items: first, nextCursor: '50' });
        return response({ items: [] });
      }
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    const reads = () => h.fetch.mock.calls.map(call => String(call[0])).filter(url => url.includes('/rooms/room_keep/session-events') && !url.includes('limit=20'));
    const openRoom = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('翻页保持'))!;
    start(h.fetch);
    await ready();
    openRoom().click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('后面的交接'));
    expect(el('group-transcript').textContent).not.toContain('旧消息 0');
    expect(doc().querySelector('[data-earlier-messages]')?.textContent).toBe('查看更早的消息 · 还有 1 条');
    el('channel-board-open').click();
    await vi.waitFor(() => expect(el('channel-board').textContent).toContain('后面才记下'));
    expect(reads().filter(url => url.includes('limit=50') && !url.includes('cursor='))).toHaveLength(1);
    expect(reads().filter(url => url.includes('cursor=50'))).toHaveLength(1);
    openRoom().click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('新消息'));
    expect(el('group-transcript').textContent).toContain('后面的交接');
    expect(el('group-transcript').textContent).not.toContain('旧消息 0');
    expect(doc().querySelector('[data-earlier-messages]')?.textContent).toBe('查看更早的消息 · 还有 2 条');
    expect(reads().filter(url => url.includes('limit=50') && !url.includes('cursor='))).toHaveLength(1);
    expect(reads().filter(url => url.includes('cursor=50'))).toHaveLength(1);
    expect(reads().filter(url => url.includes('cursor=51'))).toHaveLength(1);
    expect(h.posts).toHaveLength(0);
  });
  it('applies acceptance recorded after the first event page while the board is closed', async () => {
    const handoff = { id: 'evt_handoff', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: '交给发布', evidenceRefs: ['conv_release', 'task_done', 'demo.release'], createdAt: date };
    const accepted = { taskAction: { schemaVersion: 'channel-task-action/1' as const, kind: 'accept' as const, conversationId: 'conv_release', taskId: 'task_done', acceptedRunId: runId }, id: 'evt_accept', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'task_update', content: '验收通过', evidenceRefs: ['conv_release', 'task_done', 'demo.release'], createdAt: date };
    const room = { id: 'room_accept', title: '稍后验收', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_done', title: '待验收的清单', threadId: 'thread_done', status: 'succeeded', createdAt: date, runId, latestRunId: runId, execution: { steps: [], evidence: ['清单'] } }], messages: [], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_accept/members')) return response([{ id: 'member_release', roomId: 'room_accept', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_accept/session-events')) {
        if (String(url).includes('cursor=')) return response({ items: [accepted] });
        if (String(url).includes('limit=50')) return response({ items: [handoff], nextCursor: '50' });
        return response({ items: [] });
      }
      if (url === '/api/conversations/conv_release') return response(release);
      if (url === `/api/runs/${runId}`) return response({ id: runId, status: 'succeeded', calls: [], plans: [], artifacts: [], context: { sources: [] }, toolReceipts: [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('稍后验收'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已验收'));
    expect(el('group-transcript').textContent).toContain('验收通过');
    expect(doc().querySelectorAll('#group-transcript .group-message')).toHaveLength(2);
    expect(doc().querySelector('[data-accept-task]')).toBeNull();
    expect(doc().querySelector('[data-earlier-messages]')).toBeNull();
    expect(el('channel-board').hidden).toBe(true);
    expect(h.posts).toHaveLength(0);
  });
  it('keeps transcript buttons when a refresh brings nothing new', async () => {
    const handoff = { id: 'evt_handoff', operation: 'publish', sequence: 1, actorType: 'principal', actorId: 'owner', type: 'system', content: '交给发布', evidenceRefs: ['conv_release', 'task_done', 'demo.release'], createdAt: date };
    const room = { id: 'room_still', title: '按钮还在', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_done', title: '待验收的清单', threadId: 'thread_done', status: 'succeeded', createdAt: date, runId, latestRunId: runId, execution: { steps: [], evidence: ['清单'] } }], messages: [], hasEarlierMessages: false };
    const events = [handoff];
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_still/members')) return response([{ id: 'member_release', roomId: 'room_still', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (url === '/api/goals' && method === 'POST') return response({ id: 'goal_still', title: '按钮还在', status: 'active', createdAt: date, roomId: 'room_still' });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_still' });
      if (String(url).includes('/rooms/room_still/session-events') && method === 'POST') {
        const body = request?.body ? JSON.parse(request.body) : {};
        const event = { id: `evt_${events.length}`, operation: 'publish', sequence: events.length + 1, actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, ...(body.taskAction ? { taskAction: body.taskAction } : {}), ...(body.evidenceRefs ? { evidenceRefs: body.evidenceRefs } : {}), createdAt: date };
        events.push(event);
        return response(event);
      }
      if (String(url).includes('/rooms/room_still/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        if (String(url).includes('cursor=')) return response({ items: [] });
        return response({ items: events });
      }
      if (url === '/api/conversations/conv_release') return response(release);
      if (url === `/api/runs/${runId}`) return response({ id: runId, status: 'succeeded', calls: [], plans: [], artifacts: [], context: { sources: [] }, toolReceipts: [] });
      return undefined;
    } });
    const reads = () => h.fetch.mock.calls.map(call => String(call[0])).filter(url => url.includes('/rooms/room_still/session-events') && !url.includes('limit=20'));
    const openRoom = () => [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('按钮还在'))!;
    start(h.fetch);
    await ready();
    openRoom().click();
    await vi.waitFor(() => expect(doc().querySelector('[data-accept-task]')).toBeTruthy());
    const accept = doc().querySelector<HTMLButtonElement>('[data-accept-task]')!;
    const before = reads().length;
    openRoom().click();
    await vi.waitFor(() => expect(reads().length).toBeGreaterThan(before));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(accept.isConnected).toBe(true);
    expect(doc().querySelector('[data-accept-task]')).toBe(accept);
    accept.click();
    await vi.waitFor(() => expect(el('error').textContent).toContain('已验收「待验收的清单」'));
    expect(h.posts.some(post => post.url.endsWith('/task-actions') && post.body?.kind === 'accept')).toBe(true);
  });
  it('shows the server refusal when another client claimed first', async () => {
    const handoff = { id: 'evt_handoff', operation: 'publish', sequence: 1, actorType: 'principal', actorId: 'owner', type: 'system', content: '交给发布', evidenceRefs: ['conv_release', 'task_ready', 'demo.release'], createdAt: date };
    const room = { id: 'room_race', title: '抢先领取', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_ready', title: '待领取的对照', threadId: 'thread_ready', status: 'queued', createdAt: date }], messages: [], hasEarlierMessages: false };
    const events: Array<Record<string, unknown>> = [handoff];
    const members = ['demo.release', 'demo.research'].map(principalId => ({ id: `member_${principalId}`, roomId: 'room_race', principalId, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }));
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_race/members')) return response(members);
      if (String(url).endsWith('/goals') && method === 'GET') return response([{ id: 'goal_race', title: '抢先领取', status: 'active', createdAt: date, roomId: 'room_race' }]);
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_race' });
      if (String(url).includes('/rooms/room_race/session-events') && method === 'POST') {
        const body = JSON.parse(request.body);
        const event = { id: `evt_${events.length}`, operation: 'publish', sequence: events.length + 1, actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, evidenceRefs: body.evidenceRefs ?? [], createdAt: date };
        events.push(event);
        return response(event);
      }
      if (String(url).includes('/rooms/room_race/session-events')) return response({ items: String(url).includes('cursor=') || String(url).includes('limit=20') ? [] : events });
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('抢先领取'))).toBe(true));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('抢先领取'))!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('交给发布'));
    el('channel-board-open').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-column="ready"]')?.textContent).toContain('待领取的对照'));
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_ready"]')!.click();
    events.push({ id: 'evt_other_client', operation: 'publish', sequence: 2, actorType: 'principal', actorId: 'owner', type: 'task_update', content: '领取：发布', evidenceRefs: ['conv_release', 'task_ready', 'demo.release'], createdAt: date });
    const picker = el('channel-task-body').querySelector<HTMLSelectElement>('select')!;
    picker.value = 'demo.research';
    clickText('领取', el('channel-task-body'));
    await vi.waitFor(() => expect(el('error').textContent).toContain('发布已领取'));
    expect(h.posts.filter(post => post.url.endsWith('/task-actions'))).toHaveLength(1);
    await vi.waitFor(() => expect(doc().querySelector('[data-column="ready"]')?.textContent).toContain('发布已领取'));
    expect(events.filter(event => event.type === 'task_update')).toHaveLength(1);
  });
  it('opens a long channel on its newest page and reads older messages only when asked', async () => {
    const room = { id: 'room_long', title: '很长的频道', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const message = (sequence: number) => ({ id: `evt_${sequence}`, operation: 'publish', sequence, actorType: 'principal', actorId: 'owner', type: 'message', content: `消息 ${sequence}`, evidenceRefs: [], createdAt: date });
    const all = Array.from({ length: 1_200 }, (_, index) => message(index + 1));
    const h = harness(undefined, { handler: url => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_long/members')) return response([]);
      if (String(url).includes('/rooms/room_long/session-events')) {
        const query = new URL(String(url), 'http://localhost').searchParams;
        if (query.get('limit') === '20') return response({ items: [] });
        if (query.has('cursor')) return response({ items: all.filter(event => event.sequence > Number(query.get('cursor'))).slice(0, 50) });
        const before = query.has('before') ? Number(query.get('before')) : Infinity;
        if (query.has('before') || query.has('latest')) {
          const older = all.filter(event => event.sequence < before);
          const page = older.slice(-50);
          return response({ items: page, ...(older.length > 50 ? { previousCursor: String(page[0]!.sequence) } : {}) });
        }
        return response({ items: all.slice(0, 50), nextCursor: '50' });
      }
      return undefined;
    } });
    const reads = () => h.fetch.mock.calls.map(call => String(call[0])).filter(url => url.includes('/rooms/room_long/session-events') && !url.includes('limit=20'));
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('很长的频道'))).toBe(true));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('很长的频道'))!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('消息 1200'));
    expect(el('group-transcript').textContent).toContain('消息 1151');
    expect(el('group-transcript').textContent).not.toContain('消息 1150');
    expect(reads().filter(url => !url.includes('latest=1') && !url.includes('board'))).toEqual([]);
    expect(doc().querySelector('[data-earlier-messages]')?.textContent).toBe('查看更早的消息');
    doc().querySelector<HTMLButtonElement>('[data-earlier-messages]')!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('消息 1101'));
    expect(reads().filter(url => url.includes('before=1151'))).toHaveLength(1);
    expect(el('group-transcript').textContent).toContain('消息 1200');
    expect(h.posts).toHaveLength(0);
  });
  it('says when a block pauses the run and lets channel marks be cleared', async () => {
    const room = { id: 'room_marks', title: '标注', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const goals: Array<{ id: string; title: string; status: string; createdAt: string; roomId?: string }> = [];
    const cite = (taskId: string) => ['conv_marks', taskId, 'demo.release'];
    const mark = (id: string, type: string, content: string, taskId: string) => ({ id, operation: 'publish', actorType: 'principal', actorId: 'owner', type, content, evidenceRefs: cite(taskId), createdAt: date });
    const events = [
      mark('evt_run', 'system', '交给正在核对', 'task_run'),
      mark('evt_note', 'system', '交给只记一笔', 'task_note'),
      mark('evt_cancel', 'system', '交给频道取消', 'task_cancel'),
      mark('evt_live', 'system', '交给已经在跑', 'task_live'),
      mark('evt_cancel_mark', 'task_update', '取消：先取消', 'task_cancel'),
      mark('evt_live_cancel', 'task_update', '取消：旧记录', 'task_live'),
      mark('evt_live_block', 'task_update', '阻塞：旧原因', 'task_live'),
    ];
    const release = { id: 'conv_marks', title: '发布', revision: 0, agentId: 'demo.release', tasks: [
      { id: 'task_run', title: '正在核对', threadId: 'thread_run', status: 'running', createdAt: date, runId: 'run_pause', latestRunId: 'run_pause' },
      { id: 'task_note', title: '只记一笔', threadId: 'thread_note', status: 'discussion', createdAt: date },
      { id: 'task_cancel', title: '频道取消', threadId: 'thread_cancel', status: 'discussion', createdAt: date },
      { id: 'task_live', title: '已经在跑', threadId: 'thread_live', status: 'running', createdAt: date, runId: 'run_live', latestRunId: 'run_live' },
    ], messages: [] as any[], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_marks/members')) return response([{ id: 'member_release', roomId: 'room_marks', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).endsWith('/goals') && method === 'GET') return response(goals);
      if (url === '/api/goals' && method === 'POST') {
        const goal = { id: 'goal_marks', title: body.title, status: 'active', createdAt: date, roomId: body.roomId };
        goals.push(goal);
        return response(goal);
      }
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_marks' });
      if (String(url).includes('/session-events') && method === 'POST') {
        events.push({ id: `evt_${events.length}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, ...(body.taskAction ? { taskAction: body.taskAction } : {}), ...(body.evidenceRefs ? { evidenceRefs: body.evidenceRefs } : {}), createdAt: date });
        return response(events.at(-1));
      }
      if (String(url).includes('/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        return response({ items: events });
      }
      if (url === '/api/conversations/conv_marks') return response(release);
      if (url === '/api/runs/run_pause/pause' && method === 'POST') {
        const task = release.tasks.find(item => item.id === 'task_run');
        if (task) task.status = 'paused';
        return response({ id: 'run_pause', status: 'paused' });
      }
      if ((url === '/api/runs/run_pause' || url === '/api/runs/run_live') && method === 'GET') return response({ id: 'run_live', status: 'running', calls: [], plans: [], artifacts: [], context: { sources: [] }, toolReceipts: [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('标注'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('交给已经在跑'));
    el('channel-board-open').click();
    await vi.waitFor(() => expect(doc().querySelector('[data-column="doing"]')?.textContent).toContain('已经在跑'));
    const liveCard = doc().querySelector<HTMLButtonElement>('[data-board-task="task_live"]')!;
    expect(liveCard.textContent).not.toContain('已在频道里取消');
    expect(liveCard.textContent).not.toContain('阻塞：');
    expect(liveCard.closest('[data-column]')?.getAttribute('data-column')).toBe('doing');
    liveCard.click();
    const lines = () => [...el('channel-task-body').querySelectorAll('small')].map(item => item.textContent ?? '');
    expect(lines().some(line => line.startsWith('频道里还留着阻塞说明：旧原因'))).toBe(true);
    expect(lines().some(line => line.startsWith('阻塞：'))).toBe(false);
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-unblock-task]')!.value = '已经继续';
    clickText('解除阻塞', el('channel-task-body'));
    await vi.waitFor(() => expect(lines().some(line => line.startsWith('频道里还留着阻塞说明：'))).toBe(false));
    expect(el('error').textContent).toContain('已解除「已经在跑」的阻塞说明');
    expect(el('error').textContent).toContain('这件 Run 仍在执行');
    expect(lines().some(line => line.startsWith('阻塞：'))).toBe(false);
    expect(lines().some(line => line.startsWith('交接：') && line.includes('解除阻塞：已经继续'))).toBe(true);
    expect(h.posts.some(post => /\/pause$|\/resume$/.test(post.url))).toBe(false);
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-restore-task]')!.value = '记录过时';
    clickText('撤回频道里的取消', el('channel-task-body'));
    await vi.waitFor(() => expect(el('channel-task-body').querySelector('[data-restore-submit]')).toBeNull());
    expect(doc().querySelector('[data-board-task="task_live"]')?.textContent).not.toContain('已在频道里取消');
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_run"]')!.click();
    expect(el('channel-task-body').querySelector('textarea[data-block-task]')?.getAttribute('placeholder')).toContain('这会暂停这件 Run');
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-block-task]')!.value = '等权限';
    clickText('暂停并标成阻塞', el('channel-task-body'));
    await vi.waitFor(() => expect(lines().some(line => line.startsWith('阻塞：等权限'))).toBe(true));
    expect(el('error').textContent).toContain('已暂停「正在核对」这件 Run');
    expect(h.posts.filter(post => post.url.endsWith('/pause'))).toHaveLength(1);
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-unblock-task]')!.value = '原因记错';
    clickText('解除阻塞', el('channel-task-body'));
    await vi.waitFor(() => expect(lines().some(line => line === '需要你')).toBe(true));
    expect(lines().some(line => line.startsWith('阻塞：'))).toBe(false);
    expect(el('error').textContent).toContain('这件 Run 仍是已暂停');
    expect(h.posts.some(post => post.url.endsWith('/resume'))).toBe(false);
    const pauses = h.posts.filter(post => post.url.endsWith('/pause')).length;
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_note"]')!.click();
    expect(el('channel-task-body').querySelector('textarea[data-block-task]')?.getAttribute('placeholder')).toContain('这次只记在频道里');
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-block-task]')!.value = '只是说明';
    clickText('标成阻塞', el('channel-task-body'));
    await vi.waitFor(() => expect(lines().some(line => line.startsWith('阻塞：只是说明'))).toBe(true));
    expect(el('error').textContent).toContain('这次只记在频道里');
    expect(h.posts.filter(post => post.url.endsWith('/pause'))).toHaveLength(pauses);
    const noteCard = doc().querySelector<HTMLButtonElement>('[data-board-task="task_note"]')!;
    expect(noteCard.closest('[data-column]')?.getAttribute('data-column')).toBe('blocked');
    expect(noteCard.textContent).toContain('阻塞：只是说明');
    expect(doc().querySelector('[data-column="capture"]')?.textContent).not.toContain('只记一笔');
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_cancel"]')!.click();
    expect(doc().querySelector('[data-board-task="task_cancel"]')?.textContent).toContain('已在频道里取消');
    el('channel-task-body').querySelector<HTMLTextAreaElement>('textarea[data-restore-task]')!.value = '还要做';
    clickText('撤回频道里的取消', el('channel-task-body'));
    await vi.waitFor(() => expect(doc().querySelector('[data-column="capture"]')?.textContent).toContain('频道取消'));
    expect(doc().querySelector('[data-board-task="task_cancel"]')?.textContent).not.toContain('已在频道里取消');
    expect(h.posts.some(post => /\/runs\/[^/]+\/cancel$|\/approve$|\/focus$/.test(post.url))).toBe(false);
  });
  it('leaves AEEIS\'s own executor off the bot list', async () => {
    const agent = (agentId: string, name: string, owner: string) => ({ agentId, status: 'admitted', card: { name, owner, capabilities: [] as string[], cardVersion: '1' }, discoveredAt: date, reputation: { samples: 0, dimensions: {} } });
    const h = harness(undefined, { handler: url => url === '/api/agents?limit=50' ? response([agent('aeeis.executor.claude-code', 'Claude Code', 'aeeis'), agent('bot.cto', 'cto', 'owner')]) : undefined });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(doc().querySelector('#chats [data-bot-id="bot.cto"]')).not.toBeNull());
    expect(doc().querySelector('#chats [data-bot-id="aeeis.executor.claude-code"]')).toBeNull();
    expect(el('chats').textContent).not.toContain('Claude Code');
  });
  it('counts in-progress channel work by bot id when display names match', async () => {
    const agent = (agentId: string) => ({ agentId, status: 'admitted', card: { name: '同名', owner: 'owner', capabilities: [] as string[], cardVersion: '1' }, discoveredAt: date, reputation: { samples: 0, dimensions: {} } });
    const tasks = [
      ...[0, 1, 2, 3].flatMap(index => [
        { id: `task_one_${index}`, title: `甲 ${index}`, threadId: `thread_one_${index}`, status: 'running', createdAt: date },
        { id: `task_two_${index}`, title: `乙 ${index}`, threadId: `thread_two_${index}`, status: 'running', createdAt: date },
      ]),
      { id: 'task_ready', title: '待分派', threadId: 'thread_ready', status: 'queued', createdAt: date },
    ];
    const cited = (taskId: string, agentId: string) => ({ id: `evt_${taskId}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: taskId, evidenceRefs: ['conv_same', taskId, agentId], createdAt: date });
    const events = [
      ...[0, 1, 2, 3].flatMap(index => [cited(`task_one_${index}`, 'bot.one'), cited(`task_two_${index}`, 'bot.two')]),
      cited('task_ready', 'bot.one'),
    ];
    const view = { id: 'conv_same', title: '同名', revision: 0, agentId: 'bot.one', tasks, messages: [], hasEarlierMessages: false };
    const room = { id: 'room_same', title: '同名计数', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const member = (principalId: string) => ({ id: `member_${principalId}`, roomId: 'room_same', principalId, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date });
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/agents?limit=50') return response([agent('bot.one'), agent('bot.two')]);
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_same/members')) return response([member('bot.one'), member('bot.two')]);
      if (String(url).includes('/rooms/room_same/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        return response({ items: events });
      }
      if (url === '/api/conversations/conv_same') return response(view);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('同名计数'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('task_ready'));
    el('channel-board-open').click();
    await vi.waitFor(() => expect(el('channel-board-note').textContent).toContain('同名进行中已有 4'));
    expect(el('channel-board-note').textContent).not.toContain('已有 8');
    doc().querySelector<HTMLButtonElement>('[data-board-task="task_ready"]')!.click();
    const picker = el('channel-task-body').querySelector<HTMLSelectElement>('select')!;
    picker.value = 'bot.one';
    clickText('分派', el('channel-task-body'));
    expect(el('error').textContent).toContain('同名进行中已有 4');
    expect(el('error').textContent).not.toContain('已有 8');
    picker.value = 'bot.two';
    clickText('分派', el('channel-task-body'));
    expect(el('error').textContent).toContain('同名进行中已有 4');
    expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(false);
  });
  it('reads channel memory without creating a goal', async () => {
    const room = { id: 'room_mem', title: '空记忆', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const goals: Array<{ id: string; title: string; status: string; createdAt: string; roomId?: string }> = [];
    const memories: Array<{ id: string; kind: string; scope: string; classification: string; content: string; source: string; confidence: number; state: string }> = [];
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_mem/members')) return response([]);
      if (String(url).includes('/rooms/room_mem/session-events')) return response({ items: [] });
      if (String(url).endsWith('/goals') && method === 'GET') return response(goals);
      if (url === '/api/goals' && method === 'POST') {
        const goal = { id: 'goal_mem', title: body.title, status: 'active', createdAt: date, roomId: body.roomId };
        goals.push(goal);
        return response(goal);
      }
      if (String(url).includes('/memories') && method === 'POST') {
        const memory = { id: 'memory_mem', kind: body.kind, scope: body.scope, classification: body.classification, content: body.content, source: body.source, confidence: body.confidence, state: 'active' };
        memories.push(memory);
        return response(memory);
      }
      if (String(url).includes('/memories')) return response(memories);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('空记忆'))?.click();
    await vi.waitFor(() => expect(el('group-thread-empty').hidden).toBe(false));
    el('channel-memory-open').click();
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('这个频道还没有记下的事实'));
    expect(h.posts.filter(post => post.url === '/api/goals')).toHaveLength(0);
    el<HTMLTextAreaElement>('channel-memory-text').value = '供应商只签年付';
    el<HTMLFormElement>('channel-memory-form').requestSubmit();
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('供应商只签年付'));
    expect(h.posts.filter(post => post.url === '/api/goals')).toHaveLength(1);
    expect(h.posts.some(post => String(post.url).includes('/memories'))).toBe(true);
  });
  it('replays who handed what to whom, not who wrote the record', async () => {
    const now = new Date().toISOString();
    const refs = (agent: string) => ['conv_research', 'task_risk', agent];
    const action = (kind: string, agentId: string) => ({ schemaVersion: 'channel-task-action/1', kind, conversationId: 'conv_research', taskId: 'task_risk', agentId });
    const base = { operation: 'publish', actorType: 'principal', actorId: 'owner', createdAt: now };
    const events = [
      { ...base, id: 'evt_ask', type: 'system', content: '已请研究回应', evidenceRefs: refs('demo.research'), idempotencyKey: 'group-ask' },
      { ...base, id: 'evt_receipt', type: 'system', content: '研究提议：风险摘要', evidenceRefs: refs('demo.research'), idempotencyKey: 'bot-propose-receipt:evt_ask:demo.research' },
      { ...base, id: 'evt_propose', type: 'task_update', content: '研究提议这件事', evidenceRefs: refs('demo.research'), idempotencyKey: 'bot-propose-mark:evt_ask:demo.research', taskAction: action('propose', 'demo.research') },
      { ...base, id: 'evt_offer', type: 'task_update', content: '交接中：交给 发布', evidenceRefs: refs('demo.release'), idempotencyKey: 'bot-handoff:evt_ask:demo.research', taskAction: action('offer', 'demo.release') },
      { ...base, id: 'evt_transfer', type: 'task_update', content: '转交给 发布', evidenceRefs: refs('demo.release'), idempotencyKey: 'handoff-end:evt_offer', taskAction: action('transfer', 'demo.release') },
      { ...base, id: 'evt_line', type: 'system', content: '发布接下了「风险摘要」（来自研究）。', evidenceRefs: refs('demo.release'), idempotencyKey: 'handoff-line:evt_offer' },
    ];
    const room = { id: 'room_hops', title: '谁交给谁', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const research = { id: 'conv_research', title: '研究', revision: 0, agentId: 'demo.research', tasks: [{ id: 'task_risk', title: '风险摘要', threadId: 'thread_risk', status: 'discussion', createdAt: now }], messages: [], hasEarlierMessages: false };
    const member = (principalId: string) => ({ id: `member_${principalId}`, roomId: 'room_hops', principalId, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date });
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_hops/members')) return response([member('demo.research'), member('demo.release')]);
      if (String(url).includes('/rooms/room_hops/session-events')) return response({ items: String(url).includes('limit=20') ? [] : events });
      if (url === '/api/conversations/conv_research') return response(research);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('谁交给谁'))!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('发布接下了'));
    el('channel-studio-open').click();
    await vi.waitFor(() => expect(el('studio-replay-caption').textContent).toContain('可以回放 2 次交接'));
    doc().body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(el('studio-replay-caption').textContent).toContain('1 / 2 · 你 → 研究');
    doc().body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(el('studio-replay-caption').textContent).toContain('2 / 2 · 研究 → 发布');
  });
  it('shows the channel studio without executing', async () => {
    const now = new Date().toISOString();
    const handoff = { id: 'evt_handoff', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'system', content: '交给发布', evidenceRefs: ['conv_release', 'task_run', 'demo.release'], createdAt: now };
    const blocked = { id: 'evt_block', operation: 'publish', actorType: 'principal', actorId: 'owner', type: 'task_update', content: '阻塞：等权限', evidenceRefs: ['conv_release', 'task_run', 'demo.release'], createdAt: now };
    const room = { id: 'room_studio', title: '工作室房间', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [{ id: 'task_run', title: '正在核对', threadId: 'thread_run', status: 'running', createdAt: now, runId: 'run_pause', latestRunId: 'run_pause' }], messages: [], hasEarlierMessages: false };
    const h = harness(undefined, { handler: (url) => {
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_studio/members')) return response([{ id: 'member_release', roomId: 'room_studio', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_studio/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        return response({ items: [handoff, blocked] });
      }
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    expect(css).toContain('#channel-studio-stage { display: none; }');
    expect(css).toContain('prefers-reduced-motion: no-preference');
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('工作室房间'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('交给发布'));
    el('channel-studio-open').click();
    await vi.waitFor(() => expect(el('channel-studio-body').textContent).toContain('工位区'));
    const stage = el('channel-studio-body');
    expect(stage.textContent).toContain('发布');
    expect(stage.textContent).toContain('执行中');
    expect(stage.textContent).toContain('1 人在忙 · 1 人空闲');
    expect(stage.querySelector('caption')?.textContent).toBe('团队状态');
    expect(el('studio-replay-caption').textContent).toContain('可以回放 1 次交接');
    expect(el('channel-studio-body').textContent).not.toContain('阻塞：');
    clickText('关系网', el('channel-studio'));
    expect(el('channel-studio-body').textContent).toContain('你 → 发布');
    expect(el('channel-studio-body').textContent).toContain('1 次 · 单向');
    const graph = doc().querySelector<HTMLButtonElement>('[data-studio-view="graph"]')!;
    const space = new dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    graph.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    expect(el('studio-play').textContent).toBe('回放');
    expect(el('studio-replay-caption').textContent).not.toContain('交给发布');
    doc().body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(el('studio-replay-caption').textContent).toContain('1 / 1');
    expect(el('studio-replay-caption').textContent).toContain('交给发布');
    el('studio-next').click();
    expect(el('studio-replay-caption').textContent).toContain('1 / 1');
    el<HTMLInputElement>('studio-privacy').click();
    expect(el('studio-replay-caption').textContent).toContain('在协作');
    expect(el('studio-replay-caption').textContent).not.toContain('交给发布');
    expect(el('channel-studio-body').textContent).not.toContain('交给发布');
    doc().querySelector<HTMLButtonElement>('[data-studio-view="floor"]')!.click();
    doc().querySelector<HTMLButtonElement>('[data-studio-person="demo.release"]')!.click();
    await vi.waitFor(() => expect(el('channel-bot-title').textContent).toBe('发布的档案'));
    expect(el('channel-bot-body').textContent).toContain('职责：对照发布清单');
    expect(h.posts.some(post => /\/approve$|\/focus$|\/practice$|\/messages$|\/runs(?:\/|$)/.test(post.url))).toBe(false);
    expect(h.posts).toHaveLength(0);
  });
  it('summarizes the channel and keeps teaching on the channel', async () => {
    const nowDate = new Date();
    const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - (weekStart.getDay() === 0 ? 6 : weekStart.getDay() - 1));
    const now = nowDate.toISOString();
    const beforeToday = new Date(todayStart.getTime() - 60_000).toISOString();
    const beforeWeek = new Date(weekStart.getTime() - 60_000).toISOString();
    const beforeTodayInWeek = Date.parse(beforeToday) >= weekStart.getTime();
    const cite = (taskId: string) => ['conv_release', taskId, 'demo.release'];
    const mark = (id: string, type: string, content: string, taskId: string, createdAt = now) => ({ id, operation: 'publish', actorType: 'principal', actorId: 'owner', type, content, evidenceRefs: cite(taskId), createdAt });
    const events = [
      mark('evt_run', 'system', '交给发布', 'task_run'),
      mark('evt_block', 'system', '交给待确认', 'task_block'),
      mark('evt_block_note', 'task_update', '阻塞：等权限', 'task_block'),
      mark('evt_block_again', 'task_update', '阻塞：又卡在定价', 'task_block'),
      mark('evt_done', 'task_update', '验收通过', 'task_done'),
      mark('evt_yesterday', 'system', '昨天的交接', 'task_old', beforeToday),
      mark('evt_lastweek', 'system', '上周的交接', 'task_older', beforeWeek),
    ];
    const weekHandoffs = 2 + (beforeTodayInWeek ? 1 : 0);
    const room = { id: 'room_digest', title: '复盘房间', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const goals: Array<{ id: string; title: string; status: string; createdAt: string; roomId?: string }> = [];
    const memories: Array<{ id: string; kind: string; scope: string; classification: string; content: string; source: string; confidence: number; state: string }> = [
      { id: 'memory_hand', kind: 'fact', scope: 'project', classification: 'internal', content: '手填的事实', source: '团队规则（手填来源）', confidence: 1, state: 'active' },
    ];
    const release = { id: 'conv_release', title: '发布', revision: 0, agentId: 'demo.release', tasks: [
      { id: 'task_run', title: '正在核对', threadId: 'thread_run', status: 'running', createdAt: now },
      { id: 'task_block', title: '等权限的事', threadId: 'thread_block', status: 'discussion', createdAt: now },
      { id: 'task_done', title: '待验收的清单', threadId: 'thread_done', status: 'succeeded', createdAt: now },
    ], messages: [], hasEarlierMessages: false };
    const digestQueries: string[] = [];
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/rooms') return response([room]);
      if (String(url).includes('/rooms/room_digest/members')) return response([{ id: 'member_release', roomId: 'room_digest', principalId: 'demo.release', role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date }]);
      if (String(url).includes('/rooms/room_digest/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        return response({ items: events });
      }
      if (String(url).endsWith('/goals') && method === 'GET') return response(goals);
      if (url === '/api/goals' && method === 'POST') {
        const goal = { id: 'goal_digest', title: body.title, status: 'active', createdAt: date, roomId: body.roomId };
        goals.push(goal);
        return response(goal);
      }
      if (String(url).includes('/memories') && method === 'POST') {
        const memory = { id: `memory_${memories.length}`, kind: body.kind, scope: body.scope, classification: body.classification, content: body.content, source: body.source, confidence: body.confidence, state: 'active' };
        memories.push(memory);
        return response(memory);
      }
      if (String(url).includes('/memories')) return response(memories);
      if (String(url).startsWith('/api/rooms/room_digest/digest?')) { digestQueries.push(String(url)); return response({ runs: 2, runTimeMs: 90 * 60_000, cycleMs: 3 * 3_600_000, accepted: 1, tokens: 12345, moneyUsd: 0.4123, credits: 3, unreportedCalls: 1 }); }
      if (url === '/api/conversations/conv_release') return response(release);
      return undefined;
    } });
    start(h.fetch);
    await ready();
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('复盘房间'))?.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('交给发布'));
    el('channel-digest-open').click();
    await vi.waitFor(() => expect(el('channel-digest-body').textContent).toContain(`本周：交接 ${weekHandoffs}，阻塞 1，完成 1。现在需要你 1。`));
    await vi.waitFor(() => expect(el('channel-digest-body').textContent).toContain('耗时：2 件 Run 执行了 1.5 小时，验收的事从开口到验收中位 3.0 小时。花费：12,345 tokens · 约 $0.41 · 工具 3 credits（1 次调用没报用量，没算进去）。'));
    const weekQuery = new URL(`http://localhost${digestQueries.at(-1)}`).searchParams;
    expect(new Date(weekQuery.get('from')!).getDay()).toBe(1);
    expect(new Date(weekQuery.get('from')!).getHours()).toBe(0);
    expect(el('channel-digest-body').textContent).not.toContain('上周的交接');
    expect(el('channel-rule-list').textContent).toContain('这个频道还没有团队规则');
    expect(el('channel-rule-list').textContent).not.toContain('手填的事实');
    expect(h.posts.filter(post => post.url === '/api/goals')).toHaveLength(0);
    clickText('今日', el('channel-digest'));
    expect(el('channel-digest-body').textContent).toContain('今日：交接 2，阻塞 1，完成 1。现在需要你 1。');
    expect(el('channel-digest-body').textContent).not.toContain('昨天的交接');
    el<HTMLTextAreaElement>('channel-rule-text').value = '发布风险必须先查变更记录';
    el<HTMLFormElement>('channel-rule-form').requestSubmit();
    await vi.waitFor(() => expect(el('channel-rule-list').textContent).toContain('发布风险必须先查变更记录'));
    expect(el('channel-rule-list').textContent).toContain('来源：团队规则');
    expect(el('channel-rule-list').textContent).not.toContain('手填的事实');
    expect(h.posts.filter(post => post.url === '/api/goals')).toHaveLength(1);
    el('channel-memory-open').click();
    await vi.waitFor(() => expect(el('channel-memory-list').textContent).toContain('手填的事实'));
    el<HTMLTextAreaElement>('channel-memory-text').value = '另一条事实';
    el<HTMLInputElement>('channel-memory-source').value = '团队规则（手填来源）';
    el<HTMLFormElement>('channel-memory-form').requestSubmit();
    expect(el('error').textContent).toContain('这条请换一个来源');
    expect(h.posts.filter(post => String(post.url).includes('/memories'))).toHaveLength(1);
    expect(h.posts.find(post => String(post.url).includes('/memories'))?.body).toMatchObject({ kind: 'decision', scope: 'project', classification: 'internal', source: '团队规则', content: '发布风险必须先查变更记录' });
    el('channel-teach-open').click();
    await vi.waitFor(() => expect(el('channel-teach-saved').textContent).toContain('这个频道还没有带教草案'));
    el<HTMLSelectElement>('channel-teach-person').value = 'demo.release';
    el<HTMLTextAreaElement>('channel-teach-steps').value = '先对照清单\n再写回滚';
    el('channel-teach-draft').click();
    expect(el('channel-teach-preview').textContent).toContain('先对照清单');
    expect(el('channel-teach-preview').textContent).toContain('再写回滚');
    el('channel-teach-save').click();
    await vi.waitFor(() => expect(el('channel-teach-saved').textContent).toContain('来源：带教：发布'));
    expect(el('error').textContent).toContain('只影响这个频道');
    expect(h.posts.filter(post => String(post.url).includes('/memories')).map(post => post.body.source)).toEqual(['团队规则', '带教：发布']);
    el('channel-teach-profile').click();
    expect(el('error').textContent).toContain('这个人还没有自己的对话');
    expect(h.posts.some(post => post.url.endsWith('/practice') || post.url.endsWith('/messages') || /\/approve$|\/runs(?:\/|$)/.test(post.url))).toBe(false);
  });
  it('reuses the roster and records why a newcomer is added', async () => {
    const rooms: Array<{ id: string; title: string; description?: string; status: string; createdAt: string; updatedAt: string }> = [];
    const events: Array<{ id: string; operation: string; actorType: string; actorId: string; type: string; content: string; createdAt: string }> = [];
    const membersByRoom = new Map<string, Array<{ id: string; roomId: string; principalId: string; role: string; status: string; invitedBy: string; createdAt: string; updatedAt: string }>>();
    const roomIdOf = (requestUrl: string) => decodeURIComponent(String(requestUrl).match(/\/rooms\/([^/?]+)/)?.[1] ?? '');
    const h = harness(undefined, { handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/rooms' && method === 'POST') {
        const room = { id: `room_reuse_${rooms.length}`, title: body.title, description: body.description, status: 'active', createdAt: date, updatedAt: date };
        rooms.unshift(room);
        return response(room);
      }
      if (url === '/api/rooms') return response(rooms);
      if (String(url).endsWith('/members') && method === 'POST') {
        const roomId = roomIdOf(String(url));
        const member = { id: `member_${membersByRoom.get(roomId)?.length ?? 0}`, roomId, principalId: body.principalId, role: body.role, status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date };
        membersByRoom.set(roomId, [...(membersByRoom.get(roomId) ?? []), member]);
        return response(member);
      }
      if (String(url).endsWith('/members')) return response(membersByRoom.get(roomIdOf(String(url))) ?? []);
      if (String(url).endsWith('/goals') && method === 'GET') return response([]);
      if (url === '/api/goals' && method === 'POST') return response({ id: 'goal_reuse', title: body.title, status: 'active', createdAt: date, roomId: body.roomId });
      if (String(url).includes('/context-manifests')) return response({ id: 'ctx_reuse' });
      if (String(url).includes('/session-events') && method === 'POST') {
        const event = { id: `evt_${events.length}`, operation: 'publish', actorType: 'principal', actorId: 'owner', type: body.type, content: body.content, createdAt: date };
        events.push(event);
        return response(event);
      }
      if (String(url).includes('/session-events')) {
        if (String(url).includes('limit=20')) return response({ items: [] });
        return response({ items: events });
      }
      return undefined;
    } });
    start(h.fetch);
    await ready();
    el('gb-new-group').click();
    expect(el('group-proposal').textContent).toContain('AEEIS 担任 PM');
    expect(el('group-proposal').textContent).toContain('优先复用名单里已有的人');
    el('group-reuse').click();
    const release = [...doc().querySelectorAll('#group-candidates label')].find(label => label.textContent?.includes('发布'));
    expect(release?.querySelector('input')?.checked).toBe(true);
    expect(el('group-proposal').textContent).toContain('复用发布、研究、纪要');
    const reason = el<HTMLInputElement>('group-newcomer-reason');
    reason.value = '现有的人没有发布权限';
    reason.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(el('group-proposal').textContent).toContain('原因已写下');
    el<HTMLInputElement>('group-title').value = '只复用';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('只复用'));
    expect(h.posts.some(post => post.body?.type === 'system')).toBe(false);
    el('gb-new-group').click();
    el('group-reuse').click();
    const nextReason = el<HTMLInputElement>('group-newcomer-reason');
    nextReason.value = '现有的人没有发布权限';
    el<HTMLInputElement>('group-person').value = 'member.editor';
    el('group-add-person').click();
    expect(el('group-proposal').textContent).toContain('名单以外：member.editor');
    el<HTMLInputElement>('group-title').value = '复用这一组';
    el<HTMLFormElement>('group-create').requestSubmit();
    await vi.waitFor(() => expect(h.posts.some(post => post.body?.type === 'system' && String(post.body?.content).includes('分工：AEEIS 担任 PM'))).toBe(true));
    const division = h.posts.find(post => post.body?.type === 'system');
    expect(division?.body.content).toContain('复用发布、研究、纪要');
    expect(division?.body.content).toContain('名单以外的人：member.editor');
    expect(division?.body.content).toContain('原因：现有的人没有发布权限');
    expect(division?.body.content).not.toContain('创建前已确认');
    expect(division?.body).not.toHaveProperty('evidenceRefs');
    expect(h.posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(0);
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('分工：AEEIS 担任 PM'));
  });
});


describe('频道防噪设置和摘要卡', () => {
  it('读取和保存频道设置，隐藏待摘要原文，展开摘要再读完整列表', async () => {
    const room = { id: 'room_noise', title: '安静协作', description: '群聊', status: 'active', createdAt: date, updatedAt: date };
    const original = { audienceSnapshot: { digest: 'audience', members: [] }, id: 'evt_original', roomId: room.id, sequence: 1, operation: 'publish', actorType: 'agent', actorId: 'demo.release', type: 'message', content: `进展预览${'详细记录'.repeat(60)}原文末尾`, evidenceRefs: [], createdAt: date, botDelivery: { mode: 'digest' } };
    const digest = { audienceSnapshot: { digest: 'audience', members: [] }, id: 'evt_digest', roomId: room.id, sequence: 2, operation: 'publish', actorType: 'system', actorId: 'aeeis', type: 'digest', content: '已合并 1 条', evidenceRefs: [], createdAt: date, digest: { eventIds: [original.id], minutes: 15 } };
    let saved: unknown;
    const settings = { mode: 'quiet', digestMinutes: 15, quietHours: null, canEdit: true };
    const h = harness(undefined, { handler: (url, request) => {
      if (url === '/api/rooms') return response([room]);
      if (url === '/api/rooms/room_noise/noise-settings') {
        if (request.method === 'PUT') { saved = JSON.parse(request.body); return response({ ...saved as object, canEdit: true }); }
        return response(settings);
      }
      if (url.endsWith('/session-events/evt_original')) return response(original);
      if (url.includes('/rooms/room_noise/session-events')) return response({ items: [original, digest] });
      if (url.endsWith('/members')) return response([]);
      return undefined;
    } });
    start(h.fetch); await ready();
    await vi.waitFor(() => expect(el('chats').textContent).toContain('安静协作'));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('安静协作'))!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('已合并 1 条'));
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('进展预览'));
    expect(doc().querySelectorAll('#group-transcript .group-message')).toHaveLength(1);
    expect(el('group-transcript').textContent).not.toContain('原文末尾');
    const details = doc().querySelector<HTMLDetailsElement>('#group-transcript details')!;
    details.open = true; details.dispatchEvent(new dom.window.Event('toggle'));
    await vi.waitFor(() => expect(details.textContent).toContain('原文末尾'));
    el('channel-noise-open').click();
    await vi.waitFor(() => expect(el('channel-noise').hidden).toBe(false));
    expect(el<HTMLSelectElement>('channel-noise-mode').value).toBe('quiet');
    el<HTMLSelectElement>('channel-noise-mode').value = 'lively';
    el<HTMLInputElement>('channel-noise-minutes').value = '25';
    el<HTMLInputElement>('channel-noise-hours').checked = true;
    el<HTMLInputElement>('channel-noise-start').value = '23:00';
    el<HTMLInputElement>('channel-noise-end').value = '07:00';
    el<HTMLInputElement>('channel-noise-zone').value = 'Asia/Singapore';
    el<HTMLFormElement>('channel-noise-form').requestSubmit();
    await vi.waitFor(() => expect(el('channel-noise-note').textContent).toBe('已保存'));
    expect(saved).toEqual({ mode: 'lively', digestMinutes: 25, quietHours: { start: '23:00', end: '07:00', timeZone: 'Asia/Singapore' } });
  });
});


describe('canonical Bot dialogue gateway', () => {
  it('resolves the homepage Bot through the same Room binding and preserves canonical message/task/run ids', async () => {
    const view = { ...fixture(), agentId: 'aeeis', messages: [{ id: 'same-message', role: 'user', text: '工作室留下的消息', createdAt: date, route: { status: 'general', reason: 'unassigned', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' } }] };
    const h = harness(view as any, { handler: url => {
      if (url === '/api/status') return response({ modelConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true, botDialogueRouting: true });
      if (url === '/api/bots/aeeis/dialogue') return response({ roomId: 'room_same', conversationId: view.id, revision: view.revision, bindingVersion: 2 });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === '/api/bots/aeeis/dialogue')).toBe(true));
    expect(el('conversation-messages').textContent).toContain('工作室留下的消息');
    expect(h.posts.filter(post => post.url === '/api/conversations')).toHaveLength(0);
    expect(h.posts.filter(post => post.url.endsWith('/messages') || post.url.includes('/session-events'))).toHaveLength(0);
    expect(view.tasks[1]!.runId).toBe(runId);
  });
});


it('uses the authoritative Board column, sends versioned keyboard moves and refreshes without channel messages', async () => {
  const room = { id: 'room_controls',title: '可整理任务',description: '群聊',status: 'active',createdAt: date,updatedAt: date };
  const view = { id: 'conv_release',title: '发布',agentId: 'demo.release',revision: 1,tasks: [{ id: 'task_live',title: '联动任务',threadId: 'thread_live',status: 'running',runId }],messages: [],hasEarlierMessages: false };
  const cite = { id: 'evt_controls',owner: 'owner',actorId: 'owner',actorType: 'principal',type: 'system',content: '交给发布',evidenceRefs: [view.id,'task_live','demo.release'],createdAt: date };
  let column = 'blocked',version = 3;
  const decision = { accepted: false,conflicts: [],cancelled: false,released: false,handedUp: false,lines: [] };
  const serverBoard = () => ({ schemaVersion: 'channel-board/1',roomId: room.id,cursor: 1,cards: [{ conversationId: view.id,taskId: 'task_live',title: '联动任务',ownerId: 'demo.release',status: 'running',runId,runRevision: 7,version,canMove: true,column,autoColumn: 'doing',override: true,decision,chain: [] }],citations: [{ ...cite,eventId: cite.id,conversationId: view.id,taskId: 'task_live',agentId: 'demo.release' }],actions: [],wip: [] });
  const h = harness(undefined,{ handler: (url,request) => {
    if (url === '/api/rooms') return response([room]);
    if (url.includes('/rooms/room_controls/members')) return response([{ id: 'member_release',roomId: room.id,principalId: 'demo.release',role: 'agent',status: 'active',invitedBy: 'owner',createdAt: date,updatedAt: date }]);
    if (url.includes('/rooms/room_controls/session-events')) return response({ items: url.includes('limit=20') ? [] : [cite] });
    if (url === '/api/conversations/conv_release') return response(view);
    if (url === '/api/rooms/room_controls/board') return response(serverBoard());
    if (url === '/api/rooms/room_controls/board-controls') { const body = JSON.parse(request.body); column = body.toColumn; version++; return response({ board: serverBoard() }); }
    return undefined;
  } });
  start(h.fetch); await ready();
  await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('可整理任务'))).toBe(true));
  [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('可整理任务'))!.click();
  await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('联动任务'));
  el('channel-board-open').click();
  await vi.waitFor(() => expect(doc().querySelector('[data-column="blocked"] [data-board-task="task_live"]')).not.toBeNull());
  expect(doc().querySelector('[aria-label^="移动到"]')).toBeNull();
  const grip = doc().querySelector<HTMLButtonElement>('[data-board-task="task_live"]')!;
  Object.defineProperty(doc(),'elementFromPoint',{ configurable: true,value: () => doc().querySelector('[data-column="doing"]') });
  const pointer = (target: EventTarget,type: string,x: number) => { const event = new dom.window.MouseEvent(type,{ clientX: x,clientY: 1,bubbles: true,button: 0 }); Object.defineProperty(event,'pointerType',{ value: 'mouse' }); target.dispatchEvent(event); };
  pointer(grip,'pointerdown',1); pointer(dom.window,'pointermove',40); pointer(dom.window,'pointerup',40);
  await vi.waitFor(() => expect(doc().querySelector('[data-column="doing"] [data-board-task="task_live"]')).not.toBeNull());
  expect(h.posts.find(post => post.url.endsWith('/board-controls'))?.body).toMatchObject({ expectedVersion: 3,expectedRunId: runId,expectedRunRevision: 7,toColumn: 'doing',source: 'home',reason: '主人整理任务板' });
  column = 'blocked'; version++;
  intervals.find(item => item.ms === 2000)!.callback();
  await vi.waitFor(() => expect(doc().querySelector('[data-column="blocked"] [data-board-task="task_live"]')).not.toBeNull());
  expect(view.tasks[0]!.status).toBe('running');
});

describe('Google sign-in on the page', () => {
  it('shows only the sign-in screen and asks nothing else of the server until this browser is signed in', async () => {
    const h = harness(fixture(), { handler: url => url === '/auth/session' ? response({ mode: 'google', signedIn: false }) : undefined });
    start(h.fetch, { local: { 'aeeis.token': 'stale-token' } });
    await vi.waitFor(() => expect(el('signin-gate').hidden).toBe(false));
    expect(el<HTMLAnchorElement>('signin-google').getAttribute('href')).toMatch(/^\/auth\/google\/start\?return=%2F/);
    expect(el('access-panel').hidden).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.fetch.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith('/api/'))).toEqual([]);
  });

  it('shows who is signed in instead of the token box, and signs out', async () => {
    const h = harness(fixture(), { handler: url => url === '/auth/session' ? response({ mode: 'google', signedIn: true, email: 'owner@x2v.co' }) : undefined });
    start(h.fetch);
    await ready();
    expect(el('signin-gate').hidden).toBe(true);
    expect(el('signin-panel').hidden).toBe(false);
    expect(el('access-panel').hidden).toBe(true);
    expect(el('signin-email').textContent).toBe('owner@x2v.co');
    expect(h.fetch.mock.calls.some(([, request]) => request?.headers?.authorization)).toBe(false);
    // The server did not say this person is not an operator, so the page still lists agents.
    expect(h.fetch.mock.calls.some(([url]) => String(url).startsWith('/api/agents'))).toBe(true);
  });

  it('does not ask for the operator-only agent list when the signed-in person is not an operator', async () => {
    const h = harness(fixture(), { handler: url => url === '/auth/session' ? response({ mode: 'google', signedIn: true, email: 'member@x2v.co', operator: false }) : undefined });
    start(h.fetch);
    await ready();
    expect(h.fetch.mock.calls.some(([url]) => String(url).startsWith('/api/runs'))).toBe(true);
    expect(h.fetch.mock.calls.some(([url]) => String(url).startsWith('/api/agents'))).toBe(false);
    // Self-improvement and external agents are the operator's; a member's Settings leaves them out.
    expect(el('settings-operator').hidden).toBe(true);
    expect(el('collaboration-panel').closest('[hidden]')?.id ?? '').not.toBe('settings-operator');
  });
});

describe('handing a sent group line to a Bot', () => {
  it('offers 交给它 under each line, lists only Bots who heard it, defaults to the one that replied, and returns the same task when pressed again', async () => {
    const room = { id: 'room_handover', title: '发布协作', description: '群聊', chat: 'group', status: 'active', createdAt: date, updatedAt: date };
    const late = { id: 'bot_00000002', name: '阿审', mark: 'letter', color: '#176b45', background: '审稿', autonomy: 'quiet' };
    const member = (principalId: string) => ({ id: `member_${principalId}`, roomId: room.id, principalId, role: 'agent', status: 'active', invitedBy: 'owner', createdAt: date, updatedAt: date });
    // 阿研 heard the line; 阿审 joined afterwards; bot_00000003 heard it but has been retired and is no longer listed.
    const heard = { digest: 'a'.repeat(64), participants: [{ principalId: 'owner', role: 'owner' }, { principalId: ownedBot.id, role: 'agent' }, { principalId: 'bot_00000003', role: 'agent' }] };
    const events: any[] = [
      { id: 'evt_line', roomId: room.id, goalId: 'goal_group', owner: 'owner', operation: 'publish', type: 'message', actorType: 'principal', actorId: 'owner', content: '下周的发布清单谁来对一下？', evidenceRefs: [], audienceSnapshot: heard, idempotencyKey: 'line', createdAt: date },
      { id: 'evt_reply', roomId: room.id, goalId: 'goal_group', owner: 'owner', operation: 'publish', type: 'message', actorType: 'agent', actorId: ownedBot.id, content: '我先列三个要点。', evidenceRefs: ['evt_line'], audienceSnapshot: heard, idempotencyKey: `bot-reply:evt_line:${ownedBot.id}`, createdAt: date },
      { id: 'evt_note', roomId: room.id, goalId: 'goal_group', owner: 'owner', operation: 'publish', type: 'system', actorType: 'system', actorId: 'system', content: '已送到阿研 👍。', evidenceRefs: [], audienceSnapshot: heard, idempotencyKey: 'note', createdAt: date },
    ];
    const handed = { id: 'conv_handover', title: '阿研', agentId: ownedBot.id, revision: 3, tasks: [{ id: 'task_handed', title: '下周的发布清单谁来对一下？', threadId: 'thread_handed', status: 'discussion' }], messages: [], hasEarlierMessages: false };
    const view = { ...fixture(), agentId: 'aeeis' };
    const h = harness(view as any, { owned: true, handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/status') return response({ modelConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true, botDialogueRouting: true });
      if (url === '/api/bots/aeeis/dialogue') return response({ roomId: 'room_aeeis', conversationId: view.id, revision: view.revision, bindingVersion: 2 });
      if (url === '/api/bots' && method === 'GET') return response([ownedBot, late]);
      if (url === '/api/rooms') return response([room]);
      if (url === `/api/rooms/${room.id}/members`) return response([member(ownedBot.id), member(late.id), member('bot_00000003')]);
      if (url.endsWith('/context-manifests')) return response({ id: 'ctx_group' });
      if (url === `/api/conversations/${handed.id}`) return response(handed);
      if (url.endsWith('/deliver')) return response({ conversation: handed, message: { id: 'message_handed', role: 'user', text: '在群里交给这位 Bot', createdAt: date, route: { status: 'routed', reason: 'new-task', taskIds: ['task_handed'], candidateTaskIds: [], focusEffect: 'keep' } }, response: '已记录讨论，未触发执行。' });
      if (url === `/api/rooms/${room.id}/session-events` && method === 'POST') {
        const event = { id: `evt_${events.length}`, roomId: room.id, goalId: body.goalId, owner: 'owner', operation: 'publish', type: body.type, actorType: 'principal', actorId: 'owner', content: body.content, evidenceRefs: body.evidenceRefs ?? [], audienceSnapshot: heard, idempotencyKey: body.idempotencyKey, createdAt: date };
        events.push(event);
        return response(event);
      }
      if (url.startsWith(`/api/rooms/${room.id}/session-events`)) return response({ items: events });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('发布协作'))).toBe(true));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('发布协作'))!.click();
    await vi.waitFor(() => expect(doc().querySelector('[data-hand-over="evt_line"]')).not.toBeNull());
    // Every line a person or a Bot said has it; system lines do not.
    expect(doc().querySelector('[data-hand-over="evt_reply"]')).not.toBeNull();
    expect(doc().querySelector('[data-hand-over="evt_note"]')).toBeNull();
    doc().querySelector<HTMLButtonElement>('[data-hand-over="evt_line"]')!.click();
    const picker = await vi.waitFor(() => { const found = el<HTMLSelectElement>('hand-over-bot-evt_line'); expect(found).not.toBeNull(); return found; });
    expect([...picker.options].map(option => option.textContent)).toEqual(['AEEIS', '阿研']);
    expect(picker.value).toBe(ownedBot.id);
    doc().querySelector<HTMLButtonElement>('[data-hand-over-confirm="evt_line"]')!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/deliver'))).toBe(true));
    const delivered = h.posts.filter(post => post.url.endsWith('/deliver'));
    expect(delivered[0]).toMatchObject({ url: `/api/rooms/${room.id}/session-events/evt_line/deliver`, body: { botId: ownedBot.id, kind: 'handoff' } });
    await vi.waitFor(() => expect(events.some(event => event.type === 'system' && event.content.includes('已交给阿研'))).toBe(true));
    expect(events.at(-1)!.evidenceRefs).toEqual([handed.id, 'task_handed', ownedBot.id]);
    expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(false);
    // Pressing it again: the server returns the same task, and the group gets no second receipt.
    await vi.waitFor(() => expect(doc().querySelector('[data-hand-over="evt_line"]')).not.toBeNull());
    doc().querySelector<HTMLButtonElement>('[data-hand-over="evt_line"]')!.click();
    await vi.waitFor(() => expect(el('hand-over-bot-evt_line')).not.toBeNull());
    doc().querySelector<HTMLButtonElement>('[data-hand-over-confirm="evt_line"]')!.click();
    await vi.waitFor(() => expect(doc().querySelector('[data-hand-over="evt_line"]')?.parentElement?.textContent).toContain('已经交给阿研了'));
    expect(el('error').textContent).toBe('');
    expect(h.posts.filter(post => post.url.endsWith('/deliver'))).toHaveLength(2);
    expect(events.filter(event => event.type === 'system' && event.content.includes('已交给阿研'))).toHaveLength(1);
    // A Bot's own reply defaults to that Bot.
    doc().querySelector<HTMLButtonElement>('[data-hand-over="evt_reply"]')!.click();
    await vi.waitFor(() => expect(el<HTMLSelectElement>('hand-over-bot-evt_reply').value).toBe(ownedBot.id));
  });

  it('offers no Bot in someone else\'s group: no 交给它, no send-time pick, and sending delivers nothing', async () => {
    // bob is an editor in alice's room; the Bots there are alice's, and bob's own 阿研 is not in it.
    const room = { id: 'room_alice', title: 'alice 的群', description: '群聊', chat: 'group', status: 'active', memberRole: 'editor', canEdit: true, canWrite: true, createdAt: date, updatedAt: date };
    const member = (principalId: string, role = 'agent') => ({ id: `member_${principalId}`, roomId: room.id, principalId, role, status: 'active', invitedBy: 'alice', createdAt: date, updatedAt: date });
    const heard = { digest: 'b'.repeat(64), participants: [{ principalId: 'alice', role: 'owner' }, { principalId: 'bob', role: 'editor' }, { principalId: 'bot_alice001', role: 'agent' }] };
    const events: any[] = [
      { id: 'evt_alice', roomId: room.id, goalId: 'goal_group', owner: 'alice', operation: 'publish', type: 'message', actorType: 'principal', actorId: 'alice', content: '大家看看发布清单', evidenceRefs: [], audienceSnapshot: heard, idempotencyKey: 'a1', createdAt: date },
      { id: 'evt_bot', roomId: room.id, goalId: 'goal_group', owner: 'alice', operation: 'publish', type: 'message', actorType: 'agent', actorId: 'bot_alice001', content: '我列了三点。', evidenceRefs: ['evt_alice'], audienceSnapshot: heard, idempotencyKey: 'bot-reply:evt_alice:bot_alice001', createdAt: date },
    ];
    const view = { ...fixture(), agentId: 'aeeis' };
    const h = harness(view as any, { owned: true, handler: (url, request) => {
      const method = request?.method ?? 'GET';
      const body = request?.body ? JSON.parse(request.body) : undefined;
      if (url === '/api/status') return response({ modelConfigured: true, runner: 'fixture', mode: 'principal-scoped', principal: 'bob', tenantId: 'team-a', conversationRouting: true, botDialogueRouting: true, botTeamConfigured: true });
      if (url === '/api/bots/aeeis/dialogue') return response({ roomId: 'room_aeeis', conversationId: view.id, revision: view.revision, bindingVersion: 2 });
      if (url === '/api/bots' && method === 'GET') return response([ownedBot]);
      if (url === '/api/rooms') return response([room]);
      if (url === `/api/rooms/${room.id}/members`) return response([member('bob', 'editor'), member('bot_alice001')]);
      if (url.endsWith('/context-manifests')) return response({ id: 'ctx_group' });
      if (url.endsWith('/deliver')) return response({}, 409);
      if (url === `/api/rooms/${room.id}/session-events` && method === 'POST') {
        const event = { id: `evt_${events.length}`, roomId: room.id, goalId: body.goalId, owner: 'alice', operation: 'publish', type: body.type, actorType: 'principal', actorId: 'bob', content: body.content, evidenceRefs: body.evidenceRefs ?? [], audienceSnapshot: heard, idempotencyKey: body.idempotencyKey, createdAt: date };
        events.push(event);
        return response(event);
      }
      if (url.startsWith(`/api/rooms/${room.id}/session-events`)) return response({ items: events });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('alice 的群'))).toBe(true));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('alice 的群'))!.click();
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('我列了三点。'));
    expect(doc().querySelector('[data-hand-over]')).toBeNull();
    expect([...el<HTMLSelectElement>('group-handoff').options].map(option => option.value)).toEqual(['']);
    el<HTMLTextAreaElement>('group-text').value = '@AEEIS 帮我排一下';
    el<HTMLFormElement>('group-composer').requestSubmit();
    await vi.waitFor(() => expect(events.some(event => event.content === '@AEEIS 帮我排一下')).toBe(true));
    await vi.waitFor(() => expect(el('group-transcript').textContent).toContain('@AEEIS 帮我排一下'));
    expect(h.posts.some(post => post.url.endsWith('/deliver') || post.url.endsWith('/messages'))).toBe(false);
    expect(events.filter(event => event.type === 'system')).toEqual([]);
    expect(el('error').textContent).toBe('');
  });

  it.each([
    [true, '对方会收到一封邀请邮件。'],
    [false, 'AEEIS 不发邮件，请把下面这句话发给对方。'],
  ])('tells an administrator whether an invite sends a mail (mail on: %s)', async (inviteMail, opening) => {
    const view = { ...fixture(), agentId: 'aeeis' };
    const h = harness(view as any, { owned: true, handler: url => {
      if (url === '/api/members') return response({ canName: true, canInvite: true, inviteMail, signIn: 'google', address: 'https://aeeis.example', members: [], invites: [] });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect(el('member-invite-rule').hidden).toBe(false));
    expect(el('member-invite-rule').textContent).toMatch(new RegExp(`^${opening}邀请 14 天内有效`));
  });

  it('names the room owner in someone else\'s group; only the reader\'s own lines are 你', async () => {
    // bob is an editor in alice's room. The room's member list never includes its owner.
    const room = { id: 'room_alice', title: 'alice 的群', description: '群聊', chat: 'group', status: 'active', memberRole: 'editor', canEdit: true, canWrite: true, createdAt: date, updatedAt: date };
    const member = (principalId: string, role = 'agent') => ({ id: `member_${principalId}`, roomId: room.id, principalId, role, status: 'active', invitedBy: 'alice', createdAt: date, updatedAt: date });
    const heard = { digest: 'b'.repeat(64), participants: [{ principalId: 'alice', role: 'owner' }, { principalId: 'bob', role: 'editor' }, { principalId: 'bot_alice001', role: 'agent' }] };
    const line = (id: string, actorId: string, content: string) => ({ id, roomId: room.id, goalId: 'goal_group', owner: 'alice', operation: 'publish', type: 'message', actorType: 'principal', actorId, content, evidenceRefs: [], audienceSnapshot: heard, idempotencyKey: id, createdAt: date });
    const events = [line('evt_alice', 'alice', '大家看看发布清单'), line('evt_bob', 'bob', '我来看第二点')];
    const view = { ...fixture(), agentId: 'aeeis' };
    const h = harness(view as any, { owned: true, handler: url => {
      if (url === '/api/status') return response({ modelConfigured: true, runner: 'fixture', mode: 'principal-scoped', principal: 'bob', tenantId: 'team-a', conversationRouting: true, botDialogueRouting: true, botTeamConfigured: true });
      if (url === '/api/bots/aeeis/dialogue') return response({ roomId: 'room_aeeis', conversationId: view.id, revision: view.revision, bindingVersion: 2 });
      if (url === '/api/rooms') return response([room]);
      if (url === `/api/rooms/${room.id}/members`) return response([member('bob', 'editor'), member('bot_alice001')]);
      if (url === '/api/members') return response({ canName: false, members: [
        { principalId: 'alice', name: '艾丽丝', source: 'listed', isSelf: false },
        { principalId: 'bob', name: '鲍勃', source: 'listed', isSelf: true },
      ] });
      if (url.startsWith(`/api/rooms/${room.id}/session-events`)) return response({ items: events });
      return undefined;
    } });
    start(h.fetch);
    await ready();
    await vi.waitFor(() => expect([...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].some(button => button.textContent?.includes('alice 的群'))).toBe(true));
    [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('alice 的群'))!.click();
    const author = (text: string) => [...el('group-transcript').querySelectorAll('article, li, div')]
      .find(item => item.querySelector('strong') && item.textContent?.includes(text) && !item.querySelector('article, li'))?.querySelector('strong')?.textContent;
    await vi.waitFor(() => expect(author('大家看看发布清单')).toBe('艾丽丝'));
    expect(author('我来看第二点')).toBe('你');
    expect(el('error').textContent).toBe('');
  });
});
