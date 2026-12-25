import { artifactFilename } from '../runtime/artifact-download.js';
import { Marked, Tokenizer, type MarkedExtension, type Tokens } from 'marked';
import createDOMPurify, { type WindowLike } from 'dompurify';
import { isFillablePdfArtifact } from './fillable-pdf.js';

/** Full-width punctuation that ends a bare address in Chinese text. Letters stay: an address may hold them. */
const ADDRESS_END = /[\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2018-\u201d\u2026]/;
/** CommonMark was written for words with spaces between them. These two rules make it read Chinese the way it was meant. */
const chinese: MarkedExtension = {
  tokenizer: {
    // 「见 https://a.com/x，然后」: the address stops at the comma. One that was cut off with … leads nowhere, so it stays text.
    url(this: Tokenizer, src: string) {
      const address = /^(?:https?:\/\/|www\.)[^\s<]*/i.exec(src)?.[0];
      const end = address?.search(ADDRESS_END) ?? -1;
      if (!address || end < 0) return false;
      if (address[end] === '…') return { type: 'text', raw: address.slice(0, end + 1), text: address.slice(0, end + 1) } as unknown as Tokens.Link;
      return Tokenizer.prototype.url.call(this, address.slice(0, end));
    },
  },
  // 「达 **74.9%**比」: bold that starts or ends with punctuation and touches a word.
  extensions: [{
    name: 'strong', level: 'inline', start: src => { const at = src.indexOf('**'); return at < 0 ? undefined : at; },
    tokenizer(src) {
      const found = /^\*\*(?![\s*])([^*\n]*[^\s*])\*\*(?!\*)/.exec(src);
      if (!found || !/^\p{P}|[\p{P}\p{S}]$/u.test(found[1]!)) return undefined;
      return { type: 'strong', raw: found[0], text: found[1]!, tokens: this.lexer.inlineTokens(found[1]!) };
    },
    renderer(token) { return `<strong>${this.parser.parseInline(token.tokens ?? [])}</strong>`; },
  }],
};
const settings = { async: false, gfm: true, breaks: true } as const;
const reports = new Marked(settings, chinese);
const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A chat reply shows every word the Bot wrote: a tag it mentions, like <title>, is text and not markup to drop. */
const replies = new Marked(settings, chinese, { renderer: { html: ({ text }) => /^<br\s*\/?>$/i.test(text.trim()) ? '<br>' : escapeHtml(text) } });

/** A Bot's reply in the chat. A clipped one may end inside bold or a link, whose opening mark would be left showing. */
export function renderReplyMarkdown(text: string, clipped = false, doc: Document = document): HTMLElement {
  let content = text;
  if (clipped) {
    const start = content.lastIndexOf('\n') + 1;
    let last = content.slice(start).replace(/\[([^\]\n]*)\]\([^)\n]*…$/, '$1…');
    if ((last.split('**').length - 1) % 2) { const at = last.lastIndexOf('**'); last = last.slice(0, at) + last.slice(at + 2); }
    content = content.slice(0, start) + last;
  }
  return passive(replies.parse(content, { async: false }), doc);
}

/** Model output is untrusted. Only passive document markup reaches the page. */
export function renderArtifactMarkdown(content: string, doc: Document = document): HTMLElement {
  return passive(reports.parse(content, { async: false }), doc);
}

function passive(markup: string, doc: Document): HTMLElement {
  const root = doc.createElement('div');
  root.className = 'artifact-markdown';
  const purifier = createDOMPurify(doc.defaultView as unknown as WindowLike);
  const fragment = purifier.sanitize(markup, {
    ALLOWED_TAGS: ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 'blockquote', 'ul', 'ol', 'li', 'hr', 'pre', 'code', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'align'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  root.append(fragment);
  for (const link of root.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? '';
    if (!/^(https?:\/\/|mailto:)/i.test(href)) link.removeAttribute('href');
    else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  }
  for (const table of root.querySelectorAll('table')) {
    const scroll = doc.createElement('div');
    scroll.className = 'markdown-table-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', '报告表格，可横向滚动');
    table.before(scroll);
    scroll.append(table);
  }
  return root;
}

/** Rendered markdown as text for a box that takes no formatting: no **, # or [](), lists and links still readable. */
export function plainText(root: HTMLElement): string {
  const inline = (node: Node): string => {
    if (node.nodeType === 3) return (node.textContent ?? '').replace(/\s*\n\s*/g, ' ');
    const item = node as HTMLElement;
    if (item.tagName === 'BR') return '\n';
    const text = [...item.childNodes].map(inline).join('');
    const href = item.tagName === 'A' ? item.getAttribute('href')?.replace(/^mailto:/, '') : undefined;
    return !href || href.replace(/\/$/, '').endsWith(text.replace(/\/$/, '')) ? text : `${text} ${href}`;
  };
  const block = (node: Element): string => {
    switch (node.tagName) {
      case 'HR': return '';
      case 'PRE': return (node.textContent ?? '').trimEnd();
      case 'UL': case 'OL': {
        const first = Number(node.getAttribute('start') ?? 1);
        return [...node.children].map((item, index) => `${node.tagName === 'OL' ? `${first + index}.` : '-'} ${mixed(item).replace(/\n+/g, '\n  ')}`).join('\n');
      }
      case 'TABLE': return [...node.querySelectorAll('tr')].map(row => [...row.children].map(cell => inline(cell).trim()).join(' | ')).join('\n');
      case 'DIV': case 'BLOCKQUOTE': return mixed(node);
      default: return inline(node).trim();
    }
  };
  /** A list item or a quote holds words, blocks or both. */
  const mixed = (node: Element): string => {
    const parts: string[] = [];
    let words = '';
    const flush = () => { if (words.trim()) parts.push(words.trim()); words = ''; };
    for (const child of node.childNodes) {
      if (child.nodeType === 1 && /^(?:P|H[1-6]|UL|OL|PRE|TABLE|DIV|BLOCKQUOTE|HR)$/.test((child as Element).tagName)) { flush(); parts.push(block(child as Element)); }
      else words += inline(child);
    }
    flush();
    return parts.filter(Boolean).join('\n\n');
  };
  return mixed(root);
}

const downloadUrls = new Set<string>();
export function artifactDownloadLink(runId: string, artifact: { id: string; title: string; structured?: unknown; retainedPdfOutput?: { filename: string } }, options: { getToken: () => string | null; onError: (text: string) => void }): HTMLAnchorElement {
  const link = document.createElement('a');
  link.className = 'artifact-download';
  const pdf = isFillablePdfArtifact(artifact.structured) ? artifact.structured : artifact.retainedPdfOutput ? { output: artifact.retainedPdfOutput } : undefined;
  const label = pdf ? '下载 PDF' : '下载 Markdown';
  link.textContent = label;
  link.download = pdf?.output.filename ?? artifactFilename(artifact.title);
  link.setAttribute('aria-label', `${label}：${artifact.title}`);
  link.href = `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifact.id)}/download`;
  let busy = false;
  link.addEventListener('click', async event => {
    const token = options.getToken();
    if (!token) return;
    event.preventDefault();
    if (busy) return;
    busy = true;
    link.textContent = '正在下载…';
    try {
      const response = await fetch(link.href, { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}），请检查连接和访问权限。`);
      const url = URL.createObjectURL(await response.blob());
      downloadUrls.add(url);
      const save = document.createElement('a');
      save.href = url;
      save.download = link.download;
      document.body.append(save);
      save.click();
      save.remove();
      // Keep the URL alive across polling renders while the browser starts saving.
      setTimeout(() => { URL.revokeObjectURL(url); downloadUrls.delete(url); }, 60_000);
    } catch (error) {
      options.onError(error instanceof Error ? error.message : '下载失败，请稍后重试。');
    } finally {
      busy = false;
      link.textContent = label;
    }
  });
  return link;
}

export function releaseArtifactDownloads(): void {
  for (const url of downloadUrls) URL.revokeObjectURL(url);
  downloadUrls.clear();
}
