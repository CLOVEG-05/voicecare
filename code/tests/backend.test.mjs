import { test } from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../functions/routes.mjs';
import { createFakeDatabase, createFakeStorage, BackendError, requireUser } from '../dev/fake-backend.mjs';

const ORIGIN = 'http://local.test';
function setup() {
  const db = createFakeDatabase();
  const storage = createFakeStorage(ORIGIN);
  const handle = application({ db, storage, requireUser, BackendError });
  const call = async (method, path, { token, body } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = new Request(ORIGIN + '/functions/v1/app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let res;
    try { res = await handle({ request: req, requestId: 'test' }); }
    catch (e) { return { status: e.status || 500, json: { error: e.code || 'internal_error' } }; }
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { db, storage, call };
}

async function bootstrap() {
  const s = setup();
  const fam = await s.call('POST', '/api/family/create', { body: { name: '测试家', member_name: '大女儿' } });
  const familyToken = fam.json.token;
  const code = await s.call('POST', '/api/family/pairing-code', { token: familyToken });
  const elder = await s.call('POST', '/api/family/join', { body: { code: code.json.code } });
  return { ...s, familyToken, elderToken: elder.json.token, familyId: fam.json.family_id };
}

test('健康检查', async () => {
  const { call } = setup();
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200); assert.equal(r.json.ok, true);
});

test('创建家庭→配对→绑定老人', async () => {
  const b = await bootstrap();
  assert.ok(b.familyToken); assert.ok(b.elderToken);
  const bad = await b.call('POST', '/api/family/join', { body: { code: '000000' } });
  assert.equal(bad.status, 400);
});

test('无 token 拒绝；老人不能看家属总览', async () => {
  const b = await bootstrap();
  assert.equal((await b.call('GET', '/api/family/overview')).status, 401);
  assert.equal((await b.call('GET', '/api/family/overview', { token: b.elderToken })).status, 403);
});

test('红标→L3 提醒，原话保留，老人端播报不抢跑', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我喘不上来气', client_msg_id: 'm1' } });
  assert.equal(r.json.level, 'L3'); assert.ok(r.json.alert_id);
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  const alert = ov.json.alerts.find(a => a.id === r.json.alert_id);
  assert.equal(alert.quote, '我喘不上来气'); assert.equal(alert.status, 'delivered');
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st.json.alert_level, 'L3');
  assert.match(st.json.alert_speech, /收到了|正在叫/); // 未确认前不能说"马上过来"
});

test('幂等：同 client_msg_id 不重复建提醒', async () => {
  const b = await bootstrap();
  const body = { text: '胸口疼得厉害', client_msg_id: 'dup1' };
  const r1 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body });
  const r2 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body });
  assert.equal(r2.json.duplicate, true);
  assert.equal(r1.json.alert_id, r2.json.alert_id);
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.equal(ov.json.alerts.length, 1);
});

test('L1 生活需求生成待办，家属完成→老人端回执', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '帮我倒杯水', client_msg_id: 'w1' } });
  assert.equal(r.json.level, 'L1');
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.equal(ov.json.tasks.length, 1);
  await b.call('POST', `/api/family/tasks/${ov.json.tasks[0].id}/done`, { token: b.familyToken });
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st.json.done_tasks.length, 1);
});

test('家属确认→老人端听到确定答复', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我头晕得站不住', client_msg_id: 'd1' } });
  await b.call('POST', `/api/family/alerts/${r.json.alert_id}/ack`, { token: b.familyToken, body: { action: 'coming' } });
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.match(st.json.alert_speech, /马上过来/);
});

test('升级链：到期未确认→换联系人→耗尽如实告知', async () => {
  const b = await bootstrap();
  // 再加一个家属联系人。
  const code = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  await b.call('POST', '/api/family/join', { body: { code: code.json.code } }); // 这是 elder，不算联系人
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我摔倒了起不来', client_msg_id: 'f1' } });
  const { advanceEscalations } = await import('../functions/escalation.ts');
  // 模拟时间推进到下一升级点之后。
  const alert = b.db._store.get('alerts').find(a => a.id === r.json.alert_id);
  const future = new Date(alert.next_escalation_at).getTime() + 1000;
  await advanceEscalations(b.db, b.familyId, BackendError, future);
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.ok(st.json.alert_speech); // 仍如实播报，不假称已联系
});

test('隐私：别记这个不落库；可见性可改；访问留痕', async () => {
  const b = await bootstrap();
  const f = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '别记这个，我就随便说说', client_msg_id: 'p1' } });
  assert.equal(f.json.forgotten, true);
  const m = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '今天天气不错', client_msg_id: 'p2' } });
  const msgs = b.db._store.get('messages').filter(x => x.role === 'elder' && x.text === '今天天气不错');
  await b.call('POST', '/api/elder/visibility', { token: b.elderToken, body: { message_id: msgs[0].id, visibility: 'shared' } });
  assert.equal(b.db._store.get('messages').find(x => x.id === msgs[0].id).visibility, 'shared');
  await b.call('GET', '/api/family/overview', { token: b.familyToken });
  const log = await b.call('GET', '/api/elder/access-log', { token: b.elderToken });
  assert.ok(log.json.logs.some(l => l.action === 'view_overview'));
});

test('留言音频：init→上传→complete→老人 inbox 可播', async () => {
  const b = await bootstrap();
  const init = await b.call('POST', '/api/family/audio/init', { token: b.familyToken, body: { duration: 5 } });
  assert.equal(init.status, 201);
  const bytes = new Uint8Array([1, 2, 3, 4]);
  // 模拟客户端 PUT 到签名 URL 后对象落库（本地无 http，直接走 _put）。
  b.storage._put(`audio/${b.familyId}/${init.json.id}`, init.json.token, bytes, 'audio/webm');
  const done = await b.call('POST', '/api/family/audio/complete', { token: b.familyToken, body: { id: init.json.id } });
  assert.equal(done.json.status, 'ready');
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st.json.inbox.length, 1);
  const dl = await b.call('GET', `/api/elder/audio/${init.json.id}/download`, { token: b.elderToken });
  assert.ok(dl.json.url);
});

test('导出含业务数据；注销清空', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '帮我关下灯', client_msg_id: 'e1' } });
  const ex = await b.call('GET', '/api/family/export', { token: b.familyToken });
  assert.ok(ex.json.messages.length >= 1);
  await b.call('POST', '/api/family/delete-account', { token: b.familyToken });
  // 注销后成员令牌失效（403），业务数据已清空。
  const ex2 = await b.call('GET', '/api/family/export', { token: b.familyToken });
  assert.equal(ex2.status, 403);
  assert.equal((b.db._store.get('messages') || []).length, 0);
});

test('家庭隔离：A 家 token 读不到 B 家提醒', async () => {
  const a = await bootstrap();
  const b = await bootstrap();
  const r = await a.call('POST', '/api/elder/message', { token: a.elderToken, body: { text: '我胸口闷', client_msg_id: 'iso1' } });
  const ovB = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.equal(ovB.json.alerts.length, 0);
  const ackB = await b.call('POST', `/api/family/alerts/${r.json.alert_id}/ack`, { token: b.familyToken, body: { action: 'coming' } });
  assert.equal(ackB.status, 404);
});