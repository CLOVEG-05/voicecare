// 声寻长辈端：真实后端驱动。麦克风→文本→后端分级→回复朗读（路线 B 基线）。
// 床头心跳轮询 /elder/status，驱动升级链并播报家人确认/留言。无演示预置回复。
import { api, loadSession, saveSession, clearSession, uuid, speak, stopSpeak, el } from '/lib/api.js';

const $ = id => document.getElementById(id);
const pairGate = $('pairGate'), main = $('main');
const statusEl = $('status'), hintEl = $('hint'), talkBtn = $('talkBtn');
const caption = $('caption'), captionText = $('captionText'), whoEl = caption.querySelector('.who');
const fallback = $('textFallback'), textInput = $('textInput'), feed = $('familyFeed');

let state = 'idle';
let recog = null;
let lastAlertSpeech = null;
let lastAlertId = null;
let heartbeat = null;
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

function setState(next, statusText, hintText) {
  state = next;
  talkBtn.classList.remove('listening', 'thinking', 'speaking');
  if (next !== 'idle') talkBtn.classList.add(next);
  talkBtn.setAttribute('aria-label', next === 'speaking' ? '点一下打断小暖' : next === 'listening' ? '点一下结束说话' : '点一下开始说话');
  statusEl.textContent = statusText;
  hintEl.textContent = hintText;
}

function showCaption(who, text) {
  caption.hidden = false;
  whoEl.textContent = who;
  captionText.textContent = text;
}

function finishSpeaking() { setState('idle', '想聊聊天，就点一下', '点一下，开口说话就行'); }

async function handleUserText(text) {
  setState('thinking', '小暖在想…', '稍等一下下');
  showCaption('您', text);
  try {
    const r = await api('POST', '/elder/message', { text, client_msg_id: uuid() });
    let reply = r.reply || '我在呢。';
    if (r.followup) reply += ' ' + r.followup;
    showCaption('小暖', reply);
    setState('speaking', '小暖在说话', '再点一下，可以打断我');
    speak(reply, finishSpeaking);
    if (r.level === 'L3' || r.level === 'L2') pollStatus(true);
  } catch (e) {
    setState('idle', '网络开小差了', '稍后再点一下试试');
    showCaption('小暖', '我这会儿没连上，您要是难受得厉害，按下面的红色按钮打 120。');
  }
}

function showFallback() {
  setState('idle', '没关系，打字也一样', '小暖看字也一样认真');
  fallback.hidden = false;
  textInput.focus();
}

function startListen() {
  if (!SR) { showFallback(); return; }
  try {
    recog = new SR();
    recog.lang = 'zh-CN'; recog.interimResults = false; recog.maxAlternatives = 1;
    setState('listening', '我在听，您慢慢说', '说完稍等，我在认真听');
    recog.onresult = ev => { const text = ev.results[0][0].transcript; if (text) handleUserText(text); };
    recog.onerror = () => showFallback();
    recog.onend = () => { if (state === 'listening') showFallback(); };
    recog.start();
  } catch { showFallback(); }
}

talkBtn.addEventListener('click', () => {
  if (state === 'speaking') { stopSpeak(); finishSpeaking(); return; }
  if (state === 'listening') { try { recog?.stop(); } catch {} return; }
  if (state === 'thinking') return;
  fallback.hidden = true;
  startListen();
});

fallback.addEventListener('submit', ev => {
  ev.preventDefault();
  const text = textInput.value.trim();
  if (!text) return;
  textInput.value = ''; fallback.hidden = true;
  handleUserText(text);
});

// ---- 家人提醒回执 / 留言 ----
function renderFeed(data) {
  feed.replaceChildren();
  if (data.alert_speech) {
    const card = el('div', 'feed-card feed-alert');
    card.appendChild(el('p', 'feed-text', data.alert_speech));
    feed.appendChild(card);
  }
  for (const t of data.done_tasks || []) {
    const card = el('div', 'feed-card');
    card.appendChild(el('p', 'feed-text', `家人办好了：${t.content}`));
    feed.appendChild(card);
  }
  for (const m of data.inbox || []) {
    const card = el('div', 'feed-card');
    card.appendChild(el('p', 'feed-text', `${m.from}给您留了话`));
    const btn = el('button', 'btn btn-ghost', '▶ 听一听');
    btn.addEventListener('click', () => { const a = new Audio(m.url); a.play().catch(() => {}); });
    card.appendChild(btn);
    feed.appendChild(card);
  }
}

async function pollStatus(force) {
  try {
    const data = await api('GET', '/elder/status');
    renderFeed(data);
    const speech = data.alert_speech;
    if (speech && (force || speech !== lastAlertSpeech || data.alert_id !== lastAlertId)) {
      lastAlertSpeech = speech; lastAlertId = data.alert_id;
      if (state === 'idle') {
        showCaption('小暖', speech);
        setState('speaking', '小暖在说话', '再点一下，可以打断我');
        speak(speech, finishSpeaking);
      }
    }
  } catch { /* 离线静默，下次心跳重试 */ }
}

// ---- 配对 ----
async function join() {
  const code = $('pairInput').value.trim();
  const msg = $('joinMsg');
  if (!/^\d{6}$/.test(code)) { msg.textContent = '请输入 6 位数字配对码'; msg.className = 'gate-msg err'; return; }
  try {
    const d = await api('POST', '/family/join', { code });
    saveSession({ token: d.token, role: 'elder', family_id: d.family_id, family_name: d.family_name });
    msg.textContent = '连上了！'; msg.className = 'gate-msg ok';
    enterMain();
  } catch (e) {
    msg.textContent = e.code === 'invalid_code' ? '配对码不对或已过期，请家人重新生成一个。' : '网络开小差了，稍后再试。';
    msg.className = 'gate-msg err';
  }
}
$('joinBtn').addEventListener('click', join);
$('pairInput').addEventListener('keydown', e => { if (e.key === 'Enter') join(); });

function enterMain() {
  pairGate.hidden = true; main.hidden = false;
  $('modeBadge').textContent = '床头陪伴 · 已连家人';
  setState('idle', '想聊聊天，就点一下', '点一下，开口说话就行');
  pollStatus(true);
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = setInterval(() => pollStatus(false), 15000); // 床头心跳，驱动升级链
}

// ---- 设置 ----
const settings = $('settings');
$('gearBtn').addEventListener('click', () => { $('logPanel').hidden = true; $('feelPanel').hidden = true; settings.showModal(); });
$('closeSettings').addEventListener('click', () => settings.close());
$('rePairBtn').addEventListener('click', () => { clearSession(); settings.close(); stopSpeak(); if (heartbeat) clearInterval(heartbeat); main.hidden = true; pairGate.hidden = false; $('pairInput').value = ''; $('joinMsg').textContent = ''; });
$('logBtn').addEventListener('click', async () => {
  const panel = $('logPanel'); panel.hidden = false; panel.replaceChildren(el('p', 'feed-text', '加载中…'));
  try {
    const d = await api('GET', '/elder/access-log');
    panel.replaceChildren();
    if (!d.logs.length) panel.appendChild(el('p', 'feed-text', '还没有人看过您的记录。'));
    for (const l of d.logs) {
      const when = new Date(l.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      panel.appendChild(el('p', 'log-line', `${when} · ${l.who}（${l.role === 'elder' ? '您' : '家人'}）· ${actionLabel(l.action)}`));
    }
  } catch { panel.replaceChildren(el('p', 'feed-text', '暂时加载不出来。')); }
});
function actionLabel(a) {
  return ({ view_overview: '看了陪伴简报', view_alert: '看了提醒', ack_alert: '确认了提醒', play_audio: '听了留言', export: '导出了记录' })[a] || a;
}
$('feelBtn').addEventListener('click', () => { $('feelPanel').hidden = false; });
async function feel(rating) {
  try { await api('POST', '/elder/feedback', { rating }); $('feelMsg').textContent = '记下了，谢谢您。'; $('feelMsg').className = 'gate-msg ok'; }
  catch { $('feelMsg').textContent = '没记上，稍后再试。'; $('feelMsg').className = 'gate-msg err'; }
}
$('feelUp').addEventListener('click', () => feel('up'));
$('feelDown').addEventListener('click', () => feel('down'));

// ---- 启动 ----
if ('speechSynthesis' in window) window.speechSynthesis.getVoices();
const session = loadSession();
if (session?.token && session.role === 'elder') enterMain();
else { pairGate.hidden = false; }