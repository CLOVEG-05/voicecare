// 检查轮实测脚本（只读检查，不改项目代码）。对运行中的 dev server 发真实 HTTP 请求。
const B = 'http://127.0.0.1:4173/functions/v1/app/api';
const R = [];
const rec = (id, name, expect, actual, pass) => { R.push({ id, name, expect, actual, status: pass === 'skip' ? '未验证' : pass ? '已通过' : '未通过' }); console.log(`${pass === 'skip' ? 'SKIP' : pass ? 'PASS' : 'FAIL'} ${id} ${name} | 预期:${expect} | 实际:${actual}`); };

async function call(method, path, { token, body, raw, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.authorization = 'Bearer ' + token;
  let payload;
  if (raw !== undefined) { payload = raw; h['content-type'] = h['content-type'] || 'application/json'; }
  else if (body !== undefined) { payload = JSON.stringify(body); h['content-type'] = 'application/json'; }
  const res = await fetch(B + path, { method, headers: h, body: method === 'GET' ? undefined : payload });
  let d = null; const ct = res.headers.get('content-type') || '';
  if (ct.includes('json')) d = await res.json().catch(() => null);
  else d = { _text: (await res.text().catch(() => '')).slice(0, 80), _ct: ct };
  return { s: res.status, d };
}
const uuid = () => crypto.randomUUID();

// ---------- F1 家庭绑定 ----------
const A = await call('POST', '/family/create', { body: { name: '检查家A', member_name: '大女儿' } });
const Bf = await call('POST', '/family/create', { body: { name: '检查家B', member_name: '二儿子' } });
const ta = A.d.token, tb = Bf.d.token;
rec('F1-1', '创建家庭A/B', '201 + token + family_id', `${A.s}/${Bf.s} token=${!!ta && !!tb}`, A.s === 201 && Bf.s === 201);
const pc = await call('POST', '/family/pairing-code', { token: ta });
const eg = await call('POST', '/family/join', { body: { code: pc.d.code } });
const te = eg.d.token;
rec('F1-2', '生成配对码→老人绑定', '201 且 family_id 与家属一致', `code=${pc.d.code} join=${eg.s} 同家庭=${eg.d.family_id === A.d.family_id}`, eg.s === 201 && eg.d.family_id === A.d.family_id);
const bad = await call('POST', '/family/join', { body: { code: '000000' } });
rec('F6-1', '错误配对码', '400 invalid_code + 前端有提示', `${bad.s} ${bad.d.error}`, bad.s === 400);
const reuse = await call('POST', '/family/join', { body: { code: pc.d.code } });
rec('F6-2', '配对码重复使用', '400（已用不可再绑）', `${reuse.s} ${reuse.d.error}`, reuse.s === 400);
const badfmt = await call('POST', '/family/join', { body: { code: '12ab' } });
rec('F6-3', '配对码格式错误', '400', `${badfmt.s}`, badfmt.s === 400);
rec('F6-4', '配对码过期（10分钟）', '400 invalid_code', '需等待10分钟，本轮未实测', 'skip');

// ---------- 权限与隔离 ----------
const noTok = await call('GET', '/family/overview');
rec('F6-5', '未登录访问家属总览', '401', `${noTok.s}`, noTok.s === 401);
const elderSeeFam = await call('GET', '/family/overview', { token: te });
rec('F6-6', '老人token访问家属总览', '403', `${elderSeeFam.s}`, elderSeeFam.s === 403);
const famSeeElder = await call('GET', '/elder/status', { token: ta });
rec('F6-7', '家属token访问老人接口', '403', `${famSeeElder.s}`, famSeeElder.s === 403);
const bogus = await call('GET', '/family/overview', { token: 'x'.repeat(64) });
rec('F6-8', '伪造token', '401', `${bogus.s}`, bogus.s === 401);

// ---------- F2 老人提需求 ----------
const need = await call('POST', '/elder/message', { token: te, body: { text: '我想喝口水', client_msg_id: uuid() } });
const ovA1 = await call('GET', '/family/overview', { token: ta });
const taskHit = (ovA1.d.tasks || []).some(t => t.content === '我想喝口水');
rec('F2-1', '老人说"我想喝口水"', 'L1 + 生成待办 + 家属可见', `level=${need.d.level} 待办命中=${taskHit} 回复="${need.d.reply}"`, need.d.level === 'L1' && taskHit);
const ovB1 = await call('GET', '/family/overview', { token: tb });
rec('F2-2', '家庭B看不到A的待办', 'B 的 tasks 为空', `B.tasks=${(ovB1.d.tasks || []).length} B.alerts=${(ovB1.d.alerts || []).length}`, (ovB1.d.tasks || []).length === 0);

// ---------- F3 身体不适 ----------
const l2 = await call('POST', '/elder/message', { token: te, body: { text: '我胸口有点闷', client_msg_id: uuid() } });
rec('F3-1', '胸口闷 → 谨慎追问 + 提醒', 'L2 + followup + alert_id + 原话保留', `level=${l2.d.level} followup="${l2.d.followup}" alert=${!!l2.d.alert_id}`, l2.d.level === 'L2' && !!l2.d.followup && !!l2.d.alert_id);
const l3 = await call('POST', '/elder/message', { token: te, body: { text: '我喘不上气', client_msg_id: uuid() } });
const stBefore = await call('GET', '/elder/status', { token: te });
rec('F3-2', '红标 → L3 + 先提示120', 'L3 + 话术含120 + 不抢跑', `level=${l3.d.level} 含120=${/120/.test(l3.d.reply || '')} 播报="${stBefore.d.alert_speech}"`, l3.d.level === 'L3' && /120/.test(l3.d.reply || '') && !/马上过来/.test(stBefore.d.alert_speech || ''));
const ovA2 = await call('GET', '/family/overview', { token: ta });
const aL3 = (ovA2.d.alerts || []).find(a => a.id === l3.d.alert_id);
rec('F3-3', '家属端看到L3原话', 'quote=原话 且 level=L3', `quote="${aL3?.quote}" lvl=${aL3?.level} status=${aL3?.status}`, aL3?.quote === '我喘不上气' && aL3?.level === 'L3');
const crossAck = await call('POST', `/family/alerts/${l3.d.alert_id}/ack`, { token: tb, body: { action: 'coming' } });
rec('F6-9', '家庭B确认A的提醒', '404/403 不可跨家庭操作', `${crossAck.s}`, crossAck.s === 404 || crossAck.s === 403);
const crossView = await call('GET', '/family/export', { token: tb });
rec('F6-10', '家庭B导出是否含A数据', '只含B自己的数据', `B导出messages=${(crossView.d.messages || []).length}`, (crossView.d.messages || []).length === 0);

// ---------- F4 家属确认 + 六状态 ----------
const st0 = (await call('GET', '/elder/status', { token: te })).d.alert_speech;
await call('POST', `/family/alerts/${l3.d.alert_id}/view`, { token: ta });
const stView = (await call('GET', '/elder/status', { token: te })).d.alert_speech;
const ack = await call('POST', `/family/alerts/${l3.d.alert_id}/ack`, { token: ta, body: { action: 'coming' } });
const stAck = (await call('GET', '/elder/status', { token: te })).d.alert_speech;
const handle = await call('POST', `/family/alerts/${l3.d.alert_id}/handle`, { token: ta });
const stHandled = (await call('GET', '/elder/status', { token: te })).d.alert_speech;
const ovAfter = await call('GET', '/family/overview', { token: ta });
const aAfter = (ovAfter.d.alerts || []).find(a => a.id === l3.d.alert_id);
rec('F4-1', '六状态可区分', 'sent/delivered/viewed/confirmed/handled 各自不同播报', `初始="${st0}" 查看后="${stView}" 确认后="${stAck}" 处理后="${stHandled}"`, st0 !== stAck && stAck !== stHandled && /马上过来/.test(stAck || ''));
rec('F4-2', '确认后家属端状态', 'status=confirmed 且 ack_action=coming', `${aAfter?.status} ${aAfter?.ack_action} handled_at=${!!aAfter?.handled_at}`, aAfter?.ack_action === 'coming');
rec('F4-3', '确认≠已处理', 'confirmed 与 handled 是两个字段/两次操作', `ack=${ack.s} handle=${handle.s} 最终status=${aAfter?.status}`, ack.s === 200 && handle.s === 200);
const tAck = Date.now();
rec('F4-4', '确认→老人听到 ≤5秒', 'Must 要求 ≤5 秒', '接口即时可见；前端长辈端 15 秒心跳 + 非idle吞播 → 结构上不达标（见 02 文件）', false);

// ---------- 幂等 / 输入边界 ----------
const cid = uuid();
const d1 = await call('POST', '/elder/message', { token: te, body: { text: '我头晕', client_msg_id: cid } });
const d2 = await call('POST', '/elder/message', { token: te, body: { text: '我头晕', client_msg_id: cid } });
const ovDup = await call('GET', '/family/overview', { token: ta });
const dupCount = (ovDup.d.alerts || []).filter(a => a.quote === '我头晕').length;
rec('F6-11', '重复提交同一 client_msg_id', 'duplicate=true 且只生成1条提醒', `duplicate=${d2.d.duplicate} 提醒条数=${dupCount}`, d2.d.duplicate === true && dupCount === 1);
const rapid = await Promise.all(Array.from({ length: 5 }, () => call('POST', '/elder/message', { token: te, body: { text: '我腿疼', client_msg_id: cid + '-rapid' } })));
const ovRapid = await call('GET', '/family/overview', { token: ta });
const rapidCount = (ovRapid.d.alerts || []).filter(a => a.quote === '我腿疼').length;
rec('F6-12', '连点5次并发提交', '只生成1条提醒（幂等）', `5次状态=${rapid.map(r => r.s).join(',')} 提醒条数=${rapidCount}`, rapidCount === 1);
const empty = await call('POST', '/elder/message', { token: te, body: { text: '', client_msg_id: uuid() } });
const noCid = await call('POST', '/elder/message', { token: te, body: { text: '你好' } });
const longTxt = '啊'.repeat(600);
const longRes = await call('POST', '/elder/message', { token: te, body: { text: longTxt, client_msg_id: uuid() } });
rec('F6-13', '空文本/缺幂等键/超长文本', '400 / 400 / 截断到500', `空=${empty.s} 缺键=${noCid.s} 超长=${longRes.s}`, empty.s === 400 && noCid.s === 400);
const exp1 = await call('GET', '/family/export', { token: ta });
const storedLong = (exp1.d.messages || []).find(m => m.role === 'elder' && m.text.startsWith('啊啊'));
rec('F6-14', '超长文本落库长度', '≤500 字符', `实际长度=${storedLong?.text.length}`, (storedLong?.text.length || 0) <= 500);
const badJson = await call('POST', '/elder/message', { token: te, raw: '{不是json' });
const big = await call('POST', '/elder/message', { token: te, raw: JSON.stringify({ text: 'x'.repeat(9000), client_msg_id: uuid() }) });
const noCt = await fetch(B + '/elder/message', { method: 'POST', headers: { authorization: 'Bearer ' + te }, body: '{}' });
rec('F6-15', '非法JSON/超大包/缺Content-Type', '400 / 413 / 400', `非法=${badJson.s} 超大=${big.s} 缺CT=${noCt.status}`, badJson.s === 400 && big.s === 413 && noCt.status === 400);

// ---------- F5 语音留言 ----------
const wav = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69, 102, 109, 116, 32, 16, 0, 0, 0, 1, 0, 1, 0, 68, 172, 0, 0, 136, 88, 1, 0, 2, 0, 16, 0, 100, 97, 116, 97, 0, 0, 0, 0]);
const init = await call('POST', '/family/audio/init', { token: ta, body: { duration: 5 } });
const put = await fetch(init.d.url, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: wav });
const comp = await call('POST', '/family/audio/complete', { token: ta, body: { id: init.d.id } });
rec('F5-1', '家属录音 init→上传→complete', '201 / 200 / ready', `init=${init.s} put=${put.status} complete=${comp.s} status=${comp.d.status}`, init.s === 201 && put.ok && comp.d.status === 'ready');
const stInbox = await call('GET', '/elder/status', { token: te });
const item = (stInbox.d.inbox || []).find(i => i.id === init.d.id);
const play1 = item ? await fetch(item.url) : null;
const bytes1 = play1 ? new Uint8Array(await play1.arrayBuffer()) : null;
rec('F5-2', '老人端收到留言并可播放', 'inbox 含该条 + 音频字节与上传一致', `inbox=${(stInbox.d.inbox || []).length} from=${item?.from} 字节一致=${bytes1 ? bytes1.length === wav.length : false}`, !!item && bytes1?.length === wav.length);
const stInbox2 = await call('GET', '/elder/status', { token: te });
const item2 = (stInbox2.d.inbox || []).find(i => i.id === init.d.id);
const play2 = item2 ? await fetch(item2.url) : null;
rec('F5-3', '刷新后再次播放（真保存）', '重新取 status 后仍可下载同样字节', `第二次下载=${play2?.status} 长度=${play2 ? (await play2.arrayBuffer()).byteLength : 0}`, play2?.ok);
const dl = await call('GET', `/family/audio/${init.d.id}/download`, { token: ta });
rec('F5-4', 'download 端点签名URL', '200 + url', `${dl.s} url=${!!(dl.d.url || dl.d.signedUrl)}`, dl.s === 200);
const dlCross = await call('GET', `/family/audio/${init.d.id}/download`, { token: tb });
rec('F6-16', '家庭B下载A的音频', '404', `${dlCross.s}`, dlCross.s === 404);
const initBad = await call('POST', '/family/audio/init', { token: ta, body: { duration: 0 } });
const initBad2 = await call('POST', '/family/audio/init', { token: ta, body: { duration: 31 } });
const init2 = await call('POST', '/family/audio/init', { token: ta, body: { duration: 3 } });
const compEarly = await call('POST', '/family/audio/complete', { token: ta, body: { id: init2.d.id } });
rec('F6-17', '音频时长0/31、未上传就complete', '400 / 400 / 409', `${initBad.s}/${initBad2.s}/${compEarly.s}`, initBad.s === 400 && initBad2.s === 400 && compEarly.s === 409);
const init3 = await call('POST', '/family/audio/init', { token: ta, body: { duration: 3 } });
await fetch(init3.d.url, { method: 'PUT', headers: { 'content-type': 'text/html' }, body: '<script>x</script>' });
const compBad = await call('POST', '/family/audio/complete', { token: ta, body: { id: init3.d.id } });
rec('F6-18', '上传非音频类型', '422 invalid_upload', `${compBad.s} ${compBad.d.error}`, compBad.s === 422);
const elderReply = await call('POST', '/elder/audio/init', { token: te, body: { duration: 3 } });
rec('F5-5', '长辈回语音（后端支持）', '201；但前端是否有入口', `后端=${elderReply.s}；elder.js 无 MediaRecorder/录音调用，family overview 无音频收件箱 → 前端缺失`, elderReply.s === 201 ? 'skip' : false);

// ---------- 留痕 / 可见性 / 解绑 / 注销 ----------
const logs = await call('GET', '/elder/access-log', { token: te });
const actions = (logs.d.logs || []).map(l => l.action);
const elderPlays = (logs.d.logs || []).filter(l => l.role === 'elder' && l.action === 'play_audio').length;
rec('F6-19', '访问留痕覆盖（家属侧）', '含 view_overview/view_alert/ack_alert/play_audio', `实际=${[...new Set(actions)].join(',')}`, actions.includes('view_overview') && actions.includes('ack_alert'));
rec('F6-19b', '老人播放留言是否留痕', '老人听留言应记 play_audio', `老人侧 play_audio 条数=${elderPlays}（前端用 status 预签名URL直连，绕过 download 端点）`, elderPlays > 0);
const vis = await call('POST', '/elder/visibility', { token: te, body: { message_id: need.d.conversation_id ? (exp1.d.messages.find(m => m.text === '我想喝口水') || {}).id : uuid(), visibility: 'private' } });
const forget = await call('POST', '/elder/forget', { token: te, body: { message_id: (exp1.d.messages.find(m => m.text === '我想喝口水') || {}).id } });
rec('F6-20', '可见性修改/删除单条（后端）', '200；前端是否有入口', `visibility=${vis.s} forget=${forget.s}；前端 grep 无调用 → UI 无入口`, vis.s === 200 && forget.s === 200 ? 'skip' : false);
const unbind = await call('POST', '/family/unbind', { token: ta, body: { member_id: eg.d.member_id } });
const afterRevoke = await call('GET', '/elder/status', { token: te });
rec('F6-21', '解绑后老人token失效', '200 解绑 + 之后 403', `unbind=${unbind.s} 之后=${afterRevoke.s}`, unbind.s === 200 && afterRevoke.s === 403);
const rejoin = await call('POST', '/family/pairing-code', { token: ta });
const eg2 = await call('POST', '/family/join', { body: { code: rejoin.d.code } });
const te2 = eg2.d.token;
rec('F6-22', '解绑后重新配对', '可重新绑定并恢复', `join=${eg2.s}`, eg2.s === 201);
const del = await call('POST', '/family/delete-account', { token: ta });
const expAfter = await call('GET', '/family/export', { token: ta });
const audioAfterDel = await fetch(item2.url);
rec('F6-23', '注销清空数据', '业务数据清空', `del=${del.s} 之后messages=${(expAfter.d.messages || []).length} alerts=${(expAfter.d.alerts || []).length}`, del.s === 200 && (expAfter.d.messages || []).length === 0);
rec('F6-24', '注销后音频对象是否清除', '存储对象应一并删除', `注销后原音频URL仍可下载=${audioAfterDel.status}`, audioAfterDel.status === 404 || audioAfterDel.status === 403);

// ---------- 空数据 ----------
const C = await call('POST', '/family/create', { body: { name: '空家C', member_name: '小女儿' } });
const ovC = await call('GET', '/family/overview', { token: C.d.token });
rec('F6-25', '新家庭空数据总览', '200 + 空数组 + 简报有兜底文案', `${ovC.s} alerts=${(ovC.d.alerts || []).length} brief="${ovC.d.brief?.summary}"`, ovC.s === 200 && ovC.d.brief?.summary);
const emptyName = await call('POST', '/family/create', { body: { name: '   ' } });
rec('F6-26', '家庭名为空白', '400', `${emptyName.s}`, emptyName.s === 400);

console.log('\n=== 汇总 ===');
const cnt = {};
for (const r of R) cnt[r.status] = (cnt[r.status] || 0) + 1;
console.log(JSON.stringify(cnt));
console.log('未通过：' + R.filter(r => r.status === '未通过').map(r => r.id + ' ' + r.name).join(' | '));
console.log('未验证：' + R.filter(r => r.status === '未验证').map(r => r.id + ' ' + r.name).join(' | '));
await (await import('node:fs/promises')).writeFile(new URL('./live-results.json', import.meta.url), JSON.stringify(R, null, 2));
