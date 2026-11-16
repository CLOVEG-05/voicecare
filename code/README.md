# 声寻 VoiceCare · 代码

卧床/半失能老人的床头语音应答器。老人说话 → 规则分级 → 原话发家属 → 家属确认 → 老人听到确定答复。
参赛：Hack4Good「技术向善」（截止 2026-11-30 18:00）。需求见上级目录 `声寻VoiceCare-产品设计方案v3.1.md`，执行提示词见 `提示词/`。

## 目录分类

```
code/
  web/                 静态前端（webDirectory）
    index.html         长辈端：大按钮说话 / 打字兜底 / 家人回执 / 紧急 120
    elder.js/.css      长辈端逻辑与样式（路线 B：浏览器识别→文本→后端→浏览器朗读）
    family.html        家属端：提醒确认 / 待办 / 简报 / 留言 / 配对 / 导出 / 注销
    family.js/.css     家属端逻辑与样式
    lib/api.js         共享客户端：同源 fetch + token + TTS + 安全 DOM
    styles.css         设计变量（--site-*，Nudge 可调）+ 全局 hidden 规则
    assets/            favicon / 暖色插图
  functions/           单个 app Edge Function（functionDirectory，Deno）
    index.ts           Deno.serve 入口，导入平台注入 _qoder 模块（不打包）
    routes.mjs         全部业务路由 + 应用自有 token 鉴权 + 家庭隔离
    triage.ts          三段式判定的规则段（纯函数，可单测）
    redflags.ts        红标 / L2 / L1 词表（纯数据，需临床复核）
    escalation.ts      升级链推进 + 老人端六状态播报话术
    auth.ts            token 哈希鉴权（老人零登录）
    qca.ts             可选 QCA 自然对话增强（失败回退规则）
    cloud-agents.mjs   平台 QCA 客户端资产（拷贝，勿改）
    config.ts          服务端可信配置（QCA_ORIGIN / CRON_KEY）
    types.ts           共享类型
  schema.sql           数据库结构（app schema，经审阅迁移提交，不打包）
  dev/                 本地联调（不打包、不上线）
    fake-backend.mjs   内存 DB/Storage，跑真实 routes
    server.mjs         本地预览 + 同源代理 + 模拟签名存储
  tests/               node:test 单元 + 集成测试
  docs/API.md          前后端契约
```

## 本地运行与测试

```bash
node --test tests/*.test.mjs     # 35 项：分级规则 + 后端集成（含隔离/幂等/升级/音频）
node dev/server.mjs              # http://127.0.0.1:4173  长辈端 /  家属端 /family.html
```

本地无需云端凭据。先在家属端创建家庭 → 生成配对码 → 长辈端填入绑定 → 说话/打字验证分级与提醒闭环。

## 关键设计

- **分级底线在代码**：红标强制 L3，模型只能升不能降；L2 追问；L1 待办；L0 默认 private 不进简报。
- **六状态提醒**：generated→sent→delivered→viewed→confirmed→handled；老人端播报严格按状态，未确认不抢跑。
- **升级链无定时器**：serverless 由床头心跳 + 家属轮询惰性推进；T+60s / T+3min 换联系人，耗尽如实告知 + 120。
- **幂等**：长辈消息 `client_msg_id` 唯一，重试不重复建提醒。
- **隔离**：所有查询带 `family_id` 谓词；越权 404/403。token 哈希存库，明文仅设备本地。
- **隐私**：默认 private；「别记这个」不落库；可见性可改；访问留痕可查；可导出/注销。
- **不依赖 AI 也能跑**：QCA 仅增强 L0/L1 自然度；未开通/失败回退规则话术。
- **安全渲染**：全部用户数据 textContent，绝不 innerHTML（防 XSS）。不诊断、不自动拨 120、不克隆逝者声音。

## 部署（需显式授权）

1. `ensure_backend`（database + functions + storage，`databaseAccessModel: function_backend`）。
2. 审阅迁移提交 `schema.sql`；`get_database_schema` 取 schemaRef。
3. `prepare_site`（webDirectory=web，functionDirectory=functions，databaseAccess=read_write + schemaRef）。
4. 如需 AI 自然对话：单独确认后开通 QCA，把 `get_context` 的 `runtime.cloudAgents.apiOrigin` 填入 `functions/config.ts`，`QODER_PAT` 仅作服务端 Secret。
5. `publish_site` 并线上验证。

详见 `docs/API.md` 与 `提示词/06-*.md`。