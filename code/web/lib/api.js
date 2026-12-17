// 声寻前端共享客户端。同源调用，token 存设备本地，老人零登录。
// 安全：所有用户数据用 textContent 渲染，绝不 innerHTML 拼接（防 XSS）。
const BASE = '/functions/v1/app/api';
// P10：长辈端与家属端会话分键，同一浏览器可分别登录两端，互不覆盖。
const KEYS = { elder: 'voicecare_elder', family: 'voicecare_family', caregiver: 'voicecare_family' };
const LEGACY = 'voicecare_session';
let activeKey = LEGACY;

// 页面启动时声明角色，选定会话键；旧单键会话按角色一次性迁移。
export function useSession(role) {
  activeKey = KEYS[role] || LEGACY;
  if (!localStorage.getItem(activeKey)) {
    try {
      const old = JSON.parse(localStorage.getItem(LEGACY) || 'null');
      if (old && (KEYS[old.role] || LEGACY) === activeKey) {
        localStorage.setItem(activeKey, JSON.stringify(old));
        localStorage.removeItem(LEGACY); // 一次性迁移，移除旧单键，避免退出后被重新迁移
      }
    } catch { /* ignore */ }
  }
}
export function loadSession() {
  try { return JSON.parse(localStorage.getItem(activeKey) || 'null'); } catch { return null; }
}
export function saveSession(s) { localStorage.setItem(KEYS[s.role] || activeKey, JSON.stringify(s)); }
export function clearSession() { localStorage.removeItem(activeKey); }

export async function api(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const t = token || loadSession()?.token;
  if (t) { headers['Authorization'] = `Bearer ${t}`; headers['X-App-Token'] = t; } // 公网网关剥离 Authorization，应用 token 走 X-App-Token
  const res = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) { const e = new Error(data?.error || 'request_failed'); e.status = res.status; e.code = data?.error; throw e; }
  return data;
}

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));

// P19：字号/语速偏好，真正写入 --site-type，朗读语速随之变化。两端共用同一份偏好。
export function loadPrefs() { try { return JSON.parse(localStorage.getItem('voicecare_prefs') || '{}'); } catch { return {}; } }
export function savePrefs(p) { localStorage.setItem('voicecare_prefs', JSON.stringify(p)); }
export function applyPrefs(p) { document.documentElement.style.setProperty('--site-type', p.largeText ? '1.25' : '1'); }

// 浏览器朗读（路线 B 基线）。无 TTS 时静默降级，回调仍触发。
export function speak(text, onDone) {
  if (!('speechSynthesis' in window) || !text) { onDone?.(); return; }
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const rate = loadPrefs().slowSpeech ? 0.7 : 0.92;
    u.lang = 'zh-CN'; u.rate = rate;
    const zh = window.speechSynthesis.getVoices().filter(v => /zh|Chinese/i.test(v.lang + v.name));
    if (zh.length) u.voice = zh[0];
    let fired = false;
    const done = () => { if (!fired) { fired = true; onDone?.(); } };
    u.onend = done; u.onerror = done;
    window.speechSynthesis.speak(u);
    setTimeout(done, Math.max(6000, text.length * (rate < 0.8 ? 380 : 280)));
  } catch { onDone?.(); }
}
export function stopSpeak() { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); }

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}