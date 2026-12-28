import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { countDrafts, findDrafts } from '../src/drafts.js';
import { plainText, renderArtifactMarkdown } from '../src/ui/artifact-markdown.js';

// Shapes taken from the "每日出稿" reports of November and December 2026; the words are shortened.
const lettered = `# 每日出稿包（2026-12-22）

## A. 今日资讯清单（4 条）

### A1｜某公司发布新模型（同价升级）
知乎上的讨论很多，这一条只是资讯，不是稿件。

---

## B. 知乎短帖

**问：同价升级到底改了哪几件事？**

推断：先说事实，再说推断。

推断：推断（我的判断，不是官方结论）：
- 试验成本从「申请预算」变成「打开就能测」。

---

## C. X 短帖

甲模型发布：每 token 同价。
推断：先拿评测集做 A/B，别直接全量切。
来源：example.com/news

---

## D. 公众号短帖

**标题：同价升级，今天最值得先测的一条**

**要点（事实）**
- 价格：每百万 token 2 美元。

**推断：一句话观点（推断）**：升级的窗口期是补评测集的时机。

---

## E. 深读长文｜甲模型的实际影响

### 一、事实

官方称同价，发布的具体时分还没复核。

### 二、观点与推断（均为推断，不是官方结论）

**推断：迁移步骤（推断）**：
1. 盘点调用量；
2. 灰度上线。

---

## F. 快讯视频脚本

### 脚本 1｜30–45 秒：「同价升级」
- **口播**：某公司推出甲模型，每 token 同价，今天就能用。
- **推断：观点（一句）**：推断：先把自己的评测集跑一遍。

### 脚本 2｜30–45 秒：「按客户分层」
- **口播**：某公司发布安全模型，只面向精选客户提供。

---

## G. 发布前核验清单
- 链接都要再点一遍。`;

describe('drafts in a report', () => {
  it('finds each post, article and script by its heading', () => {
    const drafts = findDrafts(lettered);
    expect(drafts.map(item => [item.name, item.title])).toEqual([
      ['知乎', undefined], ['X', undefined], ['公众号', undefined], ['长文', undefined], ['脚本 1', '30–45 秒：「同价升级」'], ['脚本 2', '30–45 秒：「按客户分层」'],
    ].map((row, index) => index === 3 ? ['深读长文', '甲模型的实际影响'] : row));
    expect(countDrafts(lettered)).toBe(6);
    expect(drafts.some(item => /核验清单|资讯清单|^---$/m.test(item.text))).toBe(false);
  });

  it('leaves the checker\'s labels out and keeps the words', () => {
    const [zhihu, x, wechat, article, script] = findDrafts(lettered);
    expect(zhihu!.text).toBe('**问：同价升级到底改了哪几件事？**\n\n先说事实，再说推断。\n\n- 试验成本从「申请预算」变成「打开就能测」。');
    expect(x!.text).toBe('甲模型发布：每 token 同价。\n先拿评测集做 A/B，别直接全量切。\n来源：example.com/news');
    expect(wechat!.text).toBe('**同价升级，今天最值得先测的一条**\n\n**要点**\n- 价格：每百万 token 2 美元。\n\n**一句话观点**：升级的窗口期是补评测集的时机。');
    expect(article!.text).toBe('# 甲模型的实际影响\n\n### 一、事实\n\n官方称同价，发布的具体时分还没复核。\n\n### 二、观点与推断\n\n**迁移步骤**：\n1. 盘点调用量；\n2. 灰度上线。');
    expect(script!.text).toContain('- **观点（一句）**：先把自己的评测集跑一遍。');
  });

  it('leaves out labels inside a sentence and sentences that are only a label', () => {
    const tidy = (text: string) => findDrafts(`## 长文\n${text}`)[0]!.text;
    expect(tidy('能力要算评测边界。推断：以下对趋势的判断均为推断。\n\n推断：把三条消息合起来，推断：竞争会发生在三个层面。')).toBe('能力要算评测边界。\n\n把三条消息合起来，竞争会发生在三个层面。');
    expect(tidy('以下均为推断，不是官方结论。\n\n先看价格，再看额度。')).toBe('先看价格，再看额度。');
    expect(tidy('- 推断：观点（推断）：推断：先在限免期里小范围试点。')).toBe('- 观点：先在限免期里小范围试点。');
    expect(tidy('- **推断：观点（一句，推断）**：推断：模型的差距在收窄。')).toBe('- **观点**：模型的差距在收窄。');
    expect(tidy('**推断：【推断】** 推断：这条的卖点是替人操作。')).toBe('这条的卖点是替人操作。');
    expect(tidy('可以据此测算成本（推断：这是按名单分发的样本）。')).toBe('可以据此测算成本（这是按名单分发的样本）。');
  });

  it('keeps 推断 where it is the sentence\'s own word', () => {
    for (const text of ['先说事实，再说推断，最后说怎么用。', '他的推断：明年价格还会再降一次。', '这一因果链是我的推断，源文件没有这样说。', '以下判断来自公开价格，均为推断的说法并不准确。', '以上三条都是推断出来的价格，不是报价单。'])
      expect(findDrafts(`## 长文\n${text}`)[0]!.text).toBe(text);
  });

  it('says which drafts hold something unverified, since the marks are not copied', () => {
    expect(findDrafts(lettered).map(item => item.unverified ?? false)).toEqual([false, false, false, true, false, false]);
    const [x] = findDrafts('## X\n【未核实】乙模型明天涨价，[公告](https://example.com/a)（只看过摘要）。\n【观点】今晚重算成本。');
    expect(x).toEqual({ name: 'X', text: '乙模型明天涨价，[公告](https://example.com/a)。\n今晚重算成本。', unverified: true });
    expect(findDrafts('## X\n**落地用法（全部为按来源推导的推断）**：先跟这些团队。推断：不必跟的是只读页面的场景。')[0]!.text).toBe('**落地用法**：先跟这些团队。不必跟的是只读页面的场景。');
  });

  it('reads the other shapes: numbered sections, posts under one heading, scripts set apart in bold', () => {
    const text = `## 2. 短帖三则

### 2.1 知乎
【事实】某盒子综合算力 45 TOPS，附带一百多个示例。

推断：【观点】建议先申请一台。

### 2.2 X（短，控制在 200 字内）
（单条，280 字符内）

观点：涨价从来不是新闻，是财报，请今晚重算成本。

### 3）公众号

**这两个月，成本表要重算三次**

（草稿，待审）

## 3. 深读长文（约 1250 字）

### 盒子先落地：采购逻辑变了

推断：【事实】价格未公布，**不能推测报价**。

## 6. 快讯视频脚本

**脚本 1｜《先别急着买》**（口播约 40 秒）
口播：官方把操作界面做成了两套工具集。
**脚本 2｜《只读别开浏览器》**（口播约 35 秒）
口播：只是读页面，用网页抓取就够了，不用开浏览器。

---

**（本稿仅供老板审阅，未发布。）**

推断：后面补的说明。`;
    const drafts = findDrafts(text);
    expect(drafts.map(item => item.name)).toEqual(['知乎', 'X', '公众号', '深读长文', '脚本 1', '脚本 2']);
    expect(drafts[0]!.text).toBe('某盒子综合算力 45 TOPS，附带一百多个示例。\n\n建议先申请一台。');
    expect(drafts[1]!.text).toBe('观点：涨价从来不是新闻，是财报，请今晚重算成本。');
    expect(drafts[2]!.text).toBe('**这两个月，成本表要重算三次**');
    expect(drafts[3]!.text).toBe('### 盒子先落地：采购逻辑变了\n\n价格未公布，**不能推测报价**。');
    expect(drafts[4]).toMatchObject({ title: '《先别急着买》', text: '口播：官方把操作界面做成了两套工具集。' });
    expect(drafts[5]!.text).toBe('口播：只是读页面，用网页抓取就够了，不用开浏览器。');
  });

  it('finds none in a report that has none', () => {
    for (const text of ['', '# 情报简报\n\n## 知乎上的讨论\n\n今天的讨论集中在价格，一共三条。', '## Xiaomi 发布新机\n\n这是一条资讯，不是要发到 X 的稿件。', '## 最适合做深读长文的一条\n\n选甲模型，因为价格已经写在官方页上。', '```\n## 知乎\n这是一段代码里的标题，不是真的标题。\n```', '## 知乎\n\n待补。'])
      expect(findDrafts(text)).toEqual([]);
  });

  it('reads long texts in time', () => {
    const line = '**推断：' + '（'.repeat(200) + '事实 '.repeat(400) + '\n';
    const started = performance.now();
    findDrafts('## 知乎\n' + line.repeat(100) + '## X\n' + ' '.repeat(50_000) + '】');
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('a draft as plain text', () => {
  it('drops the markup and keeps lists, links and paragraphs', () => {
    const doc = new JSDOM('').window.document;
    const root = renderArtifactMarkdown('# 标题\n\n**重点**：第一行\n第二行，见[公告](https://example.com/a)和 https://example.com/b\n\n1. 甲\n2. 乙\n   - 丙\n\n> 引用\n\n|模型|价格|\n|-|-|\n|甲|2|', doc);
    expect(plainText(root)).toBe('标题\n\n重点：第一行\n第二行，见公告 https://example.com/a和 https://example.com/b\n\n1. 甲\n2. 乙\n  - 丙\n\n引用\n\n模型 | 价格\n甲 | 2');
  });
});
