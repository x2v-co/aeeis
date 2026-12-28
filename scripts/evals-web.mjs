// A frozen web for routine cases: web-search and web-fetch answered from a file, so every run sees the same pages and
// no request leaves the machine. All sites in evals/web are invented (*.example).
import { createHash, randomUUID } from 'node:crypto';

const SEARCH = 'web-search', FETCH = 'web-fetch';
const DEFAULT_RESULTS = 8;
const input = { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] };
export const WEB_TOOLS = [
  { id: SEARCH, version: '1', capabilities: ['read', 'network'], description: 'Search the web. input is the query. Returns titles, links, short snippets and, when known, a publish date.', inputSchema: { ...input, properties: { ...input.properties, maxResults: { type: 'integer', minimum: 1, maximum: 20 } } }, outputSchema: {} },
  { id: FETCH, version: '1', capabilities: ['read', 'network'], description: 'Open one page. input is its URL. Returns the page text.', inputSchema: input, outputSchema: {} },
];

/** Latin words and Chinese character pairs, so a query in either language finds a page. */
export function searchTerms(text) {
  const lower = String(text).toLowerCase();
  const terms = new Set(lower.match(/[a-z0-9][a-z0-9.+-]*/g) ?? []);
  for (const run of lower.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length === 1) terms.add(run);
    for (let index = 0; index + 1 < run.length; index++) terms.add(run.slice(index, index + 2));
  }
  return terms;
}

/** Pages sharing the most terms with the query, best first; the title and tags weigh more than the text. */
export function searchPages(pages, query, limit = DEFAULT_RESULTS) {
  const wanted = searchTerms(query);
  return pages.map((page, order) => {
    const heading = searchTerms(`${page.title} ${(page.tags ?? []).join(' ')}`), body = searchTerms(`${page.snippet} ${page.text}`);
    let score = 0;
    for (const term of wanted) score += heading.has(term) ? 3 : body.has(term) ? 1 : 0;
    return { page, order, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit)
    .map(({ page }, index) => ({ rank: index + 1, title: page.title, url: page.url, snippet: page.snippet, publishedAt: page.publishedAt ?? null }));
}

/** The tool's text input: { input }, a bare string, or the names models use instead. */
function textOf(value) {
  if (typeof value === 'string') return value;
  return String(value?.input ?? value?.query ?? value?.url ?? '');
}

/**
 * A tool gateway over `pages`. A page's `problem` makes it fail when it is opened: `no_answer` loses the answer every
 * time, as a broken connection does; `forbidden` is a plain HTTP 403.
 */
export function frozenWeb(pages, { pageKey, now = () => new Date().toISOString() }) {
  const byKey = new Map(pages.map(page => [pageKey(page.url), page]));
  const receipt = (request, startedAt, status, errorCode) => ({
    schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'eval-web', operation: request.toolId,
    requestHash: createHash('sha256').update(JSON.stringify([request.toolId, request.input, request.idempotencyKey])).digest('hex'),
    inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['read', 'network'], startedAt, completedAt: now(), status, ...(errorCode ? { errorCode } : {}),
  });
  return {
    listTools: async () => WEB_TOOLS,
    invoke: async request => {
      const startedAt = now(), text = textOf(request.input).trim();
      const failed = (error, httpStatus) => ({ status: 'failed', output: { error, httpStatus }, receipt: receipt(request, startedAt, 'failed', `http_${httpStatus}`) });
      if (request.toolId === SEARCH) return { status: 'completed', output: { query: text, results: searchPages(pages, text, request.input?.maxResults) }, receipt: receipt(request, startedAt, 'completed') };
      if (request.toolId !== FETCH) throw new Error(`The frozen web has no tool ${request.toolId}`);
      const page = byKey.get(pageKey(text));
      if (!page) return failed('网页抓取失败（HTTP 404）', 404);
      if (page.problem === 'no_answer') throw new Error('fetch failed: connection reset');
      if (page.problem === 'forbidden') return failed('网页抓取失败（HTTP 403）', 403);
      return { status: 'completed', output: { url: page.url, finalUrl: page.url, title: page.title, text: page.text }, receipt: receipt(request, startedAt, 'completed') };
    },
  };
}
