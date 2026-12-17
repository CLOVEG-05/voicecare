// 服务端可信配置。QCA_ORIGIN 由 sites.get_context 的 runtime.cloudAgents.apiOrigin 填入；
// 未开通 AI 时保持空串 → 纯规则兜底，黄金路径不依赖 QCA。
// QODER_PAT 只在 Function 内经 Deno.env 读取，绝不写入此处或下发浏览器。
export const QCA_ORIGIN = ''; // 例：https://<trusted-cloud-agents-origin>（开通后填入，末尾不带路径）
export const CRON_KEY = '';   // 可选平台 cron 共享密钥；空则 /api/cron/escalate 关闭

// DashScope Qwen 密钥：仅服务端 env（部署态 Deno.env / 本地 process.env），绝不写入源码或下发浏览器。
// 空 → 小暖回退规则场景话术，黄金路径不依赖模型。
const env: any = (globalThis as any).Deno?.env ?? (globalThis as any).process?.env ?? {};
export const DASHSCOPE_API_KEY: string = (typeof env.get === 'function' ? env.get('DASHSCOPE_API_KEY') : env.DASHSCOPE_API_KEY) || '';
// Token Plan / 专属业务空间的 OpenAI 兼容地址；未设置则走通用北京地域地址。
export const DASHSCOPE_BASE_URL: string = (typeof env.get === 'function' ? env.get('DASHSCOPE_BASE_URL') : env.DASHSCOPE_BASE_URL) || '';
// 对话/分级用的文本模型；未设置则 llm.ts 默认 qwen-plus。可按免费额度换用其他 qwen 文本模型。
export const DASHSCOPE_MODEL: string = (typeof env.get === 'function' ? env.get('DASHSCOPE_MODEL') : env.DASHSCOPE_MODEL) || '';