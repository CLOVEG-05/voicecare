// 声寻家属端：提醒确认、待办、简报、留言、配对、导出、注销。
// 全部用户数据 textContent 渲染。轮询 overview 驱动送达/升级。
import { api, loadSession, saveSession, clearSession, el } from '/lib/api.js';

const $ = id => document.getElementById(id);
let session = loadSession();
let simpleMode = false;
let poll = null;
let contactOrder = [];
const viewed = new Set();

const STATE_LABEL = { generated: '已生成', sent: '已发出', delivered: '已送达', viewed: '已查看', confirmed: '已确认', handled: '已处理' };
const LEVEL_LABEL = { L3: '紧急', L2: '留意', L1: '需求', L0: '日常' };

// ---- 启动 ----
if (session?.token && (session.role === 'family' || session.role === 'caregiver')) enterMain();
else $('createGate').hidden = false;

$('createBtn').addEventListener('click', async () => {
  const name = $('famName').value.trim();
  const msg = $('createMsg');
  if (!name) { msg.textContent = '请填一个家庭名称'; msg.className = 'gate-msg err'; return; }
  try {
    const d = await api('POST', '/family/create', { name, member_name: $('memName').value.trim() || '家人' });
    session = { token: d.token, role: 'family', family_id: d.family_id, family_name: name };
    saveSession(session);
    enterMain();
  } catch { msg.textContent = '创建失败，稍后再试。'; msg.className = 'gate-msg err'; }
});

function enterMain() {
  $('createGate').hidden = true; $('main').hidden = false;
  $('famTitle').textContent = session.family_name || '家属端';
  loadOverview();
  if (poll) clearInterval(poll);
  poll = setInterval(loadOverview, 15000);
}

// ---- 总览 ----
async function loadOverview() {
  let d;
  try { d = await api('GET', '/family/overview'); }
  catch (e) { if (e.status === 401) { clearSession(); location.reload(); } return; }
  simpleMode = !!d.simple_mode;
  applySimpleMode();
  $('statusLine').textContent = d.status_line;
  renderAlerts(d.alerts || []);
  renderTasks(d.tasks || []);
  renderBrief(d.brief);
  renderContacts(d.contacts || []);
}

function applySimpleMode() {
  $('briefPanel').hidden = simpleMode;
  $('contactsPanel').hidden = simpleMode;
  $('simpleBtn').setAttribute('aria-pressed', String(simpleMode));
  $('simpleBtn').textContent = simpleMode ? '完整模式' : '极简模式';
}
$('simpleBtn').addEventListener('click', async () => {
  simpleMode = !simpleMode; applySimpleMode();
  try { await api('POST', '/family/contacts', { simple_mode: simpleMode }); } catch {}
});

function timeStr(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function renderAlerts(alerts) {
  const box = $('alerts'); box.replaceChildren();
  if (!alerts.length) { box.appendChild(el('p', 'empty', '暂时没有提醒。长辈那边一切都好。')); return; }
  for (const a of alerts) {
    const card = el('div', `alert-card lvl-${a.level}`);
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
    box.appendChild(card);
  }
}

async function ack(id, action) { try { await api('POST', `/family/alerts/${id}/ack`, { action }); loadOverview(); } catch {} }
async function handle(id) { try { await api('POST', `/family/alerts/${id}/handle`); loadOverview(); } catch {} }
async function falsePositive(id) { try { await api('POST', `/family/alerts/${id}/false-positive`); loadOverview(); } catch {} }

function renderTasks(tasks) {
  const box = $('tasks'); box.replaceChildren();
  const open = tasks.filter(t => t.status !== 'done');
  if (!open.length) { box.appendChild(el('p', 'empty', '没有待办的小需求。')); return; }
  for (const t of open) {
    const card = el('div', 'task-card');
    card.appendChild(el('p', 'task-text', t.content));
    const btn = el('button', 'btn btn-ghost', '办好了');
    btn.addEventListener('click', async () => { try { await api('POST', `/family/tasks/${t.id}/done`); loadOverview(); } catch {} });
    card.appendChild(btn);
    box.appendChild(card);
  }
}

function renderBrief(brief) {
  if (!brief) return;
  $('briefSummary').textContent = brief.summary || '';
  const q = $('briefQuotes'); q.replaceChildren();
  for (const quote of brief.quotes || []) q.appendChild(el('p', 'quote', `“${quote}”`));
}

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
  try { await api('POST', '/family/contacts', { order: contactOrder }); $('saveOrderBtn').textContent = '已保存'; setTimeout(() => { $('saveOrderBtn').textContent = '保存顺序'; }, 1500); } catch {}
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
    recordBtn.textContent = '⏹ 说完点一下';
    recordBtn.classList.add('recording');
    $('recordMsg').textContent = '正在录音…最长 30 秒';
    setTimeout(() => { if (recorder?.state === 'recording') stopRecord(); }, 30000);
  } catch { $('recordMsg').textContent = '没法用麦克风，请检查权限。'; }
}
function stopRecord() { if (recorder?.state === 'recording') recorder.stop(); recordBtn.textContent = '🎙 按住说话'; recordBtn.classList.remove('recording'); }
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
$('logoutBtn').addEventListener('click', () => { clearSession(); location.reload(); });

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
  } catch {}
});
$('closePair').addEventListener('click', () => { clearInterval(pairTimer); pairDialog.close(); });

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
  } catch {}
});

// 反馈
const fbDialog = $('feedbackDialog');
$('feedbackBtn').addEventListener('click', () => { menu.close(); $('fbMsg').textContent = ''; fbDialog.showModal(); });
$('closeFb').addEventListener('click', () => fbDialog.close());
$('fbSend').addEventListener('click', async () => {
  try { await api('POST', '/family/feedback', { type: 'suggestion', content: $('fbText').value.trim() }); $('fbMsg').textContent = '谢谢您，收到了。'; $('fbMsg').className = 'gate-msg ok'; $('fbText').value = ''; }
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