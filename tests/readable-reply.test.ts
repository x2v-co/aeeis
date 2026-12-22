import { describe, expect, it } from 'vitest';
import { readableReply } from '../src/application/conversation-service.js';
import { answerArtifact, isStandInAnswer, readableAnswer, readableDocument } from '../src/readable-answer.js';

describe('what the chat shows of a Run\'s answer', () => {
  // Shaped like the production 番茄钟 reply: a summary block whose empty lists lost their brackets, evidence IDs and a tokened preview link.
  const answer = `{"schemaVersion":"website-builder/1","changedFiles":[{"path":"index.html","evidenceRefs":["executor_41f4988ad8f64ade7758389c89e0e1ef"]}],"preview":{"status":"started","url":"https://32800-abc.instabox.tech/?_token=ibp_sQxW-ODGOTx6Aih"},"validation":,"artifacts":,"blockers":,"unknowns":}

交付说明：

文件清单
- index.html：纯 HTML/JS 单页番茄钟，由编码代理创建 [executor_41f4988ad8f64ade7758389c89e0e1ef] [receipt_d263a1ee-43ba-46b1-a677-fa0ced584a05]。

预览地址
- 预览链接：https://32800-abc.instabox.tech/?_token=ibp_sQxW-ODGOTx6Aih [receipt_ce9e2834-4c35-4733-bdfb-b709ad4546fa, receipt_7c3194b2-54b7-4828-a732-5a5fe256a3ae]

功能说明 [source_56b610d3-2a65-4ac0-9c25-74cc23f779f4]
- 页面标题为「番茄钟」。`;

  it('keeps the prose and drops the summary block, evidence IDs and access tokens', () => {
    const text = readableReply(answer);
    expect(text.startsWith('交付说明：')).toBe(true);
    expect(text).toContain('- index.html：纯 HTML/JS 单页番茄钟，由编码代理创建。');
    expect(text).toContain('- 预览链接：（预览链接见详情）');
    expect(text).toContain('功能说明\n- 页面标题为「番茄钟」。');
    expect(text).not.toMatch(/schemaVersion|receipt_|executor_|source_|_token|ibp_/);
  });
  // The forms production Runs of 2026-12-22 still showed: one ID of an unknown kind kept its whole group.
  it('drops tool provider receipts, earlier Runs and IDs in round brackets', () => {
    const id = '04feb1e5-07c5-4408-9f95-757abc44c0f0', history = `history:run_${id}:run_${id}#goal`;
    expect(readableReply(`按实际数量交付 [source_${id}, receipt_${id}, toolkit-receipt:6b29fa498ff9f7b25e89ed42]。\n- 每百万词元 3 美元。[toolkit-receipt:6b1125d12c84e3d85ce4a6c1][toolkit-receipt:6b1125d12c84e3d85ce4a6c2]`)).toBe('按实际数量交付。\n- 每百万词元 3 美元。');
    expect(readableReply(`页面标题一致（receipt_f231614f、receipt_32ebbad7）。返回 0 结果（receipt_${id}）。`)).toBe('页面标题一致。返回 0 结果。');
    expect(readableReply(`上一轮同样结论见 [${history}] 与 [${history}]。我的意见 [source_${id}]：可以。`)).toBe('上一轮同样结论见详情。我的意见：可以。');
    expect(readableReply(`结论如下。\n\n证据：receipt_${id}、source_${id}。\n\n下一步。`)).toBe('结论如下。\n\n下一步。');
  });
  it('keeps words that only look like IDs, and an ID the sentence needs', () => {
    const text = '改了配置（source_code）和 (model_name)，第一轮见 receipt_57051193（共 1 次）。来源：https://example.com/a';
    expect(readableReply(text)).toBe(text);
  });
  it('stays fast on a long run of IDs that never closes', () => {
    const started = Date.now();
    readableReply(`[${'receipt_aaaaaaaa'.repeat(4000)}`); readableReply(`证据：${'receipt_aaaaaaaa '.repeat(4000)}x`); readableReply(`证据：receipt_aaaaaaaa${' '.repeat(20_000)}x`);
    expect(Date.now() - started).toBeLessThan(1500);
  });
  it('drops a limited-evidence line the model repeated', () => {
    const line = 'Partial answer — limited evidence: 只看了前 5 条.\n\n';
    expect(readableAnswer(`${line}${line}# 简报\n正文`)).toEqual({ text: '# 简报\n正文', caveat: true });
  });
  it('downloads the answer first and each unverified point once', () => {
    const raw = 'Partial answer — limited evidence: 价格没核实; 只看了前 5 条.\n\n# 简报\n\n正文 [receipt_04feb1e5]。\n\nUnknown:\n- Remaining work: unverified or omitted items listed below.\n- 价格没核实（receipt_04feb1e5）\n- 价格没核实\n- 只看了前 5 条';
    expect(readableDocument(raw)).toBe('# 简报\n\n正文。\n\n---\n\n## 没核实的内容\n\n- 价格没核实\n- 只看了前 5 条\n');
    // A step that never ran is named; a clean text and a failed step's note stay as they are.
    expect(readableDocument('正文。\n\nUnknown:\n- Remaining work: 写第三节')).toContain('- Remaining work: 写第三节');
    expect(readableDocument('  正文。\n')).toBe('  正文。\n');
    const note = 'Partial answer — limited evidence: 超时.\n\nFinal synthesis was unavailable. The following are untrusted observations.';
    expect(readableDocument(note)).toBe(note);
  });
  it('leaves ordinary text, brackets and links alone', () => {
    const plain = '结果见 [第 2 节] 和 https://example.com/docs?page=2。\n\n{这不是 JSON}';
    expect(readableReply(plain)).toBe(plain);
    // JSON the owner asked for is the answer itself.
    expect(readableReply('{"a":1}\n\n说明')).toBe('{"a":1}\n\n说明');
  });
  it('never returns an empty reply', () => {
    expect(readableReply('[receipt_d263a1ee-43ba-46b1-a677-fa0ced584a05]')).toBe('[receipt_d263a1ee-43ba-46b1-a677-fa0ced584a05]');
  });
  it('drops the runtime\'s partial-answer caveats and says they were there', () => {
    const partial = 'Partial answer — limited evidence: 本次未提供任何源材料.\n\n你好，我是 AEEIS。\n\n有需要请直接说。\n\nUnknown:\n- Remaining work: unverified or omitted items listed below.\n- 本次未提供任何源材料';
    expect(readableAnswer(partial)).toEqual({ text: '你好，我是 AEEIS。\n\n有需要请直接说。', caveat: true });
    expect(readableAnswer('结论如下。')).toEqual({ text: '结论如下。', caveat: false });
  });
  it('keeps a model\'s own Unknown: section and what follows it', () => {
    const report = '进展如下。\n\nUnknown:\n- Remaining work: 第三节还没写\n\nConclusions:\n- 可以先发前两节';
    expect(readableAnswer(report)).toEqual({ text: report, caveat: false });
  });
  it('keeps a caveat that has no answer behind it', () => {
    const empty = 'Partial answer — limited evidence: 超时.\n\nFinal synthesis was unavailable. The following are untrusted observations.';
    expect(readableAnswer(empty)).toEqual({ text: empty, caveat: false });
  });
  it('treats a failed step\'s runtime note as no answer, and picks the last real one', () => {
    const real = { content: 'Partial answer — limited evidence: 没点过按钮.\n\n番茄钟做好了。' };
    const notes = [
      { content: 'Partial answer — repair exhausted for "汇总交付结果".\n\nUnknown: nothing verified.' },
      { content: 'Partial answer — no output.\n\nUnknown: task "汇总" produced no model output.' },
      { content: 'Partial answer — limited evidence: 超时.\n\nFinal synthesis was unavailable. The following are untrusted observations retained for follow-up.' },
      // The failure message it quotes can span lines.
      { content: 'Partial answer — limited evidence: Execution allowance exhausted; Final synthesis failed: upstream 502\n\n<html>bad gateway</html>.\n\nFinal synthesis was unavailable. The following are untrusted observations retained for follow-up.' },
      // A repair fallback that dropped the whole prose, bare and in the runtime's wrapping.
      { content: 'Partial answer: see the retained evidence-backed structured entries.' },
      { content: 'Partial answer — limited evidence: 修复回退.\n\nPartial answer: see the retained evidence-backed structured entries.\n\nUnknown:\n- Remaining work: 汇总交付结果' },
    ];
    for (const note of notes) expect(isStandInAnswer(note.content)).toBe(true);
    expect(isStandInAnswer(real.content)).toBe(false);
    expect(isStandInAnswer('Partial answer: see the retained evidence-backed structured entries.\n\n番茄钟做好了。')).toBe(false);
    expect(answerArtifact([real, ...notes])).toBe(real);
    expect(answerArtifact([{ content: '旧答案' }, real])).toBe(real);
    // Only notes: the last one is all there is, so it is shown rather than nothing.
    expect(answerArtifact(notes)).toBe(notes.at(-1));
    expect(answerArtifact([])).toBeUndefined();
  });
  it('reads a site build reported only as its summary block, without the block or its link token', () => {
    // Shaped like the production 番茄钟 answer: loosely filled fields, no prose, and the runtime's Unknown list after it.
    const block = { schemaVersion: 'website-builder/1',
      changedFiles: [{ path: '/workspace/index.html', action: 'created', evidenceRefs: ['executor_82b40aa651f37a00ded55269087b8883'] }],
      preview: { status: 'started', url: 'https://32798-abc.instabox.tech/?_token=ibp_secret', port: 3000, evidenceRefs: ['executor_82b4'] },
      validation: [{ claim: '加载显示 25:00', status: 'passed', evidenceRefs: ['executor_82b4'] }, { name: '重置按钮', status: 'failed', evidenceRefs: ['executor_82b4'] }],
      artifacts: [{ name: 'index.html', path: '/workspace/index.html', description: '纯 HTML/JS 单文件番茄钟页面', evidenceRefs: ['executor_82b4'] }],
      blockers: [], unknowns: ['没在浏览器里点过开始/重置按钮'], notes: '静态服务在 3000 端口运行。' };
    const raw = `${JSON.stringify(block)}\n\nUnknown:\n- Remaining work: unverified or omitted items listed below.\n- Unknown: task "汇总交付结果" did not produce a valid output.`;
    const { text, caveat } = readableAnswer(raw);
    expect(caveat).toBe(true);
    expect(text).toBe('做好的文件：\n- /workspace/index.html：纯 HTML/JS 单文件番茄钟页面\n\n预览已启动，链接在详情里。\n\n检查通过 1 项。\n\n没通过的检查：\n- 重置按钮\n\n还没核实：\n- 没在浏览器里点过开始/重置按钮\n\n静态服务在 3000 端口运行。');
    expect(readableReply(JSON.stringify({ ...block, validation: [block.validation[0]], unknowns: [], notes: undefined, preview: { status: 'ready', url: 'https://example.com/' } })))
      .toBe('做好的文件：\n- /workspace/index.html：纯 HTML/JS 单文件番茄钟页面\n\n预览：https://example.com/\n\n检查通过 1 项。');
  });
  it('names every check that did not pass, and marks the answer unverified', () => {
    const block = { schemaVersion: 'website-builder/1', changedFiles: ['index.html'], blockers: [], unknowns: [],
      validation: [{ name: 'build', status: 'passed' }, { name: 'browser buttons', status: 'unknown' }, { name: 'mobile layout', status: 'skipped' }, { name: 'contrast' }] };
    expect(readableAnswer(JSON.stringify(block))).toEqual({ caveat: true,
      text: '做好的文件：\n- index.html\n\n检查通过 1 项。\n\n没确认的检查：\n- browser buttons\n- contrast\n\n跳过的检查：\n- mobile layout' });
    expect(readableAnswer(JSON.stringify({ ...block, validation: [block.validation[0]] }))).toEqual({ caveat: false, text: '做好的文件：\n- index.html\n\n检查通过 1 项。' });
  });
  it('says when the preview is not confirmed, and marks the answer unverified', () => {
    const block = { schemaVersion: 'website-builder/1', changedFiles: ['index.html'], validation: [{ name: 'build', status: 'passed' }], artifacts: [], blockers: [], unknowns: [] };
    const base = '做好的文件：\n- index.html';
    const read = (preview: unknown) => readableAnswer(JSON.stringify({ ...block, preview }));
    expect(read({ status: 'unknown', evidenceRefs: ['executor_1'] })).toEqual({ caveat: true, text: `${base}\n\n预览状态还没确认。\n\n检查通过 1 项。` });
    expect(read({ status: 'unknown', url: 'https://example.com/' })).toEqual({ caveat: true, text: `${base}\n\n预览状态还没确认。\n\n检查通过 1 项。` });
    expect(read({})).toEqual({ caveat: true, text: `${base}\n\n预览状态还没确认。\n\n检查通过 1 项。` });
    expect(read({ status: 'ready' })).toEqual({ caveat: true, text: `${base}\n\n预览已启动，但没给出链接。\n\n检查通过 1 项。` });
    expect(read({ status: 'failed' })).toEqual({ caveat: true, text: `${base}\n\n预览没能启动。\n\n检查通过 1 项。` });
    expect(read({ status: 'started', url: 'https://example.com/' })).toEqual({ caveat: false, text: `${base}\n\n预览：https://example.com/\n\n检查通过 1 项。` });
  });
  it('names a check described only by a long claim by its first clause, without links', () => {
    // The claims the production 番茄钟 summary carried, with no name and no status.
    const validation = [
      { claim: 'executor 报告已创建 /workspace/index.html：单文件、内联 CSS/JS、无外部资源；h1 与 document.title 均为「番茄钟」；加载显示 25:00（1500 秒，MM:SS）' },
      { claim: 'executor 用 curl https://32798-abc.instabox.tech/?_token=ibp_secret 确认服务返回 HTTP 200 且页面包含「番茄钟」' },
      { claim: '3000 端口预览链接已通过 process preview 获取' },
      { claim: '页面在手机宽度下布局正常、按钮可以点击、倒计时数字足够大、颜色对比度符合要求并且没有出现横向滚动条的问题' },
    ];
    const { text } = readableAnswer(JSON.stringify({ schemaVersion: 'website-builder/1', changedFiles: ['index.html'], validation }));
    expect(text).toBe('做好的文件：\n- index.html\n\n没确认的检查：\n- executor 报告已创建 /workspace/index.html…\n- executor 用 curl 确认服务返回 HTTP 200 且页面包含「番茄钟」\n- 3000 端口预览链接已通过 process preview 获取\n- 页面在手机宽度下布局正常、按钮可以点击、倒计时数字足够大、颜色对比度符合要求并且没有出现横向滚动条的…');
    expect(text).not.toMatch(/_token|ibp_|https?:/);
    // A name is the model's own short label and is shown as written.
    expect(readableAnswer(JSON.stringify({ schemaVersion: 'website-builder/1', changedFiles: ['index.html'], validation: [{ name: validation[3]!.claim }] })).text).toContain(validation[3]!.claim);
  });
  it('keeps a summary block it cannot read as it is', () => {
    const other = '{"schemaVersion":"project-pulse/1","progress":[]}';
    expect(readableAnswer(other).text).toBe(other);
    const broken = '{"schemaVersion":"website-builder/1","changedFiles":,"blockers":}';
    expect(readableAnswer(broken).text).toBe(broken);
    expect(readableAnswer('{"schemaVersion":"website-builder/1"}').text).toBe('{"schemaVersion":"website-builder/1"}');
  });
});
