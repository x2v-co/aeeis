# AEEIS 运维手册（开发版）

这份手册描述 AEEIS Runtime、Temporal Worker、调度器、投影和 RSI 控制面的基本处置路径。生产环境还需要把具体的部署、密钥、告警和供应商联系人补入组织内部值班手册。

## 1. 先判断服务状态

- `/health` 只表示 HTTP 进程存活。
- `/readyz` 表示必需依赖是否可用，包括领域仓库、模型和 dispatcher；返回 `503` 时不要把流量切入该实例。
- `/api/status` 用于查看模型路由、Temporal、DAG scheduler、Brain、Knowledge、Project Source、Tool Gateway、Agent Registry、RSI evaluator、External Agent、RSI、Projection 和运行模式；若已配置 Knowledge、Project Source、Tool Gateway、Agent Registry、RSI evaluator 或 Projection Sink，`knowledgeProviderHealth` / `projectSourcesHealth` / `toolsHealth` / `agentRegistryHealth` / `rsiEvaluatorHealth` / `projectionSinkHealth` 会显示其轻量探针结果。资料源、工具网关、Agent Registry、RSI evaluator 和 Projection Sink 健康检查是 optional，不会把核心 Agent readiness 伪装成失败或成功。
- `/metrics` 用于确认 HTTP 请求、运行、调度、投影和未知结果是否持续增长。HTTP 指标按方法、固定路由模板和状态码统计，并提供延迟直方图与当前并发数；不会把 Run ID、租户 ID 或原始 URL 放入标签。

Knowledge 和 HTTP Project Source 可通过 `AEEIS_KNOWLEDGE_HEALTH_URL` / `AEEIS_PROJECT_SOURCES_HEALTH_URL` 配置只读 GET 健康端点。地址必须与业务端点同源、使用 HTTPS（loopback 开发例外）、不含凭证/query/fragment；探针复用对应 Bearer token、禁止重定向，3 秒超时。未配置独立探针会明确显示 unavailable；该检查不搜索资料、不推进游标、不验证业务返回内容。File 探针确认普通文件可打开读取，内容格式仍在使用时验证。

配置 toolkit_new Registry 或旧版 HTTP Tool Gateway 后，`/readyz` 会读取只读 manifest 并显示 `tools` optional check，`/api/status` 返回 `toolsHealth`。探针只验证 manifest 协议和网关可达性，不执行工具、不产生副作用；失败时核心 readiness 仍由仓库、模型、dispatcher、domain 和 scheduler 决定。

Agent Registry 的 `agentRegistry` optional check 只验证本地 Registry 文件或 PostgreSQL 连接可读，不执行 Discovery、Admission、Revocation 或 Reputation 写入。

HTTP Projection Sink 可通过 `AEEIS_PROJECTION_SINK_HEALTH_URL` 配置同源只读 GET 健康地址。地址必须与 sink endpoint 同源、使用 HTTPS（loopback 开发例外）、不含凭证/query/fragment；探针复用 sink Bearer token、禁止重定向，最多等待 3 秒。健康检查不发送事件、不改变 outbox 状态。Feishu 应用/Webhook sink 没有独立健康调用时会明确显示 probe unavailable，不能用一次投影成功代替持续可达性。

HTTP RSI evaluator 可通过 `AEEIS_RSI_EVALUATOR_HEALTH_URL` 配置同源只读 GET 健康地址。探针不会提交评测 case，不产生 evaluator 账单或 evidence；没有独立探针时显示 probe unavailable。

先保存时间、实例、响应头中的 `x-request-id`、Run ID、Goal ID、Plan ID、Task ID、principal/tenant、最近 receipt 和相关 trace/request ID，再进行恢复操作。AEEIS 会接受符合格式的上游 request ID；非法或过长的值会被替换为新的 UUID。

查看 HTTP 指标时，先比较 `aeeis_http_requests_total` 的状态码分布，再查看 `aeeis_http_request_duration_seconds_bucket`、`_sum` 和 `_count`。`status="aborted"` 表示客户端在响应完成前断开；这种请求仍会从 `aeeis_http_requests_in_flight` 中释放。`/metrics` 自己的抓取会短暂计入并发数，不能把单次抓取中的 `1` 误判为泄漏。HTTP 计数器和直方图属于单个 HTTP 应用实例，重启后清零，应使用 `rate()` 并保留 Prometheus 的 instance 标签。断开连接只结束 HTTP 计量，不会取消已经发出的模型或工具调用；业务执行结果仍以持久化 Run/Receipt 为准。Prometheus 示例：

```promql
sum by (status) (rate(aeeis_http_requests_total[5m]))
histogram_quantile(0.95, sum by (le, route) (rate(aeeis_http_request_duration_seconds_bucket[5m])))
max_over_time(aeeis_http_requests_in_flight[5m])
```

## 2. Run 状态处置

### `unknown`

先读取 Run timeline 和 provider receipt，确认原始 `callId`、幂等键、input hash 及供应商审计信息。只使用同一幂等键重试，或调用对应的 model/tool/Agent reconcile 接口提交明确的 `completed` 或 `failed` 结果。不能通过重新创建 Run 来绕过未知状态。

### `waiting_external`

检查外部 Agent 的 delegation receipt、callback 事件、Grant 预算和 Agent Card 版本。若供应商已经执行但回调丢失，使用外部 Agent reconcile；若无法确认执行结果，保持等待并升级到供应商或人工审计。不要盲目再次委托。

### `paused`

确认暂停原因、是否有在途调用以及 owner/tenant 授权。恢复前先处理所有 `unknown` 或等待中的外部调用；恢复后观察同一 Run 的 timeline 和 receipt 是否继续单调推进。

### `failed` / `cancelled`

读取失败原因和最后一个 canonical receipt，区分可重试的暂时依赖故障、需要人工 reconcile 的未知结果和不可重试的协议/授权错误。取消后的调用结果不得复活 Run。需要重新执行时创建有明确来源和幂等语义的新 Run。

## 3. DAG 调度与 Temporal

查看 `GET /api/plans/:planId/scheduler`，确认 reservation、dispatch ledger 和后继节点状态。调度器卡住时先执行一次 `POST /api/plans/:planId/scheduler/reconcile`，再检查是否存在重复 reservation 或孤立 Run。

Temporal Worker 异常时检查 Worker `/health`、`/readyz`、namespace、task queue、Build ID 和版本策略。生产发布前必须对代表性的线上 history 执行 `npm run temporal:replay`；发生 Worker 版本不兼容时停止 promotion，使用兼容 Build ID 处理旧 history。

### Temporal 离线部署测试（kk-cn）

kk-cn 访问 `temporal.download` 会收到 Cloudflare 522。`cached-download` 默认 TTL 为 1 天，即使预先填充 `AEEIS_TEST_TEMPORAL_DOWNLOAD_DIR`，缓存过期后仍会重新下载。此类主机应设置 `AEEIS_TEST_TEMPORAL_SERVER_PATH`，直接使用本地可执行文件；它优先于下载目录，启动前会校验文件存在、是普通文件且可执行。

`@temporalio/testing` 1.24.0 的默认版本通过[版本解析地址](https://temporal.download/temporal-test-server/default?arch=amd64&platform=linux&sdk-name=sdk-typescript&sdk-version=1.24.0)解析为 Java SDK test server 1.40.0。Linux amd64 的[归档文件](https://temporal.download/assets/temporalio/sdk-java/releases/download/v1.40.0/temporal-test-server_1.40.0_linux_amd64.tar.gz)中，可执行文件为 `temporal-test-server_1.40.0_linux_amd64/temporal-test-server`；SDK 下载后在 downloadDir 中将它命名为 `temporal-test-server-sdk-typescript-1.24.0`（Linux 下无扩展名）。

1. 在可联网的 sg 主机上，从仓库目录运行一次工作流测试以下载二进制，然后记录文件类型和 SHA-256：

   ```bash
   AEEIS_TEST_TEMPORAL_DOWNLOAD_DIR=/var/tmp/aeeis-temporal-test npx vitest run tests/temporal-workflow.test.ts
   file /var/tmp/aeeis-temporal-test/temporal-test-server-sdk-typescript-1.24.0
   sha256sum /var/tmp/aeeis-temporal-test/temporal-test-server-sdk-typescript-1.24.0
   ```

   也可在 sg 直接下载上述 tar.gz 并解压，使用归档内的二进制：

   ```bash
   curl -fL 'https://temporal.download/assets/temporalio/sdk-java/releases/download/v1.40.0/temporal-test-server_1.40.0_linux_amd64.tar.gz' -o /var/tmp/temporal-test-server_1.40.0_linux_amd64.tar.gz
   tar -xzf /var/tmp/temporal-test-server_1.40.0_linux_amd64.tar.gz -C /var/tmp
   file /var/tmp/temporal-test-server_1.40.0_linux_amd64/temporal-test-server
   sha256sum /var/tmp/temporal-test-server_1.40.0_linux_amd64/temporal-test-server
   ```

2. 在 kk-cn 准备目标目录：

   ```bash
   sudo install -d -m 755 /opt/aeeis/test-bin
   ```

   在 sg 用 scp 复制到 kk-cn 的临时目录（若采用直接解压方式，替换源文件路径）：

   ```bash
   scp /var/tmp/aeeis-temporal-test/temporal-test-server-sdk-typescript-1.24.0 kk-cn:/var/tmp/aeeis-temporal-test-server
   ```

   在 kk-cn 安装并校验；`file` 应显示 Linux x86-64 可执行文件，SHA-256 必须与 sg 源文件一致：

   ```bash
   sudo install -m 755 /var/tmp/aeeis-temporal-test-server /opt/aeeis/test-bin/temporal-test-server
   sudo chmod 755 /opt/aeeis/test-bin/temporal-test-server
   file /opt/aeeis/test-bin/temporal-test-server
   sha256sum /opt/aeeis/test-bin/temporal-test-server
   ```

3. 在 kk-cn 的仓库目录运行部署测试：

   ```bash
   AEEIS_TEST_TEMPORAL_SERVER_PATH=/opt/aeeis/test-bin/temporal-test-server npm run test:deploy
   ```

若测试在容器内运行，必须把二进制以只读 bind mount 挂入容器，并传入环境变量，例如 Docker 参数 `--mount type=bind,src=/opt/aeeis/test-bin/temporal-test-server,dst=/opt/aeeis/test-bin/temporal-test-server,readonly -e AEEIS_TEST_TEMPORAL_SERVER_PATH=/opt/aeeis/test-bin/temporal-test-server`。路径必须是容器内可见的路径。

升级 `@temporalio/testing` 后，重新检查上述版本解析地址（更新 `sdk-version`），在 sg 重新下载对应版本并刷新 kk-cn 的二进制，再比较 SHA-256；本地路径模式不会自动更新二进制。

## 4. Projection Outbox

检查 projection event 的 destination、状态、attempt、hash 和最后错误。失败事件可以由 pump 按原幂等键重试；`unknown` 事件需要先确认外部 sink 是否已经收到，再执行 reconcile。不要删除 canonical 状态来“清理”投影积压。Feishu 或其他 sink 的凭证轮换后，先做单条低风险事件验证，再恢复批量 drain。

## 5. RSI 回滚

发生质量、成本、安全或回归告警时，立即停止 candidate 的 production traffic canary，保留当前 bucket、route snapshot 和观察证据。把 candidate 标记为 held 或 rolled back，恢复上一条已批准的 activation，并核对新旧版本的模型、Skill、Tool 和 policy digest。回滚完成后保留 incident、评测结果、线上样本和决策人记录，禁止直接删除候选。

### RSI 提案调用核查

提案器是可选的辅助发现步骤，不能绕过评测、审批、晋升或激活。开启后，检查 `GET /api/evolution/signals` 中的 `synthesis.state`、`inputHash`、`idempotencyKey` 和 `settled`。`started` 或 `unknown` 都表示供应商结果未确认；服务重启或请求超时后不要重新创建 Run，也不要再次发送相同请求。先从供应商日志取得原始 attempt 的结果和 usage，再向 `POST /api/runs/:id/rsi-proposal-synthesis-reconcile` 提交绑定核查。核查会追加事件并保留原始 `unknown` 记录；较晚到达的响应会被丢弃。若返回具体 proposal，AEEIS 仍会重新验证 evidence refs、base version、proposed version 和 typed activation schema，然后才允许进入普通 RSI candidate 流程。设置全局 `moneyUsd` 预算时，动态路由必须有 Planprice 的 USD 价格；固定模型可以设置 `AEEIS_RSI_PROPOSAL_SYNTHESIS_PRICES`。缺少价格时，调用会在发送前拒绝。


`attemptId`、`inputHash`、`idempotencyKey` 必须原样取自该 signal 的 synthesis 摘要；用供应商确认的真实 token 数替换示例数字。证据不足时可以确认 `proposal: null`；如果供应商确认失败，使用 `outcome: "failed"` 并省略 `output`。不要用零值猜测未知费用。

```json
{
  "attemptId": "<attempt id>",
  "inputHash": "<frozen SHA-256>",
  "idempotencyKey": "<frozen provider key>",
  "outcome": "completed",
  "output": {"proposal": null},
  "usage": {"inputTokens": 123, "outputTokens": 45},
  "reconciliation": {
    "source": "provider",
    "reference": "<provider receipt id>",
    "reason": "Provider confirmed the final response"
  }
}
```

`completed` 但未 `settled` 表示结果已保存、账本仍待结算：修复持久化故障后由 Pump 继续结算，不会再次请求模型，也不会在结算完成前为本 Run 开始另一条信号调用。若 `error` 表示超额或缺报用量，则保留拒绝结果，不发布该候选。

## 6. Agent 撤销与密钥轮换

发现外部 Agent 行为异常或凭证泄露时，先撤销 Agent Registry admission 和相关 Delegation Grant，再轮换 OAuth/HMAC 凭证。保留已经发出的 Grant、Context Pack digest、callback receipt 和撤销时间；对在途 Run 使用 reconcile 或取消，不用新凭证重放旧请求。轮换后验证 Agent Card、签名、权限和最小预算，再逐步恢复流量。

## 7. 备份、恢复与演练

使用 `npm run backup:postgres` 生成 custom-format 备份和 SHA-256 manifest，使用 `npm run backup:verify` 做只读校验。用显式的恢复管理员连接串运行 `npm run backup:restore` 或 `npm run recovery:postgres`，恢复到隔离数据库并检查关键表、行数和 `/readyz`。生产备份必须上传到独立、加密、受访问控制的存储，并定期演练包含真实依赖、凭证策略和 Temporal history 的恢复流程。

## 8. 事故记录

每次事故至少记录：开始/结束时间、影响范围、租户和 Run 范围、检测信号、最后可靠 receipt、处置命令、是否触发 reconcile/rollback、数据是否外泄、根因、修复、回归测试和后续 owner。涉及安全边界、隐私或凭证的事故按 `SECURITY.md` 私下报告。

## 9. Prometheus 观测 profile

开发环境可以用 `docker compose --profile observability up -d --build` 启动 Prometheus，控制面仍由 AEEIS 自己提供 `/metrics`。配置文件位于 `monitoring/prometheus.yml`，告警规则位于 `monitoring/alerts/aeeis.yml`；默认规则覆盖控制面不可达、控制面不就绪、HTTP 5xx、p95 延迟、Run/Task/Projection unknown 和 embedding reindex 连续失败。

生产环境使用 [monitoring/prometheus.production.yml](../../monitoring/prometheus.production.yml) 模板：通过 HTTPS 抓取，使用 secret 挂载 `bearer_token_file` 和 CA 文件。token 必须对应 AEEIS 的 installation `operator` Principal；反向代理可以提供网络隔离，但不能替代 AEEIS 自身的 Principal 校验。Prometheus 的 `up` 只表示抓取端点可达；业务 readiness 仍应同时探测 `/readyz`，不能用一次成功抓取代替依赖就绪检查。启动前运行 `npm run test:monitoring`，它会用 promtool 同时校验开发配置和生产模板。

Prometheus 界面只绑定本机 `http://127.0.0.1:9090`，profile 默认关闭，数据保存到独立 Compose volume。当前只计算并展示告警状态，没有配置 Alertmanager 或发送通知。运行 `npm run test:monitoring`（需要 Docker）可在离线时间序列上验证规则的等待、触发、恢复和健康空闲场景；运行 `npm run smoke:monitoring` 验证真实 target、规则和当前 HTTP 指标。后者可以识别旧镜像缺少指标的情况。CI 会启动该 profile 并执行这两个命令及业务 Compose smoke。

HTTP 错误率和 p95 按 `job, instance` 分别计算，避免健康实例掩盖故障；durable Run/Task/Projection 和 reindex 指标按 job 取最大值，避免同一事实库被多个 API 实例抓取时重复累加。多个独立安装应使用不同 job，或为规则增加安装维度。`*_total` 名称的这些 durable 状态指标是 gauge，不应对它们使用 `rate()`。HTTP `aborted` 属于结束的请求并计入总量，不算 5xx。无请求时不产生错误率告警。

规则阈值是开发初值：不可达 2 分钟、5xx 超过 5% 持续 10 分钟、HTTP p95 超过 2 秒持续 10 分钟、unknown 和 reindex 故障持续 15 分钟。同步执行和流式请求可能合理地超过延迟阈值，正式部署前应按路由 SLO 调整；unknown 告警是人工核查信号，不能据此自动重发外部调用。生产抓取必须使用 HTTPS 和 operator 凭证；仅靠反向代理不能替代已启用的 AEEIS Principal 验证。Worker readiness、告警通知送达和生产存储容量仍需部署侧验收。


生产观测容器可独立于开发 Compose 部署。先复制生产模板到部署配置目录，把 `targets` 和 `server_name` 改为实际 HTTPS 主机名，并将该主机加入 AEEIS 的 `AEEIS_PUBLIC_HOSTS`。准备可信 CA PEM 与 operator token 文件（只包含 token，不含 `Bearer ` 前缀），确保容器用户可读且宿主机访问受限，然后执行：

```bash
AEEIS_PROMETHEUS_CONFIG_FILE=/absolute/deployment/prometheus.yml \
AEEIS_METRICS_TOKEN_FILE=/absolute/secrets/aeeis-metrics.token \
AEEIS_METRICS_CA_FILE=/absolute/secrets/aeeis-ca.crt \
docker compose -f monitoring/compose.production.yml up -d
```

这是单独的监控部署，不会启动 AEEIS 或开发夹具；默认端口与开发观测容器相同，部署时选择其中一套。OIDC 模式使用带 operator 角色、匹配 issuer/audience 的有效访问 token，由部署侧负责到期前更新文件；这里不实现交互登录或自动续期。token 有安装级 operator 权限，不是专用只读 metrics 权限。模板和文件挂载校验通过，不代表真实证书、服务端授权或网络已验收。

readiness 的 repository/model/dispatcher/knowledge 检查并发执行，等待上限默认 5 秒。未完成的底层检查不会因下一次轮询而重复发起；超时只结束等待，不会强制取消适配器 I/O，底层调用持续挂起时需修复连接或重启进程。domain、taskScheduler、brain、evolution、collaboration 的 readiness 项仍只确认配置存在。指标 collector 失败时保留 HTTP 与 readiness 指标，并输出 `aeeis_metrics_collection_success{collector="…"} 0`，不把未知存储状态伪造为零；应先处理采集故障再判断业务状态计数。


## 10. RSI / 协作触发巡检

两类 Pump 的 checkpoint 分别名为 `rsi-proposal-pump` 和 `collaboration-trigger-pump`。PostgreSQL 存在 `aeeis_run_scan_cursors` 中；File 默认存在数据目录的 `run-scan-cursors.json`，可用 `AEEIS_RUN_SCAN_CURSOR_PATH` 配置。`revision` 表示已尝试批次的提交版本，`afterId` / `throughId` 表示本轮 Run ID 范围，`resume.offset` / `endOffset` 表示部分 Run 的事件范围。cursor 为 `{}` 表示上一轮已结束、下次从头巡检。正常空闲也会继续巡检，不应把 revision 变化当作产生了新候选或新协作任务。

后台巡检的节奏由三个设置控制（都在 `stack.env` 里设，改了以后用 `bin/deploy.sh` 让 API 重建）：

- `AEEIS_RUN_SCAN_IDLE_MS`（默认 60000，`0` 关闭暂停）：Run 扫描器安静一整轮后暂停多久，Run 变更通知会提前唤醒它们。
- `AEEIS_RUN_SCAN_REPLAY_MS`（默认 1800000，`0` 只在重启和触发策略变更时）：扫描器多久忘掉已处理过的 Run、整体重读一遍；进程重启也会整体重读。这一轮重读每个 Run 的全部事件，代价不小：2026-12-15 在 aeeis-sg（398 个 Run、平均约 440KB、2 核）实测，重启后的一轮约 14 分钟、读 Run 约 1.6 万次，按默认 30 分钟到点的一轮约 17 分钟、每分钟读 1600–2100 次，两次期间 API 大多占满一核。也就是说默认设置下 API 有一半以上时间在重读。
- `AEEIS_BOARD_RECOVERY_REST_MS`（默认 1800000，范围 1000–86400000）：任务看板两项全量恢复（逐个会话登记任务关联、逐个频道重建看板）安静一整轮后暂停多久。Run 变更不唤醒它们（变更的 Run 由看板扫描器恢复，看板 GET 也会自己修复），只有 replay 或失败会让它们提前再跑。调小会让没人查看的频道更快在后台修好，代价是每次都整份加载所有任务的 Run。

API 和 Postgres 长时间偏忙时，先分清是巡检还是页面：`sar -u` 里每 30 分钟一小段、持续 1–2 个采样点的是 replay；整段持续偏高、没有人用时（例如夜里）就降下来的，是有人开着工作台。2026-12-16 在 aeeis-sg 的实测就是后者：夜里 12%–17%，10:20 起有一个可见的页面开着，升到 52%–85%。页面每 2 秒触发一次刷新，上一轮没完成就不发下一轮，所以一轮越慢，机器越是一直被占满。查数据库时用 `pg_stat_activity` 采样看 `aeeis_runs` 的查询；按 owner 过滤 Run 必须用 `scan_owner` / `scan_tenant_id` 列，写成 `state->>'owner'` 会把每个 Run 整份解压一遍。

出现处理错误时先查看对应 Run/event 和 Pump 日志。单条错误不会挡住其他 Run，会在下一轮重访；cursor 保存失败会保留旧位置并重放，重复调用由 durable attempt、signal ID 和 Trigger Decision 幂等拦截。不要把 cursor 前移来掩盖处理错误。未知供应商调用仍必须按原有 reconcile 流程核查，清理 checkpoint 不能授予再次调用供应商的权限。

恢复备份时保留 cursor 可继续扫描；丢失 cursor 会从头重放，领域事实和幂等回执必须完整恢复。此实现限制每批读取量，不保证固定发现延迟；持续检查单个 Run 的大小、全轮巡检时长和 Pump 错误，并对实际数据容量验收。

## 11. Threads 部署与恢复

PostgreSQL 的 `PostgresRunRepository.init` 在现有 `runs` migration advisory lock 事务内，按 001 之后的顺序应用以下可重复执行的 additive migrations：

| Migration | 内容 |
| --- | --- |
| `002-threads.sql` | `aeeis_threads`、Run membership/parent/sequence 列、约束及唯一序号索引 |
| `003-thread-followups.sql` | `aeeis_thread_followups`，持久化 key/request hash、冻结 history 和 preparation checkpoints |
| `004-thread-shares.sql` | `aeeis_thread_shares`，独立 token hash、过期/撤销时间与 `through_sequence` |

文件位于 `src/adapters/migrations/`，bootstrap 使用对应的源码 SQL 常量。旧 Run 的 nullable membership 列无需回填，JSON schemaVersion 仍为 1。002 的 membership CHECK 为 `NOT VALID`，约束新写入并避免启动时扫描历史记录；索引构建仍取得普通 DDL 锁。按[生产迁移手册](../runbooks/aeeis-production-migration.md)先备份，并在生产规模副本上确认 bootstrap 的锁持续时间，再安排维护窗口。API 与 Worker 使用兼容的同一版本；有 threaded Run 后，不允许旧 writer 修改它们。回滚应用时保留 additive 表、列和数据。

下面是 `src` 实际读取的完整 thread/history/share 环境变量清单（核对 `src/server.ts` 和 `src/runtime/run-shares.ts`，后者用 `process.env[name]` 读取）：

| 环境变量 | 默认值 | 限制与作用 |
| --- | --- | --- |
| `AEEIS_THREAD_CONTEXT_BUDGET_BYTES` | `12288` bytes（12 KiB） | 正整数，最大 `65536`；服务端 follow-up history 预算及请求上限；每个请求只能调低；新快照单个摘录最多 2 KiB，渲染后最多 16 KiB |
| `AEEIS_SHARE_TTL_SECONDS` | `604800` seconds（7 天） | 正整数，最多 `31536000`；有效默认值取本值与 maximum 的较小者，Run 与 Thread share 共用 |
| `AEEIS_SHARE_MAX_TTL_SECONDS` | `2592000` seconds（30 天） | 正整数，最多 `31536000`；share 请求 `ttlSeconds` 的上限 |

其余 history 限制是源码常量：20 个祖先、每 Run 最多 8 个 final artifacts、每 excerpt 8192 bytes、转义后输入 65536 characters；export 以 100 条存储分页、32 MiB 总限额读取。没有独立的 thread enable、ancestor limit 或 thread TTL 环境开关。配置修改后重启 API；既有 Run 的冻结 history 与已签发 share 的截止时间不会被重写。通用 `_FILE` 敏感配置注入机制仍可用。CLI 的 `AEEIS_BASE_URL` / `AEEIS_TOKEN` 是客户端输入，默认未设置；现有单 Run debug metadata 的 `AEEIS_GIT_COMMIT` 默认 `unknown`。

文件模式的 metadata、Run、reservation journal 和 `.thread-shares.json` 与 Run 仓库一起备份，保持 single-writer lock；可重建的索引不能替代 canonical 文件。重启时先恢复 pending follow-up reservations，再执行 boot/reconcile dispatch；已完成的 history、connector 和 Brain checkpoints 会复用，commit 前的失败不会把部分链接的 Run 交给 dispatcher。进程在 provider result 与 checkpoint publication 之间中断产生的 `started` 歧义不能自动重发，需要核查供应商证据。恢复完成后用原 `Idempotency-Key` 重试并确认 Run ID、sequence 和 history hash 相同；同 key 改请求应返回 409。

Local 与 Temporal 都在原子提交 membership 后通知 dispatcher；每个 Run 对应自己的 workflow ID，parent 已完成后保持完成。若 commit 后 notify 失败，检查 `dispatch.failed`，恢复执行服务并使用该 Run 的 resume dispatch（`POST /api/runs/:id/dispatch`）或既有 boot/reconcile 恢复，不要另建 follow-up。审批与回答唤醒 child 的 workflow。用 owner 读取 timeline/export、用 share token 检查 cutoff 和 redaction，再验证撤销后的页面、API 与 export 均为 404。使用步骤见 [README Try threads](../../README.md#try-threads)。

## 12. 静态加密和行级安全

**两个数据库身份。** `AEEIS_DATABASE_MIGRATION_URL` 是拥有表的 owner，只用于建表和迁移；`DATABASE_URL` 是应用登录（例如 `aeeis_app`），不拥有任何表、不是超级用户、没有 `BYPASSRLS`。每次迁移后 owner 给应用登录授予普通的增删改查，启动最后对所有租户表启用行级安全（`aeeis_tenant` 策略）。部署栈的 `postgres-roles` 一次性服务会创建或更新 `aeeis_app`，密码来自 `AEEIS_APP_DB_PASSWORD`。

**租户范围。** 带身份的 API 请求以它的租户读写；运维接口、签名 Webhook、分享链接、启动和后台任务以系统身份读写。数据库会话里两个都没设置时，租户表返回空。Brain、代理注册表、RSI、扫描游标等是整套安装共用的数据，不在行级安全之内（见 `src/adapters/postgres-pool.ts` 的 `INSTALLATION_TABLES`），仍由应用代码检查。

**内容加密。** 主密钥是 32 个随机字节：

```bash
openssl rand -base64 32 > secrets/content-key && chmod 400 secrets/content-key
```

配置 `AEEIS_CONTENT_ENCRYPTION_KEY_FILE` 后，Run（资料、产物、模型调用和事件数据）、Thread 追问请求和上下文快照、对话、会话事件、Goal 记忆、Brain 主张正文和记忆/Brain 的变更历史都以 AES-256-GCM 写入，每个租户一把数据密钥，数据密钥由主密钥包裹后存在 `aeeis_content_keys`。SQL 需要过滤的字段（状态、owner、tenant、时间、待处理标记）保持明文。所有 hash 都在加密前对明文计算，审批、证据和幂等不受影响。

- **备份。** 数据库备份里是密文。主密钥要单独备份、单独授权；**没有主密钥，备份无法读取。** 恢复演练要带上同一把密钥（`AEEIS_CONTENT_ENCRYPTION_KEY_FILE`）。
- **存量数据。** 读取同时接受明文和密文。配置密钥后，API 在后台分批加密旧行；`npm run content:keys -- status` 查看还剩多少明文，`npm run content:keys -- backfill` 立即加密全部。记忆和技能的变更历史是只追加的，已有条目保持原样，新条目加密。
- **轮换主密钥。** 新密钥放进 `AEEIS_CONTENT_ENCRYPTION_KEY_FILE`，旧密钥放进 `AEEIS_CONTENT_ENCRYPTION_PREVIOUS_KEYS_FILE`（可多行），重启后运行 `npm run content:keys -- rewrap`，确认输出全部改用新密钥后再移除旧密钥。轮换只重新包裹数据密钥，不重写数据。
- **File 存储。** 不加密；单机使用磁盘加密保护 `AEEIS_DATA_DIR`。

**生产启动检查。** 生产模式缺少主密钥、缺少 `AEEIS_DATABASE_MIGRATION_URL`、两个连接串相同，或应用登录仍是表 owner／超级用户／可绕过行级安全时，拒绝启动。只有一位主人的节点可以设置 `AEEIS_ALLOW_UNENCRYPTED_SINGLE_NODE=1`，不加密、不分角色启动，每次启动都会警告；它不能和多用户登录（OIDC、主体目录）同时使用。

**已有部署升级。** 在 `stack.env` 里加 `AEEIS_APP_DB_PASSWORD` 和 `AEEIS_CONTENT_ENCRYPTION_KEY_FILE`，把密钥文件放到 `secrets/`，再部署。`postgres-roles` 先创建 `aeeis_app`，API 以 owner 迁移、授权、启用行级安全后，改用 `aeeis_app` 服务，并在后台加密旧数据。**回滚：** 旧版本读不了加密后的行，所以配置密钥之后不能回滚到本版本之前（没有解密导出的命令）。只想退回角色拆分时，把 `DATABASE_URL` 改回 owner 即可，行级安全对 owner 不生效。

### 例程 Webhook（#128）

`POST /webhooks/routines/:id` 默认关闭。SRE 在 API 环境中设 `AEEIS_ROUTINE_WEBHOOKS_ENABLED=1` 并重启，主人还需通过例程界面的「开启 Webhook」或 `POST/PATCH /api/routines` 设置 `webhookEnabled: true`。新建和旧例程都默认关闭；任一开关关闭、例程不存在或不是 Webhook 类型时返回 `404`。暂停/恢复仍独立控制例程状态。Stack 的 API 已通过 `env_file` 加载 `stack.env`，无需另外修改 Compose。

Webhook secret 复用本节的 AES-256-GCM 信封加密和租户数据密钥，只加密 `webhookSecret` 字段，并绑定租户与例程 ID。需要 PostgreSQL 和现有 `AEEIS_CONTENT_ENCRYPTION_KEY_FILE`；即使设置 `AEEIS_ALLOW_UNENCRYPTED_SINGLE_NODE=1`，也不能新建或更新明文 secret，缺少 cipher 的写入返回 `503`。File 模式仍可使用定时例程、读取旧明文 secret，但当前启动流程不为 File 模式配置 cipher，不能创建或修改带 secret 的例程。旧明文可兼容读取，配置密钥后下一次成功修改例程（例如 PATCH 开关或换密钥）会将该条 secret 写成密文；未修改的旧条目仍是明文。例程 secret 不属于通用 `content:keys backfill` 的处理目标，升级时应逐条 PATCH 或轮换。主密钥备份、轮换和按租户 RLS 沿用本节流程，写入密文后旧版本不能读取。

调用方发送 `x-aeeis-timestamp`（Unix 整数秒）、`x-aeeis-delivery`（每个例程内唯一的 nonce，1–200 字符，仅字母、数字及 `. _ : -`）和 `x-aeeis-signature: sha256=<hex>`。签名为 `HMAC-SHA256(secret, timestamp + "." + deliveryId + "." + 原始请求体)`，覆盖时间戳、nonce 和原始字节；任意篡改或时间偏差超过正负 300 秒均返回 `401`。调用方与服务器应同步时钟。重试可重新签名，但必须保留原投递 ID；去重记录随投递持久化，跨实例/重启生效，在例程存续期间不复用 nonce。重放返回 `duplicate`（已处理）或 `pending`（等待后台重试），不会由该请求再次启动 Run。

每个 API 进程按例程限制每 60 秒最多 60 次入口尝试（含错误签名和重放），超限返回 `429` 和秒数 `Retry-After`；不同例程的额度独立。此限流不跨进程共享，重启会重置，多副本的部署可在 Ingress 再设聚合限流。`AEEIS_ROUTINE_INTERVAL_MS` 默认仍是 15000：它只影响定时例程和失败投递重试的检查延迟，Webhook 接收及重放/限流时间窗独立执行，本次无需调整。
