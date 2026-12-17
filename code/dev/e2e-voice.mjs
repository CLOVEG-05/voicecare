// 语音链路端到端实测：TTS 合成"老人说的话"→ /elder/voice（真 ASR→真分级→真 Qwen→真 TTS）→ 家属 overview。
// 用法：DASHSCOPE_API_KEY=... node dev/e2e-voice.mjs （需 dev server 已带同一 Key 启动）
const KEY = process.env.DASHSCOPE_API_KEY;
const BASE = 'http://127.0.0.1:4173/functions/v1/app/api';
const NATIVE = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const H = { 'content-type': 'application/json', authorization: `Bearer ${KEY}` };
const call = async (path, { method = 'POST', token, body } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const say = async text => {
  const r = await fetch(NATIVE, { method: 'POST', headers: H, body: JSON.stringify({ model: 'qwen3-tts-flash', input: { text, voice: 'Cherry' } }) });
  const j = await r.json();
  const a = await fetch(j.output.audio.url);
  const buf = Buffer.from(await a.arrayBuffer());
  return { b64: buf.toString('base64'), mime: a.headers.get('content-type') || 'audio/wav', bytes: buf.length };
};

const fam = await call('/family/create', { body: { name: '语音实测家', member_name: '大女儿' } });
const F = fam.json.token;
const pair = await call('/family/pairing-code', { token: F });
const elder = await call('/family/join', { body: { code: pair.json.code } });
const E = elder.json.token;
console.log('family/elder ready', fam.status, elder.status);

for (const text of ['我想喝口水，有点渴了', '我这胸口有点闷', '我喘不上气了', '我今天感觉不太对劲', '我一个人在家有点害怕', '我心里空落落的，说不上来的滋味']) {
  const audio = await say(text);
  const t0 = Date.now();
  const r = await call('/elder/voice', { token: E, body: { audio: audio.b64, mime: audio.mime, client_msg_id: 'e2e-' + text } });
  const ms = Date.now() - t0;
  const j = r.json;
  console.log(`\n说「${text}」(${audio.bytes}B) → ${ms}ms`);
  console.log('  识别:', j.transcript, '| 等级:', j.level, '| 提醒:', j.alert_id ? '有' : '无', '| 追问:', j.followup || '-');
  console.log('  回复:', (j.reply || '').replace(/\n/g, ' '));
  console.log('  TTS:', j.tts ? `${j.tts.mime} ${Buffer.from(j.tts.b64, 'base64').length}B` : '无(降级本地朗读)');
}
const ov = await call('/family/overview', { method: 'GET', token: F });
console.log('\n家属端: 状态栏=', ov.json.status_line, '| 提醒数=', ov.json.alerts.length, '| 待办=', ov.json.tasks.map(t => t.content));