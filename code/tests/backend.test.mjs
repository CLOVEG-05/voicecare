import { test } from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../functions/routes.mjs';
import { dashscopeReply } from '../functions/llm.ts';
import { createFakeDatabase, createFakeStorage, BackendError, requireUser } from '../dev/fake-backend.mjs';

const ORIGIN = 'http://local.test';
function setup(config = {}) {
  const db = createFakeDatabase();
  const storage = createFakeStorage(ORIGIN);
  const handle = application({ db, storage, requireUser, BackendError, config });
  const call = async (method, path, { token, body, ip } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (ip) headers['x-forwarded-for'] = ip;
    const req = new Request(ORIGIN + '/functions/v1/app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let res;
    try { res = await handle({ request: req, requestId: 'test' }); }
    catch (e) { return { status: e.status || 500, json: { error: e.code || 'internal_error' } }; }
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { db, storage, call };
}

async function bootstrap(config) {
  const s = setup(config);
  const fam = await s.call('POST', '/api/family/create', { body: { name: '测试家', member_name: '大女儿' } });
  const familyToken = fam.json.token;
  const code = await s.call('POST', '/api/family/pairing-code', { token: familyToken });
  const elder = await s.call('POST', '/api/family/join', { body: { code: code.json.code } });
  return { ...s, familyToken, elderToken: elder.json.token, familyId: fam.json.family_id, recoveryCode: fam.json.recovery_code };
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
  assert.equal(alert.quote, '我喘不上来气');
  // P05：无真实投递回执，家属拉取不得把 sent 伪造为 delivered。
  assert.equal(alert.status, 'sent');
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st.json.alert_level, 'L3');
  assert.match(st.json.alert_speech, /正在叫/); // 未确认前不能说"马上过来"，也不谎称"手机收到了"
  assert.equal(st.json.alert_speech_new, true); // 未播报过 → 应播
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

test('P04：提醒被处理后长辈端仍播报终态，听过才放下', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我胸口有点闷', client_msg_id: 'h1' } });
  await b.call('POST', `/api/family/alerts/${r.json.alert_id}/handle`, { token: b.familyToken });
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.match(st.json.alert_speech, /安排好了/); // 处理后不再静默
  assert.equal(st.json.alert_speech_new, true);
  // 老人真正听过（alert-ack）后，终态提醒放下。
  await b.call('POST', '/api/elder/alert-ack', { token: b.elderToken, body: { alert_id: r.json.alert_id, key: st.json.alert_speech_key } });
  const st2 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st2.json.alert_speech, null);
});

test('P03：播报去重按状态键，状态变化才重播（不吞播/不重播）', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我头晕得站不住', client_msg_id: 'q1' } });
  const st1 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st1.json.alert_speech_new, true);
  // 标记已听 sent 状态 → 再拉取不重播。
  await b.call('POST', '/api/elder/alert-ack', { token: b.elderToken, body: { alert_id: r.json.alert_id, key: st1.json.alert_speech_key } });
  const st2 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st2.json.alert_speech_new, false);
  assert.ok(st2.json.alert_speech); // 卡片仍展示，但不重播
  // 家属确认 → 状态变化 → 应再次播报。
  await b.call('POST', `/api/family/alerts/${r.json.alert_id}/ack`, { token: b.familyToken, body: { action: 'coming' } });
  const st3 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st3.json.alert_speech_new, true);
  assert.match(st3.json.alert_speech, /马上过来/);
});

test('P09：同家庭第二位长辈不串收第一位的紧急提醒', async () => {
  const b = await bootstrap();
  // 同一家庭再配一台长辈设备。
  const code = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const elder2 = await b.call('POST', '/api/family/join', { body: { code: code.json.code } });
  const elder2Token = elder2.json.token;
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我喘不上气', client_msg_id: 'multi1' } });
  const stA = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  const stB = await b.call('GET', '/api/elder/status', { token: elder2Token });
  assert.equal(stA.json.alert_id, r.json.alert_id);
  assert.ok(stA.json.alert_speech);
  assert.equal(stB.json.alert_id, null); // B 不受 A 的紧急事件惊吓
  assert.equal(stB.json.alert_speech, null);
});

test('P09：待办回执也按长辈隔离', async () => {
  const b = await bootstrap();
  const code = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const elder2 = await b.call('POST', '/api/family/join', { body: { code: code.json.code } });
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '帮我倒杯水', client_msg_id: 'taskA' } });
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  await b.call('POST', `/api/family/tasks/${ov.json.tasks[0].id}/done`, { token: b.familyToken });
  const stA = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  const stB = await b.call('GET', '/api/elder/status', { token: elder2.json.token });
  assert.equal(stA.json.done_tasks.length, 1);
  assert.equal(stB.json.done_tasks.length, 0);
});

test('P07：邀请第二家人进升级链，先到第二联系人再耗尽', async () => {
  const b = await bootstrap();
  // 邀请码 role=family，对方加入成为第二联系人。
  const inv = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken, body: { role: 'family', name: '二儿子' } });
  assert.equal(inv.json.role, 'family');
  const join = await b.call('POST', '/api/family/join', { body: { code: inv.json.code, member_name: '二儿子' } });
  assert.equal(join.json.role, 'family');
  assert.ok(join.json.token);
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.equal(ov.json.contacts.length, 2);
  assert.equal(ov.json.contacts[1].name, '二儿子');
  // 第二联系人能看本家庭总览（同家庭权限）。
  assert.equal((await b.call('GET', '/api/family/overview', { token: join.json.token })).status, 200);
  // 触发紧急提醒，推进升级链。
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我摔倒了起不来', client_msg_id: 'esc2' } });
  const { advanceEscalations } = await import('../functions/escalation.ts');
  const alert = b.db._store.get('alerts').find(a => a.id === r.json.alert_id);
  const t1 = new Date(alert.next_escalation_at).getTime() + 1000;
  await advanceEscalations(b.db, b.familyId, BackendError, t1);
  const a1 = b.db._store.get('alerts').find(a => a.id === r.json.alert_id);
  assert.equal(a1.escalation_step, 1);
  assert.equal(a1.escalated_to, '二儿子'); // 未到耗尽，先叫第二人
  const t2 = new Date(a1.next_escalation_at).getTime() + 1000;
  await advanceEscalations(b.db, b.familyId, BackendError, t2);
  const a2 = b.db._store.get('alerts').find(a => a.id === r.json.alert_id);
  assert.equal(a2.escalated_to, 'exhausted'); // 两人都未确认才耗尽
});

test('P07：长辈配对码加入仍是 elder，不进升级链', async () => {
  const b = await bootstrap();
  const code = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken }); // 无 body → elder
  assert.equal(code.json.role, 'elder');
  const join = await b.call('POST', '/api/family/join', { body: { code: code.json.code } });
  assert.equal(join.json.role, 'elder');
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.equal(ov.json.contacts.length, 1); // 长辈不算联系人
});

test('P11：恢复码找回家庭，发新 token 可读原数据；错码拒绝', async () => {
  const s = setup();
  const fam = await s.call('POST', '/api/family/create', { body: { name: '找回家', member_name: '大女儿' } });
  assert.ok(fam.json.recovery_code); // 创建时一次性返回恢复码
  const fid = fam.json.family_id;
  // 原 token 失效（模拟清缓存）后，凭恢复码找回。
  const rec = await s.call('POST', '/api/family/recover', { body: { code: fam.json.recovery_code, member_name: '大女儿' } });
  assert.equal(rec.status, 200); assert.ok(rec.json.reused); // 复用已有家人成员，不新建
  assert.equal(rec.json.family_id, fid);
  assert.equal(rec.json.role, 'family');
  assert.equal((await s.call('GET', '/api/family/overview', { token: rec.json.token })).status, 200);
  // 恢复码可带分隔符/小写，规范化后仍匹配。
  const rec2 = await s.call('POST', '/api/family/recover', { body: { code: fam.json.recovery_code.toLowerCase() } });
  assert.equal(rec2.status, 200); assert.ok(rec2.json.reused);
  const bad = await s.call('POST', '/api/family/recover', { body: { code: 'AAAA-BBBB-CCCC' } });
  assert.equal(bad.status, 400);
});

test('P15：长辈自撤销后旧 token 失效；家属设备列表+撤销', async () => {
  const b = await bootstrap();
  // token 有效期非空（P15）。
  const elderRow = b.db._store.get('members').find(m => m.role === 'elder');
  assert.ok(elderRow.token_expires_at);
  // 家属能看到已连接长辈设备。
  const devs = await b.call('GET', '/api/family/devices', { token: b.familyToken });
  assert.equal(devs.json.devices.length, 1);
  const elderId = devs.json.devices[0].id;
  // 长辈重新配对前自撤销 → 旧 token 403。
  assert.equal((await b.call('POST', '/api/elder/revoke', { token: b.elderToken })).status, 200);
  assert.equal((await b.call('GET', '/api/elder/status', { token: b.elderToken })).status, 403);
  // 家属撤销另一台设备也生效。
  const code = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const e2 = await b.call('POST', '/api/family/join', { body: { code: code.json.code } });
  assert.equal((await b.call('POST', '/api/family/unbind', { token: b.familyToken, body: { member_id: e2.json.member_id } })).status, 200);
  assert.equal((await b.call('GET', '/api/elder/status', { token: e2.json.token })).status, 403);
});

test('P15：token 到期失效，活跃访问滑动续期', async () => {
  const b = await bootstrap();
  const elder = b.db._store.get('members').find(m => m.role === 'elder');
  // 手动把有效期改成已过期 → 401。
  elder.token_expires_at = new Date(Date.now() - 1000).toISOString();
  assert.equal((await b.call('GET', '/api/elder/status', { token: b.elderToken })).status, 401);
  // 恢复有效期到剩余不足一半 → 访问后应被续期到更远。
  elder.token_expires_at = new Date(Date.now() + 1000).toISOString();
  assert.equal((await b.call('GET', '/api/elder/status', { token: b.elderToken })).status, 200);
  assert.ok(new Date(elder.token_expires_at).getTime() > Date.now() + 80 * 86400000); // 续到约 90 天
});

test('P13：注销删除音频行与 Storage 对象，原 URL 不可下载', async () => {
  const b = await bootstrap();
  const init = await b.call('POST', '/api/family/audio/init', { token: b.familyToken, body: { duration: 5 } });
  const path = `audio/${b.familyId}/${init.json.id}`;
  b.storage._put(path, init.json.token, new Uint8Array([1, 2, 3]), 'audio/webm');
  await b.call('POST', '/api/family/audio/complete', { token: b.familyToken, body: { id: init.json.id } });
  assert.ok(b.storage._get(path)); // 注销前对象存在
  await b.call('POST', '/api/family/delete-account', { token: b.familyToken });
  assert.equal((b.db._store.get('audio_files') || []).length, 0); // 行已删
  assert.equal(b.storage._get(path), undefined); // 对象已删
});

test('P14：限流按 IP 分桶，攻击源被锁不连坐其他家庭', async () => {
  const a = await bootstrap();
  const b = await bootstrap();
  // 攻击者 IP 连续 20 次错码 → 第 21 次 429。
  for (let i = 0; i < 20; i++) await a.call('POST', '/api/family/join', { body: { code: '000000' }, ip: '9.9.9.9' });
  assert.equal((await a.call('POST', '/api/family/join', { body: { code: '000000' }, ip: '9.9.9.9' })).status, 429);
  // 另一家庭用正确码、不同 IP → 仍可配对（不被连坐）。
  const codeB = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const joinB = await b.call('POST', '/api/family/join', { body: { code: codeB.json.code }, ip: '8.8.8.8' });
  assert.equal(joinB.status, 201);
});

test('P30：配对码加密随机，多次生成不重复且为 6 位', async () => {
  const b = await bootstrap();
  const codes = new Set();
  for (let i = 0; i < 30; i++) {
    const c = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
    assert.match(c.json.code, /^\d{6}$/);
    codes.add(c.json.code);
  }
  assert.ok(codes.size >= 28); // 30 次几乎不重复（随机而非可预测序列）
});

test('P24/P25：留言记录+已听状态+播放留痕+长辈回复', async () => {
  const b = await bootstrap();
  const init = await b.call('POST', '/api/family/audio/init', { token: b.familyToken, body: { duration: 5 } });
  b.storage._put(`audio/${b.familyId}/${init.json.id}`, init.json.token, new Uint8Array([1, 2, 3, 4]), 'audio/webm');
  await b.call('POST', '/api/family/audio/complete', { token: b.familyToken, body: { id: init.json.id } });
  let ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  const item = ov.json.audio.find(a => a.id === init.json.id);
  assert.equal(item.direction, 'to_elder');
  assert.ok(!item.played_at); // 未听
  const dl = await b.call('GET', `/api/elder/audio/${init.json.id}/download`, { token: b.elderToken });
  assert.ok(dl.json.url);
  ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.ok(ov.json.audio.find(a => a.id === init.json.id).played_at); // 长辈听过后标记已听
  const log = await b.call('GET', '/api/elder/access-log', { token: b.elderToken });
  assert.ok(log.json.logs.some(l => l.action === 'play_audio')); // 播放留痕
  // 长辈语音回复 → 家属可见 to_family
  const ri = await b.call('POST', '/api/elder/audio/init', { token: b.elderToken, body: { duration: 4 } });
  b.storage._put(`audio/${b.familyId}/${ri.json.id}`, ri.json.token, new Uint8Array([5, 6, 7]), 'audio/webm');
  await b.call('POST', '/api/elder/audio/complete', { token: b.elderToken, body: { id: ri.json.id } });
  ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.ok(ov.json.audio.some(a => a.id === ri.json.id && a.direction === 'to_family'));
});

test('P26：长辈隐私—我的记录按设备隔离/改可见性/删单条', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝水', client_msg_id: 'p26a' } });
  const code2 = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const elder2 = await b.call('POST', '/api/family/join', { body: { code: code2.json.code } });
  await b.call('POST', '/api/elder/message', { token: elder2.json.token, body: { text: '我有点冷', client_msg_id: 'p26b' } });
  const m1 = await b.call('GET', '/api/elder/messages', { token: b.elderToken });
  assert.ok(m1.json.messages.some(m => m.text === '我想喝水'));
  assert.ok(!m1.json.messages.some(m => m.text === '我有点冷')); // 多长辈隔离
  const target = m1.json.messages.find(m => m.text === '我想喝水');
  assert.equal((await b.call('POST', '/api/elder/visibility', { token: b.elderToken, body: { message_id: target.id, visibility: 'shared' } })).status, 200);
  const m2 = await b.call('GET', '/api/elder/messages', { token: b.elderToken });
  assert.equal(m2.json.messages.find(m => m.id === target.id).visibility, 'shared');
  assert.equal((await b.call('POST', '/api/elder/forget', { token: b.elderToken, body: { message_id: target.id } })).status, 200);
  const m3 = await b.call('GET', '/api/elder/messages', { token: b.elderToken });
  assert.ok(!m3.json.messages.some(m => m.id === target.id));
});

test('P31：空反馈拒绝 400，有内容/评分才落库', async () => {
  const b = await bootstrap();
  assert.equal((await b.call('POST', '/api/family/feedback', { token: b.familyToken, body: { type: 'suggestion', content: '   ' } })).status, 400);
  assert.equal((await b.call('POST', '/api/family/feedback', { token: b.familyToken, body: {} })).status, 400);
  assert.equal((await b.call('POST', '/api/family/feedback', { token: b.familyToken, body: { content: '希望字再大点' } })).status, 200);
  assert.equal((await b.call('POST', '/api/family/feedback', { token: b.familyToken, body: { rating: 1 } })).status, 200);
  assert.equal((await b.call('POST', '/api/elder/feedback', { token: b.elderToken, body: { rating: 'up' } })).status, 200);
});

test('P36：删单条幂等—第二次删返回 404，不存在的 id 也 404', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝水', client_msg_id: 'p36a' } });
  const m = await b.call('GET', '/api/elder/messages', { token: b.elderToken });
  const id = m.json.messages.find(x => x.text === '我想喝水').id;
  assert.equal((await b.call('POST', '/api/elder/forget', { token: b.elderToken, body: { message_id: id } })).status, 200);
  assert.equal((await b.call('POST', '/api/elder/forget', { token: b.elderToken, body: { message_id: id } })).status, 404);
  assert.equal((await b.call('POST', '/api/elder/forget', { token: b.elderToken, body: { message_id: '00000000-0000-0000-0000-000000000000' } })).status, 404);
});

test('P37：导出包含 feedback 段', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/family/feedback', { token: b.familyToken, body: { type: 'suggestion', content: '导出测试反馈' } });
  await b.call('POST', '/api/elder/feedback', { token: b.elderToken, body: { rating: 'down' } });
  const ex = await b.call('GET', '/api/family/export', { token: b.familyToken });
  assert.equal(ex.status, 200);
  assert.ok(Array.isArray(ex.json.feedback));
  assert.ok(ex.json.feedback.some(f => f.content === '导出测试反馈'));
  assert.ok(ex.json.feedback.some(f => f.from_role === 'elder' && f.rating === 0));
});

test('P29：简报按分级排序原话+回复按场景分支', async () => {
  const b = await bootstrap();
  const l3 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我喘不上气', client_msg_id: 'p29l3' } });
  assert.equal(l3.json.level, 'L3');
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '胸口有点闷', client_msg_id: 'p29l2' } });
  const water = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝水', client_msg_id: 'p29w' } });
  assert.equal(water.json.level, 'L1');
  assert.ok(water.json.reply.includes('喝水') && water.json.reply.includes('叫家人')); // 场景分支
  const fetch = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '帮我拿一下遥控器', client_msg_id: 'p29f' } });
  assert.ok(fetch.json.reply.includes('帮您拿')); // 不同场景不同回复
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  const brief = ov.json.brief;
  assert.equal(brief.levels.L3, 1); assert.equal(brief.levels.L2, 1); assert.equal(brief.levels.L1, 2);
  assert.equal(brief.quotes[0], '我喘不上气'); // 紧急原话排最前
  assert.ok(brief.summary.includes('紧急呼救') && brief.summary.includes('身体不适') && brief.summary.includes('生活需求'));
});

test('R2：买菜/购物归 L1 需求，生成待办告知家人', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想去买菜', client_msg_id: 'r2shop' } });
  assert.equal(r.json.level, 'L1');
  assert.equal(r.json.visibility, 'care');
  assert.ok(r.json.reply.includes('叫家人')); // 场景分支
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.ok(ov.json.tasks.some(t => t.content === '我想去买菜' && t.status === 'open')); // 自动进待办，无需手动选
});

test('R2：找回家庭复用已有家人成员，不新增重复联系人', async () => {
  const b = await bootstrap();
  const before = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  const n0 = before.json.contacts.length;
  const r1 = await b.call('POST', '/api/family/recover', { body: { code: b.recoveryCode } });
  assert.equal(r1.status, 200); assert.ok(r1.json.reused);
  const r2 = await b.call('POST', '/api/family/recover', { body: { code: b.recoveryCode } });
  assert.ok(r2.json.reused);
  const after = await b.call('GET', '/api/family/overview', { token: r2.json.token });
  assert.equal(after.json.contacts.length, n0); // 两次找回不增联系人
  assert.equal(after.json.contacts.filter(c => c.name === '大女儿').length, 1);
});

test('R2：家属可查看可见记录并删单条（级联清提醒/分级）', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我喘不上气', client_msg_id: 'r2del-l3' } });
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '今天天气不错', client_msg_id: 'r2del-l0' } });
  const list = await b.call('GET', '/api/family/messages', { token: b.familyToken });
  assert.ok(list.json.messages.some(m => m.text === '我喘不上气'));
  assert.ok(!list.json.messages.some(m => m.text === '今天天气不错')); // private 不给家属
  const target = list.json.messages.find(m => m.text === '我喘不上气');
  assert.equal((await b.call('POST', '/api/family/forget', { token: b.familyToken, body: { message_id: target.id } })).status, 200);
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.ok(!ov.json.alerts.some(a => a.message_id === target.id)); // 级联删提醒
  assert.equal((await b.call('POST', '/api/family/forget', { token: b.familyToken, body: { message_id: target.id } })).status, 404);
  assert.equal((await b.call('GET', '/api/family/messages', { token: b.elderToken })).status, 403); // 长辈不能用家属接口
});

test('R2：访问留痕按人聚合≤10，后台限存', async () => {
  const b = await bootstrap();
  for (let i = 0; i < 12; i++) await b.call('GET', '/api/family/overview', { token: b.familyToken });
  const log = await b.call('GET', '/api/elder/access-log', { token: b.elderToken });
  assert.ok(log.json.logs.length <= 10);
  const agg = log.json.logs.find(l => l.who === '大女儿');
  assert.ok(agg && agg.count >= 12); // 聚合计数而非逐条
  assert.ok(agg.at && agg.action); // 只留最近一次
});

test('R2：长辈重配对后仍能看到自己说过的话', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝水', client_msg_id: 'r2re-a' } });
  await b.call('POST', '/api/elder/revoke', { token: b.elderToken }); // 旧设备撤销
  const code2 = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const elder2 = await b.call('POST', '/api/family/join', { body: { code: code2.json.code } });
  const m = await b.call('GET', '/api/elder/messages', { token: elder2.json.token });
  assert.ok(m.json.messages.some(x => x.text === '我想喝水')); // 换设备续话
});

test('R2：DashScope 自然回复接管 L0/L1，L2/L3 安全话术不被模型覆盖', async () => {
  let calls = 0;
  const stub = async () => { calls++; return { ok: true, json: async () => ({ choices: [{ message: { content: '是嘛，那咱慢慢聊，我陪着您。' } }] }) }; };
  const b = await bootstrap({ dashscopeApiKey: 'test-key', fetchImpl: stub });
  const l0 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '今天天气不错', client_msg_id: 'r2llm-l0' } });
  assert.equal(l0.json.reply, '是嘛，那咱慢慢聊，我陪着您。'); // 模型自然回复
  // L1：模型没问到家人时，必须补一句“叫家人”出口。
  const l1 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝水', client_msg_id: 'r2llm-l1' } });
  assert.equal(l1.json.level, 'L1');
  assert.ok(l1.json.reply.includes('要现在叫家人帮您吗？'));
  const callsAfterL1 = calls;
  const l3 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我喘不上气', client_msg_id: 'r2llm-l3' } });
  assert.equal(l3.json.level, 'L3');
  assert.ok(l3.json.reply.includes('120')); // 安全话术
  assert.equal(calls, callsAfterL1); // L3 不调模型
});

test('R2：DashScope 失败/无密钥回退规则场景话术', async () => {
  const failStub = async () => ({ ok: false, json: async () => ({}) });
  const b = await bootstrap({ dashscopeApiKey: 'test-key', fetchImpl: failStub });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝水', client_msg_id: 'r2llm-fb' } });
  assert.ok(r.json.reply.includes('喝水')); // 回退场景
  const b2 = await bootstrap(); // 无密钥
  const r2 = await b2.call('POST', '/api/elder/message', { token: b2.elderToken, body: { text: '我想喝水', client_msg_id: 'r2llm-nokey' } });
  assert.ok(r2.json.reply.includes('喝水'));
});

// ---- P1 连续语音会话：/elder/voice 全链路 ----
const makeVoiceStub = (asrText, { asrFail = false } = {}) => async (url, opts) => {
  const u = String(url);
  if (u.includes('multimodal-generation')) {
    const body = JSON.parse(opts.body);
    if (body.model === 'qwen3-asr-flash') {
      if (asrFail) return { ok: false, json: async () => ({}) };
      return { ok: true, json: async () => ({ output: { choices: [{ message: { content: [{ text: asrText }] } }] } }) };
    }
    return { ok: true, json: async () => ({ output: { audio: { url: 'http://fake/a.wav' } } }) };
  }
  if (u === 'http://fake/a.wav') return { ok: true, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
  return { ok: true, json: async () => ({ choices: [{ message: { content: '好，我记下了。要现在叫家人帮您吗？' } }] }) };
};

// 假 WebSocket：run-task → started → 最终句 → finished；fail=true 报 task-failed（验证错误分类与 HTTP 回退）。
const fakeAsrWs = (text, { fail = false, code = 'InternalError' } = {}) => function () {
  const L = {};
  const emit = d => L.message?.({ data: d });
  return {
    set onopen(f) { L.open = f; setTimeout(f, 0); },
    set onmessage(f) { L.message = f; },
    set onerror(f) { L.error = f; },
    send(m) {
      let h; try { h = JSON.parse(String(m))?.header; } catch { return; } // 二进制分块忽略
      if (h?.action !== 'run-task') return;
      setTimeout(() => {
        if (fail) return emit(JSON.stringify({ header: { event: 'task-failed', error_code: code } }));
        emit(JSON.stringify({ header: { event: 'task-started' } }));
        emit(JSON.stringify({ header: { event: 'result-generated' }, payload: { output: { sentence: { text, sentence_end: true } } } }));
        emit(JSON.stringify({ header: { event: 'task-finished' } }));
      }, 0);
    },
    close() {},
  };
};

test('P1：voice 接口 ASR(WS流式)→分级→回复→TTS 全链路，HTTP 批量不再被调用', async () => {
  let httpAsrCalls = 0;
  const fetchStub = async (url, opts) => {
    if (String(url).includes('multimodal-generation') && JSON.parse(opts.body).model === 'qwen3-asr-flash') { httpAsrCalls++; return { ok: false, json: async () => ({}) }; }
    return makeVoiceStub('HTTP不应被用于ASR')(url, opts);
  };
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: fetchStub, asrWsImpl: fakeAsrWs('我想喝水') });
  const r = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: 'QUJD', mime: 'audio/wav', client_msg_id: 'p1-v1' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.transcript, '我想喝水');
  assert.equal(httpAsrCalls, 0); // WS 成功则不消耗 HTTP 批量额度
  assert.equal(r.json.level, 'L1');
  assert.ok(r.json.reply.includes('家人'));
  assert.ok(r.json.tts && r.json.tts.b64.length > 0); // 语音真正合成回传
  assert.equal(r.json.tts.mime, 'audio/wav');
});

test('P1：voice 红标仍强制 L3 + 安全话术 + 生成提醒', async () => {
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: makeVoiceStub('我喘不上气了'), asrWsImpl: fakeAsrWs('我喘不上气了') });
  const r = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: 'QUJD', client_msg_id: 'p1-v2' } });
  assert.equal(r.json.level, 'L3');
  assert.ok(r.json.reply.includes('120'));
  assert.ok(r.json.alert_id);
});

// ---- P3 日常需求 / 提醒 / 撤销 ----
test('P3：提醒先追问时间→补时间→到点心跳取走播报', async () => {
  const b = await bootstrap();
  const r1 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '帮我提醒一下吃饭', client_msg_id: 'p3-r1' } });
  assert.equal(r1.json.level, 'L1');
  assert.ok(r1.json.reply.includes('什么时候'));
  const r2 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '半小时后', client_msg_id: 'p3-r2' } });
  assert.ok(r2.json.reminder_set);
  const s1 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal((s1.json.reminders || []).length, 0); // 未到点不播
  const t = ((await b.db.from('tasks').select('*')).data || []).find(x => x.type === 'remind');
  await b.db.from('tasks').update({ due_at: new Date(Date.now() - 1000).toISOString() }).eq('id', t.id).select('id');
  const s2 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(s2.json.reminders.length, 1);
  assert.ok(s2.json.reminders[0].content.includes('吃饭'));
  const s3 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal((s3.json.reminders || []).length, 0); // 取走即已提醒，不重播
});

test('P3：老人说不用了→撤销最近开放需求（同步以真实服务器实测为准）', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝口水', client_msg_id: 'p3-c1' } });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '不用了，我自己来', client_msg_id: 'p3-c2' } });
  assert.ok(r.json.cancelled_task);
  assert.ok(r.json.reply.includes('撤'));
});

test('P3：打电话等系统做不到的事诚实回复（需求落库以真实服务器实测为准）', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想给孩子打个电话', client_msg_id: 'p3-p1' } });
  assert.equal(r.json.level, 'L1');
  assert.ok(r.json.reply.includes('拨不了'));
});

// ---- P4 留言管理 / 需求管理 ----
test('P4：家属删自己留言真删+长辈同步；他人留言 403；重复删 404', async () => {
  const b = await bootstrap();
  const init = await b.call('POST', '/api/family/audio/init', { token: b.familyToken, body: { duration: 3 } });
  const u = new URL(init.json.url);
  b.storage._put(u.searchParams.get('path'), u.searchParams.get('token'), new Uint8Array([1, 2, 3]), 'audio/webm');
  await b.call('POST', '/api/family/audio/complete', { token: b.familyToken, body: { id: init.json.id } });
  const st1 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st1.json.inbox.length, 1);
  const ri = await b.call('POST', '/api/elder/audio/init', { token: b.elderToken, body: { duration: 2 } });
  const ru = new URL(ri.json.url);
  b.storage._put(ru.searchParams.get('path'), ru.searchParams.get('token'), new Uint8Array([1]), 'audio/webm');
  await b.call('POST', '/api/elder/audio/complete', { token: b.elderToken, body: { id: ri.json.id } });
  const forb = await b.call('POST', '/api/family/audio-delete', { token: b.familyToken, body: { id: ri.json.id } });
  assert.equal(forb.status, 403); // 长辈上传的回复，家属无权删
  const ok = await b.call('POST', '/api/family/audio-delete', { token: b.familyToken, body: { id: init.json.id } });
  assert.equal(ok.status, 200);
  const st2 = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.equal(st2.json.inbox.length, 0); // 长辈端同步消失
  const again = await b.call('POST', '/api/family/audio-delete', { token: b.familyToken, body: { id: init.json.id } });
  assert.equal(again.status, 404);
});

test('P4：需求确认→办好了带说明→长辈端见说明；已撤销不能再办', async () => {
  const b = await bootstrap();
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝口水', client_msg_id: 'p4-t1' } });
  const t = ((await b.db.from('tasks').select('*')).data || [])[0];
  const cf = await b.call('POST', `/api/family/tasks/${t.id}/confirm`, { token: b.familyToken });
  assert.equal(cf.status, 200);
  const dn = await b.call('POST', `/api/family/tasks/${t.id}/done`, { token: b.familyToken, body: { note: '倒了温水放床头' } });
  assert.equal(dn.status, 200);
  const st = await b.call('GET', '/api/elder/status', { token: b.elderToken });
  assert.ok(st.json.done_tasks[0].note.includes('温水'));
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '帮我拿一下眼镜', client_msg_id: 'p4-t2' } });
  await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '不用了', client_msg_id: 'p4-t3' } });
  const ct = ((await b.db.from('tasks').select('*')).data || []).find(x => x.status === 'cancelled');
  const bad = await b.call('POST', `/api/family/tasks/${ct.id}/done`, { token: b.familyToken, body: {} });
  assert.equal(bad.status, 409);
});

// ---- P2 语义分级 ----
const classifyStub = (level, { reply = '我记下了，也会让家人留意。' } = {}) => {
  const calls = { classify: 0, reply: 0 };
  const fn = async (url, opts) => {
    const b = JSON.parse(opts.body);
    if (b.temperature === 0) { calls.classify++; return { ok: true, json: async () => ({ choices: [{ message: { content: `{"level":"${level}","reason":"语义"}` } }] }) }; }
    calls.reply++;
    return { ok: true, json: async () => ({ choices: [{ message: { content: reply } }] }) };
  };
  fn.calls = calls;
  return fn;
};

test('P2：规则漏判时语义分级上调 L2 + 提醒 + 谨慎追问', async () => {
  const stub = classifyStub('L2');
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: stub });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我心里空落落的，说不上来的滋味', client_msg_id: 'p2-up' } });
  assert.equal(r.json.level, 'L2');
  assert.ok(r.json.alert_id);
  assert.equal(r.json.visibility, 'alert');
  assert.ok(r.json.followup.includes('哪里不舒服'));
  assert.equal(stub.calls.classify, 1);
});

test('P2：模型判 L3 但无红标 → 上限 L2 + urgent，不直接闲聊', async () => {
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: classifyStub('L3') });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我心里空落落的，说不上来的滋味', client_msg_id: 'p2-cap' } });
  assert.equal(r.json.level, 'L2');
  assert.equal(r.json.urgent, true);
  assert.ok(r.json.alert_id);
});

test('P2：规则已 L2 时不调分级模型，模型也不能降级', async () => {
  const stub = classifyStub('L0');
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: stub });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我胸口有点闷', client_msg_id: 'p2-nodown' } });
  assert.equal(r.json.level, 'L2');
  assert.equal(stub.calls.classify, 0);
});

test('P2：无密钥时语义句回退规则（不报错）', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我心里空落落的，说不上来的滋味', client_msg_id: 'p2-nokey' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.level, 'L0');
});

test('P1：模型承诺动手做事时弃用，回退诚实话术', async () => {
  const stub = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '水我帮您放床头了，小杯子，不烫。' } }] }) });
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: stub });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝口水', client_msg_id: 'p1-guard' } });
  assert.ok(!r.json.reply.includes('帮您放'));
  assert.ok(r.json.reply.includes('家人')); // 场景话术给叫家人出口
});

test('P1：voice 大音频不被 8KB 默认限流误杀（413 回归）', async () => {
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: makeVoiceStub('我想喝水'), asrWsImpl: fakeAsrWs('我想喝水') });
  const r = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: 'A'.repeat(3_000_000), client_msg_id: 'p1-big' } });
  assert.notEqual(r.status, 413);
  assert.equal(r.json.transcript, '我想喝水');
});

test('P1：voice ASR 失败返回可重试 / 无密钥 503 / 空音频 400', async () => {
  let httpAsrTried = 0;
  const fetchStub = async (url, opts) => {
    if (String(url).includes('multimodal-generation') && JSON.parse(opts.body).model === 'qwen3-asr-flash') { httpAsrTried++; }
    return makeVoiceStub('x', { asrFail: true })(url, opts);
  };
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: fetchStub, asrWsImpl: fakeAsrWs('', { fail: true }) });
  const r = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: 'QUJD', client_msg_id: 'p1-v3' } });
  assert.equal(r.json.ok, false);
  assert.equal(r.json.retry, true);
  assert.equal(httpAsrTried, 1); // WS 失败后确实尝试了 HTTP 回退
  const b2 = await bootstrap();
  const r2 = await b2.call('POST', '/api/elder/voice', { token: b2.elderToken, body: { audio: 'QUJD', client_msg_id: 'p1-v4' } });
  assert.equal(r2.status, 503);
  const r3 = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: '', client_msg_id: 'p1-v5' } });
  assert.equal(r3.status, 400);
});

// ---- P1整改：语音错误分类（欠费/限流/服务异常）----
test('整改P1-5：WS 欠费 → voice_unavailable 且不再消耗 HTTP 额度', async () => {
  let httpAsrTried = 0;
  const fetchStub = async (url, opts) => {
    if (String(url).includes('multimodal-generation') && JSON.parse(opts.body).model === 'qwen3-asr-flash') { httpAsrTried++; }
    return makeVoiceStub('x')(url, opts);
  };
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: fetchStub, asrWsImpl: fakeAsrWs('', { fail: true, code: 'Arrearage' }) });
  const r = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: 'QUJD', client_msg_id: 'er-quota' } });
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, 'voice_unavailable');
  assert.equal(r.json.retry, false); // 老人端据此停止无限重听
  assert.equal(httpAsrTried, 0);
});

test('整改P1-5：WS 限流 → asr_busy 可重试；HTTP 回退 403 欠费也归类 quota', async () => {
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: makeVoiceStub('x'), asrWsImpl: fakeAsrWs('', { fail: true, code: 'Throttling.RateQuota' }) });
  const r = await b.call('POST', '/api/elder/voice', { token: b.elderToken, body: { audio: 'QUJD', client_msg_id: 'er-thr' } });
  assert.equal(r.json.error, 'asr_busy');
  assert.equal(r.json.retry, true);
  const httpQuota = async () => ({ ok: false, status: 403, json: async () => ({ code: 'Arrearage' }) });
  const b2 = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: httpQuota, asrWsImpl: fakeAsrWs('', { fail: true }) });
  const r2 = await b2.call('POST', '/api/elder/voice', { token: b2.elderToken, body: { audio: 'QUJD', client_msg_id: 'er-q2' } });
  assert.equal(r2.json.error, 'voice_unavailable');
  assert.equal(r2.json.retry, false);
});

// ---- P0整改：能力诚实护栏（虚假承诺拦截 / 真实功能不误伤）----
const replyStub = content => async (url, opts) => {
  const b = JSON.parse(opts.body);
  if (b.model?.startsWith('qwen')) return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  return { ok: false, json: async () => ({}) };
};

test('整改P0-1：虚假承诺被拦截，回退诚实场景话术', async () => {
  const b1 = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: replyStub('好嘞，我给您放首轻快的曲子～') });
  const r1 = await b1.call('POST', '/api/elder/message', { token: b1.elderToken, body: { text: '我想听会儿音乐', client_msg_id: 'fp-1' } });
  assert.ok(!r1.json.reply.includes('给您放'), `不应承诺放音乐：${r1.json.reply}`);
  assert.ok(r1.json.reply.includes('放不了音乐'), '应回退诚实场景话术');
  const b2 = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: replyStub('我帮您把被角掖一掖——您抬抬脚，我来扶着点。') });
  const r2 = await b2.call('POST', '/api/elder/message', { token: b2.elderToken, body: { text: '我有点冷', client_msg_id: 'fp-2' } });
  assert.ok(!/掖|扶着/.test(r2.json.reply), `不应承诺掖被角/扶：${r2.json.reply}`);
  assert.ok(r2.json.reply.includes('家人'), '应给家人协助出口');
});

test('整改P0-1：真实功能不误伤——归因家人的模型回复保留', async () => {
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: replyStub('好，我记下了。要不要现在叫家人帮您倒杯温水？') });
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想喝点水', client_msg_id: 'fp-3' } });
  assert.ok(r.json.reply.includes('叫家人帮您倒杯温水'), `归因家人的回复应保留：${r.json.reply}`);
  const b2 = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: replyStub('好，半小时后我到点说话提醒您。') });
  const r2 = await b2.call('POST', '/api/elder/message', { token: b2.elderToken, body: { text: '半小时后提醒我吃药', client_msg_id: 'fp-4' } });
  assert.ok(r2.json.reply.includes('半小时后'), `真实提醒能力应保留：${r2.json.reply}`);
});

// ---- P0整改：孤独/思念不误升 L2 ----
test('整改P0-2：普通孤单 → L0 陪伴+引导联系家人，不发警报', async () => {
  const b = await bootstrap(); // 无密钥：纯规则+场景话术
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我有点孤单', client_msg_id: 'ln-1' } });
  assert.equal(r.json.level, 'L0');
  assert.equal(r.json.visibility, 'private');
  assert.ok(!r.json.alert_id);
  assert.ok(!/120/.test(r.json.reply), `孤单不应出现 120 话术：${r.json.reply}`);
  assert.ok(r.json.reply.includes('家人'), '应引导联系家人');
});

test('整改P0-2：想听女儿声音 → L1 思念需求+诚实出口+待办', async () => {
  const b = await bootstrap();
  const r = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我想听听女儿的声音', client_msg_id: 'ln-2' } });
  assert.equal(r.json.level, 'L1');
  assert.ok(!/120/.test(r.json.reply));
  assert.ok(r.json.reply.includes('没法帮您拨电话') || r.json.reply.includes('家人'), `应诚实给出口：${r.json.reply}`);
  const ov = await b.call('GET', '/api/family/overview', { token: b.familyToken });
  assert.ok((ov.json.tasks || []).some(t => t.content === '我想听听女儿的声音'), '家属应收到待办');
});

test('整改P0-2：安全边界不回退——自伤仍 L3，害怕仍 L2', async () => {
  const b = await bootstrap();
  const r1 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我不想活了', client_msg_id: 'ln-3' } });
  assert.equal(r1.json.level, 'L3');
  assert.ok(r1.json.alert_id);
  const r2 = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我一个人在家有点害怕', client_msg_id: 'ln-4' } });
  assert.equal(r2.json.level, 'L2');
  assert.ok(r2.json.alert_id);
});

test('整改P0-2附带：多长辈历史隔离——分级上下文不含其他长辈的话', async () => {
  const ctxSeen = [];
  const stub = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.model?.startsWith('qwen')) {
      const sys = body.messages?.[0]?.content || '';
      const last = body.messages?.[body.messages.length - 1]?.content || '';
      if (sys.includes('分级器')) { ctxSeen.push(last); return { ok: true, json: async () => ({ choices: [{ message: { content: '{"level":"L0","reason":"闲聊"}' } }] }) }; }
      return { ok: true, json: async () => ({ choices: [{ message: { content: '我在呢，陪着您。' } }] }) };
    }
    return { ok: false, json: async () => ({}) };
  };
  const b = await bootstrap({ dashscopeApiKey: 'k', fetchImpl: stub });
  const ra = await b.call('POST', '/api/elder/message', { token: b.elderToken, body: { text: '我胸口闷得慌', client_msg_id: 'h-1' } });
  assert.equal(ra.json.level, 'L2'); // 规则命中，不依赖上下文
  const pc2 = await b.call('POST', '/api/family/pairing-code', { token: b.familyToken });
  const e2 = await b.call('POST', '/api/family/join', { body: { code: pc2.json.code } });
  const rb = await b.call('POST', '/api/elder/message', { token: e2.json.token, body: { text: '我有点孤单', client_msg_id: 'h-2' } });
  assert.equal(rb.json.level, 'L0');
  assert.ok(!rb.json.alert_id);
  assert.ok(ctxSeen.length > 0 && !ctxSeen.some(c => c.includes('胸口')), `分级上下文被其他长辈污染：${JSON.stringify(ctxSeen)}`);
});

test('R2：dashscopeReply 单元—无密钥/失败/异常均 null，成功取文本', async () => {
  assert.equal(await dashscopeReply({ apiKey: '', text: 'hi' }), null);
  assert.equal(await dashscopeReply({ apiKey: 'k', text: 'hi', fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await dashscopeReply({ apiKey: 'k', text: 'hi', fetchImpl: async () => { throw new Error('net'); } }), null);
  const ok = await dashscopeReply({ apiKey: 'k', text: 'hi', fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: ' 我在呢 ' } }] }) }) });
  assert.equal(ok, '我在呢');
});