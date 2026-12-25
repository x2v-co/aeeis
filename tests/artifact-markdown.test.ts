import { artifactFilename } from '../src/runtime/artifact-download.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { artifactDownloadLink, releaseArtifactDownloads, renderArtifactMarkdown, renderReplyMarkdown } from '../src/ui/artifact-markdown.js';

let dom: JSDOM;
beforeEach(() => {
  dom = new JSDOM('');
  vi.stubGlobal('document', dom.window.document);
});
afterEach(() => { releaseArtifactDownloads(); dom.window.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('artifact Markdown display and downloads', () => {
  it('renders report headings, emphasis, nested lists, tables and literal code', () => {
    const view = renderArtifactMarkdown('# 天气报告\n\n**晴天**，注意 *防晒*。\n\n- 外套\n  - 薄款\n\n| 日期 | 温度 |\n| --- | ---: |\n| 十一 | 22℃ |\n\n```html\n<script>alert(1)</script>\n```');
    expect(view.querySelector('h1')?.textContent).toBe('天气报告');
    expect(view.querySelector('strong')?.textContent).toBe('晴天');
    expect(view.querySelector('ul ul li')?.textContent).toBe('薄款');
    expect(view.querySelector('.markdown-table-scroll[tabindex="0"] table td')?.textContent).toBe('十一');
    expect(view.querySelector('td[align="right"]')?.textContent).toBe('22℃');
    expect(view.querySelector('pre code')?.textContent).toContain('<script>alert(1)</script>');
    expect(view.querySelector('script')).toBeNull();
  });

  it('removes active HTML, event handlers, unsafe links and styles from model output', () => {
    const view = renderArtifactMarkdown('[来源](https://example.com/weather)\n\n[坏链接](javascript:alert%281%29)\n\n<a href="data:text/html,bad" onclick="alert(1)">data</a><iframe src="https://bad.test"></iframe><svg onload="alert(1)"></svg><img src=x onerror="alert(1)"><style>body{display:none}</style><form><input name=token></form><p id="run-title" style="position:fixed">正文</p>');
    expect(view.querySelector('script,iframe,svg,img,style,form,input,[onclick],[onerror],[onload],[style],[id]')).toBeNull();
    expect([...view.querySelectorAll('a[href]')].map(a => a.getAttribute('href'))).toEqual(['https://example.com/weather']);
    expect(view.querySelector('a[href]')?.rel).toBe('noopener noreferrer');
    expect(view.textContent).toContain('正文');
  });

  it('ends a bare address at Chinese punctuation and leaves a cut one as text', () => {
    const view = renderArtifactMarkdown('见 https://a.com/x，然后看（https://b.com/y?q=1）。\n\n**来源：https://c.com/z**，www.d.com/w；百科 https://zh.wikipedia.org/wiki/北京 完\n\nhttps://e.com/lo…');
    expect([...view.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['https://a.com/x', 'https://b.com/y?q=1', 'https://c.com/z', 'http://www.d.com/w', 'https://zh.wikipedia.org/wiki/%E5%8C%97%E4%BA%AC']);
    expect(view.textContent).toContain('见 https://a.com/x，然后看（https://b.com/y?q=1）。');
    expect(view.textContent).toContain('https://e.com/lo…');
  });

  it('reads bold that touches Chinese words and punctuation, and leaves other stars alone', () => {
    const view = renderArtifactMarkdown('这是**“重点”**内容，达 **74.9%**比，**普通**字，**见 `a` 与 [链接](https://a.com)。**后\n\n2**3 与 a ** b ** c，`**“码”**`字');
    expect([...view.querySelectorAll('strong')].map(item => item.textContent)).toEqual(['“重点”', '74.9%', '普通', '见 a 与 链接。']);
    expect(view.querySelector('strong a')?.getAttribute('href')).toBe('https://a.com');
    expect(view.textContent).toContain('2**3 与 a ** b ** c，**“码”**字');
  });

  it('keeps every word of a chat reply and stays passive', () => {
    const view = renderReplyMarkdown('改 <title> 和 <script>alert(1)</script>\n\n<iframe src="https://bad.example">\n\n| 甲 | 乙 |\n| --- | --- |\n| 一<br>二 | [坏](javascript:alert%281%29) |');
    expect(view.textContent).toContain('改 <title> 和 <script>alert(1)</script>');
    expect(view.textContent).toContain('<iframe src="https://bad.example">');
    expect(view.querySelector('td br')).not.toBeNull();
    expect(view.querySelector('script,iframe,title,a[href]')).toBeNull();
  });

  it('shows no half-open marks where a reply was clipped', () => {
    expect(renderReplyMarkdown('**一**\n\n二 **没写完…', true).textContent).toMatch(/^一\s*二 没写完…\s*$/);
    expect(renderReplyMarkdown('看 [来源](https://a.com/lo…', true).textContent!.trim()).toBe('看 来源…');
    expect(renderReplyMarkdown('**一** 二…', true).querySelector('strong')?.textContent).toBe('一');
  });

  it('provides a direct file URL without credentials', () => {
    const link = artifactDownloadLink('run_123', { id: 'artifact/1', title: '北京/天气:报告' }, { getToken: () => null, onError: vi.fn() });
    expect(link.download).toBe('北京-天气-报告.md');
    expect(link.getAttribute('href')).toBe('/api/runs/run_123/artifacts/artifact%2F1/download');
  });

  it('offers a PDF download for a retained draft without claiming validated field evidence', () => {
    const link = artifactDownloadLink('run_123', { id: 'artifact_1', title: 'Unverified PDF draft', retainedPdfOutput: { filename: 'draft.pdf' } }, { getToken: () => null, onError: vi.fn() });
    expect(link.textContent).toBe('下载 PDF');
    expect(link.download).toBe('draft.pdf');
  });

  it('uses bearer authentication without leaking the token in the download URL and reports failure', async () => {
    const request = vi.fn().mockResolvedValue(new Response('', { status: 403 }));
    vi.stubGlobal('fetch', request);
    const onError = vi.fn();
    const link = artifactDownloadLink('run_123', { id: 'artifact_1', title: '报告' }, { getToken: () => 'secret', onError });
    link.click();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining('403')));
    expect(request).toHaveBeenCalledWith('/api/runs/run_123/artifacts/artifact_1/download', { headers: { authorization: 'Bearer secret' } });
    expect(link.href).not.toContain('secret');
    expect(link.textContent).toBe('下载 Markdown');
  });

  it('provides valid filenames for empty titles and long Unicode names', () => {
    expect(artifactFilename('...')).toBe('aeeis-artifact.md');
    expect(artifactFilename('报告.md')).toBe('报告.md');
    expect(new TextEncoder().encode(artifactFilename('🌦️'.repeat(100))).length).toBeLessThan(255);
  });
});
