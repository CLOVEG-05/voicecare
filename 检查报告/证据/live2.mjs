// 定向验证：handled 播报、多长辈串扰、顺序/极简持久化、可见性、删除、退出重登
const B = 'http://127.0.0.1:4173/functions/v1/app/api';
const R = [];
const rec = (id, name, expect, actual, pass) => { R.push({ id, name, expect, actual, status: pass === 'skip' ? '未验证' : pass ? '已通过' : '未通过' }); console.log(`${pass === 'skip' ? 'SKIP' : pass ? 'PASS' : 'FAIL'} ${id} ${name} | 预期:${expect} | 实际:${actual}`); };
async function call(m, p, { token, body } = {}) {
  const h = {}; if (token) h.authorization = 'Bearer ' + token;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(B + p, { method: m, headers: h, body: m === 'GET' ? undefined : JSON.stringify(body) });
  return { s: r.status, d: await r.json().catch(() => null) };
}
const uuid = () => crypto.randomUUID();
const mk = async (name, mem) => { const f = await call('POST', '/family/create', { body: { name, member_name: mem } }); const pc = await call('POST', '/family/pairing-code', { token: f.d.token }); const e = await call('POST', '/family/join', { body: { code: pc.d.code } }); return { ft: f.d.token, fid: f.d.family_id, et: e.d.token, eid: e.d.member_id }; };

// H1 单条提醒：确认→处理 后老人端应听到"已经安排好了"
const h1 = await mk('H1家', '大女儿');
const m1 = await call('POST', '/elder/message', { token: h1.et, body: { text: '我喘不上气', client_msg_id: uuid() } });
await call('POST', `/family/alerts/${m1.d.alert_id}/ack`, { token: h1.ft, body: { action: 'coming' } });
const sAck = (await call('GET', '/elder/status', { token: h1.et })).d;
await call('POST', `/family/alerts/${m1.d.alert_id}/handle`, { token: h1.ft });
const sHandled = (await call('GET', '/elder/status', { token: h1.et })).d;
rec('H1', '单条提醒处理后老人播报', '应为「大女儿说已经安排好了。」', `确认后="${sAck.alert_speech}" 处理后="${sHandled.alert_speech}" alert_id=${sHandled.alert_id}`, /已经安排好/.test(sHandled.alert_speech || ''));

// H2 误报标记后老人端播报
const h2 = await mk('H2家', '大女儿');
const m2 = await call('POST', '/elder/message', { token: h2.et, body: { text: '我胸口有点闷', client_msg_id: uuid() } });
await call('POST', `/family/alerts/${m2.d.alert_id}/false-positive`, { token: h2.ft });
const sFp = (await call('GET', '/elder/status', { token: h2.et })).d;
rec('H2', '家属标记误报后老人端', '应有明确播报（不静默）', `alert_speech="${sFp.alert_speech}" alert_id=${sFp.alert_id}`, !!sFp.alert_speech);

// H3 同家庭两位长辈：状态是否串
const h3 = await mk('H3家', '大女儿');
const pc3 = await call('POST', '/family/pairing-code', { token: h3.ft });
const e3b = await call('POST', '/family/join', { body: { code: pc3.d.code } });
const mA = await call('POST', '/elder/message', { token: h3.et, body: { text: '我喘不上气', client_msg_id: uuid() } });
const sB = (await call('GET', '/elder/status', { token: e3b.d.token })).d;
rec('H3', '同家庭第二位长辈是否看到第一位的紧急提醒', '应按设备/成员隔离，不该串', `长辈B alert_speech="${sB.alert_speech}" alert_id=${sB.alert_id}（A的=${mA.d.alert_id}）`, sB.alert_id !== mA.d.alert_id);

// H4 联系人顺序保存后是否持久 + 影响升级目标
const h4 = await mk('H4家', '大女儿');
const pc4 = await call('POST', '/family/pairing-code', { token: h4.ft });
const e4 = await call('POST', '/family/join', { body: { code: pc4.d.code } });
const ov4 = await call('GET', '/family/overview', { token: h4.ft });
const ids = (ov4.d.contacts || []).map(c => c.id);
const rev = [...ids].reverse();
await call('POST', '/family/contacts', { token: h4.ft, body: { order: rev } });
const ov4b = await call('GET', '/family/overview', { token: h4.ft });
rec('H4', '提醒顺序保存后刷新仍在', '顺序按提交持久化', `提交=${rev.length}人 读回=${(ov4b.d.contacts || []).map(c => c.id).join(',') === rev.join(',')}`, (ov4b.d.contacts || []).map(c => c.id).join(',') === rev.join(','));

// H5 极简模式持久化
await call('POST', '/family/contacts', { token: h4.ft, body: { simple_mode: true } });
const ov5 = await call('GET', '/family/overview', { token: h4.ft });
rec('H5', '极简模式刷新后仍生效', 'simple_mode=true 持久', `${ov5.d.simple_mode}`, ov5.d.simple_mode === true);

// H6 可见性改 private 后简报排除 + forget 删除
const h6 = await mk('H6家', '大女儿');
await call('POST', '/elder/message', { token: h6.et, body: { text: '我今天膝盖疼', client_msg_id: uuid() } });
const ex6 = await call('GET', '/family/export', { token: h6.ft });
const msg6 = (ex6.d.messages || []).find(m => m.text === '我今天膝盖疼');
await call('POST', '/elder/visibility', { token: h6.et, body: { message_id: msg6.id, visibility: 'private' } });
const ov6 = await call('GET', '/family/overview', { token: h6.ft });
const briefHas = (ov6.d.brief.quotes || []).includes('我今天膝盖疼');
await call('POST', '/elder/forget', { token: h6.et, body: { message_id: msg6.id } });
const ex6b = await call('GET', '/family/export', { token: h6.ft });
rec('H6', '改private后简报排除 + forget真删除', '简报不含该句；导出中该条消失', `简报仍含=${briefHas} 删除后导出含=${(ex6b.d.messages || []).some(m => m.id === msg6.id)}`, !briefHas && !(ex6b.d.messages || []).some(m => m.id === msg6.id));

// H7 老人能否删别人的消息 / 越权 message_id
const cross = await call('POST', '/elder/forget', { token: h6.et, body: { message_id: msg6.id } });
const badId = await call('POST', '/elder/forget', { token: h6.et, body: { message_id: 'not-a-uuid' } });
rec('H7', '非法/已删 message_id', '400 / 404', `${badId.s}/${cross.s}`, badId.s === 400);

// H8 退出重登：家属清会话后重新创建会丢数据吗（无账号体系）
const h8 = await mk('H8家', '大女儿');
await call('POST', '/elder/message', { token: h8.et, body: { text: '我想喝口水', client_msg_id: uuid() } });
const before = (await call('GET', '/family/overview', { token: h8.ft })).d.tasks.length;
rec('H8', '退出后重新登录能否找回家庭', '应有账号/恢复机制', `无登录体系：token 只存 localStorage，clearSession 后无法找回（数据仍在库但无入口）；同 token 重取 tasks=${before}`, 'skip');

// H9 后端不可达时前端表现（UI 层另测）
let down = 'ok';
try { await fetch('http://127.0.0.1:4999/functions/v1/app/api/health', { signal: AbortSignal.timeout(1500) }); } catch { down = 'unreachable'; }
rec('H9', '模拟后端不可达', '前端须明确提示', `端口4999=${down}；前端文案见 UI 层检查`, 'skip');

// H10 反馈是否落库（export 不含 feedback，需存储层直读）
const fb = await call('POST', '/family/feedback', { token: h8.ft, body: { type: 'suggestion', content: '检查轮反馈' } });
const fbE = await call('POST', '/elder/feedback', { token: h8.et, body: { rating: 'up' } });
rec('H10', '两端反馈提交', '200；落库需存储层确认', `家属=${fb.s} 老人=${fbE.s}；export 不含 feedback 表 → 前端无法自查`, fb.s === 200 && fbE.s === 200 ? 'skip' : false);

console.log('\n=== 汇总 ===');
const cnt = {}; for (const r of R) cnt[r.status] = (cnt[r.status] || 0) + 1;
console.log(JSON.stringify(cnt));
console.log('未通过：' + R.filter(r => r.status === '未通过').map(r => r.id + ' ' + r.name).join(' | '));
await (await import('node:fs/promises')).writeFile(new URL('./live2-results.json', import.meta.url), JSON.stringify(R, null, 2));
