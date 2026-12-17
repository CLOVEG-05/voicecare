// 声寻家属端：提醒确认、待办、简报、留言、配对、导出、注销。
// 全部用户数据 textContent 渲染。轮询 overview 驱动送达/升级。
import { api, useSession, loadSession, saveSession, clearSession, el, loadPrefs, savePrefs, applyPrefs } from '/lib/api.js';

const $ = id => document.getElementById(id);
useSession('family');
let session = loadSession();
let simpleMode = false;
let poll = null;
let contactOrder = [];
const viewed = new Set();

// P27：失败不静默——统一可见提示条，4 秒后自动收起。
let toastEl = null, toastTimer = null;
function toast(msg, kind = 'err') {
  if (!toastEl) { toastEl = el('div', 'toast'); toastEl.setAttribute('role', 'alert'); document.body.appendChild(toastEl); }
  toastEl.textContent = msg; toastEl.className = 'toast ' + kind; toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 4000);
}

const STATE_LABEL = { generated: '已生成', sent: '已发出', delivered: '已送达', viewed: '已查看', confirmed: '已确认', handled: '已处理' };
const LEVEL_LABEL = { L3: '紧急', L2: '留意', L1: '需求', L0: '日常' };

// P19：字号/语速开关，真正写入 --site-type 与朗读语速，并持久化（与长辈端共用偏好）。
function wirePref(btnId, key) {
  const btn = $(btnId);
  const sync = () => { const on = !!loadPrefs()[key]; btn.setAttribute('aria-pressed', String(on)); btn.textContent = on ? '开' : '关'; };
  btn.addEventListener('click', () => { const p = loadPrefs(); p[key] = !p[key]; savePrefs(p); applyPrefs(p); sync(); });
  sync();
}
wirePref('largeTextBtn', 'largeText');
wirePref('slowSpeechBtn', 'slowSpeech');
applyPrefs(loadPrefs());

// ---- 启动 ----
if (session?.token && (session.role === 'family' || session.role === 'caregiver')) enterMain();
else $('createGate').hidden = false;

function showGate(id) {
  for (const g of ['createGate', 'joinGate', 'recoverGate']) $(g).hidden = g !== id;
  $(id).querySelector('input')?.focus();
}
$('toJoinBtn').addEventListener('click', () => showGate('joinGate'));
$('toCreateBtn').addEventListener('click', () => showGate('createGate'));
$('toRecoverBtn').addEventListener('click', () => showGate('recoverGate'));
$('recoverBackBtn').addEventListener('click', () => showGate('createGate'));
$('recoverBtn').addEventListener('click', async () => {
  const code = $('recoverCode').value.trim();
  const msg = $('recoverMsg');
  if (!code) { msg.textContent = '请输入恢复码'; msg.className = 'gate-msg err'; return; }
  try {
    const d = await api('POST', '/family/recover', { code, member_name: $('recoverName').value.trim() });
    session = { token: d.token, role: 'family', family_id: d.family_id, family_name: d.family_name };
    saveSession(session);
    enterMain();
  } catch (e) {
    msg.textContent = e.code === 'invalid_code' ? '恢复码不对，请核对创建时抄下的码。' : e.code === 'rate_limited' ? '尝试太多次了，请 10 分钟后再试。' : '网络开小差了，稍后再试。';
    msg.className = 'gate-msg err';
  }
});
$('recoverCode').addEventListener('keydown', e => { if (e.key === 'Enter') $('recoverBtn').click(); });
$('joinFamilyBtn').addEventListener('click', async () => {
  const code = $('joinCode').value.trim();
  const msg = $('joinMsg');
  if (!/^\d{6}$/.test(code)) { msg.textContent = '请输入 6 位数字邀请码'; msg.className = 'gate-msg err'; return; }
  try {
    const d = await api('POST', '/family/join', { code, member_name: $('joinName').value.trim() });
    if (d.role !== 'family') { msg.textContent = '这是长辈床头配对码，请让家人重新生成「邀请家人」码。'; msg.className = 'gate-msg err'; return; }
    session = { token: d.token, role: 'family', family_id: d.family_id, family_name: d.family_name };
    saveSession(session);
    enterMain();
  } catch (e) {
    msg.textContent = e.code === 'invalid_code' ? '邀请码不对或已过期，请家人重新生成。' : e.code === 'rate_limited' ? '尝试太多次了，请 10 分钟后再试。' : '网络开小差了，稍后再试。';
    msg.className = 'gate-msg err';
  }
});
$('joinCode').addEventListener('keydown', e => { if (e.key === 'Enter') $('joinFamilyBtn').click(); });

$('createBtn').addEventListener('click', async () => {
  const name = $('famName').value.trim();
  const msg = $('createMsg');
  if (!name) { msg.textContent = '请填一个家庭名称'; msg.className = 'gate-msg err'; return; }
  try {
    const d = await api('POST', '/family/create', { name, member_name: $('memName').value.trim() || '家人' });
    session = { token: d.token, role: 'family', family_id: d.family_id, family_name: name };
    saveSession(session);
    // P11：先展示一次性恢复码，抄下后再进入家庭。
    $('recoveryShowCode').textContent = d.recovery_code || '（无）';
    $('recoveryShowMsg').textContent = '';
    $('recoveryShowDialog').showModal();
  } catch { msg.textContent = '创建失败，稍后再试。'; msg.className = 'gate-msg err'; }
});
$('recoveryDoneBtn').addEventListener('click', () => { $('recoveryShowDialog').close(); enterMain(); $('pairBtn').click(); });
$('recoveryCopyBtn').addEventListener('click', async () => {
  const code = $('recoveryShowCode').textContent;
  try { await navigator.clipboard.writeText(code); $('recoveryShowMsg').textContent = '已复制，请妥善保存。'; $('recoveryShowMsg').className = 'gate-msg ok'; }
  catch { $('recoveryShowMsg').textContent = '复制不了，请手动抄下。'; $('recoveryShowMsg').className = 'gate-msg err'; }
});

function enterMain() {
  $('createGate').hidden = true; $('joinGate').hidden = true; $('recoverGate').hidden = true; $('main').hidden = false;
  $('famTitle').textContent = session.family_name || '家属端';
  schedulePoll(0);
  loadRecords();
}
// P06：有待处理提醒时 3s 短轮询（确认/新提醒 ≤5s 到达），平静时 15s 省电。
function schedulePoll(delay) {
  if (poll) clearTimeout(poll);
  poll = setTimeout(async () => { const active = await loadOverview(); schedulePoll(active ? 3000 : 15000); }, delay);
}

// ---- 总览 ----
// 新提醒提示（整改P1-4）：页面在前台时 提示音+震动+标题闪烁+卡片高亮。
// 无后台推送/短信通道（delivery-note 已如实说明）；浏览器自动播放限制：首次手势后才可能出声，出声前视觉提示仍生效。
let famCtx = null;
function famChime(freq = 880, dur = 0.18, delay = 0) {
  if (!famCtx) return;
  try {
    if (famCtx.state === 'suspended') famCtx.resume();
    const t = famCtx.currentTime + delay;
    const o = famCtx.createOscillator(), g = famCtx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.2, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(famCtx.destination); o.start(t); o.stop(t + dur + 0.02);
  } catch { /* 无声卡不阻断视觉提示 */ }
}
window.addEventListener('pointerdown', () => {
  try { if (!famCtx) famCtx = new (window.AudioContext || window.webkitAudioContext)(); if (famCtx.state === 'suspended') famCtx.resume(); } catch { /* ignore */ }
});
let knownAlertIds = null;
function detectNewAlerts(alerts) {
  const fresh = new Set();
  if (knownAlertIds === null) { knownAlertIds = new Set(alerts.map(a => a.id)); return fresh; } // 首屏旧提醒不补响
  for (const a of alerts) {
    if (!knownAlertIds.has(a.id)) {
      knownAlertIds.add(a.id);
      if ((a.level === 'L2' || a.level === 'L3') && !a.handled_at) fresh.add(a.id);
    }
  }
  return fresh;
}
let titleTimer = null;
function stopTitleFlash() { if (titleTimer) { clearInterval(titleTimer); titleTimer = null; } document.title = '声寻 · 家属端'; }
function flashTitle(n) {
  if (titleTimer) return;
  let on = false;
  titleTimer = setInterval(() => { on = !on; document.title = on ? `🔴 新提醒 ${n} 条！` : '声寻 · 家属端'; }, 800);
  setTimeout(stopTitleFlash, 12000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) stopTitleFlash(); }, { once: true });
}
function announceAlerts(n) {
  famChime(880, 0.18); famChime(660, 0.22, 0.2);
  try { navigator.vibrate?.([200, 100, 200]); } catch { /* 不支持则跳过 */ }
  flashTitle(n);
}

async function loadOverview() {
  let d;
  try { d = await api('GET', '/family/overview'); }
  catch (e) { if (e.status === 401 || e.status === 403) showLoggedOut(); return false; }
  simpleMode = !!d.simple_mode;
  applySimpleMode();
  $('statusLine').textContent = d.status_line;
  const fresh = detectNewAlerts(d.alerts || []);
  renderAlerts(d.alerts || [], fresh);
  if (fresh.size) announceAlerts(fresh.size);
  renderTasks(d.tasks || []);
  renderBrief(d.brief);
  renderContacts(d.contacts || []);
  renderAudio(d.audio || []);
  return (d.alerts || []).some(a => !a.confirmed_at && !a.handled_at);
}

// P10：令牌失效 → 显式提示并回到登录页，不静默刷新。
function showLoggedOut() {
  if (poll) clearTimeout(poll);
  clearSession();
  $('main').hidden = true;
  showGate('createGate');
  $('createMsg').textContent = '登录已失效，请重新创建或用恢复码找回家庭。'; $('createMsg').className = 'gate-msg err';
}

function applySimpleMode() {
  $('briefPanel').hidden = simpleMode;
  $('contactsPanel').hidden = simpleMode;
  $('simpleBtn').setAttribute('aria-pressed', String(simpleMode));
  $('simpleBtn').textContent = simpleMode ? '完整模式' : '极简模式';
}
$('simpleBtn').addEventListener('click', async () => {
  simpleMode = !simpleMode; applySimpleMode();
  try { await api('POST', '/family/contacts', { simple_mode: simpleMode }); } catch { toast('模式没保存，请重试。'); }
});

function timeStr(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// P27：按 id 增量更新——数据无变化时完全不动 DOM（保焦点/滚动），变化时只重建该卡。
const alertCards = new Map();
let lastAlertsSig = '';
const alertSig = a => [a.status, a.ack_action, a.escalation_step, a.escalated_to, a.confirmed_at, a.handled_at, a.quote, a.created_at].join('|');

function buildAlertCard(a, freshIds) {
  const card = el('div', `alert-card lvl-${a.level}${freshIds?.has(a.id) ? ' is-new' : ''}`);
  const head = el('div', 'alert-head');
  head.appendChild(el('span', `tag tag-${a.level}`, LEVEL_LABEL[a.level] || a.level));
  head.appendChild(el('span', 'state', STATE_LABEL[a.status] || a.status));
  head.appendChild(el('span', 'time', timeStr(a.created_at)));
  card.appendChild(head);
  card.appendChild(el('p', 'quote', `“${a.quote}”`));
  if (a.escalation_step > 0 && !a.confirmed_at && !a.handled_at) {
    card.appendChild(el('p', 'escal', a.escalated_to === 'exhausted' ? '已尝试所有联系人，仍未确认' : `已升级叫到：${a.escalated_to}`));
  }
  if (a.confirmed_at) card.appendChild(el('p', 'escal ok', a.ack_action === 'coming' ? '您已答复：马上过来' : a.ack_action === 'false_positive' ? '已标记误报' : '您已答复：会处理'));

  if (!a.confirmed_at && !a.handled_at) {
    const row = el('div', 'alert-actions');
    const coming = el('button', 'btn btn-primary', '马上过来');
    coming.addEventListener('click', () => ack(a.id, 'coming'));
    const contacted = el('button', 'btn btn-ghost', '已联系处理');
    contacted.addEventListener('click', () => ack(a.id, 'contacted'));
    const fp = el('button', 'btn btn-ghost', '误报');
    fp.addEventListener('click', () => falsePositive(a.id));
    row.append(coming, contacted, fp);
    card.appendChild(row);
    if (!viewed.has(a.id) && a.status !== 'viewed') { viewed.add(a.id); api('POST', `/family/alerts/${a.id}/view`).catch(() => {}); }
  } else if (a.confirmed_at && !a.handled_at) {
    const row = el('div', 'alert-actions');
    const done = el('button', 'btn btn-ghost', '标记已处理');
    done.addEventListener('click', () => handle(a.id));
    row.appendChild(done); card.appendChild(row);
  }
  return card;
}

function renderAlerts(alerts, freshIds) {
  const box = $('alerts');
  if (!alerts.length) {
    alertCards.clear(); lastAlertsSig = '';
    box.replaceChildren(el('p', 'empty', '暂时没有新提醒（不代表长辈没有需求）。'));
    return;
  }
  const sig = alerts.map(a => a.id + ':' + alertSig(a)).join(',');
  if (sig === lastAlertsSig) return; // 无变化：不重绘
  lastAlertsSig = sig;
  const seen = new Set();
  let prev = null;
  for (const a of alerts) {
    seen.add(a.id);
    let entry = alertCards.get(a.id);
    const asig = alertSig(a);
    if (!entry || entry.sig !== asig) { entry = { card: buildAlertCard(a, freshIds), sig: asig }; alertCards.set(a.id, entry); }
    const expectedNext = prev ? prev.nextSibling : box.firstChild;
    if (expectedNext !== entry.card) box.insertBefore(entry.card, expectedNext);
    prev = entry.card;
  }
  for (const [id, entry] of alertCards) { if (!seen.has(id)) { entry.card.remove(); alertCards.delete(id); } }
  const cards = new Set([...alertCards.values()].map(e => e.card));
  for (const child of [...box.children]) { if (!cards.has(child)) child.remove(); }
}

async function ack(id, action) { try { await api('POST', `/family/alerts/${id}/ack`, { action }); loadOverview(); } catch { toast('没确认成功，请重试。'); } }
async function handle(id) { try { await api('POST', `/family/alerts/${id}/handle`); loadOverview(); } catch { toast('没标记成功，请重试。'); } }
async function falsePositive(id) { try { await api('POST', `/family/alerts/${id}/false-positive`); loadOverview(); } catch { toast('没标记成功，请重试。'); } }

let lastTasksSig = null;
const TASK_STATE = { open: '待处理', confirmed: '已确认·待办完', await_time: '待补提醒时间', cancelled: '已撤销', done: '已办完' };
function renderTasks(tasks) {
  const box = $('tasks');
  const list = tasks.filter(t => t.status !== 'done');
  const sig = list.map(t => t.id + ':' + t.status + ':' + (t.note || '') + ':' + t.content).join(',');
  if (sig === lastTasksSig) return;
  lastTasksSig = sig;
  box.replaceChildren();
  if (!list.length) { box.appendChild(el('p', 'empty', '没有待办的小需求。')); return; }
  for (const t of list) {
    const card = el('div', 'task-card');
    card.appendChild(el('p', 'task-text', t.content));
    card.appendChild(el('p', 'muted', `${TASK_STATE[t.status] || t.status} · ${timeStr(t.created_at)}${t.due_at ? ` · 提醒 ${timeStr(t.due_at)}` : ''}`));
    if (t.status === 'cancelled') { box.appendChild(card); continue; }
    const row = el('div', 'task-actions');
    if (t.status === 'open' || t.status === 'await_time') {
      const cf = el('button', 'btn btn-ghost btn-sm', '确认接收');
      cf.addEventListener('click', async () => { try { await api('POST', `/family/tasks/${t.id}/confirm`); loadOverview(); } catch { toast('没确认成功，请重试。'); } });
      row.appendChild(cf);
    }
    const note = el('input', 'task-note');
    note.type = 'text'; note.maxLength = 200; note.placeholder = '处理说明（可选）';
    const done = el('button', 'btn btn-ghost btn-sm', '办好了');
    done.addEventListener('click', async () => { try { await api('POST', `/family/tasks/${t.id}/done`, { note: note.value.trim() }); loadOverview(); } catch { toast('没标记成功，请重试。'); } });
    row.append(note, done);
    card.appendChild(row);
    box.appendChild(card);
  }
}

function renderBrief(brief) {
  if (!brief) return;
  $('briefSummary').textContent = brief.summary || '';
  const q = $('briefQuotes'); q.replaceChildren();
  for (const quote of brief.quotes || []) q.appendChild(el('p', 'quote', `“${quote}”`));
}

// P24：留言记录（双向 + 已听状态）。播放走 /family/audio/{id}/download，留痕并标记已听。
let lastAudioSig = null;
function renderAudio(audio) {
  const box = $('audioList');
  const sig = audio.map(a => a.id + ':' + (a.played_at || '') + ':' + (a.mine ? 1 : 0)).join(',');
  if (sig === lastAudioSig) return;
  lastAudioSig = sig;
  box.replaceChildren();
  if (!audio.length) { box.appendChild(el('p', 'empty', '还没有留言。录一句话送给长辈吧。')); return; }
  for (const a of audio) {
    const card = el('div', 'contact-card');
    const dir = a.direction === 'to_elder' ? `${a.from} → 长辈` : `长辈 → ${a.from}`;
    const info = el('div', 'contact-name');
    info.appendChild(el('p', 'task-text', `${dir} · ${timeStr(a.created_at)}`));
    info.appendChild(el('p', 'muted', a.played_at ? `已听 · ${timeStr(a.played_at)}` : '未听'));
    card.appendChild(info);
    const play = el('button', 'btn btn-ghost btn-sm', '▶ 播放');
    play.addEventListener('click', async () => {
      play.disabled = true;
      try {
        const d = await api('GET', `/family/audio/${a.id}/download`);
        const au = new Audio(d.url || d);
        au.onended = () => { play.disabled = false; loadOverview(); };
        au.onerror = () => { play.disabled = false; toast('播放失败，请重试。'); };
        await au.play();
      } catch { play.disabled = false; toast('播放失败，请重试。'); }
    });
    card.appendChild(play);
    // P4：只能删自己发送的留言；两步确认防误删；后端真删。
    if (a.mine && a.direction === 'to_elder') {
      const del = el('button', 'btn btn-danger btn-sm', '删除');
      let armed = false;
      del.addEventListener('click', async () => {
        if (!armed) { armed = true; del.textContent = '再点一下确认删除'; setTimeout(() => { armed = false; del.textContent = '删除'; }, 3000); return; }
        del.disabled = true;
        try { await api('POST', '/family/audio-delete', { id: a.id }); toast('留言已删除，长辈端同步消失。'); loadOverview(); }
        catch { del.disabled = false; armed = false; del.textContent = '删除'; toast('没删成功，请重试。'); }
      });
      card.appendChild(del);
    }
    box.appendChild(card);
  }
}

// ---- 记录管理：家属查看可见记录 + 两步确认删单条 ----
const VIS_LABEL = { care: '家人留意', shared: '可分享', alert: '提醒' };
async function loadRecords() {
  const box = $('recordsList');
  box.replaceChildren(el('p', 'empty', '加载中…'));
  try {
    const d = await api('GET', '/family/messages');
    box.replaceChildren();
    if (!d.messages.length) { box.appendChild(el('p', 'empty', '还没有可见记录。')); return; }
    for (const m of d.messages) {
      const card = el('div', 'contact-card');
      const info = el('div', 'contact-name');
      info.appendChild(el('p', 'task-text', m.text));
      info.appendChild(el('p', 'muted', `${VIS_LABEL[m.visibility] || m.visibility} · ${timeStr(m.created_at)}`));
      card.appendChild(info);
      const del = el('button', 'btn btn-danger btn-sm', '删除');
      let armed = false;
      del.addEventListener('click', async () => {
        if (!armed) { armed = true; del.textContent = '再点一下确认删除'; setTimeout(() => { armed = false; del.textContent = '删除'; }, 3000); return; }
        del.disabled = true;
        try { await api('POST', '/family/forget', { message_id: m.id }); toast('已删除。', 'ok'); loadRecords(); loadOverview(); }
        catch { del.disabled = false; armed = false; del.textContent = '删除'; toast('没删成功，请重试。'); }
      });
      card.appendChild(del);
      box.appendChild(card);
    }
  } catch { box.replaceChildren(el('p', 'empty', '暂时加载不出来。')); }
}
$('loadRecordsBtn').addEventListener('click', loadRecords);

function renderContacts(contacts) {
  contactOrder = contacts.map(c => c.id);
  const box = $('contacts'); box.replaceChildren();
  contacts.forEach((c, i) => {
    const card = el('div', 'contact-card');
    card.appendChild(el('span', 'contact-name', `${i + 1}. ${c.name}`));
    const up = el('button', 'btn btn-ghost btn-sm', '↑'); up.disabled = i === 0;
    up.addEventListener('click', () => { [contactOrder[i - 1], contactOrder[i]] = [contactOrder[i], contactOrder[i - 1]]; reorderContacts(contacts); });
    const down = el('button', 'btn btn-ghost btn-sm', '↓'); down.disabled = i === contacts.length - 1;
    down.addEventListener('click', () => { [contactOrder[i + 1], contactOrder[i]] = [contactOrder[i], contactOrder[i + 1]]; reorderContacts(contacts); });
    card.append(up, down);
    box.appendChild(card);
  });
}
function reorderContacts(contacts) {
  const byId = new Map(contacts.map(c => [c.id, c]));
  renderContacts(contactOrder.map(id => byId.get(id)).filter(Boolean));
}
$('saveOrderBtn').addEventListener('click', async () => {
  try { await api('POST', '/family/contacts', { order: contactOrder }); $('saveOrderBtn').textContent = '已保存'; setTimeout(() => { $('saveOrderBtn').textContent = '保存顺序'; }, 1500); } catch { toast('顺序没保存，请重试。'); }
});

// ---- 留言录音 ----
let recorder = null, chunks = [], recStart = 0;
const recordBtn = $('recordBtn');
async function startRecord() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { $('recordMsg').textContent = '此浏览器不支持录音，请用 Chrome。'; return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    chunks = []; recStart = Date.now();
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const duration = Math.round((Date.now() - recStart) / 1000);
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      await uploadMessage(blob, duration);
    };
    recorder.start();
    recordBtn.textContent = '⏹ 再点一下发送';
    recordBtn.classList.add('recording');
    $('recordMsg').textContent = '正在录音…最长 30 秒';
    setTimeout(() => { if (recorder?.state === 'recording') stopRecord(); }, 30000);
  } catch { $('recordMsg').textContent = '没法用麦克风，请检查权限。'; }
}
function stopRecord() { if (recorder?.state === 'recording') recorder.stop(); recordBtn.textContent = '🎙 点一下开始说话'; recordBtn.classList.remove('recording'); }
recordBtn.addEventListener('click', () => { if (recorder?.state === 'recording') stopRecord(); else startRecord(); });

async function uploadMessage(blob, duration) {
  const msg = $('recordMsg');
  if (duration < 1) { msg.textContent = '太短了，再说一句吧。'; return; }
  try {
    msg.textContent = '正在发送…';
    const init = await api('POST', '/family/audio/init', { duration: Math.min(duration, 30) });
    const put = await fetch(init.url, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob });
    if (!put.ok) throw new Error('upload_failed');
    await api('POST', '/family/audio/complete', { id: init.id });
    msg.textContent = '留言已送到长辈床头。';
    loadOverview();
  } catch (e) { msg.textContent = e.code === 'invalid_upload' ? '录音格式不支持，换个浏览器试试。' : '发送失败，稍后再试。'; }
}

// ---- 设置菜单 ----
const menu = $('menu');
$('menuBtn').addEventListener('click', () => menu.showModal());
$('closeMenu').addEventListener('click', () => menu.close());
// P11：退出二次确认，明示需恢复码才能找回。
const logoutDialog = $('logoutDialog');
$('logoutBtn').addEventListener('click', () => { menu.close(); logoutDialog.showModal(); });
$('logoutCancel').addEventListener('click', () => logoutDialog.close());
$('logoutConfirm').addEventListener('click', () => {
  logoutDialog.close();
  clearSession();
  $('main').hidden = true;
  showGate('createGate');
  $('createMsg').textContent = '已退出。要回到原家庭，请用「找回家庭」输入恢复码。'; $('createMsg').className = 'gate-msg ok';
});

// P15：已连接设备列表 + 撤销。
const devicesDialog = $('devicesDialog');
$('devicesBtn').addEventListener('click', async () => {
  menu.close();
  $('devicesMsg').textContent = '';
  const box = $('devicesList'); box.replaceChildren(el('p', 'empty', '加载中…'));
  devicesDialog.showModal();
  await loadDevices();
});
$('closeDevices').addEventListener('click', () => devicesDialog.close());
async function loadDevices() {
  const box = $('devicesList');
  try {
    const d = await api('GET', '/family/devices');
    box.replaceChildren();
    if (!d.devices.length) { box.appendChild(el('p', 'empty', '还没有连接的床头设备。')); return; }
    for (const dev of d.devices) {
      const card = el('div', 'contact-card');
      card.appendChild(el('span', 'contact-name', `${dev.name} · ${timeStr(dev.created_at)} 连接`));
      const rev = el('button', 'btn btn-danger btn-sm', '撤销');
      rev.addEventListener('click', async () => {
        rev.disabled = true;
        try { await api('POST', '/family/unbind', { member_id: dev.id }); $('devicesMsg').textContent = '已撤销，该设备即刻断开。'; $('devicesMsg').className = 'gate-msg ok'; await loadDevices(); }
        catch { rev.disabled = false; $('devicesMsg').textContent = '撤销失败，稍后再试。'; $('devicesMsg').className = 'gate-msg err'; }
      });
      card.appendChild(rev);
      box.appendChild(card);
    }
  } catch { box.replaceChildren(el('p', 'empty', '加载不出来，稍后再试。')); }
}

// 配对码
const pairDialog = $('pairDialog');
let pairTimer = null;
$('pairBtn').addEventListener('click', async () => {
  menu.close();
  try {
    const d = await api('POST', '/family/pairing-code');
    $('pairCode').textContent = d.code;
    pairDialog.showModal();
    let left = d.expires_in;
    clearInterval(pairTimer);
    const tick = () => { $('pairTimer').textContent = `剩余 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`; if (left-- <= 0) { clearInterval(pairTimer); $('pairTimer').textContent = '已过期，请重新生成。'; } };
    tick(); pairTimer = setInterval(tick, 1000);
  } catch { toast('配对码没生成，请重试。'); }
});
$('closePair').addEventListener('click', () => { clearInterval(pairTimer); pairDialog.close(); });

// 邀请家人（P07：第二联系人进升级链）
const inviteDialog = $('inviteDialog');
let inviteTimer = null;
$('inviteBtn').addEventListener('click', () => { $('inviteCode').textContent = '——————'; $('inviteTimer').textContent = ''; $('inviteMsg').textContent = ''; inviteDialog.showModal(); });
$('closeInvite').addEventListener('click', () => { clearInterval(inviteTimer); inviteDialog.close(); });
$('inviteGenBtn').addEventListener('click', async () => {
  const msg = $('inviteMsg');
  try {
    const d = await api('POST', '/family/pairing-code', { role: 'family', name: $('inviteName').value.trim() });
    $('inviteCode').textContent = d.code;
    msg.textContent = '把邀请码发给家人，对方在本页「加入家庭」填码。'; msg.className = 'gate-msg ok';
    let left = d.expires_in;
    clearInterval(inviteTimer);
    const tick = () => { $('inviteTimer').textContent = `剩余 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`; if (left-- <= 0) { clearInterval(inviteTimer); $('inviteTimer').textContent = '已过期，请重新生成。'; } };
    tick(); inviteTimer = setInterval(tick, 1000);
  } catch { msg.textContent = '生成失败，稍后再试。'; msg.className = 'gate-msg err'; }
});

// 导出
$('exportBtn').addEventListener('click', async () => {
  try {
    const d = await api('GET', '/family/export');
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `voicecare-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click(); URL.revokeObjectURL(a.href);
    menu.close();
  } catch { toast('导出失败，请重试。'); }
});

// 反馈
const fbDialog = $('feedbackDialog');
$('feedbackBtn').addEventListener('click', () => { menu.close(); $('fbMsg').textContent = ''; fbDialog.showModal(); });
$('closeFb').addEventListener('click', () => fbDialog.close());
$('fbSend').addEventListener('click', async () => {
  const content = $('fbText').value.trim();
  if (!content) { $('fbMsg').textContent = '请先写点内容再提交。'; $('fbMsg').className = 'gate-msg err'; return; }
  try { await api('POST', '/family/feedback', { type: 'suggestion', content }); $('fbMsg').textContent = '谢谢您，收到了。'; $('fbMsg').className = 'gate-msg ok'; $('fbText').value = ''; }
  catch { $('fbMsg').textContent = '提交失败，稍后再试。'; $('fbMsg').className = 'gate-msg err'; }
});

// 注销
const delDialog = $('deleteDialog');
$('deleteBtn').addEventListener('click', () => { menu.close(); delDialog.showModal(); });
$('delCancel').addEventListener('click', () => delDialog.close());
$('delConfirm').addEventListener('click', async () => {
  try { await api('POST', '/family/delete-account'); clearSession(); location.reload(); }
  catch { delDialog.close(); }
});