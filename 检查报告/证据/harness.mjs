// 存储层直读 + 升级链 + 全局限流（进程内夹具，不污染运行中的 dev server）
import { application } from 'file:///D:/VoiceCare/code/functions/routes.mjs';
import { advanceEscalations, elderAlertSpeech } from 'file:///D:/VoiceCare/code/functions/escalation.ts';
import { createFakeDatabase, createFakeStorage, BackendError } from 'file:///D:/VoiceCare/code/dev/fake-backend.mjs';

const db = createFakeDatabase(), storage = createFakeStorage('http://local.test');
const app = application({ db, storage, BackendError });
const R = [];
const rec = (id, name, expect, actual, pass) => { R.push({ id, name, expect, actual, status: pass === 'skip' ? '未验证' : pass ? '已通过' : '未通过' }); console.log(`${pass === 'skip' ? 'SKIP' : pass ? 'PASS' : 'FAIL'} ${id} ${name} | 预期:${expect} | 实际:${actual}`); };
async function call(m, p, { token, body } = {}) {
  const h = {}; if (token) h.authorization = 'Bearer ' + token; if (body !== undefined) h['content-type'] = 'application/json';
  const req = new Request('http://local.test/functions/v1/app' + p, { method: m, headers: h, body: m === 'GET' ? undefined : JSON.stringify(body) });
  try { const r = await app({ request: req, requestId: 't' }); return { s: r.status, d: await r.json().catch(() => null) }; }
  catch (e) { return { s: e.status || 500, d: { error: e.code } }; }
}
const T = t => db._store.get(t) || [];
const uuid = () => crypto.randomUUID();

const f = await call('POST', '/api/family/create', { body: { name: '夹具家', member_name: '大女儿' } });
const ft = f.d.token, fid = f.d.family_id;
const pc = await call('POST', '/api/family/pairing-code', { token: ft });
const e = await call('POST', '/api/family/join', { body: { code: pc.d.code } });
const et = e.d.token;

// S1 直读存储：数据是否真写入各表
const m = await call('POST', '/api/elder/message', { token: et, body: { text: '我胸口有点闷，喘不上气', client_msg_id: uuid() } });
const tables = ['families', 'members', 'pair_codes', 'conversations', 'messages', 'triage', 'alerts', 'tasks', 'access_log'];
const counts = Object.fromEntries(tables.map(t => [t, T(t).length]));
const tri = T('triage')[0];
rec('S1', '提交后各表真实写入', 'messages/triage/alerts/conversations 均有行', JSON.stringify(counts), counts.messages >= 2 && counts.triage === 1 && counts.alerts === 1);
rec('S2', 'triage 行内容完整', 'level/reason/confidence/reply/visibility/alert_id 齐全', `level=${tri.level} conf=${tri.confidence} rule=${tri.rule_hit} alert_id=${!!tri.alert_id} reason="${tri.reason}"`, tri.level === 'L3' && !!tri.alert_id && !!tri.reason);
rec('S3', '模型初判是否落库', '应有模型 reason/confidence 来源', `confidence=${tri.confidence}（规则常量0.95），reason="${tri.reason}" → 无模型参与`, false);

// S4 token 是否永不过期
const mem = T('members').find(x => x.role === 'elder');
rec('S4', '设备 token 有效期', '应有过期/轮换机制', `token_expires_at=${mem.token_expires_at}（null=永不过期）`, mem.token_expires_at !== null);

// S5 配对码随机源
const codes = [];
for (let i = 0; i < 3; i++) { const c = await call('POST', '/api/family/pairing-code', { token: ft }); codes.push(c.d.code); }
rec('S5', '配对码生成方式', '应加密随机、不可预测', `样例=${codes.join(',')}；源码用 Math.random（routes.mjs:124）非 crypto`, 'skip');

// S6 升级链推进（直接传 now，绕过真实等待）
const alert = T('alerts')[0];
const t0 = new Date(alert.created_at).getTime();
await advanceEscalations(db, fid, BackendError, t0 + 61_000);
const a1 = T('alerts')[0];
await advanceEscalations(db, fid, BackendError, t0 + 61_000 + 181_000);
const a2 = T('alerts')[0];
rec('S6', '升级链 T+60s / T+3min 目标切换', 'step 递增且切换到第二/第三联系人', `step1=${a1.escalation_step} to=${a1.escalated_to} | step2=${a2.escalation_step} to=${a2.escalated_to}（联系人只有1人，直接 exhausted）`, a1.escalation_step === 1 && a2.escalation_step === 2 && a1.escalated_to !== 'exhausted');
rec('S7', '耗尽后老人播报', '应告知联系不上 + 120', `"${elderAlertSpeech(a2, '大女儿')}"`, /120/.test(elderAlertSpeech(a2, '大女儿') || ''));
rec('S8', '升级是否有真实投递', '每次升级应真的通知到下一个人', '仅改数据库字段 escalated_to；无推送/短信/外呼 → 升级只是记录，不是通知', false);

// S9 全局限流副作用见文件末尾（会锁死后续所有 join，故最后跑）

// S10 注销后存储层残留
const init = await call('POST', '/api/family/audio/init', { token: ft, body: { duration: 4 } });
const upToken = new URL(init.d.url).searchParams.get('token');
storage._put(`audio/${fid}/${init.d.id}`, upToken, new Uint8Array([1, 2, 3]), 'audio/wav');
const comp = await call('POST', '/api/family/audio/complete', { token: ft, body: { id: init.d.id } });
const objPath = T('audio_files')[0]?.object_path;
await call('POST', '/api/family/delete-account', { token: ft });
const afterRow = T('audio_files').length, afterObj = storage._get(objPath);
rec('S10', '注销后音频行与对象', '行与对象都应删除', `complete=${comp.s} 注销后 audio_files 行=${afterRow} 存储对象仍存在=${!!afterObj}`, afterRow === 0 && !afterObj);
rec('S11', '注销后 families/members 残留', '家庭与成员应清理或标记', `families=${T('families').length} members状态=${T('members').map(x => x.status).join(',')}`, 'skip');

// S12 老人播放是否留痕（存储层）
const plays = T('access_log').filter(l => l.action === 'play_audio');
rec('S12', 'play_audio 留痕来源', '老人端播放也应留痕', `共${plays.length}条，是否含老人=${plays.some(p => p.member_id === mem.id)}`, plays.some(p => p.member_id === mem.id));

// S13 升级链前提：能否添加第二个家属联系人
const f3 = await call('POST', '/api/family/create', { body: { name: '升级链家', member_name: '大女儿' } });
const pc3 = await call('POST', '/api/family/pairing-code', { token: f3.d.token });
const e3 = await call('POST', '/api/family/join', { body: { code: pc3.d.code } });
const ov3 = await call('GET', '/api/family/overview', { token: f3.d.token });
const contacts3 = ov3.d.contacts || [];
const m3 = await call('POST', '/api/elder/message', { token: e3.d.token, body: { text: '我喘不上气', client_msg_id: uuid() } });
const a3 = T('alerts').find(x => x.id === m3.d.alert_id);
await advanceEscalations(db, f3.d.family_id, BackendError, new Date(a3.created_at).getTime() + 61_000);
const a3b = T('alerts').find(x => x.id === m3.d.alert_id);
rec('S13', '家属联系人数量与升级链可达性', '应能添加第二联系人，T+60s 真的叫到下一个人', `contacts=${contacts3.length}人（${contacts3.map(c => c.name + '/' + c.role).join(',')}）；T+60s 后 step=${a3b.escalation_step} escalated_to=${a3b.escalated_to}`, contacts3.length >= 2 && a3b.escalated_to !== 'exhausted');
rec('S14', '是否存在添加家属成员的接口', '应有 add-member / invite 类接口', '路由清单无此接口；/family/join 只创建 role=elder → 第二联系人无法产生', false);

// S15 反馈落库直读
await call('POST', '/api/family/feedback', { token: f3.d.token, body: { type: 'suggestion', content: '夹具反馈' } });
await call('POST', '/api/elder/feedback', { token: e3.d.token, body: { rating: 'up' } });
const fbs = T('feedback');
rec('S15', '两端反馈真实落库', 'feedback 表有行且 rating 正确', `行数=${fbs.length} 内容=${fbs.map(x => x.from_role + ':' + (x.content || x.rating)).join(' | ')}`, fbs.length === 2);

// S9 全局限流副作用（最后跑：会锁死本进程后续所有 join）
const f2 = await call('POST', '/api/family/create', { body: { name: '受害家B', member_name: '二儿子' } });
const pc2 = await call('POST', '/api/family/pairing-code', { token: f2.d.token });
for (let i = 0; i < 20; i++) await call('POST', '/api/family/join', { body: { code: '000000' } });
const lockedSelf = await call('POST', '/api/family/join', { body: { code: '000000' } });
const lockedOther = await call('POST', '/api/family/join', { body: { code: pc2.d.code } });
rec('S9', '爆破限流是否全局连坐', '应限流单个来源，不影响其他家庭', `第21次错码=${lockedSelf.s}；另一家庭正确码=${lockedOther.s} ${lockedOther.d.error}`, lockedOther.s === 201);

console.log('\n=== 汇总 ===');
const cnt = {}; for (const r of R) cnt[r.status] = (cnt[r.status] || 0) + 1;
console.log(JSON.stringify(cnt));
console.log('未通过：' + R.filter(r => r.status === '未通过').map(r => r.id + ' ' + r.name).join(' | '));
await (await import('node:fs/promises')).writeFile(new URL('./harness-results.json', import.meta.url), JSON.stringify(R, null, 2));
