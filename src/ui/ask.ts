/**
 * The page's own questions, in place of window.confirm and window.prompt. Some browsers never show those and answer
 * "no" at once (the Claude app's browser pane does), so the button that asked seemed to do nothing.
 */
interface AskOptions { ok?: string; cancel?: string; /** For what cannot be undone: red, and Enter does not say yes. */ danger?: boolean }
interface AskTextOptions extends AskOptions { /** Room for several lines; Enter starts a new one. */ lines?: boolean }

/** One question at a time; a second one waits for the first. */
let last: Promise<unknown> = Promise.resolve();
let count = 0;

function show<T>(question: string, options: AskOptions, field: HTMLInputElement | HTMLTextAreaElement | undefined, yes: () => T, no: T): Promise<T> {
  const turn = last.then(() => new Promise<T>(resolve => {
    const opener = document.activeElement as HTMLElement | null;
    const overlay = document.createElement('div');
    overlay.className = 'ask'; overlay.dataset.ask = field ? 'text' : 'confirm';
    const panel = document.createElement('form');
    panel.className = 'ask-panel'; panel.noValidate = true; panel.tabIndex = -1;
    panel.setAttribute('role', 'alertdialog'); panel.setAttribute('aria-modal', 'true');
    const text = document.createElement(field ? 'label' : 'p');
    text.className = 'ask-question'; text.id = `ask-question-${++count}`; text.textContent = question;
    panel.setAttribute('aria-labelledby', text.id);
    if (field) { field.id = `ask-field-${count}`; (text as HTMLLabelElement).htmlFor = field.id; }
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = options.cancel ?? '取消'; cancel.dataset.askAnswer = 'no';
    const ok = document.createElement('button');
    ok.type = 'submit'; ok.textContent = options.ok ?? '确定'; ok.dataset.askAnswer = 'yes';
    ok.className = options.danger ? 'ask-danger' : 'decision-primary';
    const actions = document.createElement('div');
    actions.className = 'ask-actions'; actions.append(cancel, ok);
    panel.append(text, ...(field ? [field] : []), actions);
    overlay.append(panel);

    const first = field ?? (options.danger ? cancel : ok);
    // The page behind goes on working and may move the focus; what is typed must not end up there. Signing in comes first.
    const hold = (event: FocusEvent) => {
      const target = event.target as Element | null;
      if (target && !overlay.contains(target) && !target.closest?.('.signin-gate')) first.focus();
    };
    const leave = () => finish(no);
    const finish = (answer: T) => {
      window.removeEventListener('popstate', leave); window.removeEventListener('hashchange', leave); document.removeEventListener('focusin', hold);
      overlay.remove();
      resolve(answer);
      // After the caller has gone on: its button is off until then, and it may have moved the focus itself.
      setTimeout(() => { if (opener?.isConnected && (!document.activeElement || document.activeElement === document.body)) opener.focus(); }, 0);
    };
    // The question was about the page the person has now left.
    window.addEventListener('popstate', leave); window.addEventListener('hashchange', leave);
    cancel.addEventListener('click', leave);
    panel.addEventListener('submit', event => { event.preventDefault(); event.stopPropagation(); finish(yes()); });
    // Nothing done here is meant for the page behind it.
    overlay.addEventListener('click', event => event.stopPropagation());
    overlay.addEventListener('keydown', event => {
      event.stopPropagation();
      // Enter and Escape also pick or drop what an input method suggests.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); leave(); }
      else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && event.target === field) { event.preventDefault(); finish(yes()); }
      else if (event.key === 'Tab') {
        const stops: HTMLElement[] = [...(field ? [field] : []), cancel, ok];
        const at = stops.indexOf(document.activeElement as HTMLElement);
        event.preventDefault();
        stops[(at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : at + (event.shiftKey ? stops.length - 1 : 1)) % stops.length]!.focus();
      }
    });
    document.body.append(overlay);
    document.addEventListener('focusin', hold);
    first.focus(); field?.select();
  }));
  last = turn;
  return turn;
}

/** True only when the person says yes. */
export function askYes(question: string, options: AskOptions = {}): Promise<boolean> {
  return show(question, options, undefined, () => true, false);
}

/** What the person wrote, which may be nothing, or null when they did not go on. */
export function askText(question: string, value = '', options: AskTextOptions = {}): Promise<string | null> {
  const field = document.createElement(options.lines ? 'textarea' : 'input');
  if (field instanceof HTMLTextAreaElement) field.rows = 5; else field.type = 'text';
  field.className = 'ask-field'; field.autocomplete = 'off'; field.value = value;
  return show<string | null>(question, options, field, () => field.value, null);
}
