// 语音链路：识别优先走 qwen-audio-3.1-asr-flash-streaming（WebSocket 流式，免费额度最大），
// WS 失败再回退 qwen3-asr-flash（HTTP 批量）；两者都失败返回 null，调用方降级（重听/打字）。
// 合成 qwen3-tts-flash 走 HTTP。密钥仅服务端持有。原生接口与 compatible-mode 不同 host，
// Token Plan 专属地址不支持这些模型，故固定通用地址。
const NATIVE = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const ASR_WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const ASR_STREAM_MODEL = 'qwen-audio-3.1-asr-flash-streaming';

function toB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// 错误分类：欠费/密钥失效 → quota；限流 → throttled；其余（5xx/超时/网络）→ server。
// 老人端据此区分文案：额度问题如实告知并切打字，不再无限"没听清"。
export type AsrErrorKind = 'quota' | 'throttled' | 'server' | null;
export interface AsrResult { text: string | null; error: AsrErrorKind }
function classifyStatus(status?: number, code?: string): AsrErrorKind {
  const c = String(code || '');
  // 先判限流再判欠费：Throttling.RateQuota 等码同时含 "quota"，顺序反了会误归欠费。
  if (status === 429 || /throttl|ratelimit|ratequota|limit|flow/i.test(c)) return 'throttled';
  if (status === 401 || status === 403 || /arrearage|allocat|insufficient|accessdenied|unpaid/i.test(c)) return 'quota';
  return 'server';
}

// 流式识别一段完整音频：run-task → 推二进制 → finish-task → 收最终句子。
// text='' 表示识别成功但无人声（有效空结果）；text=null 表示失败，error 给出类别。
function asrViaWebSocket(opts: {
  apiKey: string; audio: Uint8Array; wsImpl?: any; timeoutMs?: number;
}): Promise<AsrResult> {
  return new Promise(resolve => {
    const WS = opts.wsImpl ?? globalThis.WebSocket;
    if (!opts.apiKey || !opts.audio?.length || typeof WS !== 'function') return resolve({ text: null, error: 'server' });
    let settled = false;
    const finish = (v: AsrResult) => { if (!settled) { settled = true; try { ws.close(); } catch { /* ignore */ } resolve(v); } };
    const timer = setTimeout(() => finish({ text: null, error: 'server' }), opts.timeoutMs || 15000);
    let ws: any;
    try { ws = new WS(ASR_WS_URL, { headers: { authorization: `Bearer ${opts.apiKey}` } }); }
    catch { clearTimeout(timer); return resolve({ text: null, error: 'server' }); }
    const taskId = crypto.randomUUID();
    let sentences: string[] = [];
    ws.onopen = () => ws.send(JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio', task: 'asr', function: 'recognition',
        model: ASR_STREAM_MODEL, parameters: { format: 'wav', sample_rate: 16000 }, input: {},
      },
    }));
    ws.onmessage = (ev: any) => {
      let m: any; try { m = JSON.parse(String(ev.data)); } catch { return; }
      const event = m?.header?.event;
      if (event === 'task-started') {
        // 分块推送（64KB/块，微间隔防发送缓冲溢出），随后结束任务等待最终结果。
        (async () => {
          for (let off = 0; off < opts.audio.length; off += 65536) {
            if (settled) return;
            ws.send(opts.audio.slice(off, off + 65536));
            await new Promise(r => setTimeout(r, 5));
          }
          if (!settled) ws.send(JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } }));
        })();
      } else if (event === 'result-generated') {
        const s = m?.payload?.output?.sentence;
        if (s?.sentence_end && s.text) sentences.push(String(s.text));
      } else if (event === 'task-finished') {
        clearTimeout(timer);
        finish({ text: sentences.join('').trim(), error: null });
      } else if (event === 'task-failed') {
        clearTimeout(timer);
        // WS 侧欠费/限流不再消耗 HTTP 回退额度：直接带类别返回，由调用方决定是否回退。
        finish({ text: null, error: classifyStatus(undefined, m?.header?.error_code || m?.header?.error_message) });
      }
    };
    ws.onerror = () => { clearTimeout(timer); finish({ text: null, error: 'server' }); };
  });
}

async function asrViaHttp(opts: {
  apiKey: string; audioB64: string; mime?: string; fetchImpl?: typeof fetch; timeoutMs?: number;
}): Promise<AsrResult> {
  if (!opts.apiKey || !opts.audioB64) return { text: null, error: 'server' };
  const f = opts.fetchImpl || fetch;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
    const res = await f(NATIVE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: 'qwen3-asr-flash',
        input: { messages: [{ role: 'user', content: [{ audio: `data:${opts.mime || 'audio/wav'};base64,${opts.audioB64}` }] }] },
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      let code = '';
      try { code = String((await res.json())?.code || ''); } catch { /* ignore */ }
      return { text: null, error: classifyStatus(res.status, code) };
    }
    const j = await res.json();
    const blocks = j?.output?.choices?.[0]?.message?.content;
    const text = Array.isArray(blocks) ? blocks.map((b: any) => b?.text || '').join('').trim() : '';
    return { text: text || '', error: null };
  } catch {
    return { text: null, error: 'server' };
  }
}

export async function dashscopeAsr(opts: {
  apiKey: string; audioB64: string; mime?: string; fetchImpl?: typeof fetch; wsImpl?: any; timeoutMs?: number;
}): Promise<AsrResult> {
  if (!opts.apiKey || !opts.audioB64) return { text: null, error: 'server' };
  let bytes: Uint8Array | null = null;
  try { bytes = Uint8Array.from(atob(opts.audioB64), c => c.charCodeAt(0)); } catch { bytes = null; }
  const streamed = await asrViaWebSocket({ apiKey: opts.apiKey, audio: bytes!, wsImpl: opts.wsImpl, timeoutMs: opts.timeoutMs });
  if (streamed.text !== null) return streamed;
  // WS 欠费/限流时不再打 HTTP（同一账户额度问题，省调用）；网络/服务类错误才回退 HTTP 批量。
  if (streamed.error === 'quota' || streamed.error === 'throttled') return streamed;
  return asrViaHttp(opts);
}

export async function dashscopeTts(opts: {
  apiKey: string; text: string; voice?: string; fetchImpl?: typeof fetch; timeoutMs?: number;
}): Promise<{ mime: string; b64: string } | null> {
  if (!opts.apiKey || !opts.text) return null;
  const f = opts.fetchImpl || fetch;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
    const res = await f(NATIVE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({ model: 'qwen3-tts-flash', input: { text: opts.text.slice(0, 400), voice: opts.voice || 'Cherry' } }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = await res.json();
    const url = j?.output?.audio?.url;
    if (!url) return null;
    // 结果 URL 为 http OSS，https 页面直接播放会被混合内容拦截 → 服务端取回再下发。
    const audio = await f(url);
    if (!audio.ok) return null;
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (!bytes.length) return null;
    return { mime: audio.headers.get('content-type') || 'audio/wav', b64: toB64(bytes) };
  } catch {
    return null;
  }
}