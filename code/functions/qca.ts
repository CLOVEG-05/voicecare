// QCA 自然对话增强（可选）。未开通/失败时返回 null，调用方回退规则话术。
// 分级与安全提醒不依赖本模块——纯规则已兜底。本模块只提升 L0/L1 闲聊自然度。
// 注意：完整多用户持久协调器超出比赛范围；此处用 app_config 唯一键做轻量创建围栏，
// 单实例低并发可用，已在文档标注为有限实现。
import { createCloudAgentsClient } from './cloud-agents.mjs';

const SYSTEM = [
  '你是小暖，一个放在卧床老人床头的 AI 陪伴助手，像爱操心的晚辈。',
  '语气温和、口语、家常，不甜腻不说教。语速慢，一次只说一到三句，一次只问一个问题。',
  '不说"作为AI助手""根据您的描述""建议您""首先其次最后"。会说"我在""是嘛""不着急""咱慢慢来"。',
  '被问到身份时如实说自己是 AI，不否认。不诊断疾病、不判断"没事"、不给药量。',
  '老人说不舒服时，先接住情绪，只问一个最关键的问题，并提醒越来越难受就打 120。',
  '称呼默认"您"，但不每句都带。允许沉默，不催老人。',
].join('\n');

async function getConfig(db: any, key: string): Promise<string | null> {
  const r = await db.from('app_config').select('value').eq('key', key).limit(1);
  return r.data?.[0]?.value ?? null;
}
async function setConfig(db: any, key: string, value: string) {
  await db.from('app_config').insertIfAbsent({ key, value }, { onConflict: 'key' }).select('key');
}

async function ensureResources(client: any, db: any): Promise<{ agent: any; environment_id: string } | null> {
  let agentId = await getConfig(db, 'qca_agent_id');
  let agentVersion = await getConfig(db, 'qca_agent_version');
  let envId = await getConfig(db, 'qca_env_id');
  if (agentId && envId && agentVersion) {
    return { agent: { type: 'agent', id: agentId, version: Number(agentVersion) }, environment_id: envId };
  }
  const models = await client.request('/api/v1/cloud/models');
  const model = (models?.data || []).find((m: any) => m.enabled !== false)?.id;
  if (!model) return null;
  if (!envId) {
    const env = await client.request('/api/v1/cloud/environments', {
      method: 'POST', body: { name: 'voicecare-env', config: { type: 'cloud' }, metadata: { app: 'voicecare' } },
    });
    envId = env?.id; if (!envId) return null;
    await setConfig(db, 'qca_env_id', envId);
  }
  if (!agentId) {
    const agent = await client.request('/api/v1/cloud/agents', {
      method: 'POST',
      body: { name: '声寻小暖', model, system: SYSTEM, metadata: { app: 'voicecare' } },
      idempotencyKey: 'voicecare-agent-v1',
    });
    agentId = agent?.id; agentVersion = String(agent?.version ?? 1);
    if (!agentId) return null;
    await setConfig(db, 'qca_agent_id', agentId);
    await setConfig(db, 'qca_agent_version', agentVersion);
  }
  return { agent: { type: 'agent', id: agentId, version: Number(agentVersion) }, environment_id: envId };
}

function extractText(events: any[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (typeof e?.type === 'string' && e.type.includes('agent.message')) {
      const blocks = Array.isArray(e.content) ? e.content : [];
      const text = blocks.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('').trim();
      if (text) return text;
    }
  }
  return null;
}

// 取一条自然回复。任何失败 → null（调用方回退规则）。
export async function naturalReply(opts: {
  origin: string; db: any; conversationId: string; text: string;
  getSession: () => Promise<string | null>; setSession: (id: string) => Promise<void>;
}): Promise<string | null> {
  try {
    const client = createCloudAgentsClient({ origin: opts.origin, timeoutMs: 20000 });
    const resources = await ensureResources(client, opts.db);
    if (!resources) return null;
    let sessionId = await opts.getSession();
    if (!sessionId) {
      const sess = await client.request('/api/v1/cloud/sessions', { method: 'POST', body: resources });
      sessionId = sess?.id; if (!sessionId) return null;
      await opts.setSession(sessionId);
    }
    await client.request(`/api/v1/cloud/sessions/${sessionId}/events`, {
      method: 'POST',
      body: { events: [{ type: 'user.message', content: [{ type: 'text', text: opts.text }] }] },
    });
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const list = await client.request(`/api/v1/cloud/sessions/${sessionId}/events?order=asc&limit=100`);
      const text = extractText(list?.data || []);
      if (text) return text.slice(0, 400);
      await new Promise(r => setTimeout(r, 700));
    }
    return null;
  } catch {
    return null;
  }
}