# API 中转站看板（Magpie 页面插件）

在 Magpie 侧边栏随时查看 API 中转站的使用数据：余额、今日消费、今日请求 / Token、近 7 / 14 / 30 天趋势、模型分布与最近请求。

## 数据来源

| 中转站类型 | 接口（全部只读 GET，Bearer 即中转站 API Key） | 用到的数据 |
|---|---|---|
| iCode（Sub2API 风格） | `GET /v1/usage` | 余额、今日 / 累计汇总、每日用量、模型分布 |
| iCode | `GET /v1/usage/records?start_time=…&end_time=…&page_size=1000`（超过 7 天自动分片，游标翻页） | 逐条请求：模型、Token、实际费用、耗时、首字、推理档位 |
| New-API 风格（实惠AI 等 one-api / new-api） | `GET /api/usage/token` | 额度 / 余额（按 `quota_per_unit` 换算成 USD） |
| New-API 风格 | `GET /api/status` | `quota_per_unit`（公开接口，无需 Key） |
| New-API 风格 | `GET /api/log/token?p=1&page_size=1000` | **主要来源**：逐条请求日志——真实费用（quota ÷ quota_per_unit）、输入/输出/缓存 Token、模型路由名（如 `shihui-g95/gpt-6.3-astra`）、耗时 `use_time`、首字 `frt`、推理强度 |
| New-API 风格 | `GET /v1/dashboard/billing/usage?start_date=…&end_date=…` | 累计消费兜底 |
| 本机 | `~/.config/magpie/providers.json` | 已配置的中转站 API Key 与名称（只读） |
| 本机 | `~/.config/magpie/usage.jsonl` | 中转站 `/api/log/token` 读不到时的兜底：用 Magpie 网关的本地请求日志补齐请求数、Token、模型分布和最近请求 |
| 本机 | `~/.config/magpie/balance-history.json` | 兜底模式下 New-API 中转站的每日消费估算（前一日余额 − 当日余额，遇到充值自动跳过） |

- **自动发现**：启动后自动读取 Magpie「服务商」里已配置的 API Key，并发探测各中转站是否支持用量接口（实测 10R / 9RouterX 这类网关会被跳过）。探测失败 60 秒后重试，避免中转站临时超时导致长时间不显示。
- **手动添加**：右上角「+ 中转站」可手动填地址与 Key；保存在 Magpie 配置目录的 `api-monitor/stations.json`（权限 `0600`），Key 不会返回给页面，页面只显示掩码。
- **New-API 口径对齐**：`Token` = 输入 + 输出（不含缓存，与实惠AI 面板的「今日 Token 输入与输出合计」一致，缓存单列展示）；消费 = 每条日志 `quota ÷ quota_per_unit`（实惠AI `quota_per_unit=500000`，481 条合计 `$7.0585`，与面板一致）；平均响应 = 最近 20 次调用 `use_time` 均值；模型分布保留中转站的路由分组名（如 `shihui-g95/gpt-6.3-astra`）。
- **429 冷却**：中转站返回 429 时按 `Retry-After` 进入冷却（实测实惠AI 为 1200 秒），冷却期间不再请求上游，改用缓存 / 本地用量数据并在卡片上标注。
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
node --test test/*.test.mjs    # 13 个用例，含 mock 中转站
node test/smoke-live.mjs       # 用本机 Magpie 配置对真实中转站做一次冒烟（会发真实只读 GET）
```

## 文件

```
index.mjs              Magpie Bun 宿主入口（default { id, server }）
lib/http.mjs           只读 GET 客户端（Bearer、超时、错误分类）
lib/model.mjs          纯归一化 / 聚合函数（日桶、模型表、估算消费）
lib/adapters.mjs       iCode 与 New-API 两种中转站适配器 + 探测
lib/usage-log.mjs      读取 Magpie 的 providers.json 与 usage.jsonl
lib/server.mjs         127.0.0.1 HTTP 服务：静态 UI、/api/*、手动中转站
page/index.html|boot.js   沙盒启动页（模板，服务启动时注入 key）并跳转到本机服务
ui/index.html|app.js|style.css   实际界面（同源访问本机服务）
test/                  node:test 用例 + mock 中转站 + 本机冒烟脚本
```
