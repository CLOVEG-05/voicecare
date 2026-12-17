// 声寻长辈端：真实后端驱动。麦克风→文本→后端分级→回复朗读（路线 B 基线）。
// 床头心跳轮询 /elder/status，驱动升级链并播报家人确认/留言。无演示预置回复。
import { api, useSession, loadSession, saveSession, clearSession, uuid, speak, stopSpeak, el, loadPrefs, savePrefs, applyPrefs } from '/lib/api.js';

const $ = id => document.getElementById(id);
const pairGate = $('pairGate'), main = $('main');
const statusEl = $('status'), hintEl = $('hint'), talkBtn = $('talkBtn');
const caption = $('caption'), captionText = $('captionText'), whoEl = caption.querySelector('.who');
const fallback = $('textFallback'), textInput = $('textInput'), feed = $('familyFeed');

let state = 'idle';
let heartbeat = null;

// P20：状态提示音（声音通道）。AudioContext 需用户手势后启用，首次点击时初始化。
let audioCtx = null;
function ensureAudio() { try { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch { /* 无音频则降级 */ } }
function chime(freq = 660, dur = 0.12, delay = 0) {
  if (!audioCtx) return;
  try {
    const t = audioCtx.currentTime + delay;
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(audioCtx.destination); o.start(t); o.stop(t + dur + 0.02);
  } catch { /* ignore */ }
}

// P20：逐句字幕。把文本按句切分，逐句朗读并同步更新字幕；speakSeq 用于打断时作废后续句。
let speakSeq = 0;
function speakSentences(text, who, onDone) {
  const parts = String(text).split(/(?<=[。！？!?；;])/).map(s => s.trim()).filter(Boolean);
  const list = parts.length ? parts : [String(text)];
  const mySeq = ++speakSeq;
  let i = 0;
  const next = () => {
    if (mySeq !== speakSeq) return; // 已被打断
    if (i >= list.length) { onDone?.(); return; }
    showCaption(who, list[i++]);
    speak(list[i - 1], next);
  };
  next();
}

// 播报待播队列：任何状态都先入队，idle 时补播，真正播出后才去重+回执（P03 不吞播）。
let speechQueue = [];
const seenKeys = new Set(JSON.parse(localStorage.getItem('voicecare_elder_played') || '[]'));
function persistSeen() { localStorage.setItem('voicecare_elder_played', JSON.stringify([...seenKeys].slice(-50))); }
function enqueueSpeech(key, text, alertId, audio) {
  if (!key || seenKeys.has(key) || speechQueue.some(q => q.key === key)) return;
  seenKeys.add(key); persistSeen();
  speechQueue.push({ key, text, alertId, audio });
  chime(880, 0.12); chime(660, 0.14, 0.14); // 家人来话：双音提示
  pumpSpeech();
}
function pumpSpeech() {
  const free = state === 'idle' || (sessionOn && state === 'listening');
  if (!free || !speechQueue.length) return;
  const item = speechQueue.shift();
  setState('speaking', '小暖在说话', '再点一下，可以打断我');
  chime(580, 0.1);
  speakSentences(item.text, '小暖', () => {
    if (item.alertId) api('POST', '/elder/alert-ack', { alert_id: item.alertId, key: item.key }).catch(() => {});
    if (item.audio) { playMessage(item.audio); return; } // 留言：播完提示语自动放录音
    sessionOn ? resumeListening() : finishSpeaking();
  });
}

function setState(next, statusText, hintText) {
  state = next;
  talkBtn.classList.remove('listening', 'thinking', 'speaking', 'playing', 'recognizing');
  if (next !== 'idle') talkBtn.classList.add(next);
  const label = next === 'playing' ? '点一下停止播放'
    : next === 'speaking' ? '点一下打断小暖'
    : next === 'recognizing' ? '小暖在听写，稍等'
    : next === 'listening' ? (sessionOn ? '点一下结束聊天' : '点一下开始说话')
    : (sessionOn ? '点一下结束聊天' : '点一下开始聊天');
  talkBtn.setAttribute('aria-label', label);
  const face = talkBtn.querySelector('.talk-label');
  if (face) face.textContent = next === 'listening' ? '在听' : next === 'speaking' ? '打断' : next === 'recognizing' ? '听写' : next === 'thinking' ? '在想' : sessionOn ? '结束' : '说话';
  statusEl.textContent = statusText;
  hintEl.textContent = hintText;
}

function showCaption(who, text) {
  caption.hidden = false;
  whoEl.textContent = who;
  captionText.textContent = text;
}

function finishSpeaking() {
  if (sessionOn) { resumeListening(); pumpSpeech(); return; }
  setState('idle', '想聊聊天，就点一下', '点一下开始，说完停一下就行');
  pumpSpeech();
}

async function handleUserText(text) {
  setState('thinking', '小暖在想…', '稍等一下下');
  chime(440, 0.1);
  showCaption('您', text);
  try {
    const r = await api('POST', '/elder/message', { text, client_msg_id: uuid() });
    let reply = r.reply || '我在呢。';
    if (r.followup) reply += ' ' + r.followup;
    setState('speaking', '小暖在说话', '再点一下，可以打断我');
    chime(580, 0.1);
    speakSentences(reply, '小暖', () => (sessionOn ? resumeListening() : finishSpeaking()));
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

// ---- 连续语音会话（P1）----
// 一次点击开启会话：PCM 采集 + 能量 VAD 切句 → 后端 ASR → 分级/对话 → TTS 播放 → 自动回听。
// 长停顿只提交当前句、不结束会话；播放中检测到人声即打断。浏览器后台无法持续收音 → 切后台自动结束。
let sessionOn = false, capCtx = null, capStream = null, capProc = null, capSrc = null;
let seg = [], preRoll = [], segSpeaking = false, speechMs = 0, silenceMs = 0, noise = 0.01;
const PRE_ROLL = 9600; // 0.6s @16k：起句/打断时补回开头，避免漏字漏判
let idleMs = 0, idlePrompted = false, localPromptUntil = 0, lastConv = null, playAudio = null;
let failStreak = 0; // 整改P1-5：连续识别失败计数，达 2 次主动切打字，不再让老人反复重说（方案 5.6）

// 整改P1-5：语音服务不可用（欠费/密钥失效）——如实告知 + 结束会话 + 露出打字兜底，不无限重听。
function voiceUnavailable() {
  endSession();
  showFallback();
  const msg = '语音服务这会儿用不了，可能是额度用完了。您先打字，我一样认真听；家人的提醒不受影响。';
  showCaption('小暖', msg);
  speak(msg);
}

function encodeWav(samples, rate = 16000) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); wstr(8, 'WAVE'); wstr(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); wstr(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, samples[i], true);
  return new Uint8Array(buf);
}
function b64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }

function onFrame(e) {
  if (!sessionOn || !capCtx) return;
  const inp = e.inputBuffer.getChannelData(0);
  const rate = capCtx.sampleRate, step = Math.max(1, Math.round(rate / 16000));
  const frameMs = inp.length / rate * 1000;
  let sum = 0; for (let i = 0; i < inp.length; i++) sum += inp[i] * inp[i];
  const rms = Math.sqrt(sum / inp.length);
  // 噪声底取自适应最小值跟踪：开局即说话也不会把阈值抬到人声以上。
  if (rms < noise * 1.6) noise = noise * 0.9 + rms * 0.1; else noise = Math.min(0.05, noise * 1.001);
  const thr = Math.max(0.012, noise * 3);
  // 每帧都降采样并维护预滚缓冲（含播放期间），供起句/打断补回开头。
  const ds = [];
  for (let i = 0; i < inp.length; i += step) {
    let s = 0, n = 0;
    for (let j = i; j < Math.min(i + step, inp.length); j++) { s += inp[j]; n++; }
    ds.push(Math.round(Math.max(-1, Math.min(1, s / n)) * 32767));
  }
  preRoll.push(...ds);
  if (preRoll.length > PRE_ROLL) preRoll.splice(0, preRoll.length - PRE_ROLL);
  // 播放中：只做人声打断检测，不采集（避免把小暖自己的声音录进去）。
  if (state === 'speaking' || state === 'playing') {
    if (rms > thr * 1.8) { speechMs += frameMs; if (speechMs > 350) bargeIn(); } else speechMs = 0;
    return;
  }
  if (state !== 'listening' || Date.now() < localPromptUntil) return;
  idleMs += frameMs;
  if (rms > thr) {
    idleMs = 0; idlePrompted = false; silenceMs = 0; speechMs += frameMs;
    if (!segSpeaking && speechMs >= 120) { segSpeaking = true; seg = preRoll.slice(); showCaption('您', '…'); }
  } else { speechMs = 0; if (segSpeaking) silenceMs += frameMs; }
  if (segSpeaking) {
    seg.push(...ds);
    const limit = loadPrefs().slowSpeech ? 4500 : 2800; // 老人语速慢/停顿长：放宽切句等待
    if (silenceMs >= limit || seg.length >= 16000 * 60) finalizeSegment();
  } else if (idleMs > 45000 && !idlePrompted) {
    idlePrompted = true; localPromptUntil = Date.now() + 3000;
    speak('我在呢，您慢慢说，不着急。', null);
  }
}

function bargeIn() {
  if (playAudio) { playAudio.pause(); playAudio = null; }
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  stopSpeak(); speakSeq++;
  segSpeaking = true; seg = preRoll.slice(); speechMs = 0; silenceMs = 0;
  setState('listening', '我在听，您说', '小暖停下了，听您的');
  showCaption('您', '…');
}

function resumeListening() {
  if (!sessionOn) { finishSpeaking(); return; }
  segSpeaking = false; seg = []; speechMs = 0; silenceMs = 0;
  setState('listening', '我在听，您慢慢说', '说完停一下就行，不用点按钮');
}

async function finalizeSegment() {
  segSpeaking = false;
  const samples = Int16Array.from(seg); seg = [];
  if (samples.length / 16000 < 0.6) { resumeListening(); return; }
  setState('recognizing', '小暖在听写…', '马上就好');
  try {
    const r = await api('POST', '/elder/voice', { audio: b64(encodeWav(samples)), mime: 'audio/wav', client_msg_id: uuid(), conversation_id: lastConv || undefined });
    if (!sessionOn) return;
    if (r.ok === false) {
      // 错误分类降级（整改P1-5）：额度问题如实告知并切打字；限流提示稍后；未听清限 2 次后主动切打字。
      if (r.error === 'voice_unavailable') { voiceUnavailable(); return; }
      failStreak++;
      if (failStreak >= 2) {
        endSession();
        showFallback();
        const msg = '连着没听清，咱别费劲了。您打字说，我一样认真听。';
        showCaption('小暖', msg);
        speak(msg);
        return;
      }
      const busy = r.error === 'asr_busy';
      const msg = busy ? '用的人有点多，您稍等一下再说一遍。' : '没听清，您再说一遍好吗？';
      showCaption('小暖', msg);
      localPromptUntil = Date.now() + 3000;
      speak(msg, resumeListening);
      return;
    }
    failStreak = 0;
    if (r.empty) { resumeListening(); return; }
    lastConv = r.conversation_id || lastConv;
    showCaption('您', r.transcript);
    const reply = (r.reply || '我在呢。') + (r.followup ? ' ' + r.followup : '');
    setState('speaking', '小暖在说话', '您随时可以插话');
    chime(580, 0.1);
    const done = () => { if (r.level === 'L3' || r.level === 'L2') pollStatus(true); resumeListening(); };
    if (r.tts?.b64) playTts(r.tts, reply, done);
    else speakSentences(reply, '小暖', done); // TTS 失败降级本地朗读，会话不中断
  } catch {
    if (!sessionOn) return;
    // 网络异常同样计数（整改P1-5）：连续 2 次主动切打字，不让老人对着断网反复说。
    failStreak++;
    if (failStreak >= 2) {
      endSession();
      showFallback();
      const msg = '网络一直不好，语音先用不了。您打字说，我一样认真听；要是难受得厉害，按红色按钮打 120。';
      showCaption('小暖', msg);
      speak(msg);
      return;
    }
    setState('listening', '网络开小差了', '等会儿再说一句试试；难受得厉害按红色按钮');
    showCaption('小暖', '我这会儿没连上。您要是难受得厉害，按下面的红色按钮打 120。');
  }
}

function playTts(tts, text, done) {
  stopSpeak(); speakSeq++;
  const a = new Audio(`data:${tts.mime};base64,${tts.b64}`);
  playAudio = a;
  const parts = String(text).split(/(?<=[。！？!?；;])/).map(s => s.trim()).filter(Boolean);
  a.ontimeupdate = () => {
    if (!a.duration) return;
    const idx = Math.min(parts.length - 1, Math.floor(a.currentTime / a.duration * parts.length));
    showCaption('小暖', parts[idx] || text);
  };
  const end = () => { if (playAudio === a) { playAudio = null; done(); } };
  a.onended = end;
  a.onerror = () => { if (playAudio === a) { playAudio = null; speakSentences(text, '小暖', done); } };
  a.play().catch(() => { if (playAudio === a) { playAudio = null; speakSentences(text, '小暖', done); } });
}

async function startSession() {
  if (sessionOn) return;
  if (!navigator.mediaDevices?.getUserMedia) { showFallback(); return; }
  try {
    capStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) { micError(err); return; }
  ensureAudio();
  capCtx = new (window.AudioContext || window.webkitAudioContext)();
  capSrc = capCtx.createMediaStreamSource(capStream);
  capProc = capCtx.createScriptProcessor(4096, 1, 1);
  const mute = capCtx.createGain(); mute.gain.value = 0;
  capSrc.connect(capProc); capProc.connect(mute); mute.connect(capCtx.destination);
  capProc.onaudioprocess = onFrame;
  noise = 0.01; idleMs = 0; idlePrompted = false; preRoll = []; seg = []; failStreak = 0;
  sessionOn = true; fallback.hidden = true;
  chime(660, 0.12);
  resumeListening();
}
function endSession() {
  sessionOn = false;
  if (playAudio) { playAudio.pause(); playAudio = null; }
  stopSpeak(); speakSeq++;
  try { capProc?.disconnect(); capSrc?.disconnect(); } catch { /* ignore */ }
  capStream?.getTracks().forEach(t => t.stop());
  capCtx?.close().catch(() => {});
  capProc = null; capSrc = null; capStream = null; capCtx = null;
  segSpeaking = false; seg = [];
  setState('idle', '想聊聊天，就点一下', '点一下开始，说完停一下就行');
}
function micError(err) {
  const n = err?.name || '';
  const msg = n === 'NotAllowedError' || n === 'SecurityError' ? '麦克风没授权。请在浏览器地址栏允许麦克风，或下面打字。'
    : n === 'NotFoundError' || n === 'OverconstrainedError' ? '没找到麦克风。先打字也行。'
    : '麦克风这会儿打不开。先打字也行。';
  setState('idle', '没关系，打字也一样', msg);
  fallback.hidden = false; textInput.focus();
}
// 浏览器不允许后台持续收音：切到后台即结束会话，回来需再点一下（不宣传全天候监听）。
document.addEventListener('visibilitychange', () => { if (document.hidden && sessionOn) endSession(); });

talkBtn.addEventListener('click', () => {
  ensureAudio();
  if (state === 'playing') { stopPlayback(); return; }
  if (sessionOn) {
    if (state === 'speaking') { if (playAudio) { playAudio.pause(); playAudio = null; } stopSpeak(); speakSeq++; resumeListening(); return; }
    if (state === 'recognizing' || state === 'thinking') return;
    endSession(); return;
  }
  fallback.hidden = true;
  startSession();
});

fallback.addEventListener('submit', ev => {
  ev.preventDefault();
  const text = textInput.value.trim();
  if (!text) return;
  textInput.value = ''; fallback.hidden = true;
  handleUserText(text);
});

// ---- 家人提醒回执 / 留言 ----
function relTime(iso) {
  if (!iso) return '';
  const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function renderFeed(data) {
  feed.replaceChildren();
  if (data.alert_speech) {
    const card = el('div', 'feed-card feed-alert');
    card.appendChild(el('p', 'feed-text', data.alert_speech));
    if (data.alert_created_at) card.appendChild(el('p', 'feed-time', relTime(data.alert_created_at)));
    feed.appendChild(card);
  }
  for (const m of data.inbox || []) {
    const card = el('div', 'feed-card feed-inbox');
    card.appendChild(el('p', 'feed-text', `${m.from}给您留了话`));
    const btn = el('button', 'btn btn-ghost', '▶ 听一听');
    btn.addEventListener('click', () => { ensureAudio(); playMessage(m); });
    card.appendChild(btn);
    feed.appendChild(card);
  }
  for (const t of (data.done_tasks || []).slice(0, 1)) {
    const card = el('div', 'feed-card');
    card.appendChild(el('p', 'feed-text', `家人办好了：${t.content}`));
    if (t.note) card.appendChild(el('p', 'feed-text', `说明：${t.note}`));
    if (t.done_at) card.appendChild(el('p', 'feed-time', relTime(t.done_at)));
    feed.appendChild(card);
  }
}

// P20：播放留言时进入 playing 状态——状态栏/按钮/字幕三通道同步，大按钮可停止，播完自动复位。
// P25：播放前走 /elder/audio/{id}/download，记录 play_audio 留痕并标记已听。
let currentAudio = null;
async function playMessage(m) {
  stopSpeak(); speakSeq++;
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  setState('playing', `正在听${m.from}的话`, '再点一下大按钮，可以停止');
  showCaption(m.from, '留言播放中…');
  chime(520, 0.12);
  let url = m.url;
  try { const d = await api('GET', `/elder/audio/${m.id}/download`); url = d.url || d; } catch { /* 留痕失败仍用预签名 URL 播放 */ }
  if (state !== 'playing') return; // 取 URL 期间已被停止
  const a = new Audio(url);
  currentAudio = a;
  const end = () => { if (currentAudio === a) stopPlayback(); };
  a.onended = end; a.onerror = end;
  a.play().catch(end);
}
function stopPlayback() {
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  sessionOn ? resumeListening() : finishSpeaking();
}

async function pollStatus(force) {
  try {
    const data = await api('GET', '/elder/status');
    renderFeed(data);
    // 仅当后端标记"未播报过当前状态"时入队；idle 自动补播，忙时排队不丢（P03/P04）。
    if (data.alert_speech && data.alert_speech_new) {
      enqueueSpeech(data.alert_speech_key, data.alert_speech, data.alert_id);
    }
    // 新家属留言：提示音+播报"给您留了话"+自动放录音，卧床长辈无需看屏幕也能感知。
    for (const m of (data.inbox || [])) {
      enqueueSpeech(`inbox:${m.id}`, `${m.from}给您留了话，我放给您听。`, null, m);
    }
    // P3：到点提醒语音播报。
    for (const r of (data.reminders || [])) {
      enqueueSpeech(`rem:${r.id}`, `到点了，提醒您：${r.content}`, null);
    }
    return !!data.alert_id;
  } catch (e) {
    // P10：令牌被撤销/过期 → 显式断连提示并回到配对页，不再静默空转。
    if (e.status === 401 || e.status === 403) { showDisconnected(); return false; }
    return false; /* 离线静默，下次心跳重试 */
  }
}

function showDisconnected() {
  if (heartbeat) clearTimeout(heartbeat);
  stopSpeak(); speakSeq++;
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  clearSession();
  main.hidden = true; pairGate.hidden = false;
  $('joinMsg').textContent = '和家人的连接断开了，请家人重新生成配对码再连一次。';
  $('joinMsg').className = 'gate-msg err';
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
$('joinBtn').addEventListener('click', () => { ensureAudio(); join(); });
$('pairInput').addEventListener('keydown', e => { if (e.key === 'Enter') join(); });

function enterMain() {
  pairGate.hidden = true; main.hidden = false;
  $('modeBadge').textContent = '床头陪伴 · 已连家人';
  setState('idle', '想聊聊天，就点一下', '点一下，开口说话就行');
  scheduleHeartbeat(0);
}
// P06：有提醒时 3s 短轮询（家属确认 ≤5s 传回床头），平静时 15s。心跳同时驱动升级链。
function scheduleHeartbeat(delay) {
  if (heartbeat) clearTimeout(heartbeat);
  heartbeat = setTimeout(async () => { const active = await pollStatus(false); scheduleHeartbeat(active ? 3000 : 15000); }, delay);
}

// ---- 设置 ----
const settings = $('settings');
$('gearBtn').addEventListener('click', () => { $('logPanel').hidden = true; $('feelPanel').hidden = true; $('replyRecMsg').textContent = ''; settings.showModal(); });
$('closeSettings').addEventListener('click', () => settings.close());
$('rePairBtn').addEventListener('click', async () => {
  // P15：先撤销旧 token，旧设备即刻失效，再回到配对页。
  try { await api('POST', '/elder/revoke'); } catch { /* 离线也允许本地解绑 */ }
  clearSession(); settings.close(); stopSpeak(); speakSeq++; if (currentAudio) { currentAudio.pause(); currentAudio = null; } if (heartbeat) clearTimeout(heartbeat);
  main.hidden = true; pairGate.hidden = false; $('pairInput').value = '';
  $('joinMsg').textContent = '已断开旧连接，请输入新的配对码。'; $('joinMsg').className = 'gate-msg ok';
});
$('logBtn').addEventListener('click', async () => {
  const panel = $('logPanel'); panel.hidden = false; panel.replaceChildren(el('p', 'feed-text', '加载中…'));
  try {
    const d = await api('GET', '/elder/access-log');
    panel.replaceChildren();
    if (!d.logs.length) panel.appendChild(el('p', 'feed-text', '还没有人看过您的记录。'));
    panel.appendChild(el('p', 'feed-time', '按人汇总，最多 10 位；只留最近一次时间。'));
    for (const l of d.logs) {
      const when = new Date(l.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      panel.appendChild(el('p', 'log-line', `${l.who}（${l.role === 'elder' ? '您' : '家人'}）· 最近 ${when} · ${actionLabel(l.action)} · 共 ${l.count} 次`));
    }
  } catch { panel.replaceChildren(el('p', 'feed-text', '暂时加载不出来。')); }
});
function actionLabel(a) {
  return ({ view_overview: '看了陪伴简报', view_alert: '看了提醒', ack_alert: '确认了提醒', play_audio: '听了留言', export: '导出了记录', delete_record: '删除了记录', delete_audio: '删除了留言', done_task: '办完了需求' })[a] || a;
}
$('feelBtn').addEventListener('click', () => { $('feelPanel').hidden = false; });
async function feel(rating) {
  try { await api('POST', '/elder/feedback', { rating }); $('feelMsg').textContent = '记下了，谢谢您。'; $('feelMsg').className = 'gate-msg ok'; }
  catch { $('feelMsg').textContent = '没记上，稍后再试。'; $('feelMsg').className = 'gate-msg err'; }
}
$('feelUp').addEventListener('click', () => feel('up'));
$('feelDown').addEventListener('click', () => feel('down'));

// P24：长辈语音回复（双向留言）。点一下开始，再点一下发送，走 /elder/audio/init|complete。
let replyRecorder = null, replyChunks = [], replyStart = 0;
const replyRecBtn = $('replyRecBtn'), replyRecMsg = $('replyRecMsg');
async function startReplyRec() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { replyRecMsg.textContent = '此浏览器不支持录音，请用 Chrome。'; replyRecMsg.className = 'gate-msg err'; return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    replyChunks = []; replyStart = Date.now();
    replyRecorder = new MediaRecorder(stream);
    replyRecorder.ondataavailable = e => { if (e.data.size) replyChunks.push(e.data); };
    replyRecorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const duration = Math.round((Date.now() - replyStart) / 1000);
      const blob = new Blob(replyChunks, { type: replyRecorder.mimeType || 'audio/webm' });
      await uploadReply(blob, duration);
    };
    replyRecorder.start();
    replyRecBtn.textContent = '⏹ 再点一下发送';
    replyRecMsg.textContent = '正在录音…最长 30 秒'; replyRecMsg.className = 'gate-msg';
    setTimeout(() => { if (replyRecorder?.state === 'recording') stopReplyRec(); }, 30000);
  } catch { replyRecMsg.textContent = '没法用麦克风，请检查权限。'; replyRecMsg.className = 'gate-msg err'; }
}
function stopReplyRec() { if (replyRecorder?.state === 'recording') replyRecorder.stop(); replyRecBtn.textContent = '🎙 给家人回句话'; }
replyRecBtn.addEventListener('click', () => { ensureAudio(); if (replyRecorder?.state === 'recording') stopReplyRec(); else startReplyRec(); });
async function uploadReply(blob, duration) {
  if (duration < 1) { replyRecMsg.textContent = '太短了，再说一句吧。'; replyRecMsg.className = 'gate-msg err'; return; }
  try {
    replyRecMsg.textContent = '正在发送…'; replyRecMsg.className = 'gate-msg';
    const init = await api('POST', '/elder/audio/init', { duration: Math.min(duration, 30) });
    const put = await fetch(init.url, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob });
    if (!put.ok) throw new Error('upload_failed');
    await api('POST', '/elder/audio/complete', { id: init.id });
    replyRecMsg.textContent = '回话已发出，家人打开就能看到。'; replyRecMsg.className = 'gate-msg ok';
  } catch (e) { replyRecMsg.textContent = e.code === 'invalid_upload' ? '录音格式不支持，换个浏览器试试。' : '发送失败，稍后再试。'; replyRecMsg.className = 'gate-msg err'; }
}

// P26：隐私面板——看自己的话，改可见性（私密/家人留意/可分享），删单条。
const VIS_LABEL = { private: '只有我自己', care: '家人留意', shared: '可分享给家人' };
const VIS_NEXT = { private: 'care', care: 'shared', shared: 'private' };
$('privacyBtn').addEventListener('click', async () => {
  $('privacyDialog').showModal();
  const panel = $('privacyPanel'); panel.replaceChildren(el('p', 'feed-text', '加载中…'));
  await loadPrivacy();
});
$('closePrivacy').addEventListener('click', () => $('privacyDialog').close());
async function loadPrivacy() {
  const panel = $('privacyPanel');
  try {
    const d = await api('GET', '/elder/messages');
    panel.replaceChildren();
    panel.appendChild(el('p', 'feed-text', '您说过的话，可以自己决定给谁看、或删掉。'));
    if (!d.messages.length) { panel.appendChild(el('p', 'log-line', '还没有记录。')); return; }
    for (const m of d.messages) {
      const row = el('div', 'set-panel');
      row.appendChild(el('p', 'feed-text', m.text));
      row.appendChild(el('p', 'feed-time', `${relTime(m.created_at)} · ${VIS_LABEL[m.visibility] || m.visibility}`));
      const vis = el('button', 'btn btn-ghost btn-sm', `改为：${VIS_LABEL[VIS_NEXT[m.visibility]]}`);
      vis.addEventListener('click', async () => {
        vis.disabled = true;
        try { await api('POST', '/elder/visibility', { message_id: m.id, visibility: VIS_NEXT[m.visibility] }); await loadPrivacy(); }
        catch { vis.disabled = false; }
      });
      const del = el('button', 'btn btn-danger btn-sm', '删除这条');
      let armed = false;
      del.addEventListener('click', async () => {
        if (!armed) { armed = true; del.textContent = '再点一下确认删除'; setTimeout(() => { armed = false; del.textContent = '删除这条'; }, 3000); return; }
        del.disabled = true;
        try { await api('POST', '/elder/forget', { message_id: m.id }); await loadPrivacy(); }
        catch { del.disabled = false; armed = false; del.textContent = '删除这条'; }
      });
      const actions = el('div', 'feel-row'); actions.append(vis, del);
      row.appendChild(actions);
      panel.appendChild(row);
    }
  } catch { panel.replaceChildren(el('p', 'feed-text', '暂时加载不出来。')); }
}

// P19：字号/语速开关，真正写入 --site-type 与朗读语速，并持久化。
function wirePref(btnId, key) {
  const btn = $(btnId);
  const sync = () => { const on = !!loadPrefs()[key]; btn.setAttribute('aria-pressed', String(on)); btn.textContent = on ? '开' : '关'; };
  btn.addEventListener('click', () => { const p = loadPrefs(); p[key] = !p[key]; savePrefs(p); applyPrefs(p); sync(); });
  sync();
}
wirePref('largeTextBtn', 'largeText');
wirePref('slowSpeechBtn', 'slowSpeech');

// ---- 启动 ----
if ('speechSynthesis' in window) window.speechSynthesis.getVoices();
applyPrefs(loadPrefs());
useSession('elder');
const session = loadSession();
if (session?.token && session.role === 'elder') enterMain();
else { pairGate.hidden = false; }