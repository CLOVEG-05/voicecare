// 服务端可信配置。QCA_ORIGIN 由 sites.get_context 的 runtime.cloudAgents.apiOrigin 填入；
// 未开通 AI 时保持空串 → 纯规则兜底，黄金路径不依赖 QCA。
// QODER_PAT 只在 Function 内经 Deno.env 读取，绝不写入此处或下发浏览器。
export const QCA_ORIGIN = ''; // 例：https://<trusted-cloud-agents-origin>（开通后填入，末尾不带路径）
export const CRON_KEY = '';   // 可选平台 cron 共享密钥；空则 /api/cron/escalate 关闭