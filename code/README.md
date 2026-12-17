# 声寻 VoiceCare · 代码

卧床/半失能老人的床头语音应答器。老人说话 → 规则分级 → 原话发家属 → 家属确认 → 老人听到确定答复。
参赛：Hack4Good「技术向善」（截止 2026-11-30 18:00）。需求见 `../方案/声寻VoiceCare-产品设计方案v3.1.md`，执行提示词见 `../提示词/`。

## 目录分类

```
code/
  web/                 静态前端（webDirectory）
    index.html         长辈端：大按钮说话 / 打字兜底 / 家人回执 / 紧急 120
    elder.js/.css      长辈端逻辑与样式（录音→服务端 ASR→分级→服务端 TTS 朗读；异常自动降级打字）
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
    llm.ts             DashScope Qwen 对话 + 语义分级（无密钥/失败回退规则话术）
    voice.ts           服务端 ASR/TTS（DashScope；错误分类 quota/throttled/server）
    cloud-agents.mjs   平台 QCA 客户端资产（拷贝，勿改）
    config.ts          服务端可信配置（DASHSCOPE_* / QCA_ORIGIN / CRON_KEY；密钥仅 env，不入源码）
    types.ts           共享类型
  schema.sql           数据库结构（app schema，经审阅迁移提交，不打包）
  dev/                 本地联调（不打包、不上线）
    fake-backend.mjs   内存 DB/Storage，跑真实 routes
    server.mjs         本地预览 + 同源代理 + 模拟签名存储
    e2e-voice.mjs      真实音频端到端脚本（需 DASHSCOPE_API_KEY）
  tests/               node:test 单元 + 集成测试
  docs/API.md          前后端契约
```

## 本地运行与测试

运行要求：Node.js >= 22.6（`node --test` 通配符与内置 fetch 依赖；见 package.json `engines`）。

```bash
npm test                         # 88 项：分级规则 + 语料反例 + 后端集成（隔离/幂等/升级/音频/隐私/简报/删除/日志/重配对/模型回退/语音链路/语义分级/需求/留言管理/能力诚实/情感分级/降级分类）
node dev/e2e-voice.mjs           # 真实音频端到端：TTS 合成"老人话"→ASR→分级→Qwen→TTS（需 DASHSCOPE_API_KEY 与 dev server）
node --test tests/*.test.mjs     # 等价命令（glob 形式，勿用目录形式 tests/）
PORT=4174 node dev/server.mjs    # http://127.0.0.1:4174  长辈端 /  家属端 /family.html（默认 4173，建议用 4174 与旧演示区分）
```

本地无需云端凭据。先在家属端创建家庭 → 生成配对码 → 长辈端填入绑定 → 说话/打字验证分级与提醒闭环。

## 关键设计

- **分级底线在代码**：红标强制 L3，模型只能升不能降；L2 追问；L1 待办；L0 默认 private 不进简报。
- **六状态提醒**：generated→sent→delivered→viewed→confirmed→handled；老人端播报严格按状态，未确认不抢跑。
- **升级链无定时器**：serverless 由床头心跳 + 家属轮询惰性推进；T+60s / T+3min 换联系人，耗尽如实告知 + 120。
- **幂等**：长辈消息 `client_msg_id` 唯一，重试不重复建提醒。
- **隔离**：所有查询带 `family_id` 谓词；越权 404/403。token 哈希存库，明文仅设备本地。
- **隐私**：默认 private；「别记这个」不落库；可见性可改；访问留痕可查；可导出/注销。
- **不依赖 AI 也能跑**：模型/语音不可用时回退规则场景话术与打字兜底，黄金路径不依赖模型。
- **安全渲染**：全部用户数据 textContent，绝不 innerHTML（防 XSS）。不诊断、不自动拨 120、不克隆逝者声音。

## 部署（需显式授权）

1. `ensure_backend`（database + functions + storage，`databaseAccessModel: function_backend`）。
2. 审阅迁移提交 `schema.sql`；`get_database_schema` 取 schemaRef。
3. `prepare_site`（webDirectory=web，functionDirectory=functions，databaseAccess=read_write + schemaRef）。
4. 设置服务端 Secret `DASHSCOPE_API_KEY`（语音 ASR/TTS 与模型对话需要；只存平台 Secret，绝不写入源码或前端）。可选 `DASHSCOPE_BASE_URL` / `DASHSCOPE_MODEL`。
5. 如需 QCA 自然对话增强：单独确认后开通，把 `get_context` 的 `runtime.cloudAgents.apiOrigin` 填入 `functions/config.ts`，`QODER_PAT` 仅作服务端 Secret。
6. `publish_site` 并线上验证（公网双端配对闭环 + 真实语音链路；ASR WebSocket 在 Deno 上需线上复测，失败自动回退 HTTP）。

详见 `docs/API.md` 与 `提示词/06-*.md`。