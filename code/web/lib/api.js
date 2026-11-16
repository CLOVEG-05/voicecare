// 声寻前端共享客户端。同源调用，token 存设备本地，老人零登录。
// 安全：所有用户数据用 textContent 渲染，绝不 innerHTML 拼接（防 XSS）。
const BASE = '/functions/v1/app/api';
const KEY = 'voicecare_session';

export function loadSession() {
  try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; }
}
export function saveSession(s) { localStorage.setItem(KEY, JSON.stringify(s)); }
export function clearSession() { localStorage.removeItem(KEY); }

export async function api(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const t = token || loadSession()?.token;
  if (t) headers['Authorization'] = `Bearer ${t}`;
  const res = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) { const e = new Error(data?.error || 'request_failed'); e.status = res.status; e.code = data?.error; throw e; }
  return data;
}

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));

// 浏览器朗读（路线 B 基线）。无 TTS 时静默降级，回调仍触发。
export function speak(text, onDone) {
  if (!('speechSynthesis' in window) || !text) { onDone?.(); return; }
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN'; u.rate = 0.92;
    const zh = window.speechSynthesis.getVoices().filter(v => /zh|Chinese/i.test(v.lang + v.name));
    if (zh.length) u.voice = zh[0];
    let fired = false;
    const done = () => { if (!fired) { fired = true; onDone?.(); } };
    u.onend = done; u.onerror = done;
    window.speechSynthesis.speak(u);
    setTimeout(done, Math.max(6000, text.length * 280));
  } catch { onDone?.(); }
}
export function stopSpeak() { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); }

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}