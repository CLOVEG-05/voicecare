// 实测引导：node fetch 保证 UTF-8。输出 token 到 /tmp/vc-tokens.json。
const B = 'http://127.0.0.1:4173/functions/v1/app/api';
const j = async (m, p, body, token) => {
  const h = {}; if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h['Authorization'] = 'Bearer ' + token;
  const r = await fetch(B + p, { method: m, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const fam = await j('POST', '/family/create', { name: '实测家', member_name: '大女儿' });
const FT = fam.json.token, FID = fam.json.family_id;
const code = await j('POST', '/family/pairing-code', undefined, FT);
const el = await j('POST', '/family/join', { code: code.json.code });
const ET = el.json.token;
const al = await j('POST', '/elder/message', { text: '我胸口有点闷', client_msg_id: 'ui-l2' }, ET);
const AID = al.json.alert_id;
await j('POST', '/elder/message', { text: '帮我倒杯水', client_msg_id: 'ui-task' }, ET);
const ov = await j('GET', '/family/overview', undefined, FT);
const TID = ov.json.tasks[0].id;
await j('POST', `/family/tasks/${TID}/done`, undefined, FT);
// 两条语音留言（真实 WAV 字节经签名 URL 上传），让 feed 有 4 张卡片复现 P12 最坏布局。
const wav = (() => { const n = 1600, buf = Buffer.alloc(44 + n * 2); buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(16000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40); return buf; })();
for (let i = 0; i < 2; i++) {
  const init = await j('POST', '/family/audio/init', { duration: 2 }, FT);
  await fetch(init.json.url, { method: 'PUT', headers: { 'Content-Type': 'audio/wav' }, body: wav });
  await j('POST', '/family/audio/complete', { id: init.json.id }, FT);
}
const out = { FT, FID, ET, AID, TID, elderLevel: al.json.level };
const fs = await import('node:fs');
fs.writeFileSync(new URL('./ui-tokens.json', import.meta.url), JSON.stringify(out));
console.log(JSON.stringify(out));