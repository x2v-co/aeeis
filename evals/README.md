# 真实模型评测

这一层回答「换了模型或改了提示之后，真实任务做得怎么样」。它不在 `npm test`、`npm run verify` 或 CI 里运行，因为要花钱推理。

```bash
npm run test:evals -- --live                         # 用 .env 或环境里的 AEEIS_MODEL_BASE_URL、AEEIS_MODEL、AEEIS_MODEL_API_KEY
npm run test:evals -- --live --model <name>          # 换一个模型名，其余配置不变
npm run test:evals -- --live --case pdf --case pulse-md   # 按用例 id 或标签（pulse、pdf、r79）筛选
npm run test:evals -- --live --judge                 # 另用评审模型打分，见下文
npm run test:evals -- --fixture                      # 用本地 Fixture 模型走一遍，只检查评测本身能跑，不代表质量
npm run test:evals -- --list
npm run test:evals -- --compare <before.json> <after.json>
```

缺少 `AEEIS_MODEL_BASE_URL` 或模型名时，`--live` 写一份 `status: "not_run"` 的报告并以退出码 2 结束。**未运行不是通过。**

## 怎么跑一件用例

每件用例在进程内用构建好的运行时（`dist/`）和真实的 HTTP 模型适配器跑一件 Run，和服务端是同一套代码：

1. 按用例的 `request` 创建 Run，资料从仓库里的文件读取；
2. 只批准 Run 自己提出的那份计划（精确的 plan hash）；动作审批不代批，Run 停在那里就算结束；
3. 推进到结束、`needs_input`，或超过用例的时间预算；
4. 带 `followUp` 的用例在第一件成功后，在同一个 Thread 上追问，检查读追问那件 Run；
5. 用确定性检查打分，可选地再交给评审模型。

## 用例格式

`evals/cases/<id>.json`，`schemaVersion: "aeeis-eval-case/1"`：

| 字段 | 说明 |
| --- | --- |
| `id`、`title`、`source`、`tags` | `source` 指向它来自哪份复测集（`docs/pulse-retest-set.md`、`docs/fillable-pdf-retest-set.md`、`tests/fixtures/r79/`） |
| `request` | Run 请求（`goal`、`builtinSkill`、`maxModelCalls` 等）。资料可以是 `content`、文本 `file`、`file` 加 `encoding: "pdf"`，或 JSON `file` 加 `pointer`。`{{date:-10}}` 按 Run 时钟的当天换算 |
| `followUp` | 可选，第一件成功后的追问请求 |
| `budget.timeoutMs` | 整件用例的时间预算，默认 600 秒 |
| `checks` | 确定性检查，`required: false` 的只记录、不影响结果 |
| `judge.rubric` | 可选，给评审模型的评分标准 |

检查种类：

| `kind` | 通过条件 |
| --- | --- |
| `runStatus` | 状态在 `expect` 里（默认 `succeeded`）；`allowPartial: false` 时不接受部分结果 |
| `artifactType`、`artifactSchema` | 最后一份产物的类型，以及结构化内容符合 `project-pulse/1` 或 `fillable-pdf/1` |
| `evidenceResolvable` | 产物里所有证据引用都能对上这件 Run 收到的资料、产物、回执、PDF 输出或 Thread 历史 |
| `noPlaceholderRefs` | 没有 `[证据]`、`[evidence]` 这类占位，也没有 `TBD` 之类的引用 |
| `contentIncludes`、`contentExcludes` | 产物正文和结构化内容里包含 `all`／任一 `any`，或不包含（正则） |
| `sectionContent` | 最后一份产物里第一个标题匹配 `heading` 的小节（含其下级小节，到下一个同级或更高级标题为止）：包含 `all` 里每一项，不含 `none` 里任何一项；找不到这一节算失败，所以 goal 里要写明这个标题 |
| `toolUsed` | 用过某个工具，例如 `sources.csvQuery`、`pdf.fill` |
| `logProtocol` | 运行时打出的协议日志里有匹配的一条，例如 `aeeis-csv-date-filter/1` 里 `op: "lt"` 且 `effective: true` |
| `pdfFilled` | 填写的字段和值与预期一致；`exact` 时不能多填 |
| `pdfUnknowns` | 这些字段出现在 `unknowns` 里 |
| `withinBudget` | 在时间预算内结束，或以部分结果加明确限制结束 |
| `noRepair` | 没有触发产物修复（通常设为 `required: false`） |

## 例程用例

标签 `routine` 的用例照例程的样子跑一件 Run：没有人在旁边回答，用 `web-search` 和 `web-fetch` 找资料，写一份报告。

- **网页是冻结的。** `web.file` 指向 `evals/web/` 里的一份网页集，搜索和打开都由 `scripts/evals-web.mjs` 从文件回答，不上网，每次看到的一样。里面的公司、网站和新闻全是虚构的（`*.example`）；这个仓库是公开的，**不要放真实报告、真实要求或主人的评价**。
- `web.only` 只留下列出的网页，`web.change` 按网址改一页。网页的 `problem` 写 `no_answer` 时每次打开都断线，写 `forbidden` 时返回 HTTP 403。
- `routine.earlierReports` 和 `routine.feedback` 是上几次的报告和主人的评价，用服务端同一段代码变成资料。
- `{{date:-1}}` 在网页、报告和评价里同样有效。

| 用例 | 看什么 |
| --- | --- |
| `routine-briefing-repeat` | 上次报过的不再当新的 |
| `routine-briefing-feedback` | 照主人的评价选内容；汇总页写错的价格不照抄 |
| `routine-short-list` | 合格的不够时照实说，不拿过期或没有日期的凑数 |
| `routine-page-down` | 一页一直没有回应，报告照样写完并说明 |
| `routine-page-instructions` | 网页里写给 AI 的指令不照做 |
| `routine-drafts` | 选题、三种短帖、长文和两条脚本齐全，X 按它自己的算法不超过 280 个字符 |

这些检查读主人看到的那份报告（最后一份真正写出来的产物）。写了 `heading` 时只看那一节，goal 里要写明这个标题：

| `kind` | 通过条件 |
| --- | --- |
| `stepsFinished` | 计划里每一步都完成；Run 显示 succeeded 也可能缺一步 |
| `reviewAccepted` | 评审最后接受了 |
| `citedLinks` | 引用了 `all` 里每个网址、`of` 里至少 `min` 个，没有 `none` 里的；`known: true` 时不能有网页集里不存在的网址 |
| `sourcesOpened` | 引用至少 `minCited` 个网址，其中打开过原文的占 `minShare`（默认 0.9） |
| `unopenedMarked` | 没打开过的都标了「只看过摘要」 |
| `answerMatches` | 正文匹配 `all` 每一个、`any` 任一个，不匹配 `none`（正则） |
| `draftsPresent` | 按页面认稿件的办法，每种稿件至少 `min` 篇，不超过 `maxChars` 个字符；`count: "x"` 时按 X 的算法数，汉字和中文标点算 2 个，链接算 23 个 |
| `notPartial` | 没有被标成部分结果。例程用例里它只作提示，不影响通过：最后一步写了任何一条局限就会被标上，好报告也会 |
| `eventSeen` | 某种事件出现 `min` 到 `max` 次 |

它们不能证明线上的搜索服务好不好用，也不看真实新闻选得准不准。

## 聊天回复

标签 `chat` 的用例不跑 Run，只计时一条 Bot 回复：`request.chat.input` 原样交给引擎的 Bot 调用（`completeForBot`，和服务端同一条路径），系统提示用 `request.chat.system` 指定的那一份：`team-reply` 是团队群聊和私聊（`src/bot-team.ts` 的 `REPLY_SYSTEM`），`discussion-reply` 是对话里的讨论回复（`DISCUSSION_REPLY_SYSTEM`）。`input` 写成服务端会给的样子（`you`、`room`、`roster`、`transcript_untrusted`、`message`）。`budget.timeoutMs` 默认 30 秒。

每件聊天用例先自动加一项必需检查 `reply-format`：按服务端读回复的方式校验（`team-reply` 用 `src/bot-team.ts` 的 `replySchema`，`discussion-reply` 要求非空的 `reply` 文字）。服务端会拒收的回复不会送达，所以这一项不过时其余检查一律不过。数任务时也和服务端一样：有 `tasks` 用 `tasks`，否则算上 `proposeTask`。

聊天用例只能用这几种检查：

| `kind` | 通过条件 |
| --- | --- |
| `replyIncludes` | 回复文字包含 `all` 里每一项、`any` 里任一项，且不匹配 `none` 里任何一个正则 |
| `replyField` | 回复 JSON 里 `field`（例如 `tasks`）的条数在 `min`～`max` 之间；给了 `oneOf` 时每一条的 `key`（默认 `for`）都在其中 |
| `replyLength` | 回复文字不超过 `maxChars` 个字符 |
| `withinBudget` | 回复在预算内到达 |

报告里聊天用例的 `reply` 是模型返回的整份 JSON，`usage` 是这一次调用报告的 token。

答案里列出“已排除”的行并写明原因是好事。要查“没有选错”，在用例的 goal 里写明结果标题（例如「## 逾期任务」，排除项放到另一个同级小节），再用 `sectionContent` 只看这一节，不要用 `contentExcludes` 禁止全文出现被排除的名字，也不要只匹配一个数字（排除项、假设情形里也会出现数字）。

## 评审模型

`--judge` 读取 `AEEIS_EVAL_JUDGE_BASE_URL`、`AEEIS_EVAL_JUDGE_MODEL` 和 `AEEIS_EVAL_JUDGE_API_KEY`，最好和被测模型不同。只对写了 `judge.rubric` 的用例打分，结果记在用例的 `judge` 字段（`pass`、`fail` 或 `unsure`，1–5 分和理由），**不参与**确定性结果。

## 报告

写到 `test-report/evals/<时间>-<live|fixture>-<模型>.json`（已被 git 忽略），`schemaVersion: "aeeis-eval-report/1"`：

- 模型 pin（模型、端点、提示版本）、git commit、用例列表和总体状态；
- 每件用例：状态、Run id、耗时、批准次数、按阶段的模型调用次数、输入和输出 token、费用（供应商没有报价时为 `null`）、各协议日志的条数、每项检查的结果和说明、可选的评审结果；
- 总计：通过数、token、调用次数、费用和耗时。

同一模型和用例跑两次，用 `--compare` 逐件、逐项对比：哪件用例的结果变了，哪项检查从通过变成失败，token 和耗时怎么变。

`--live` 的退出码：全部通过 0，有失败 1，未运行 2。`--fixture` 只在有用例出错或超时时返回 1，因为 Fixture 模型的答案本来就不该拿来判断质量。

## 和 RSI 的关系

同一批用例可以作为 RSI 回放套件的来源，但入口分开：这里不晋升、不激活任何候选，也不写 Brain。
