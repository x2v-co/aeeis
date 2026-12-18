# 凭据主机

密码库设计第 5.1 节的「凭据主机」：一台单独的小机器，跑登录浏览器。沙箱主机上不出现任何密码、TOTP 种子或登录态。

```
Run 容器 ──browse.py──▶ Run 的 proxy 容器（转发，带 Run 通行证）──Tailscale──▶ host.py ──▶ 每个 Run × 凭据一个 login_browser.py
                                                                               │
                                                                               └──▶ AEEIS API /credential-host/*（查、取值、存登录态、记录）
```

## 每次请求查什么

- `host.py`：通行证是 API 签的（Ed25519，这里只有公钥）、没过期；请求来自通行证上写的那台沙箱主机（`AEEIS_SANDBOX_HOSTS` 里它的 Tailscale 地址）；API 说这个 Run 还在跑（缓存 5 秒）。
- API：同样的通行证再查一遍；第 1、2 条（能不能用、有没有允许）；每次开登录浏览器前、每一步之前都查。
- `login_browser.py`：第 3 条（顶层页面和输入框所在框架的来源都在凭据的 `origins` 里）、第 4 条（密码只进 `type=password`，验证码只进像验证码的框）；`blockedPaths` 对页面发出的每个请求都查；出口只走 `proxy.py`，白名单是凭据的网站和附属主机。
- 值：通过第 3、4 条之后才向 API 要，一次一个字段；密码每条凭据每小时最多填 5 次（所有 Run 加起来）。TOTP 验证码在 API 里算，种子不出 API。
- 回给模型的地址、标题、页面文字都过抹除表；截图里填过的输入框和会被抹除的文字涂黑。命中记 `leak_redacted`（凭据标成「建议更换」）或 `secret_pattern_redacted`。

## API Key（第 6 节）

`/key/<cred_id>/<path>` 是容器里的命令用一条 API Key 发的一个请求（`key_relay.py`）：

- 同样先查通行证、来源和 Run；然后**每个请求**都问 API（`/credential-host/key`）：能不能用、有没有允许、这个方法和路径行不行。都过了才拿到值，放进那一个请求头，用 TLS 发给这条 Key 绑定的主机。
- 主机解析到内网地址就拒绝；跳转不跟。凭据主机自己要能连外网的 443。
- 响应只放行文本类，抹掉这条 Key 和像秘密的内容。流式响应边到边发，只留住还可能是秘密开头的那一截。
- 请求体最多 5 MB，不按流式来的响应最多 10 MB，同时最多 16 个请求。

`/git/<cred_id>/<owner>/<repo>.git/...` 是同一条 Key 给 `git` 用（第 6.2 节）：只走 `info/refs`、`git-upload-pack`、`git-receive-pack`，只给主人写的仓库，发到 Key 的 git 主机，请求头是 `Authorization: Basic`。git 的响应（`application/x-git-*`，最多 1 GB）和主人点名放行的类型（最多 50 MB）原样传过去，不做抹除。

更新这一部分要三样一起上：API、凭据主机镜像、沙箱镜像（里面的 `proxy.py` 转发 `/key/` 和 `/git/`）。旧的沙箱镜像会回 `403 Only login-browser steps are forwarded`。

宿主机上 `host.py` 旁边要有 `key_relay.py`，少了它 `host.py` 起不来。先上 API，再上凭据主机。

回退前先删掉所有 API Key：旧的 API 不认识这一类凭据，读到就报错，那个人的整个凭据列表都打不开。

## 配置

API（`stack.env` 或 secrets）：

| 设置 | 说明 |
| --- | --- |
| `AEEIS_RUN_PASS_KEY_FILE` | 32 字节 Ed25519 种子（`openssl rand -base64 32`），API 用它签通行证 |
| `AEEIS_CREDENTIAL_HOST_TOKEN_FILE` | 凭据主机调用 API 用的令牌 |

两样都配上、密码库也开着时，API 启动时打 `aeeis-credential-host-api/1`，带公钥。凭据主机调用 API 时用的主机名（`AEEIS_API_URL` 里的，比如 `aeeis-sg`）要加进 API 的 `AEEIS_TRUSTED_HOSTS`：`/credential-host/*` 和 Worker 的 `/internal/*` 一样，只接受内部主机名，公网主机名会得到 `403 Untrusted host`。也可以 `node scripts/run-pass-key.mjs <key file>` 打出公钥。

沙箱配置（`sandbox.json`）：`"credentialHostUrl": "http://<凭据主机的 Tailscale 地址>:8743"`、`"credentialHostName": "aeeis-sandbox-2"`，要 `network: "proxied"`。配了多台沙箱主机（`hosts`）时，这两项写在用得上存下的登录的那台主机下面（`hosts.vps.credentialHostUrl` / `credentialHostName`），不写在 `sandbox` 里：凭据主机按名字和地址认每台沙箱主机，几台共用一个名字它分不出来。没写的主机用不了存下的登录。

凭据主机：

| 设置 | 说明 |
| --- | --- |
| `AEEIS_RUN_PASS_PUBLIC_KEY` | 上面的公钥（base64） |
| `AEEIS_CREDENTIAL_HOST_TOKEN` | 和 API 的同一个令牌 |
| `AEEIS_API_URL` | API 的地址（经 Tailscale）；它的主机名要在 API 的 `AEEIS_TRUSTED_HOSTS` 里 |
| `AEEIS_SANDBOX_HOSTS` | `{"aeeis-sandbox-2": ["100.x.y.z"]}` |
| `AEEIS_LOGIN_BROWSER_COMMAND` | 起一个登录浏览器的 argv（JSON）。生产上每个一个容器，见下 |
| `AEEIS_CREDENTIAL_HOST_BIND` | 只绑 Tailscale 地址 |

每个登录浏览器一个容器（自己的 PID、网络、文件系统；不给 shell）：

```json
["docker", "run", "--rm", "-i", "--log-driver", "none", "--network", "aeeis-login", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
 "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/login", "--memory=1g", "--pids-limit=256",
 "aeeis-credential-host", "/opt/aeeis/login_browser.py"]
```

`--log-driver none` 不能省：登录浏览器用标准输出和 `host.py` 说话，人来处理时的画面、登录成功后要存的会话（cookie）都从这里过。Docker 默认会把标准输出写进宿主机的日志文件，直到容器删掉。

这时 `host.py` 要能用 Docker（跑在 VM 上，或者容器里挂 Docker socket）。
