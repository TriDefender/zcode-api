<div align="center">

[中文版](README.md) | [英文版](README_EN.md)

<img src="Android-APP/design/assets/zcode-app-icon.png" width="88" alt="ZCode Proxy 图标" />

# ZCode Proxy

**把你的 GLM 编码套餐，接进所有 AI 编程工具。**

一个跑在自己电脑上的小工具：智谱 Z.AI / Bigmodel 的编码套餐（个人套餐 / 体验套餐）
本来只能在官方客户端里用，ZCode Proxy 在本机把它变成标准的 OpenAI / Anthropic 接口，
于是 Claude Code、Codex、Silly Tavern ……都能直接用上你的套餐额度。

[快速上手](#-一分钟上手) · [接入编码工具](#-把编码工具接上来) · [手机版](#-手机版-android) · [常见问题](#-常见问题)

</div>

---

## 它能帮你做什么

- 🧩 **一个地址，三种格式** —— OpenAI、Anthropic、Responses（Codex 专用）接口都在本机 `127.0.0.1:8080` 上，工具认哪种就给它哪种。
- 🖥️ **带图形面板** —— 终端启动就是一块可视化面板（也可纯后台运行），启动、登录、看日志点点就行，还能用手机管理。
- 📱 **安卓 App** —— 手机上启动/停止代理、看实时日志、切换服务商，出门在外也好用。
- 💬 **自带网页聊天** —— 打开 `/webui` 就是一个本地 ChatGPT 风格聊天页，随手测试模型。
- 🌙 **闲时通道 & 套餐秒抢**（可选）—— 错峰时段的免费额度通道、限量体验套餐自动领取，都是内置功能。
- 🔌 **套餐内 MCP 聚合端点** —— ZCode 官方插件 MCP（天眼查 / Wind / 同花顺 iFinD…，136 个工具）聚合到**单一** `/mcp` 端点（streamable HTTP，工具名 `{plugin}__{tool}` 命名空间化——客户端只配一个 MCP server 即可，需 coding-plan 登录，浏览器 `GET /mcp` 查看目录）；自带网页聊天还能外挂你自己的 MCP 服务器给模型当工具用。
- 🎨 **套餐内媒体生成（MCP 工具）** —— 生图（Seedream）、生视频（SeedDance）、HappyHorse AI 视频、3D 模型生成（Hyper3D / Meshy / Hi3D）共 13 个工具直接挂在 **`/mcp` 聚合端点**上（与官方插件同名同参，客户端配一个 MCP server 即得全部能力；需 coding-plan 登录，走官方 ToolHub 网关计费——实测**不占套餐 LLM 额度**，按 ToolHub/MaaS 计费）；语音识别 / 语音合成（Seed-ASR / Seed-Audio）仍以 `/api/v3/*` REST 端点暴露（体限详见 [`config.example.yaml`](config.example.yaml)）。
- 🪟 **全平台** —— Windows / macOS / Linux 一份代码直接跑，也能编译成单文件程序或 Docker 部署。

## 🚀 一分钟上手

### 第 1 步：从[GitHub Releases](https://github.com/TriDefender/zcode-api/releases)下载最新版本的exe

没错，这就完了，就是这么简单

启动后进入终端控制面板（这就是主界面）：

<img src="docs/images/tui-annotated.png" alt="ZCode Proxy 终端控制面板" width="980" />

面板四块卡：**登录与设置**（服务商 / 套餐 / 登录）、**套餐用量**（余量占比条 + 重置倒计时，按 <kbd>r</kbd> 或点 Refresh 刷新）、**代理服务**（启动停止 / 当前配置）、**日志**（每个请求一行，实时滚动）。按 <kbd>s</kbd> 启动代理，看到 `Status: running` 就绪了。

> 用不惯键盘快捷键？面板上的按钮支持**鼠标点击**。想让它在后台静默运行？`zcode-proxy.exe --cli serve`。

### 面板快捷键

| 按键 | 作用 |
|------|------|
| <kbd>s</kbd> | 启动 / 停止代理 |
| <kbd>l</kbd> | 打开登录页（选 Z.ai 国际版 / 中国版，浏览器完成授权后自动回填；需先停代理） |
| <kbd>o</kbd> | 退出登录 |
| <kbd>p</kbd> / <kbd>t</kbd> | 切换服务商（Z.AI ↔ 智谱）/ 套餐（coding-plan ↔ start-plan） |
| <kbd>r</kbd> | 刷新套餐用量 |
| <kbd>u</kbd> | 手动重查新版本（更新提示） |
| <kbd>↑</kbd><kbd>↓</kbd> / <kbd>PgUp</kbd> / <kbd>g</kbd> | 滚动日志 / 回到底部 |
| <kbd>c</kbd> | 清屏日志 |
| <kbd>q</kbd> | 退出面板 |

## 🔌 把编码工具接上来

代理启动后，本机地址就是 **`http://127.0.0.1:8080`**。你的工具只需要改两样东西：**接口地址**和**模型名**。

关于「API Key」：如果你在配置里设置过 `auth.proxyApiKey`（或环境变量 `ZCODE_PROXY_API_KEY`），工具里就填同一个值；没设置的话随便填（如 `sk-1234`），本机自用不校验。

<details>
<summary><b>Claude Code</b>（点开看配置）</summary>

```bash
# macOS / Linux
export ANTHROPIC_BASE_URL=http://127.0.0.1:8080
export ANTHROPIC_AUTH_TOKEN=sk-1234
export ANTHROPIC_MODEL=glm-5.3
claude
```

```powershell
# Windows PowerShell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8080"
$env:ANTHROPIC_AUTH_TOKEN = "sk-1234"
$env:ANTHROPIC_MODEL = "glm-5.3"
claude
```

</details>

<details>
<summary><b>Codex CLI</b>（走 Responses 接口）</summary>

编辑 `~/.codex/config.toml`：

```toml
model_provider = "zcode"
model = "glm-5.3"

[model_providers.zcode]
name = "ZCode Proxy"
base_url = "http://127.0.0.1:8080/v1"
wire_api = "responses"
env_key = "ZCODE_API_KEY"   # 任意非空值即可，除非你设置了代理密钥
```

</details>

<details>
<summary><b>其他 OpenAI 兼容工具</b>（Cherry Studio、Kilo Code、Cline、LobeChat…）</summary>

在工具的"自定义提供商 / Custom Provider"里填：

| 设置项 | 值 |
|--------|-----|
| API 地址 (Base URL) | `http://127.0.0.1:8080/v1` |
| API Key | 你的代理密钥（没设就随便填） |
| 模型 | `glm-5.4`、`glm-5.3`、`glm-5.3-flash`，见下方模型表 |

Anthropic 格式的工具（如某些 Claude 客户端）地址填 `http://127.0.0.1:8080`，路径 `/v1/messages` 代理会自动接。

</details>

想先手动试一下？打开 **http://127.0.0.1:8080/webui** 就有自带聊天页；或者用 curl：

```bash
curl http://127.0.0.1:8080/v1/chat/completions -H "Content-Type: application/json" -d '{
  "model": "glm-5.3-flash",
  "messages": [{"role": "user", "content": "你好！"}]
}'
```

## 📱 手机版 (Android)

从 [GitHub Releases](https://github.com/TriDefender/zcode-api/releases) 下载最新的 `apk` 安装即可。
App 与电脑版功能对应：一键启动代理、扫码级简单配置、实时日志、切换服务商与套餐、亮暗双主题。

| 主页 | 日志 | 设置 | 暗色主题 |
|:-:|:-:|:-:|:-:|
| <img src="docs/images/android/home-light.png" width="210" alt="主页" /> | <img src="docs/images/android/logs.png" width="210" alt="日志" /> | <img src="docs/images/android/settings.png" width="210" alt="设置" /> | <img src="docs/images/android/home-dark.png" width="210" alt="暗色主题" /> |

手机和电脑跑的是同一套核心：App 内置了完整的代理引擎，**手机本身就是一个独立的代理服务器**，局域网内的电脑也可以连手机上的代理地址一起用。

<details>
<summary><b>Docker 部署</b></summary>

```bash
# 在宿主机上用固定加密种子登录（两种服务商都免本机回调：链接在任何设备打开即可，登录自动完成）
ZCODE_PROXY_CREDENTIAL_SECRET="一串只有你知道的口令" \
  bun run src/index.ts auth login zai

docker run -d --name zcode-proxy -p 8080:8080 \
  -v "$(pwd)/config.yaml:/data/config.yaml:ro" \
  -v "$(HOME)/.zcode-proxy/credentials.json:/home/bun/.zcode-proxy/credentials.json:ro" \
  -e ZCODE_PROXY_CREDENTIAL_SECRET="一串只有你知道的口令" \
  ghcr.io/tridefender/zcode-proxy:latest
```

镜像多架构（amd64 / arm64），以 `bun` 用户运行。多阶段构建后的运行层仅带应用 bundle 和验证码 worker，不带 `node_modules`、源码、测试或额外构建工具，保留完整功能。compose 写法：

```yaml
services:
  zcode-proxy:
    image: ghcr.io/tridefender/zcode-proxy:latest
    ports: ["8080:8080"]
    volumes:
      - ./config.yaml:/data/config.yaml:ro
      - ./credentials.json:/home/bun/.zcode-proxy/credentials.json:ro
    environment:
      ZCODE_PROXY_CREDENTIAL_SECRET: "一串只有你知道的口令"
    restart: unless-stopped
```

</details>

<details>
<summary><b>可调的配置与环境变量</b>（改不改都能跑）</summary>

配置文件是项目根目录的 `config.yaml`（首次启动自动生成，完整注释见 [`config.example.yaml`](config.example.yaml)），环境变量优先级更高。常用的：

| 环境变量 | 默认 | 说明 |
|----------|------|------|
| `ZCODE_PROXY_PORT` | `8080` | 监听端口 |
| `ZCODE_PROXY_API_KEY` | 无 | 客户端访问代理用的密钥（不设=不校验） |
| `ZCODE_PROVIDER` | `zai` | 服务商 `zai` / `bigmodel` |
| `ZCODE_PROXY_CONFIG` | `config.yaml` | 配置文件路径 |
| `ZCODE_PROXY_CREDENTIAL_SECRET` | 机器相关 | 登录凭据的加密种子（跨机器迁移/Docker 时需要固定它） |
| `ZCODE_LOG_FORMAT` | 桌面表格 | 设为 `compact` 可得到单行日志（适合窄屏） |
| `ZCODE_PANEL_ENABLED` | 关 | 设为 `1`/`true` 后，无界面的 `serve` 模式（含 Docker）额外启动一个本机 Web 面板 |
| `ZCODE_PANEL_TOKEN` | 无 | 面板的访问令牌，**开启面板时必填**（不填则面板不启动，避免裸奔的控制接口） |
| `ZCODE_PANEL_PORT` | `8090` | 面板端口 |
| `ZCODE_PANEL_HOST` | `127.0.0.1` | 面板监听地址。Docker bridge 网络下 `-p` 映射不到容器回环，可设 `0.0.0.0`；此时**必须配强 token，且不要把端口暴露到公网** |
| `ZCODE_UPDATE_CHECK` | 开 | 设为 `off`/`0` 关闭启动时的「有新版」检查（只提示，不自动更新） |
| `ZCODE_UPDATE_SKIP` | 无 | 逗号分隔要忽略的版本，如 `v4.7.6,v4.7.7` |
| `ZCODE_UPSTREAM_RETRY` | 开 | 在上游返回 408/409/429/5xx 或 `x-should-retry` 且尚未向客户端发送任何字节时自动重试；设为 `off`/`0` 关闭 |
| `ZCODE_STREAM_IDLE_TIMEOUT_MS` | `300000` | 上游流超过该时长没有新字节时中止（`0` 关闭） |

套餐类型（`plan`: `coding-plan` 个人套餐 / `start-plan` 体验套餐）在面板里按 <kbd>t</kbd> 切换，会写回 config.yaml。

服务器这类没有 TUI 的场景，可以让浏览器来看：设 `ZCODE_PANEL_ENABLED=1`、`ZCODE_PANEL_TOKEN=<一段你自己的随机串>` 后启动，再用 SSH 端口转发打开 `http://127.0.0.1:8090` —— 能看状态和额度、切服务商/套餐、登录登出、看实时日志和 MCP 列表。面板默认只绑回环（`ZCODE_PANEL_HOST` 可改绑地址，见下）、每次调 API 都要带 token，没有 token 不启动；命令走进程内分发，不会再额外开一个控制端口。面板上的「Stop proxy」只停代理，进程本身仍能正常退出（SIGTERM/SIGINT 和面板的 shutdown 都会先清掉后台定时器——自动领取、验证码池——再退出）；在面板里登出会同时清掉运行中的凭据并停掉代理，避免登出后新请求还继续花旧账号的额度。

**有新版提示**：`serve` 和 TUI 启动时会异步向 GitHub 查一次 latest release，最多多打一行日志（TUI 里按 <kbd>u</kbd> 可手动重查），不阻塞启动、不影响代理；离线、被挡、限流或返回格式变了都一律静默忽略。手动检查总会给你明确答复（「已是最新」或「检查不可用」）。容器里镜像是不可变的，所以提示给的是**当前运行时的拉取命令**（Docker 为 `docker compose pull && docker compose up -d`，Podman 为 `podman compose pull && podman compose up -d`；认不出运行时则只说「拉取新镜像后重建容器」），而不是自己去替换文件（release 目前也没有校验和，所以不做自动下载替换）。不想让它查就设 `ZCODE_UPDATE_CHECK=off`，某个版本太吵可以 `ZCODE_UPDATE_SKIP=v4.7.6` 忽略。

**Docker 里怎么连面板**：面板默认只监听**容器自己的** `127.0.0.1`，所以默认 bridge 网络下 `-p 8080:8080` 映射不出来，只补一个 `-p 8090:8090` 也连不上（端口映射到的是容器的非回环地址）。两条路：① 在 environment 里加 `ZCODE_PANEL_HOST=0.0.0.0` 并补 `-p 8090:8090` —— 面板会直接绑到容器所有网卡上，token 必须够强、8090 只放行到真正需要的来源；② Linux 服务器上用 host 网络，让容器直接用宿主机回环：

```yaml
services:
  zcode-proxy:
    # 保留现有 image / volumes / restart 等配置
    network_mode: host        # host 模式下删掉原来的 ports:
    environment:
      ZCODE_PROXY_CREDENTIAL_SECRET: "一串只有你知道的口令"
      ZCODE_PANEL_ENABLED: "1"
      ZCODE_PANEL_TOKEN: "${ZCODE_PANEL_TOKEN:?请先在 .env 里设置面板 token}"
      ZCODE_PANEL_PORT: "8090"
```

然后在本机建一条只转发的隧道（`-N` 不开 shell）：

```bash
ssh -N -L 8090:127.0.0.1:8090 user@host
```

再打开 `http://127.0.0.1:8090`。host 网络下代理主端口也直接占用宿主机端口，安全组/防火墙照旧按原来放行 8080，**不要**对外放行 8090。

</details>

<details>
<summary><b>进阶功能：闲时通道 & 套餐自动领取</b></summary>

**闲时通道 (`/async/*`)** —— 凌晨等错峰时段官方释放的免费算力通道。请求先排队领票，轮到了自动发给模型（适合不着急的批量任务）。`config.yaml` 里 `async.enabled: true` 打开；注意它一次性、不带会话记忆，多轮对话要把历史放进请求里。

**周末/体验套餐自动领取 (claim)** —— 默认开启。代理每 5 分钟探测一次官方的限量套餐活动页，上新瞬间自动帮你抢（`claim.enabled: false` 可关闭）。手动抢：`bun run src/index.ts claim`。

**额度显示 (quota)** —— 登录后面板会自动查一次额度，之后按 <kbd>r</kbd> 手动刷新。数据来自上游两个额度平面：体验/积分制套餐的积分桶（`billing/balance`，剩余 / 总额、到期时间），以及个人编码套餐的用量窗口（`/api/monitor/usage/quota/limit`，与官方用量面板同源，5 小时 / 周窗口的**剩余额度**与重置时间——上游 `number` 不是可与剩余比较的总量，所以与 CLI/TUI 一致只显示剩余，只有上游给出百分比时才画比例条）。命令行直接查：`bun run src/index.ts quota`（对应 HTTP 接口 `GET /quota`）。注意上游网关对频繁查询有限速，所以面板不做定时轮询。

</details>

## 🧮 可用模型

列表仅供展示：

| 模型 | 上下文 | 最大输出 |
|------|--------|----------|
| `glm-5.4`（视觉） | 500K | 128K |
| `glm-5.3` | 500K | 128K |
| `glm-5.3-flash`（视觉） | 500K | 128K |

## ❓ 常见问题

**启动就退出，提示 Not logged in？**
先登录：`bun run src/index.ts auth login zai`（或 `zai_cn`——BigModel / 智谱账号请用中国版，账号互链自动识别订阅）。登录一次即可，凭据加密保存。

**端口 8080 被占了？**
环境变量换一个：`ZCODE_PROXY_PORT=8081 bun run src/index.ts`，或改 `config.yaml` 的 `server.port`。

**工具一直连不上 / 401？**
如果你设置过 `ZCODE_PROXY_API_KEY`，工具里必须填同一个值；不设置则免密。注意密钥开启后除 `/webui` 与 serve 模式下的 `GET /login` 登录页（静态页；登录接口本身仍在密钥门后）外**所有路由**（包括 `/health`）都要带密钥。

**换电脑 / 重装系统后要重新登录吗？**
要。凭据加密时绑定了本机信息。跨机器迁移可以两边都设 `ZCODE_PROXY_CREDENTIAL_SECRET` 为同一个值再登录/拷贝 `~/.zcode-proxy/credentials.json`。

**服务器上没有浏览器怎么登录？**
直接登录即可：`bun run src/index.ts auth login zai`（或 `zai_cn`）。登录链接在任何设备的浏览器打开都行，授权后本机自动完成（无需回调页面）。bigmodel OAuth 登录与粘贴模式已移除（被 `zai_cn` 完全取代）。

**它在后台到底做了什么？**
它就是一个"翻译官 + 传话员"：把你的工具发出的标准请求翻译成官方客户端的同款请求转发上去，再把回复原样翻译回来。所有流量都只在你本机和官方服务器之间，不经过任何第三方。

## 🛠️ 参与开发

```bash
bun test            # 跑测试
bun x tsc --noEmit  # 类型检查
bun run dev         # 开发模式启动面板
```

架构与实现细节见 [`src/`](src/) 下各源码文件内的注释。

## Privacy

本代理完全本地运行：**无遥测、无分析、无任何形式的外发报告**。你的使用数据、设备信息与配置不会离开本机；debug/dump 日志会自动脱敏 API key、JWT 与 proxy key。

## License

Copyright (c) 2026 TriDefender and the ZCode Proxy contributors.

本项目采用 **[CC BY-NC-SA 4.0（署名—非商业性使用—相同方式共享 4.0 国际）](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)**。[LICENSE](LICENSE) 收录未经修改的官方标准全文；文件开头为项目的版权与许可声明。

- **非商业性使用**：允许在遵守许可的前提下免费复制、分享和改编；不得用于主要以商业利益或金钱报酬为目的的活动。
- **署名并保留声明**：分享原作或改编作品时，须按许可要求保留原作者署名、已提供的原始版权声明、许可声明及免责声明，提供许可链接，并注明是否修改。
- **相同方式共享**：公开分享改编作品时，须按本许可允许的相同或兼容许可授权，不得施加限制许可权利的附加法律条款或技术措施。

**适用边界**：CC BY-NC-SA 4.0 没有强制提供软件源码的条款，不能严格保证禁止闭源，也不要求网络服务公开对应源码；本项目未附加此类自定义限制。CC 官方[不推荐将 CC 许可用于软件](https://creativecommons.org/faq/#can-i-apply-a-creative-commons-license-to-software)，本项目选择其非商业、署名和相同方式共享条件。不含本项目受许可内容的独立工具产出不会仅因使用本项目而自动适用此许可。

第三方组件继续适用各自的许可。本许可仅覆盖权利人有权按这些条款授权的内容；此前依法取得的 MIT 授权不会被追溯撤销。上述说明为摘要，完整条件以 [LICENSE](LICENSE) 和[官方法律文本](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.zh-hans)为准。

## 协议与维护说明

Responses hosted 搜索工具不会在服务端执行。
