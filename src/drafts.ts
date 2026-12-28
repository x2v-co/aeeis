/** The pieces of a report that are meant to be posted: a 知乎 post, an X post, an article, a video script. Each is found
 * by its own heading and cleaned of the labels that are there for the person checking it. Pure string code, shared by
 * the server and the page. A report whose drafts have no headings has none here; its whole text can still be copied. */

export interface Draft {
  /** Where it goes, such as 知乎 or 脚本 1. */
  name: string;
  /** The rest of its heading, such as a script's title. */
  title?: string;
  /** Markdown, ready to post. */
  text: string;
  /** The draft says something in it was not verified. The mark is not copied, so the page has to say so. */
  unverified?: true;
}
interface Found { name: string; article: boolean; title?: string; level: number; start: number; end: number }

const NUMBER = /^(?:[（(]?(?:\d+(?:\.\d+)*|[一二三四五六七八九十〇零]+|[A-Za-z])(?:[)）.、:：]|(?=\s))+|[①-⑳])\s*/;
const KINDS: ReadonlyArray<{ pattern: RegExp; article?: true }> = [
  { pattern: /^知乎/ }, { pattern: /^(?:X|Twitter|推特)(?![A-Za-z0-9])/ }, { pattern: /^(?:微信)?公众号/ }, { pattern: /^小红书/ }, { pattern: /^微博/ },
  { pattern: /^(?:深读|深度)?长文/, article: true },
  { pattern: /^(?:视频|快讯)?脚本\s*[0-9一二三四五六七八九十]+/ },
  { pattern: /^(?:快讯|短)?视频脚本/ },
];
/** What may follow the name: nothing, a word for the format, a note in brackets, or a title after a divider. "知乎上的讨论" is no draft. */
const REST = /^\s*(?:短帖|帖子|回答|文章|推文|长帖|帖|稿)?\s*(?:[（(][^）)]*[)）]\s*)?(?:[｜|:：—–-]+\s*(.+))?$/;
const plain = (text: string) => text.replace(/\*\*|__|`/g, '').trim();

function draftHeading(heading: string): Pick<Found, 'name' | 'article' | 'title'> | undefined {
  const text = plain(heading);
  // "X 短帖" must not lose its X as if it were a number, so the heading is also read as it stands.
  for (const candidate of new Set([text, text.replace(NUMBER, '')])) {
    for (const { pattern, article } of KINDS) {
      const match = pattern.exec(candidate);
      const rest = match && REST.exec(candidate.slice(match[0].length));
      if (!match || !rest) continue;
      return { name: match[0].replace(/\s+/g, ' '), article: Boolean(article), ...(rest[1] ? { title: rest[1].trim() } : {}) };
    }
  }
  return;
}

function findSections(lines: readonly string[]): Found[] {
  const found: Found[] = [];
  let fenced = false, level = 0;
  const close = (at: number, upTo: number) => { for (const item of found) if (item.end < 0 && item.level >= upTo) item.end = at; };
  lines.forEach((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return; }
    if (fenced) return;
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    // Scripts are often set apart by a bold line only; it belongs below the heading above it.
    const bold = heading ? undefined : /^\*\*([^*]+)\*\*\s*(?:[（(][^）)]*[)）])?\s*$/.exec(line);
    if (heading) { level = heading[1]!.length; close(index, level); }
    const draft = draftHeading(heading?.[2] ?? bold?.[1] ?? '');
    if (!draft || bold && !/脚本\s*\S/.test(draft.name)) return;
    if (bold) close(index, level + 0.5);
    found.push({ ...draft, level: heading ? level : level + 0.5, start: index + 1, end: -1 });
  });
  close(lines.length, 0);
  // "快讯视频脚本" with 脚本 1 and 脚本 2 in it is only their heading.
  return found.filter(item => !found.some(other => other !== item && other.start > item.start && other.end <= item.end)
    && lines.slice(item.start, item.end).join('').trim().length >= 10);
}

const UNVERIFIED = /只看过摘要|未(?:经)?核实|未核验|未能核验|未(?:获官方)?确认|待核|待复核|尚未复核|还没复核/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
/** A line for the person checking the draft, such as （草稿，待审） or （单条，280 字符内）. */
const REVIEW_NOTE = /^\s*(?:\*\*|_)?[（(][^（()）]*(?:草稿|待审|审阅|未发布|字符|字以?内|事实与观点)[^（()）]*[)）](?:\*\*|_)?\s*$/;
const REVIEW_ENDING = /待审|审阅|交审|未发布/;
/** 事实 and 推断 tell the checker which is which; an opinion's own "观点：" reads well in a post and stays. */
const LABEL = '(?:推断|事实)';
const LINE_START = '^(\\s*(?:>\\s*)*(?:(?:[-*+]|\\d+[.)、])\\s+)?(?:\\*\\*)?「?)';
const BRACKET_LABEL = /[ \t]*【(?:事实|观点|推断|未核实|未核验)[^】\n]{0,12}】[ \t]*/g;
const COLON_LABEL = new RegExp(`${LINE_START}(?:${LABEL}\\s*(?:[（(][^）)\\n]*[)）])?\\s*[:：]\\s*)+`, 'gm');
const NOTE_LABEL = /[ \t]*[（(](?:一句[，,]\s*|inference\s*\/\s*)?(?:均为|全部为[^（()）\n]{0,12})?(?:(?:价格)?事实|推断|观点)(?:\s*[＋+、，,/和与]\s*(?:事实|推断|观点))*(?:[，,][^）)\n]*)?[)）]/g;
/** Inside a sentence only 推断：, right after a mark: "合起来，推断：…". "他的推断：" is the sentence's own words. */
const INNER_LABEL = /([，,、:：（(])[ \t]*(?:推断[ \t]*[:：][ \t]*)+/g;
/** A whole sentence that only tells the checker what is inferred, such as "以下对趋势的判断均为推断。" */
const LABEL_SENTENCE = /(^|[。！？；])[ \t]*(?:以下|以上|上述|下文|本文|本稿|文中)[^，,。！？；\n]{0,20}(?:均为|都是|皆为|全部为|均属)(?:我的|个人|本稿|编辑部)?推断(?:[，,](?:不是|并非|非)[^，,。！？；\n]{0,16})?(?:[。；]|$)/gm;
const TITLE_LABEL = /^(\s*(?:\*\*)?)(?:标题|小标题|问题式开场)\s*[:：]\s*/gm;

/** Also for a rewritten draft, whose writer may have put a label back. */
export function tidyDraft(source: string): string {
  let text = source;
  const parts = text.split('\n'), last = parts.reduce((at, line, index) => RULE.test(line) ? index : at, -1);
  if (last >= 0 && REVIEW_ENDING.test(parts.slice(last).join('\n'))) text = parts.slice(0, last).join('\n');
  return text.replace(/[ \t]*（只看过摘要）/g, '')
    .replace(BRACKET_LABEL, '')
    .replace(COLON_LABEL, '$1')
    // "**观点（一句）**：推断：…" says it twice.
    .replace(/(\*\*\s*[:：]\s*)(?:推断|事实)\s*[:：]\s*/g, '$1')
    .replace(/([。！？；])[ \t]*(?:推断|事实)\s*[:：]\s*/g, '$1')
    .replace(NOTE_LABEL, '')
    // After the notes: "观点（推断）：推断：…" is "观点：推断：…" by now.
    .replace(INNER_LABEL, '$1')
    .replace(LABEL_SENTENCE, '$1')
    .replace(TITLE_LABEL, '$1')
    // A label that stood in bold by itself leaves an empty pair, at times with the label once more behind it.
    .replace(/^\s*\*\*\s*\*\*\s*(?:(?:推断|事实)[ \t]*[:：][ \t]*)*/gm, '')
    .split('\n').filter(line => !REVIEW_NOTE.test(line)).join('\n')
    .replace(/\n{3,}/g, '\n\n').replace(/(?:\n\s*(?:-{3,}|\*{3,}|_{3,})\s*)+$/, '').trim();
}

/** How many drafts a report holds, without preparing them. */
export function countDrafts(text: string): number { return findSections(text.split('\n')).length; }

/** Reads the text a person sees (readableAnswer), so evidence IDs and runtime caveats are already gone. */
export function findDrafts(text: string): Draft[] {
  const lines = text.split('\n');
  return findSections(lines).flatMap(item => {
    const source = lines.slice(item.start, item.end).join('\n'), body = tidyDraft(source);
    if (!body) return [];
    // An article's title may stand only in its heading; a script's or a post's is a name for the list.
    const title = item.title && tidyDraft(item.title);
    return [{ name: item.name, ...(title ? { title } : {}), text: item.article && title ? `# ${title}\n\n${body}` : body, ...(UNVERIFIED.test(source) ? { unverified: true as const } : {}) }];
  });
}
