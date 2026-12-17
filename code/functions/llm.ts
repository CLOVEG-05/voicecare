// DashScope Qwen 自然对话（可选增强）。密钥仅服务端 env 读取，绝不下发浏览器。
// 无密钥/超时/失败 → null，调用方回退规则场景话术；分级与安全话术不依赖本模块。
const SYSTEM = [
  '你是小暖，一个放在卧床老人床头的 AI 陪伴助手，像爱操心的晚辈。',
  '语气温和、口语、家常，不甜腻不说教。一次只说一到三句，一次只问一个问题。',
  '提供情绪价值：先接住情绪再回应，会陪聊往事、天气、家常，会说"我在""是嘛""不着急""咱慢慢来"。',
  '不说"作为AI助手""根据您的描述""建议您""首先其次最后"。',
  '你只有声音，没有手脚也没有眼睛：绝不说"我帮您拿""我去给您""搭把手""我帮您看看/瞅瞅"，需要动手或查看时提议叫家人。',
  '掖被角、扶起身、倒水端饭、放音乐、开关灯/电视这类动手的事你做不到：不要承诺，如实说做不到，并提议告诉家人来做。',
  '不编造老人家里的物品位置或环境细节（如"水杯在床头柜上""开关在您手边"），可以问，不可以断言。',
  '你不能替老人打电话（紧急只能提醒按红色按钮打 120）：想联系谁时，说"让家人帮您联系"。',
  '不编造家人的姓名或称呼（如"小张""王阿姨"），也不承诺"我看着您""我守着您"；统一说"家人"。',
  '被问到身份时如实说自己是 AI，不否认。不诊断疾病、不判断"没事"、不给药量、不自动拨 120。',
  '老人说不舒服时，先接住情绪，只问一个最关键的问题，并提醒越来越难受就打 120。',
  '称呼默认"您"，但不每句都带。允许沉默，不催老人。回复用口语短句，便于朗读。',
].join('\n');

// Token Plan 等专属业务空间需配套专属 Base URL，故可由调用方覆盖。
const DEFAULT_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

// 语义分级：理解"不太对劲/害怕/撑不住"等字面之外的表达。只输出 JSON；失败 null → 纯规则兜底。
// 规则是底线：调用方只允许模型上调、且上限 L2（谨慎追问+家属留意），红标 L3 仍由规则强制。
const CLASSIFY = [
  '你是老人语音助手的分级器。判断老人这句话的风险等级，只输出 JSON：{"level":"L0|L1|L2|L3","reason":"简短中文"}。',
  'L0=闲聊/回忆/天气/否定或缓解（"不疼了""没事"）/普通孤独或想念家人（"有点孤单""想女儿了""想听听孩子的声音"，无危险信号）。',
  'L1=生活需求（喝水/吃饭/上厕所/开灯/提醒/想联系家人/想听家人留言）。',
  'L2=身体不适或持续情绪困扰：胸闷/头晕/难受/不对劲/害怕/恐惧/撑不住/说不清的不舒服/长时间心情低落影响吃饭睡觉，哪怕没有医学词。',
  'L3=明确紧急：胸痛伴出汗恶心、喘不上气、意识模糊、突然不能动、大出血、明确不想活/自伤念头。',
  '拿不准是否身体不适时倾向 L2，不要忽略；但普通孤单、想家人不是警报，倾向 L0/L1，不要升 L2。',
  '结合最近几句上下文（先说闷后说没事仍保留关注）。',
].join('\n');

export async function dashscopeClassify(opts: {
  apiKey: string; text: string; history?: string[]; model?: string;
  fetchImpl?: typeof fetch; timeoutMs?: number; baseUrl?: string;
}): Promise<{ level: string; reason: string } | null> {
  if (!opts.apiKey) return null;
  const f = opts.fetchImpl || fetch;
  const endpoint = `${(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')}/chat/completions`;
  const ctx = (opts.history || []).slice(-3).join('；');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 6000);
    const res = await f(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model || 'qwen-plus',
        messages: [
          { role: 'system', content: CLASSIFY },
          { role: 'user', content: `最近几句：${ctx || '无'}\n当前这句：${opts.text}` },
        ],
        temperature: 0, max_tokens: 120,
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = await res.json();
    const raw = j?.choices?.[0]?.message?.content || '';
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const p = JSON.parse(m[0]);
    if (!['L0', 'L1', 'L2', 'L3'].includes(p?.level)) return null;
    return { level: p.level, reason: String(p.reason || '').slice(0, 120) };
  } catch {
    return null;
  }
}

export async function dashscopeReply(opts: {
  apiKey: string; text: string; history?: string[]; model?: string;
  fetchImpl?: typeof fetch; timeoutMs?: number; baseUrl?: string; hint?: string;
}): Promise<string | null> {
  if (!opts.apiKey) return null;
  const f = opts.fetchImpl || fetch;
  const endpoint = `${(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')}/chat/completions`;
  const system = opts.hint ? `${SYSTEM}\n当前情况：${opts.hint}` : SYSTEM;
  const messages = [
    { role: 'system', content: system },
    ...(opts.history || []).slice(-3).map(t => ({ role: 'user', content: t })),
    { role: 'user', content: opts.text },
  ];
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 8000);
    const res = await f(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({ model: opts.model || 'qwen-plus', messages, temperature: 0.7, max_tokens: 200 }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = await res.json();
    const text = j?.choices?.[0]?.message?.content?.trim();
    return text ? text.slice(0, 400) : null;
  } catch {
    return null;
  }
}