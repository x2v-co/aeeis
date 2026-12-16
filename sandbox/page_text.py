"""The text of a page as the model gets it, with open pop-ups first. Both browsers use it: runner.py in the Run container
and login_browser.py on the credential host.

A site often adds its pop-up at the very end of the page, so on a long page a plain cut at the limit loses exactly what
covers the screen: the login box, the site's answer, a bot check (toolkit.fun, 2026-12-16)."""

TEXT_LIMIT = 4000
DIALOG_HEAD = '[页面上打开着的弹窗]\n'
PAGE_HEAD = '\n[弹窗后面的页面]\n'
# Open and on screen, the outermost of nested ones, modal ones first and then the latest in the page.
DIALOGS_SCRIPT = """() => {
  const modal = el => el.matches(':modal') || el.getAttribute('aria-modal') === 'true';
  const open = [...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]')].filter(el => {
    if (el.matches('dialog:not([open])') || el.closest('[aria-hidden=true]')) return false;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  });
  return open.filter(el => !open.some(other => other !== el && other.contains(el))).reverse()
    .sort((a, b) => modal(b) - modal(a)).slice(0, 5).map(el => el.innerText || '').filter(text => text.trim());
}"""


def split_dialogs(page, body):
    """(the open pop-ups' text, the rest of the page's text), both whole: the caller hides what it must before the cut.
    A page that cannot be asked is read as it was: body text only."""
    try:
        found = page.evaluate(DIALOGS_SCRIPT)
        dialogs = [text.strip() for text in found if isinstance(text, str) and text.strip()]
    except Exception:
        return '', body
    for text in dialogs:
        at = body.rfind(text)  # a pop-up is usually last in the page
        if at >= 0:
            body = body[:at] + body[at + len(text):]
    return '\n\n'.join(dialogs), body


def compose(dialogs, rest, limit=TEXT_LIMIT):
    """At most `limit` characters. On a long page the pop-ups get half, so a long one never pushes the page out."""
    if not dialogs.strip():
        return rest[:limit]
    room = limit - len(DIALOG_HEAD) - len(PAGE_HEAD)
    dialogs = dialogs[:max(room // 2, room - len(rest))]
    return (DIALOG_HEAD + dialogs + (PAGE_HEAD + rest if rest.strip() else ''))[:limit]
