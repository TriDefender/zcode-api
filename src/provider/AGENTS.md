# src/provider/ — 服务商与模型目录

> 维护基线：2026-11-09，HEAD 8f22e92（e025baa+37，4.8.9；本目录代码窗口内零改动，4de584a 仅及 providers.test.ts）。溯源证据见 `_reverse/NOTEPAD.md`。

## FILES
| 文件 | 角色 |
|---|---|
| models.ts | 钉死目录 `MODELS`（12 型：11 型对齐 3.11.2 逆向 catalog + **glm-5.4 / glm-5.3 上下文依 4.2.0 捆绑 rev53 后覆盖规则降到 500K，flash 仍 1M；未实弹**）+ 默认广告对 `ADVERTISED_MODEL_IDS` |
| providers.ts | zai/zai_cn 端点定义（anthropic/openai base、bizHost；zai_cn=open.bigmodel.cn 链）+ `credentialFamily`（zai_cn 一等家族，legacy bigmodel 凭据折叠入 zai_cn——2026-11-22 bigmodel 标签退役，仅存 WIRE 命名空间：`account:bigmodel-*` 权益键、`data.bigmodel` poll 桶） |
| reasoning.ts | GLM-5.3/5.4 effort 契约（`isGlm53Model` pattern `glm-5\.[34]`，导出名保留 Glm53 前缀=一个契约族）：eligibility、budget 配对与钳制；5.4 成员资格依 rev53 规则镜像（effort 未变），budget 仅对 5.3 实弹过 |
| types.ts | `ProviderId` / `ProviderDef` / `ModelDef` |

## 契约（改错即全线回归）
- **MODELS ≠ 广告面**：`MODELS` 供 translator 钳制 maxOutputTokens / reasoning 判定（未广告模型仍照常转发、仍需 spec）；`/v1/models`（带 `client_version` 的富目录 = codex `ModelsResponse` 信封）与 webui 广告面 = **`config.models`**（2026-11-22 起 config 驱动；config.yaml 缺省时 = `ADVERTISED_MODEL_IDS` 对 glm-5.3 + glm-5.3-flash；目录外 id 出无 spec 最小条目，不裁掉）。裁 MODELS 前先看 translator/openai-to-anthropic.ts 的 find/some 消费。
- **vision 是显式字段**（`ModelDef.vision`），不是 id 含 "v" 启发式——glm-5.3-flash 无 v 但多模态；routes-openai 的 `input_modalities` 与 webui `isVisionModel(/v|flash/)` 都依赖该标志，改一处要三处对齐。
- effort 必须配对 budget_tokens；`"none"`→`"low"`（不可关）；预算按模型 maxOutputTokens 钳制。
- **模型目录变更的正确姿势（2026-11-23 GLM-5.4 教训）**：新模型可由**服务端热更新**下发而桌面不更新——先拉 `client/configs?app_version=X&platform=win32-x64`（platform 必须带 arch，传 `win32` 回 3001）→ `builtin_provider_config_json` CDN，diff `_reverse/config/` 里的上一版快照。读 modelRules 注意**规则顺序陷阱**：通配规则可能抢先匹配弱规格（rev47 专门重排以让 5.4 落旗舰档）。**配置 ≠ 已放量**：rev47 清单有 5.4 但网关当日仍 3006——目录/effort 改动须注释"官方规则镜像、未实弹"，并在放量后用 `_reverse/analysis/probe-glm54.ts` 复验。判读探针时 3009（并发闸，瞬时）≠3006（model not allowed，确定性）。
- 目录序：当前代默认对领先，其余新→旧——纯呈现层排序，消费方全按 id 查找，序不参与行为。
- **换广告对/默认模型需四处同步**：`ADVERTISED_MODEL_IDS`（models.ts）、webui `KNOWN_MODELS`、config `DEFAULTS.DEFAULT_MODEL`+`DEFAULTS.MODELS`（loader.ts）、config.example.yaml + template.ts（双编辑契约）。

## WHERE TO LOOK
| 任务 | 位置 |
|---|---|
| 新模型上架 | models.ts（spec 钉逆向 catalog）+ providers.test.ts 顺序断言 |
| 换默认广告对 | models.ts `ADVERTISED_MODEL_IDS` + loader `DEFAULTS.MODELS` + server/webui.txt `KNOWN_MODELS` |
| 默认模型 | config/loader.ts `DEFAULTS`（DEFAULT_MODEL / MODELS） |
| effort/thinking 预算 | reasoning.ts + translator/openai-to-anthropic.ts（applyAnthropicThinkingCompat） |

## ANTI-PATTERNS
- 永不为"精简"裁 MODELS 全目录（translator 依赖未广告模型的 spec）。
- 永不复活 id-含-"v" 视觉启发式（flash 反例已实锤）。
- spec 数值（contextWindow/maxOutputTokens）钉自逆向 catalog，勿凭印象填。
