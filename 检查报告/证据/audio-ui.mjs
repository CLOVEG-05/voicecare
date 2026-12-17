// 检查用：真实可解码 WAV 留言 → 长辈端 inbox。不修改项目代码。
const BASE = 'http://127.0.0.1:4173/functions/v1/app/api';
const uuid = () => crypto.randomUUID();
async function call(method, path, token, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let d = null; try { d = await r.json(); } catch {}
  return { s: r.status, d };
}
function wav(seconds = 2, freq = 440, rate = 8000) {
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 12000), 44 + i * 2);
  return buf;
}
const fam = await call('POST', '/family/create', null, { name: '播放实测家', member_name: '大女儿' });
const ft = fam.d.token;
const pc = await call('POST', '/family/pairing-code', ft);
const join = await call('POST', '/family/join', null, { code: pc.d.code });
const et = join.d.token;
const audio = wav(2);
const init = await call('POST', '/family/audio/init', ft, { duration: 2 });
const put = await fetch(init.d.url, { method: 'PUT', headers: { 'Content-Type': 'audio/wav' }, body: audio });
const comp = await call('POST', '/family/audio/complete', ft, { id: init.d.id });
const st = await call('GET', '/elder/status', et);
const log0 = await call('GET', '/elder/access-log', et);
console.log(JSON.stringify({
  create: fam.s, pairCode: pc.d.code, join: join.s, init: init.s, put: put.s, complete: comp.s,
  completeStatus: comp.d?.status, wavBytes: audio.length,
  inbox: (st.d?.inbox || []).map(m => ({ from: m.from, url: m.url, duration: m.duration })),
  playAudioBefore: (log0.d?.logs || []).filter(l => l.action === 'play_audio').length,
  elderToken: et, familyToken: ft,
}, null, 2));