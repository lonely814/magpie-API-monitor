# API 中转站看板（Magpie 页面插件）

在 Magpie 侧边栏随时查看 API 中转站的使用数据：余额、今日消费、今日请求 / Token、近 7 / 14 / 30 天趋势、模型分布与最近请求。

## 版本

| 版本 | 内容 |
|---|---|
| 0.2.0 | a6 接入（免费 Key 回退、`/v1/user/balance` 余额）、系统访问令牌只读管理面板、antislop 审计修复（对比度、死控件、加载态、键盘可达、手机布局） |
| 0.1.0 | 首个版本：iCode 与 New-API 风格中转站看板 |

## 数据来源

| 中转站类型 | 接口（全部只读 GET，Bearer 即中转站 API Key） | 用到的数据 |
|---|---|---|
| iCode（Sub2API 风格） | `GET /v1/usage` | 余额、今日 / 累计汇总、每日用量、模型分布 |
| iCode | `GET /v1/usage/records?start_time=…&end_time=…&page_size=1000`（超过 7 天自动分片，游标翻页） | 逐条请求：模型、Token、实际费用、耗时、首字、推理档位 |
| New-API 风格（实惠AI、a6 等 one-api / new-api） | `GET /api/usage/token` | 额度 / 余额（按 `quota_per_unit` 换算成 USD）；按 Key 顺序探测，免费 Key 返回 `403 free_token_endpoint_not_supported` 时跳到下一个可用 Key |
| New-API 风格（a6 等） | `GET /v1/user/balance` | 账户余额与 `total_used`（USD）。a6 的不限额令牌在 `/api/usage/token` 里返回 `total_available: 0`，真实余额从这里取；旧版 New-API 没有此接口时自动退回 `/v1/usage` |
| New-API 风格 | `GET /api/status` | `quota_per_unit`（公开接口，无需 Key） |
| New-API 风格 | `GET /api/log/token?p=1&page_size=1000`（**每个已配置的 Key 各查一次**） | **主要来源**：逐条请求日志：真实费用（quota ÷ quota_per_unit）、输入/输出/缓存 Token、模型路由名（如 `shihui-g95/gpt-6.3-astra` 或 a6 的 `gpt-6.3-astra`）、耗时 `use_time`、首字 `frt`、推理强度。该接口按 Key（token_id）隔离，且固定只返回最新 1000 行、忽略分页/时间参数；插件把每次拉到的行合并进本地缓存 `api-monitor/log-cache.json`（保留 31 天），滚出窗口的历史仍可统计 |
| New-API 风格 | `GET /v1/dashboard/billing/usage?start_date=…&end_date=…` | 累计消费兜底 |
| a6 用户开发 API（管理面板） | `GET /api/user/self`、`/api/token/`、`/api/subscriptions`、`/api/marketplace/pins`、`/api/log/self`、`/api/log/self/stat`、`/api/data/self` | 用「系统访问令牌」+ `New-Api-User: 用户ID` 鉴权（`Authorization: <令牌>`，无 `Bearer` 前缀）。只读展示：账户余额 / 已用 / 累计请求、转发令牌列表（密钥已是上游掩码）、路由池、固定渠道、消费日志、按模型用量汇总 |
| 本机 | `~/.config/magpie/providers.json` | 已配置的中转站 API Key 与名称（只读） |
| 本机 | `~/.config/magpie/usage.jsonl` | 中转站 `/api/log/token` 读不到时的兜底：用 Magpie 网关的本地请求日志补齐请求数、Token、模型分布和最近请求 |
| 本机 | `~/.config/magpie/balance-history.json` | 兜底模式下 New-API 中转站的每日消费估算（前一日余额 − 当日余额，遇到充值自动跳过） |

- **自动发现**：启动后自动读取 Magpie「服务商」里已配置的 API Key，并发探测各中转站是否支持用量接口（实测 10R / 9RouterX 这类网关会被跳过）。探测失败 60 秒后重试，避免中转站临时超时导致长时间不显示。
- **手动添加**：右上角「+ 中转站」可手动填地址与 Key；保存在 Magpie 配置目录的 `api-monitor/stations.json`（权限 `0600`），Key 不会返回给页面，页面只显示掩码。
- **管理面板（只读）**：点「快捷操作 → 管理凭据」填写中转站地址、系统访问令牌（a6：个人设置 → 安全设置 → 系统访问令牌）和数字用户 ID。保存前用 `GET /api/user/self` 验证令牌与用户 ID 是否匹配；凭据存 `api-monitor/admin-accounts.json`（`0600`），只返回掩码。保存后选中该中转站即可看到管理卡片：账户余额 / 已用额度 / 累计请求、区间消费 / RPM / TPM、转发令牌列表（上游已掩码）、路由池、固定渠道、近期消费日志、按模型用量汇总。管理接口同样只发 `GET`，不提供创建 / 修改 / 删除操作。
- **a6 适配**：a6 的主 Key 是免费令牌，所有用量与账单接口都返回 `403 free_token_endpoint_not_supported`；自动探测会依次尝试服务商下的每个 Key，免费 Key 静默回退到本地 `usage.jsonl` 行，付费 Key 正常读 `/api/log/token`。a6 的 `/v1/usage` 只有 `balance` 等最小字段，不会误判成 iCode；余额取自 `/v1/user/balance`（USD），`unlimited_quota` 令牌在 `/api/usage/token` 里的 `total_available: 0` 不会当作余额。
- **多 Key 合并**：实惠AI 这类站点一个服务商可挂多个 Key（主 Key `gpt` + 额外 `keys[]` 里的 `gemini`）。插件读取 `providers.json` 的 `key` 与 `keys[]` 全部 Key，逐个查 `/api/log/token` 再合并；某一 Key 失败时只对该 Key 回退到本机 `usage.jsonl`（用 `providerKeyId = sha256(key)[:10]` 对应），不会影响其他 Key。
- **New-API 口径对齐**：`Token` = 输入 + 输出（不含缓存，与实惠AI 面板的「今日 Token 输入与输出合计」一致，缓存单列展示）；消费 = 每条日志 `quota ÷ quota_per_unit`（实惠AI `quota_per_unit=500000`，481 条合计 `$7.0585`，与面板一致）；平均响应 = 最近 20 次调用 `use_time` 均值；模型分布保留中转站的路由分组名（如 `shihui-g95/gpt-6.3-astra`）。
- **429 冷却与请求预算**：new-api 对 `/api/usage/token`、`/api/log/token` 挂了 `CriticalRateLimit`（源码 `common.CriticalRateLimitNum = 20` / `20 分钟`，按 IP）。插件每次拉取后站点缓存保留 5 分钟（`STATION_TTL_MS`），并对这两类“计费”请求设 20 分钟 14 次的本地预算（留余量给 Magpie 自己的探测）；真的收到 429 时按 `Retry-After` 进入冷却，冷却期间不再请求上游，沿用缓存 / 本地用量数据并在卡片上标注。
- **只读边界**：本机服务只向上游发 `GET`，不调用任何写接口；Key 只用于 `Authorization: Bearer` 请求头，不出现在任何响应里；页面跑在 `sandbox="allow-scripts"` 帧里，每次启动随机生成 `x-api-monitor-key`，并校验 `Host` 与 `Origin`。

## 页面

- 顶栏：统计周期（近 7 天 / 近 14 天 / 近 30 天）、中转站管理、刷新。
- 总览：中转站余额合计、今日消费、今日请求、今日 Token。
- 中转站卡片：余额（低于 $1 标红）、今日消费 / 请求 / Token、周期消费、Key 掩码、数据来源；点卡片切换下方明细。
- 用量明细：趋势图（Token / 消费 / 请求 三选一，带区间合计 / 日均 / 峰值）、模型分布表、最近请求表（含费用与耗时）。
- 消费标 `*` 表示该站不提供逐条费用，数字是余额快照估算或账单接口值；卡片底部会写明数据来源。

## 安装

```sh
magpie plugin add ./magpie-API-monitor
```

安装后在侧边栏 Plugins 组里打开「API 中转站看板」。零配置：Magpie 里已有 iCode / 实惠AI 等服务商的 Key 就会直接显示。

## 选项

| 选项 | 默认 | 说明 |
|---|---|---|
| `port` | `37432` | 本机服务端口（页面通过它连服务） |

## 开发与测试

```sh
node --test test/*.test.mjs    # 20 个用例，含 mock 中转站
node test/smoke-live.mjs       # 用本机 Magpie 配置对真实中转站做一次冒烟（会发真实只读 GET）
```

## 文件

```
index.mjs              Magpie Bun 宿主入口（default { id, server }）
lib/http.mjs           只读 GET 客户端（Bearer、超时、429 冷却、CriticalRateLimit 预算）
lib/model.mjs          纯归一化 / 聚合函数（日桶、模型表、New-API 记录转换）
lib/adapters.mjs       iCode 适配器 + 探测入口（多 Key 依次探测）
lib/newapi.mjs         New-API 适配器：多 Key 日志合并、本地回退、额度余额（含 a6 /v1/user/balance）
lib/admin.mjs          a6 用户开发 API（系统访问令牌）只读管理视图
lib/log-cache.mjs      /api/log/token 滚动缓存（api-monitor/log-cache.json，保留 31 天）
lib/usage-log.mjs      读取 Magpie 的 providers.json（含多 Key/accountModels）与 usage.jsonl
lib/server.mjs         127.0.0.1 HTTP 服务：静态 UI、/api/*、手动中转站
page/index.html|boot.js   沙盒启动页（模板，服务启动时注入 key）并跳转到本机服务
ui/index.html|app.js|style.css   实际界面（同源访问本机服务）
test/                  node:test 用例 + mock 中转站 + 本机冒烟脚本
```
