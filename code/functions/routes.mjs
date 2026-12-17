// 声寻后端路由。application() 注入依赖，便于本地夹具测试；index.ts 保留 Deno.serve。
// 鉴权：应用自有 token（配对发放），Function 校验 token + 家庭隔离。老人零登录。
import { ruleTriage, finalize } from './triage.ts';
import { newToken, sha256Hex, requireMember, requireRole, expiryFor } from './auth.ts';
import { advanceEscalations, familyContacts, elderAlertSpeech } from './escalation.ts';
import { naturalReply } from './qca.ts';
import { dashscopeReply, dashscopeClassify } from './llm.ts';
import { dashscopeAsr, dashscopeTts } from './voice.ts';
import { QCA_ORIGIN, CRON_KEY, DASHSCOPE_API_KEY, DASHSCOPE_BASE_URL, DASHSCOPE_MODEL } from './config.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isUuid = v => typeof v === 'string' && UUID.test(v);
const nowIso = () => new Date().toISOString();
const AUDIO_TYPES = ['audio/webm', 'audio/mp4', 'audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/x-m4a'];
// P11：家庭恢复码（创建时一次性展示，哈希落库）。48bit 熵，分组便于抄写。
const newRecoveryCode = () => {
  const bytes = new Uint8Array(6); crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g).join('-');
};
const normRecovery = s => String(s || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();

// P29：L0/L1 自然回复按场景分支（规则兜底，模型腿 P01 待接入）。
// L2/L3 与 L1 急用仍走规则安全话术，不在此降级。
const L1_SCENE = {
  water: '好，想喝水是吧，我记下了。要现在叫家人帮您倒吗？',
  turn: '好，想翻个身舒服点，我记下了。要现在叫家人来帮您吗？',
  toilet: '好，我记下了。要现在叫家人来扶您去吗？',
  temp: '好，我记下了。要现在叫家人帮您调一调吗？',
  meds: '好，药的事我记下了，这个要紧。要现在叫家人吗？',
  fetch: '好，我记下了。要现在叫家人帮您拿吗？',
  shop: '好，买东西的事我记下了。要现在叫家人帮您安排吗？',
  eat: '好，想吃饭是吧，我记下了。您别饿着，我这就告诉家人。要现在叫家人给您弄点吃的吗？',
  rest: '好，我记下了。您慢慢来，不着急。要现在叫家人来扶您吗？',
  ask: '好，我记下了。您别急，我告诉家人。要现在叫家人来帮您吗？',
  // P3：系统做不到的事诚实说明，并给家人协助出口
  phone: '好，想打电话是吧。我这儿拨不了号，我记下来让家人帮您拨，好吗？',
  miss: '想孩子了是吧，我懂。我这儿没法帮您拨电话，我可以告诉家人，让他们给您打个电话过来，或者给您留句话，好吗？',
  music: '想听点儿声音是吧。我这儿放不了音乐，我让家人帮您放，好吗？',
  tv: '好，电视的事我记下了。我这儿遥控不了电视，让家人帮您开，好吗？',
  walk: '想出去走走是好事。我扶不了您，我让家人回来陪您走，好吗？',
  wash: '好，我记下了。我这儿够不着水，让家人帮您打盆温水，好吗？',
};
// P3：提醒时间解析（相对/命名/整点），解析不到则追问一次。
function parseDue(text) {
  const now = new Date();
  let m = text.match(/(\d+)\s*(分钟|小时|个钟头)后/);
  if (m) { const n = Number(m[1]); const ms = m[2] === '分钟' ? n * 60000 : n * 3600000; return { due: new Date(now.getTime() + ms).toISOString(), label: `${n}${m[2] === '个钟头' ? '小时' : m[2]}后` }; }
  if (/半小时后/.test(text)) return { due: new Date(now.getTime() + 1800000).toISOString(), label: '半小时后' };
  for (const [w, h] of [['早上', 8], ['中午', 12], ['下午', 15], ['晚上', 18]]) {
    if (text.includes(w)) { const d = new Date(now); d.setHours(h, 0, 0, 0); if (d <= now) d.setDate(d.getDate() + 1); return { due: d.toISOString(), label: w }; }
  }
  m = text.match(/(\d{1,2})\s*点/);
  if (m) { const h = Number(m[1]) % 24; const d = new Date(now); d.setHours(h, 0, 0, 0); if (d <= now) d.setDate(d.getDate() + 1); return { due: d.toISOString(), label: `${h}点` }; }
  return null;
}
const CANCEL_RE = /不用了|不需要了|不麻烦了|别麻烦了|算了|我自己来|取消/;

// 能力诚实护栏（句级判定）：小暖真实能力=说话陪伴、语音提醒、记录、告诉家人。
// 句中出现动手/操作设备的承诺、主语是小暖、且未归因家人 → 判虚假承诺，弃用模型回复回退诚实场景话术。
// 归因家人（"叫家人帮您倒杯温水"）或无"我/小暖"主语（"要不要现在叫家人…"）不算虚假，避免误伤真实功能。
const HANDS_RE = /(掖|扶着?|倒(杯|水|点|一|茶)|端(来|过来|杯|碗)|拿(过来|来|给)|取(来|过来)|放(到|在|床头|桌上|首|个|点|一段)|盖(上|好|被子)|铺|喂|穿(上|好|衣)|脱(掉|下)|擦(身|脸|手)|洗(脚|脸|手)|烧(水|点)|煮|开(灯|电视|窗|门|空调)|关(灯|电视|窗|门|空调)|拨(号|个|电话)|打(个|电话)|调(音量|温度|个台|台)|换(个|台)|播放|放(音乐|曲子|歌|戏|广播|收音机)|买(点|些|菜|药)|去(拿|买|做|倒|开|关))/;
const SELF_RE = /(我|小暖)/;
const FAMILY_ATTR_RE = /(家人|孩子|女儿|儿子|闺女|儿媳|女婿|老伴|护工|他们|她们)/;
const LEGACY_PROMISE_RE = /我帮您(拿|放|倒|开|关|买|做|看|瞅|扶|拨|打)|我去给您|搭把手|我守着您|我看着您/;
function falsePromise(text) {
  if (!text) return false;
  if (LEGACY_PROMISE_RE.test(text)) return true;
  for (const s of String(text).split(/[。！？!?；;\n]/)) {
    if (HANDS_RE.test(s) && SELF_RE.test(s) && !FAMILY_ATTR_RE.test(s)) return true;
  }
  return false;
}

function sceneReply(result, text) {
  if (result.level === 'L1') {
    if (result.urgent) return null; // 急：保留"我这就叫人"
    return L1_SCENE[result.rule_hit] || '好，我记下了。要现在叫家人吗？';
  }
  if (result.level === 'L0') {
    if (result.safety_reply) return null; // 缓解保留关注等已有话术
    if (result.relief) return '好点了就好，我也放心些。要是又难受，您一定吱一声。想聊点什么，我都在。';
    if (result.visibility === 'shared') return '好，这话我会带给家人。您还有想说的吗？';
    if (result.visibility === 'care') return '嗯，我记着了，也会让家人留意。您慢慢说，我听着。';
    if (/你好|您好|早上好|晚上好|在吗|在不在/.test(text)) return '我在呢，您慢慢说，我听着。今天感觉怎么样？';
    if (/谢谢|多谢|辛苦/.test(text)) return '不客气，能陪着您我也高兴。您要是想聊点什么，我都在。';
    if (/无聊|孤单|没意思|闷/.test(text)) return '我陪着您呢，咱不着急。您要是想家人了，跟我说一声"想孩子了"，我就帮您告诉家人，让他们给您回个话，好吗？';
    return '我在呢，您慢慢说，我听着。今天过得怎么样？';
  }
  return null;
}

export function application({ db, storage, BackendError, config = {} }) {
  const fail = (code, status) => { throw new BackendError(code, status); };
  const rows = r => { if (r.error) fail('service_unavailable', 503); return r.data; };

  async function input(request, limit = 8192) {
    if (!request.headers.get('content-type')?.startsWith('application/json')) fail('invalid_input', 400);
    const reader = request.body?.getReader(); if (!reader) fail('invalid_input', 400);
    let size = 0; const chunks = [];
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > limit) { await reader.cancel(); fail('payload_too_large', 413); } chunks.push(value); }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size); let off = 0; for (const c of chunks) { bytes.set(c, off); off += c.length; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail('invalid_input', 400); }
  }

  async function logAccess(familyId, memberId, action, target) {
    await db.from('access_log').insert({ id: crypto.randomUUID(), family_id: familyId, member_id: memberId, action, target: target || '', created_at: nowIso() });
    // 限存：每家庭只留最近 100 条访问留痕，避免后台无限增长。
    const ids = rows(await db.from('access_log').select('id').eq('family_id', familyId).order('created_at', { ascending: true }).limit(300)) || [];
    if (ids.length > 100) for (const old of ids.slice(0, ids.length - 100)) await db.from('access_log').delete().eq('id', old.id).select('id');
  }

  // P14：限流按 IP/码分桶，10 分钟窗口，避免全局连坐。读取当前窗口计数。
  async function failWindow(key) {
    const raw = rows(await db.from('app_config').select('value').eq('key', key).limit(1))?.[0]?.value;
    let w = { count: 0, start: Date.now() };
    try { if (raw) w = JSON.parse(raw); } catch { /* reset */ }
    if (Date.now() - w.start > 600000) w = { count: 0, start: Date.now() };
    return w;
  }
  async function bumpFail(key, w) {
    w.count++;
    await db.from('app_config').insertIfAbsent({ key, value: JSON.stringify(w) }, { onConflict: 'key' }).select('key');
    await db.from('app_config').update({ value: JSON.stringify(w) }).eq('key', key).select('key');
  }
  const clientIp = request => (request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'local').split(',')[0].trim().slice(0, 60);

  // ---- 提醒创建（分级 L2/L3 触发）----
  async function createAlert(familyId, elderMemberId, messageId, level, quote) {
    const contacts = await familyContacts(db, familyId);
    const first = contacts[0]?.name || '家人';
    const id = crypto.randomUUID();
    const sentAt = nowIso();
    rows(await db.from('alerts').insert({
      id, family_id: familyId, elder_member_id: elderMemberId, message_id: messageId, level, quote,
      status: 'sent', ack_action: null, acked_by: null,
      escalation_step: 0, escalated_to: first, elder_acked_key: null,
      next_escalation_at: new Date(Date.now() + 60000).toISOString(),
      sent_at: sentAt, delivered_at: null, viewed_at: null, confirmed_at: null, handled_at: null,
      created_at: sentAt,
    }).select('id'));
    return id;
  }

  // ---- 今日简报（纯规则，事实+原话；按分级结果排序，紧急/不适优先）----
  async function todayBrief(familyId) {
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const res = await db.from('messages')
      .select('id,text,visibility,created_at,role')
      .eq('family_id', familyId).eq('role', 'elder')
      .order('created_at', { ascending: false }).limit(200);
    const msgs = (res.data || []).filter(m => m.visibility !== 'private' && new Date(m.created_at) >= dayStart);
    if (!msgs.length) return { summary: '今天还没有需要关注的记录。', quotes: [], count: 0, levels: { L3: 0, L2: 0, L1: 0 } };
    // 分级结果：message_id → level（无 triage 记录则按可见性兜底）。
    const trRes = await db.from('triage').select('message_id,level,created_at')
      .eq('family_id', familyId).order('created_at', { ascending: false }).limit(200);
    const levelByMsg = new Map();
    for (const t of (trRes.data || [])) if (new Date(t.created_at) >= dayStart && !levelByMsg.has(t.message_id)) levelByMsg.set(t.message_id, t.level);
    const levelOf = m => levelByMsg.get(m.id) || (m.visibility === 'alert' ? 'L2' : m.visibility === 'care' ? 'L1' : 'L0');
    const levels = { L3: 0, L2: 0, L1: 0 };
    for (const m of msgs) { const lv = levelOf(m); if (lv in levels) levels[lv]++; }
    // 原话按严重度排序：L3 → L2 → L1 → 其余 care/shared，取前 3 条。
    const rank = { L3: 0, L2: 1, L1: 2, L0: 3 };
    const care = msgs.filter(m => m.visibility === 'care' || m.visibility === 'alert' || m.visibility === 'shared');
    const quotes = care.slice().sort((a, b) => rank[levelOf(a)] - rank[levelOf(b)]).slice(0, 3).map(m => m.text);
    const bits = [];
    if (levels.L3) bits.push(`${levels.L3} 条紧急呼救`);
    if (levels.L2) bits.push(`${levels.L2} 条身体不适`);
    if (levels.L1) bits.push(`${levels.L1} 条生活需求`);
    const summary = `今天互动 ${msgs.length} 次。` + (bits.length ? `其中${bits.join('、')}，建议优先留意。` : '暂无特别需要留意的事。');
    return { summary, quotes, count: msgs.length, levels };
  }

  // 长辈一句话的完整处理（打字与语音共用）：幂等→隐私指令→分级→回复→待办/提醒→留痕。
  async function processElderText(member, fid, text, clientMsgId, conversationIdIn) {
    const existing = rows(await db.from('messages').select('id').eq('family_id', fid).eq('client_msg_id', clientMsgId).limit(1))?.[0];
    if (existing) {
      const tr = rows(await db.from('triage').select('*').eq('message_id', existing.id).limit(1))?.[0];
      if (tr) return { ok: true, duplicate: true, reply: tr.reply, level: tr.level, followup: tr.followup, safety_reply: tr.safety_reply, alert_id: tr.alert_id, visibility: tr.visibility };
    }

    const pre = ruleTriage(text);
    if (pre.forget) return { ok: true, reply: '好，这句我不记。', level: 'L0', forgotten: true, visibility: 'private' };

    // 历史上下文按本设备长辈隔离（整改P0-2 附带）：多长辈家庭里，A 的躯体症状不得污染 B 的分级与对话。
    const myConvs = new Set((rows(await db.from('conversations').select('id').eq('family_id', fid).eq('member_id', member.id).limit(200)) || []).map(c => c.id));
    const histRes = await db.from('messages').select('text,conversation_id').eq('family_id', fid).eq('role', 'elder').order('created_at', { ascending: false }).limit(20);
    const history = (histRes.data || []).filter(m => myConvs.has(m.conversation_id)).slice(0, 3).map(m => m.text).reverse();

    // P3：需求撤销 / 补提醒时间，优先于本轮分级。
    const recentTasks = rows(await db.from('tasks').select('*').eq('family_id', fid).eq('elder_member_id', member.id).order('created_at', { ascending: false }).limit(5)) || [];
    const activeTasks = recentTasks.filter(t => ['open', 'await_time', 'confirmed'].includes(t.status));
    if (CANCEL_RE.test(text) && activeTasks.length) {
      const t = activeTasks[0];
      rows(await db.from('tasks').update({ status: 'cancelled', done_at: nowIso() }).eq('id', t.id).select('id'));
      return { ok: true, reply: '好，那这条我先撤了，家人那边也同步撤掉。您还有别的事吗？', level: 'L0', visibility: 'private', cancelled_task: t.id };
    }
    const awaiting = recentTasks.find(t => t.status === 'await_time');
    const dueNow = parseDue(text);
    if (awaiting && dueNow) {
      rows(await db.from('tasks').update({ status: 'open', due_at: dueNow.due }).eq('id', awaiting.id).select('id'));
      return { ok: true, reply: `好，${dueNow.label}我提醒您。到点我会说话叫您。`, level: 'L1', rule_hit: 'remind', visibility: 'care', reminder_set: true };
    }

    const rule = ruleTriage(text, history);
    // 语义分级：规则没报险时让模型理解字面之外的表达；只升不降、上限 L2（谨慎追问+家属留意）。
    let modelSug = null;
    const clsKey = config.dashscopeApiKey ?? DASHSCOPE_API_KEY;
    if (clsKey && (rule.level === 'L0' || rule.level === 'L1')) {
      const sug = await dashscopeClassify({
        apiKey: clsKey, text, history, fetchImpl: config.fetchImpl,
        model: config.dashscopeModel || DASHSCOPE_MODEL, baseUrl: config.dashscopeBaseUrl ?? DASHSCOPE_BASE_URL,
      });
      if (sug) modelSug = { level: sug.level === 'L3' ? 'L2' : sug.level, reason: sug.reason, confidence: 0.6, _modelL3: sug.level === 'L3' };
    }
    let result = finalize(modelSug, rule);
    if ((result.level === 'L2' || result.level === 'L3') && rule.level !== 'L2' && rule.level !== 'L3') {
      result = {
        ...result,
        visibility: 'alert',
        urgent: result.urgent || !!modelSug?._modelL3,
        followup: result.followup || '是哪里不舒服？什么时候开始的？现在身边有人吗？',
        safety_reply: result.safety_reply || '我记下了，也会让家人留意。要是越来越难受，别等，马上打 120。',
      };
    }

    let conversationId = isUuid(conversationIdIn) ? conversationIdIn : null;
    if (!conversationId) {
      conversationId = crypto.randomUUID();
      rows(await db.from('conversations').insert({ id: conversationId, family_id: fid, member_id: member.id, started_at: nowIso(), ended_at: null, channel: 'voice', qca_session_id: null }).select('id'));
    }
    const messageId = crypto.randomUUID();
    rows(await db.from('messages').insert({ id: messageId, conversation_id: conversationId, family_id: fid, client_msg_id: clientMsgId, role: 'elder', text, audio_path: null, visibility: result.visibility, created_at: nowIso() }).select('id'));

    // 回复：L2/L3 用规则安全话术；L0/L1 先场景分支，再模型自然回复（DashScope 优先，QCA 备选），失败回退规则。
    let reply = result.safety_reply;
    if ((result.level === 'L0' || result.level === 'L1') && result.rule_hit !== 'remind') {
      const scene = sceneReply(result, text);
      if (scene) reply = scene;
      const llmKey = config.dashscopeApiKey ?? DASHSCOPE_API_KEY;
      if (llmKey) {
        const natural = await dashscopeReply({
          // L1 只回应眼前需求，避免把上一轮话题混进来；L0 保留闲聊上下文。
          apiKey: llmKey, text, history: result.level === 'L1' ? [] : history, fetchImpl: config.fetchImpl,
          model: config.dashscopeModel || DASHSCOPE_MODEL, baseUrl: config.dashscopeBaseUrl ?? DASHSCOPE_BASE_URL,
          hint: result.level === 'L1'
            ? '老人刚提出生活需求；直接回应这一句，不要先聊别的。先接住，最后用一句话问要不要现在叫家人帮忙。只能称"家人"，不得用具体姓名或"小张"这类称呼。'
            : undefined,
        });
        // 确定性护栏：模型承诺自己做不到的动手/查看行为时弃用，回退诚实场景话术。
        if (natural && !falsePromise(natural)) {
          reply = result.level === 'L1' && !/家人|叫.{0,4}(孩子|女儿|儿子|闺女)/.test(natural)
            ? `${natural}\n要现在叫家人帮您吗？`
            : natural;
        }
      } else if (QCA_ORIGIN) {
        const conv = rows(await db.from('conversations').select('qca_session_id').eq('id', conversationId).limit(1))?.[0];
        const natural = await naturalReply({
          origin: QCA_ORIGIN, db, conversationId, text,
          getSession: async () => conv?.qca_session_id || null,
          setSession: async sid => { await db.from('conversations').update({ qca_session_id: sid }).eq('id', conversationId).select('id'); },
        });
        if (natural) reply = natural;
      }
    }
    if (!reply) reply = '我在呢。';

    let alertId = null;
    if (result.level === 'L1') {
      if (result.rule_hit === 'remind') {
        // 提醒是系统能自己做的事：到点由心跳语音播报；没给时间则追问一次。
        const d = parseDue(text);
        rows(await db.from('tasks').insert({ id: crypto.randomUUID(), family_id: fid, elder_member_id: member.id, type: 'remind', content: text, status: d ? 'open' : 'await_time', due_at: d ? d.due : null, note: null, done_by: null, done_at: null, created_at: nowIso() }).select('id'));
        reply = d ? `好，${d.label}我提醒您。到点我会说话叫您。` : '好，想让我什么时候提醒您？说"半小时后"或"晚上六点"都行。';
      } else {
        rows(await db.from('tasks').insert({ id: crypto.randomUUID(), family_id: fid, elder_member_id: member.id, type: result.rule_hit || 'need', content: text, status: 'open', due_at: null, note: null, done_by: null, done_at: null, created_at: nowIso() }).select('id'));
      }
    }
    if (result.level === 'L2' || result.level === 'L3') {
      alertId = await createAlert(fid, member.id, messageId, result.level, text);
    }

    rows(await db.from('triage').insert({ id: crypto.randomUUID(), message_id: messageId, family_id: fid, level: result.level, reason: result.reason, confidence: String(result.confidence ?? 0.5), rule_hit: result.rule_hit, reply, followup: result.followup, safety_reply: result.safety_reply, visibility: result.visibility, alert_id: alertId, created_at: nowIso() }).select('id'));
    rows(await db.from('messages').insert({ id: crypto.randomUUID(), conversation_id: conversationId, family_id: fid, client_msg_id: null, role: 'assistant', text: reply, audio_path: null, visibility: result.visibility, created_at: nowIso() }).select('id'));

    return { ok: true, reply, level: result.level, followup: result.followup, safety_reply: result.safety_reply, alert_id: alertId, visibility: result.visibility, conversation_id: conversationId, urgent: result.urgent };
  }

  return async ctx => {
    const request = ctx.request;
    const pathname = new URL(request.url).pathname;
    const match = pathname.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
    if (!match) fail('not_found', 404);
    const path = match[1] || '/';
    const method = request.method;

    if (path === '/api/health' && method === 'GET') return Response.json({ ok: true, service: 'voicecare' });

    // ===== 公开：创建家庭 / 配对绑定 =====
    if (path === '/api/family/create' && method === 'POST') {
      const body = await input(request);
      const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 40) : '';
      if (!name) fail('invalid_input', 400);
      const familyId = crypto.randomUUID(), memberId = crypto.randomUUID(), token = newToken();
      const recoveryCode = newRecoveryCode();
      rows(await db.from('families').insert({ id: familyId, name, recovery_hash: await sha256Hex(normRecovery(recoveryCode)), created_at: nowIso() }).select('id'));
      rows(await db.from('members').insert({
        id: memberId, family_id: familyId, role: 'family', name: body.member_name?.slice?.(0, 20) || '家人',
        token_hash: await sha256Hex(token), token_expires_at: expiryFor('family'), simple_mode: false, priority: 0, status: 'active', created_at: nowIso(),
      }).select('id'));
      return Response.json({ ok: true, token, family_id: familyId, member_id: memberId, recovery_code: recoveryCode }, { status: 201 });
    }

    // P11：凭恢复码找回家庭（换手机/清缓存/误退出）。限流防爆破，发新家属 token。
    if (path === '/api/family/recover' && method === 'POST') {
      const body = await input(request);
      const code = normRecovery(body?.code);
      if (code.length < 8) fail('invalid_input', 400);
      const ipKey = `recover_ip:${clientIp(request)}`;
      const w = await failWindow(ipKey);
      if (w.count >= 10) fail('rate_limited', 429);
      const fam = rows(await db.from('families').select('id,name').eq('recovery_hash', await sha256Hex(code)).limit(1))?.[0];
      if (!fam) {
        await bumpFail(ipKey, w);
        fail('invalid_code', 400);
      }
      const token = newToken();
      const given = typeof body?.member_name === 'string' ? body.member_name.trim().slice(0, 20) : '';
      // 找回=同一家人换设备：复用已有活跃家人成员发新 token，不新建（避免联系人/升级链重复）。
      const activeMembers = rows(await db.from('members').select('id,name,role,priority').eq('family_id', fam.id).eq('status', 'active').order('priority', { ascending: true }).limit(50)) || [];
      const existing = activeMembers.find(m => m.role === 'family' || m.role === 'caregiver');
      if (existing) {
        rows(await db.from('members').update({ token_hash: await sha256Hex(token), token_expires_at: expiryFor('family') }).eq('id', existing.id).select('id'));
        return Response.json({ ok: true, token, family_id: fam.id, member_id: existing.id, family_name: fam.name, role: existing.role, reused: true }, { status: 200 });
      }
      const memberId = crypto.randomUUID();
      const ms = rows(await db.from('members').select('role,priority').eq('family_id', fam.id).eq('status', 'active')) || [];
      const maxP = ms.filter(m => m.role === 'family' || m.role === 'caregiver').reduce((mx, m) => Math.max(mx, m.priority), -1);
      rows(await db.from('members').insert({
        id: memberId, family_id: fam.id, role: 'family', name: given || '家人',
        token_hash: await sha256Hex(token), token_expires_at: expiryFor('family'), simple_mode: false, priority: maxP + 1, status: 'active', created_at: nowIso(),
      }).select('id'));
      return Response.json({ ok: true, token, family_id: fam.id, member_id: memberId, family_name: fam.name, role: 'family' }, { status: 201 });
    }

    if (path === '/api/family/join' && method === 'POST') {
      const body = await input(request);
      const code = typeof body?.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) fail('invalid_input', 400);
      // P14：按 IP 与按配对码分别计数，只限制攻击来源，不连坐其他家庭。
      const ipKey = `join_ip:${clientIp(request)}`, codeKey = `join_code:${code}`;
      const ipW = await failWindow(ipKey), codeW = await failWindow(codeKey);
      if (ipW.count >= 20 || codeW.count >= 10) fail('rate_limited', 429);
      const found = rows(await db.from('pair_codes').select('code,family_id,expires_at,used,role,invite_name').eq('code', code).limit(1))?.[0];
      const valid = found && !found.used && new Date(found.expires_at).getTime() > Date.now();
      if (!valid) {
        await bumpFail(ipKey, ipW); await bumpFail(codeKey, codeW);
        fail('invalid_code', 400);
      }
      rows(await db.from('pair_codes').update({ used: true }).eq('code', code).select('code'));
      const memberId = crypto.randomUUID(), token = newToken();
      const role = found.role === 'family' ? 'family' : 'elder';
      let name = '长辈', priority = 99;
      if (role === 'family') {
        const given = typeof body?.member_name === 'string' ? body.member_name.trim().slice(0, 20) : '';
        name = given || found.invite_name || '家人';
        // 升级链顺序：接在现有家人/照护者之后（长辈 priority 99 不参与）。
        const ms = rows(await db.from('members').select('role,priority').eq('family_id', found.family_id).eq('status', 'active')) || [];
        const maxP = ms.filter(m => m.role === 'family' || m.role === 'caregiver').reduce((mx, m) => Math.max(mx, m.priority), -1);
        priority = maxP + 1;
      }
      rows(await db.from('members').insert({
        id: memberId, family_id: found.family_id, role, name,
        token_hash: await sha256Hex(token), token_expires_at: expiryFor(role), simple_mode: false, priority, status: 'active', created_at: nowIso(),
      }).select('id'));
      // 重配对续话：同一长辈换设备时，把旧（已撤销）长辈的会话迁到新成员，保留"我说过的话"。
      // 仅当恰好一位已撤销长辈时迁移，避免多长辈家庭误并他人记录。
      if (role === 'elder') {
        const revoked = rows(await db.from('members').select('id').eq('family_id', found.family_id).eq('role', 'elder').eq('status', 'revoked').limit(2)) || [];
        if (revoked.length === 1) {
          await db.from('conversations').update({ member_id: memberId }).eq('family_id', found.family_id).eq('member_id', revoked[0].id).select('id');
          await db.from('members').update({ status: 'merged' }).eq('id', revoked[0].id).select('id');
        }
      }
      const fam = rows(await db.from('families').select('name').eq('id', found.family_id).limit(1))?.[0];
      return Response.json({ ok: true, token, family_id: found.family_id, member_id: memberId, family_name: fam?.name || '', role }, { status: 201 });
    }

    // ===== 以下需鉴权 =====
    const member = await requireMember(db, request, BackendError);
    const fid = member.family_id;

    // ---- 家属端 ----
    if (path === '/api/family/pairing-code' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      // 无 body 默认生成长辈床头配对码；role=family 生成家人邀请码（进升级链）。
      let body = {};
      if (request.headers.get('content-type')?.startsWith('application/json')) { try { body = await input(request); } catch { body = {}; } }
      const role = body?.role === 'family' ? 'family' : 'elder';
      const inviteName = typeof body?.name === 'string' ? body.name.trim().slice(0, 20) : '';
      // P30：加密随机配对码，不可预测。
      const rnd = new Uint32Array(1); crypto.getRandomValues(rnd);
      const code = String(100000 + (rnd[0] % 900000));
      rows(await db.from('pair_codes').insert({ code, family_id: fid, role, invite_name: inviteName, expires_at: new Date(Date.now() + 600000).toISOString(), used: false, created_at: nowIso() }).select('code'));
      return Response.json({ ok: true, code, role, expires_in: 600 });
    }

    if (path === '/api/family/overview' && method === 'GET') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      await advanceEscalations(db, fid, BackendError);
      const alertsRes = await db.from('alerts').select('*').eq('family_id', fid).order('created_at', { ascending: false }).limit(50);
      const alerts = alertsRes.data || [];
      // 送达口径（P05）：无真实投递回执通道，sent 不因家属拉取而伪造为 delivered。
      // delivered 仅由真实回执驱动（当前无推送通道，故保持 sent，直到家属 view/ack）。
      await logAccess(fid, member.id, 'view_overview', '');
      const tasks = rows(await db.from('tasks').select('*').eq('family_id', fid).order('created_at', { ascending: false }).limit(50)) || [];
      const brief = await todayBrief(fid);
      const contacts = await familyContacts(db, fid);
      // P21：状态栏按未处理条数计算（已确认但未办完仍计入），空态不替老人下"没事"结论。
      const pending = alerts.filter(a => !a.handled_at);
      const unconfirmed = pending.filter(a => !a.confirmed_at).length;
      const confirmedOpen = pending.filter(a => a.confirmed_at).length;
      const parts = [];
      if (unconfirmed) parts.push(`${unconfirmed} 条待确认`);
      if (confirmedOpen) parts.push(`${confirmedOpen} 条已确认待办完`);
      const statusLine = parts.length ? `有 ${parts.join('、')}` : '暂时没有新提醒（不代表长辈没有需求）';
      // P24：留言记录（家属→长辈 / 长辈→家属），含已听状态。
      const audioRes = await db.from('audio_files').select('id,member_id,kind,duration,played_at,created_at').eq('family_id', fid).eq('status', 'ready').order('created_at', { ascending: false }).limit(30);
      const audio = [];
      for (const f of (audioRes.data || [])) {
        const who = rows(await db.from('members').select('name').eq('id', f.member_id).limit(1))?.[0]?.name || '家人';
        audio.push({ id: f.id, from: who, mine: f.member_id === member.id, direction: f.kind === 'message' ? 'to_elder' : 'to_family', duration: f.duration, played_at: f.played_at, created_at: f.created_at });
      }
      return Response.json({ ok: true, status_line: statusLine, alerts, tasks, brief, contacts, audio, simple_mode: member.simple_mode });
    }

    const alertRoute = path.match(/^\/api\/family\/alerts\/([0-9a-f-]{36})\/(view|ack|false-positive|handle)$/);
    if (alertRoute && isUuid(alertRoute[1]) && method === 'POST') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      const id = alertRoute[1], action = alertRoute[2];
      const a = rows(await db.from('alerts').select('*').eq('id', id).eq('family_id', fid).limit(1))?.[0];
      if (!a) fail('not_found', 404);
      if (action === 'view') {
        if (!a.viewed_at) rows(await db.from('alerts').update({ status: a.confirmed_at ? a.status : 'viewed', viewed_at: nowIso() }).eq('id', id).select('id'));
        await logAccess(fid, member.id, 'view_alert', id);
        return Response.json({ ok: true });
      }
      if (action === 'ack') {
        const body = await input(request);
        const ack = ['coming', 'contacted'].includes(body?.action) ? body.action : 'contacted';
        rows(await db.from('alerts').update({ status: 'confirmed', ack_action: ack, acked_by: member.id, confirmed_at: nowIso(), next_escalation_at: null }).eq('id', id).select('id'));
        await logAccess(fid, member.id, 'ack_alert', id);
        return Response.json({ ok: true, status: 'confirmed' });
      }
      if (action === 'handle') {
        rows(await db.from('alerts').update({ status: 'handled', handled_at: nowIso(), next_escalation_at: null }).eq('id', id).select('id'));
        return Response.json({ ok: true, status: 'handled' });
      }
      if (action === 'false-positive') {
        rows(await db.from('alerts').update({ status: 'handled', handled_at: nowIso(), ack_action: 'false_positive', next_escalation_at: null }).eq('id', id).select('id'));
        return Response.json({ ok: true });
      }
    }

    const taskDone = path.match(/^\/api\/family\/tasks\/([0-9a-f-]{36})\/done$/);
    if (taskDone && isUuid(taskDone[1]) && method === 'POST') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      const body = await input(request).catch(() => ({}));
      const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 200) : '';
      const t = rows(await db.from('tasks').select('id,status').eq('id', taskDone[1]).eq('family_id', fid).limit(1))?.[0];
      if (!t) fail('not_found', 404);
      if (t.status === 'cancelled') fail('invalid_state', 409);
      rows(await db.from('tasks').update({ status: 'done', done_by: member.id, done_at: nowIso(), note: note || null }).eq('id', taskDone[1]).select('id'));
      await logAccess(fid, member.id, 'done_task', taskDone[1]);
      return Response.json({ ok: true });
    }

    // P4：家属确认接收需求（区别于"办好了"）。
    const taskConfirm = path.match(/^\/api\/family\/tasks\/([0-9a-f-]{36})\/confirm$/);
    if (taskConfirm && isUuid(taskConfirm[1]) && method === 'POST') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      const t = rows(await db.from('tasks').select('id,status').eq('id', taskConfirm[1]).eq('family_id', fid).limit(1))?.[0];
      if (!t) fail('not_found', 404);
      if (t.status !== 'open' && t.status !== 'await_time') fail('invalid_state', 409);
      rows(await db.from('tasks').update({ status: 'confirmed', confirmed_by: member.id, confirmed_at: nowIso() }).eq('id', taskConfirm[1]).select('id'));
      return Response.json({ ok: true });
    }

    // P4：家属删除自己发送的留言（真删 Storage 对象 + 行；他人留言/跨家庭拒绝）。
    if (path === '/api/family/audio-delete' && method === 'POST') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.id)) fail('invalid_input', 400);
      const f = rows(await db.from('audio_files').select('*').eq('id', body.id).eq('family_id', fid).limit(1))?.[0];
      if (!f) fail('not_found', 404);
      if (f.member_id !== member.id) fail('forbidden', 403);
      try { await storage.remove([f.object_path]); } catch { /* 对象已不存在仍删行 */ }
      rows(await db.from('audio_files').delete().eq('id', f.id).select('id'));
      await logAccess(fid, member.id, 'delete_audio', f.id);
      return Response.json({ ok: true });
    }

    if (path === '/api/family/contacts' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      const body = await input(request);
      if (Array.isArray(body?.order)) {
        for (let i = 0; i < body.order.length; i++) {
          if (isUuid(body.order[i])) await db.from('members').update({ priority: i }).eq('id', body.order[i]).eq('family_id', fid).select('id');
        }
      }
      if (typeof body?.simple_mode === 'boolean') await db.from('members').update({ simple_mode: body.simple_mode }).eq('id', member.id).select('id');
      return Response.json({ ok: true });
    }

    // P15：已连接长辈设备列表，供家属撤销丢失/更换的设备。
    if (path === '/api/family/devices' && method === 'GET') {
      requireRole(member, ['family'], BackendError);
      const devs = rows(await db.from('members').select('id,name,created_at,token_expires_at').eq('family_id', fid).eq('role', 'elder').eq('status', 'active').order('created_at', { ascending: true })) || [];
      return Response.json({ ok: true, devices: devs });
    }

    if (path === '/api/family/unbind' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.member_id)) fail('invalid_input', 400);
      rows(await db.from('members').update({ status: 'revoked' }).eq('id', body.member_id).eq('family_id', fid).select('id'));
      return Response.json({ ok: true });
    }

    if (path === '/api/family/export' && method === 'GET') {
      requireRole(member, ['family'], BackendError);
      const [messages, alerts, tasks, briefs, feedback] = await Promise.all([
        db.from('messages').select('*').eq('family_id', fid).limit(1000),
        db.from('alerts').select('*').eq('family_id', fid).limit(1000),
        db.from('tasks').select('*').eq('family_id', fid).limit(1000),
        db.from('briefs').select('*').eq('family_id', fid).limit(1000),
        db.from('feedback').select('*').eq('family_id', fid).limit(1000),
      ]);
      await logAccess(fid, member.id, 'export', '');
      // P37：导出含 feedback，用户可自查反馈。
      return Response.json({ ok: true, exported_at: nowIso(), messages: messages.data || [], alerts: alerts.data || [], tasks: tasks.data || [], briefs: briefs.data || [], feedback: feedback.data || [] });
    }

    if (path === '/api/family/delete-account' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      // P13：先删 Storage 语音对象，再删 audio_files 行，"清空数据"含语音。
      const audioRows = rows(await db.from('audio_files').select('object_path').eq('family_id', fid).limit(1000)) || [];
      for (const f of audioRows) { try { await storage.remove([f.object_path]); } catch { /* 对象已不存在则忽略 */ } }
      // 标记注销；实际清理按保留期由维护任务执行（比赛版即时删除业务数据）。
      for (const table of ['messages', 'alerts', 'tasks', 'briefs', 'feedback', 'access_log', 'triage', 'audio_files']) {
        await db.from(table).delete().eq('family_id', fid).select('id');
      }
      await db.from('members').update({ status: 'revoked' }).eq('family_id', fid).select('id');
      return Response.json({ ok: true });
    }

    if (path === '/api/family/feedback' && method === 'POST') {
      const body = await input(request);
      const content = typeof body?.content === 'string' ? body.content.trim().slice(0, 500) : '';
      const rating = Number.isInteger(body?.rating) ? body.rating : null;
      // P31：空反馈拒绝（内容或有意义评分至少其一），不落脏数据。
      if (!content && rating === null) fail('invalid_input', 400);
      rows(await db.from('feedback').insert({ id: crypto.randomUUID(), family_id: fid, from_role: member.role, type: body?.type?.slice?.(0, 30) || '', content, rating, status: 'new', created_at: nowIso() }).select('id'));
      return Response.json({ ok: true });
    }

    // ---- 家属端记录管理：可见记录列表 + 单条删除（级联清 triage/alert）----
    if (path === '/api/family/messages' && method === 'GET') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      const msgs = rows(await db.from('messages').select('id,text,visibility,created_at').eq('family_id', fid).eq('role', 'elder').order('created_at', { ascending: false }).limit(100)) || [];
      const visible = msgs.filter(m => m.visibility !== 'private').slice(0, 50);
      return Response.json({ ok: true, messages: visible.map(m => ({ id: m.id, text: m.text, visibility: m.visibility, created_at: m.created_at })) });
    }
    if (path === '/api/family/forget' && method === 'POST') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.message_id)) fail('invalid_input', 400);
      const deleted = rows(await db.from('messages').delete().eq('id', body.message_id).eq('family_id', fid).select('id')) || [];
      if (!deleted.length) fail('not_found', 404);
      await db.from('triage').delete().eq('message_id', body.message_id).eq('family_id', fid).select('id');
      await db.from('alerts').delete().eq('message_id', body.message_id).eq('family_id', fid).select('id');
      await logAccess(fid, member.id, 'delete_record', body.message_id);
      return Response.json({ ok: true });
    }

    // ---- 留言音频（家属录 → 长辈播；长辈回 → 家属收）----
    const audioInit = path.match(/^\/api\/(family|elder)\/audio\/init$/);
    if (audioInit && method === 'POST') {
      const body = await input(request);
      const duration = Number(body?.duration) || 0;
      if (duration <= 0 || duration > 30) fail('invalid_input', 400);
      const id = crypto.randomUUID(), objectPath = `audio/${fid}/${id}`;
      rows(await db.from('audio_files').insert({ id, family_id: fid, member_id: member.id, object_path: objectPath, kind: audioInit[1] === 'family' ? 'message' : 'reply', status: 'pending', duration, created_at: nowIso() }).select('id'));
      const signed = await storage.createSignedUploadUrl(objectPath, { upsert: false });
      return Response.json({ ok: true, id, ...signed }, { status: 201 });
    }
    const audioComplete = path.match(/^\/api\/(family|elder)\/audio\/complete$/);
    if (audioComplete && method === 'POST') {
      const body = await input(request);
      if (!isUuid(body?.id)) fail('invalid_input', 400);
      const f = rows(await db.from('audio_files').select('*').eq('id', body.id).eq('family_id', fid).limit(1))?.[0];
      if (!f) fail('not_found', 404);
      let uploaded;
      try { uploaded = await storage.download(f.object_path); }
      catch (e) { if (e?.code === 'storage_object_not_found') fail('upload_pending', 409); throw e; }
      const type = uploaded.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!uploaded.ok || !uploaded.body || !AUDIO_TYPES.includes(type)) { await uploaded.body?.cancel(); fail('invalid_upload', 422); }
      const reader = uploaded.body.getReader(); let size = 0;
      try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 2 * 1024 * 1024) fail('invalid_upload', 422); } }
      finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      if (size === 0) fail('invalid_upload', 422);
      rows(await db.from('audio_files').update({ status: 'ready' }).eq('id', f.id).select('id'));
      // 留言落 messages，供 inbox 与简报。
      if (f.kind === 'message') {
        rows(await db.from('messages').insert({ id: crypto.randomUUID(), conversation_id: null, family_id: fid, client_msg_id: null, role: 'family', text: '[语音留言]', audio_path: f.object_path, visibility: 'shared', created_at: nowIso() }).select('id'));
      }
      return Response.json({ ok: true, id: f.id, status: 'ready' });
    }
    const audioDownload = path.match(/^\/api\/(family|elder)\/audio\/([0-9a-f-]{36})\/download$/);
    if (audioDownload && isUuid(audioDownload[2]) && method === 'GET') {
      const f = rows(await db.from('audio_files').select('*').eq('id', audioDownload[2]).eq('family_id', fid).limit(1))?.[0];
      if (!f) fail('not_found', 404);
      if (f.status !== 'ready') fail('upload_pending', 409);
      await logAccess(fid, member.id, 'play_audio', f.id);
      // P24：收听方（非上传者）首次播放 → 标记已听，家属/长辈可知对方听过。
      if (member.id !== f.member_id && !f.played_at) {
        await db.from('audio_files').update({ played_at: nowIso() }).eq('id', f.id).select('id');
      }
      return Response.json(await storage.createSignedUrl(f.object_path, 120));
    }

    // ---- 长辈端 ----
    if (path === '/api/elder/status' && method === 'GET') {
      requireRole(member, ['elder'], BackendError);
      await advanceEscalations(db, fid, BackendError);
      const contacts = await familyContacts(db, fid);
      const first = contacts[0]?.name || '家人';
      const alerts = rows(await db.from('alerts').select('*').eq('family_id', fid).order('created_at', { ascending: false }).limit(20)) || [];
      // P09：只取本设备长辈的提醒，同家庭多长辈不串收。
      const mine = alerts.filter(a => a.elder_member_id === member.id);
      const keyOf = a => `${a.status}|${a.ack_action || ''}|${a.escalation_step}|${a.escalated_to || ''}`;
      // P04：终态提醒保留播报，直到老人听过（elder_acked_key 命中当前状态）才放下；活动性提醒始终展示。
      const current = mine.find(a => !(a.handled_at && a.elder_acked_key === keyOf(a))) || null;
      let speech = null, alertId = null, alertLevel = null, speechKey = null, speechNew = false, alertCreatedAt = null;
      if (current) {
        speechKey = keyOf(current);
        speechNew = current.elder_acked_key !== speechKey;
        speech = elderAlertSpeech(current, first);
        alertId = current.id; alertLevel = current.level; alertCreatedAt = current.created_at;
      }
      // 待办回执：只取本设备长辈的需求（P09）。
      const doneTasks = rows(await db.from('tasks').select('content,done_at,note').eq('family_id', fid).eq('elder_member_id', member.id).eq('status', 'done').order('done_at', { ascending: false }).limit(3)) || [];
      // P3：到点提醒——心跳取走即标记已提醒，长辈端语音播报。
      const openRem = rows(await db.from('tasks').select('*').eq('family_id', fid).eq('elder_member_id', member.id).eq('type', 'remind').eq('status', 'open').limit(10)) || [];
      const reminders = openRem.filter(t => t.due_at && new Date(t.due_at).getTime() <= Date.now());
      for (const t of reminders) rows(await db.from('tasks').update({ status: 'done', done_at: nowIso(), note: '到点已语音提醒' }).eq('id', t.id).select('id'));
      // 未听留言。
      const inboxRes = await db.from('audio_files').select('id,member_id,duration,created_at').eq('family_id', fid).eq('kind', 'message').eq('status', 'ready').order('created_at', { ascending: false }).limit(10);
      const inbox = [];
      for (const f of (inboxRes.data || [])) {
        const url = await storage.createSignedUrl(f.object_path, 300);
        const from = rows(await db.from('members').select('name').eq('id', f.member_id).limit(1))?.[0]?.name || '家人';
        inbox.push({ id: f.id, from, duration: f.duration, url: url.url || url, created_at: f.created_at });
      }
      return Response.json({ ok: true, alert_speech: speech, alert_level: alertLevel, alert_id: alertId, alert_speech_key: speechKey, alert_speech_new: speechNew, alert_created_at: alertCreatedAt, done_tasks: doneTasks, inbox, reminders: reminders.map(t => ({ id: t.id, content: t.content })) });
    }

    // 长辈端播报回执：真正播出后才标记已听，状态变化才会再次播报（P03/P04/P28）。
    if (path === '/api/elder/alert-ack' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.alert_id) || typeof body?.key !== 'string') fail('invalid_input', 400);
      const a = rows(await db.from('alerts').select('id').eq('id', body.alert_id).eq('family_id', fid).eq('elder_member_id', member.id).limit(1))?.[0];
      if (!a) fail('not_found', 404);
      rows(await db.from('alerts').update({ elder_acked_key: body.key.slice(0, 120) }).eq('id', body.alert_id).select('id'));
      return Response.json({ ok: true });
    }

    // P15：长辈重新配对前自撤销旧 token，旧设备即刻失效（防转手/丢失后被滥用）。
    if (path === '/api/elder/revoke' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      rows(await db.from('members').update({ status: 'revoked' }).eq('id', member.id).eq('family_id', fid).select('id'));
      return Response.json({ ok: true });
    }

    if (path === '/api/elder/message' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      const body = await input(request);
      const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 500) : '';
      const clientMsgId = typeof body?.client_msg_id === 'string' ? body.client_msg_id.slice(0, 80) : '';
      if (!text || !clientMsgId) fail('invalid_input', 400);
      return Response.json(await processElderText(member, fid, text, clientMsgId, body?.conversation_id));
    }

    // 连续语音会话的一句：前端 VAD 切句后上传 WAV → ASR → 同一处理管线 → TTS 回传。
    if (path === '/api/elder/voice' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      // 60s 16k 单声道 WAV ≈ 1.9MB → base64 ≈ 2.6MB；放宽到 4MB，其余接口仍 8KB。
      const body = await input(request, 4_000_000);
      const audio = typeof body?.audio === 'string' ? body.audio : '';
      const mime = typeof body?.mime === 'string' ? body.mime.slice(0, 40) : 'audio/wav';
      const clientMsgId = typeof body?.client_msg_id === 'string' ? body.client_msg_id.slice(0, 80) : '';
      if (!audio || audio.length > 8_000_000 || !clientMsgId) fail('invalid_input', 400);
      const key = config.dashscopeApiKey ?? DASHSCOPE_API_KEY;
      if (!key) fail('voice_unavailable', 503);
      const asr = await dashscopeAsr({ apiKey: key, audioB64: audio, mime, fetchImpl: config.fetchImpl, wsImpl: config.asrWsImpl });
      // 错误分类降级：额度/密钥问题如实告知并停止重试；限流提示稍后；网络/服务类允许重说。
      if (asr.text === null) {
        if (asr.error === 'quota') return Response.json({ ok: false, error: 'voice_unavailable', reason: 'quota', retry: false });
        if (asr.error === 'throttled') return Response.json({ ok: false, error: 'asr_busy', retry: true });
        return Response.json({ ok: false, error: 'asr_failed', retry: true });
      }
      const text = asr.text.trim().slice(0, 500);
      if (!text) return Response.json({ ok: true, transcript: '', empty: true });
      const payload = await processElderText(member, fid, text, clientMsgId, body?.conversation_id);
      const spoken = `${payload.reply || ''}${payload.followup ? ' ' + payload.followup : ''}`.trim();
      const tts = spoken ? await dashscopeTts({ apiKey: key, text: spoken, fetchImpl: config.fetchImpl }) : null;
      return Response.json({ ...payload, transcript: text, tts });
    }

    if (path === '/api/elder/feedback' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      const body = await input(request);
      rows(await db.from('feedback').insert({ id: crypto.randomUUID(), family_id: fid, from_role: 'elder', type: 'weekly', content: '', rating: body?.rating === 'up' ? 1 : body?.rating === 'down' ? 0 : null, status: 'new', created_at: nowIso() }).select('id'));
      return Response.json({ ok: true });
    }

    if (path === '/api/elder/visibility' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.message_id) || !['private', 'care', 'shared'].includes(body?.visibility)) fail('invalid_input', 400);
      const m = rows(await db.from('messages').select('id').eq('id', body.message_id).eq('family_id', fid).limit(1))?.[0];
      if (!m) fail('not_found', 404);
      rows(await db.from('messages').update({ visibility: body.visibility }).eq('id', body.message_id).select('id'));
      return Response.json({ ok: true });
    }

    if (path === '/api/elder/forget' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.message_id)) fail('invalid_input', 400);
      // P36：删除 0 行（已删/不存在/跨家庭）→ 404，前端可判断成败。
      const deleted = rows(await db.from('messages').delete().eq('id', body.message_id).eq('family_id', fid).select('id')) || [];
      if (!deleted.length) fail('not_found', 404);
      return Response.json({ ok: true });
    }

    if (path === '/api/elder/access-log' && method === 'GET') {
      requireRole(member, ['elder'], BackendError);
      const logs = rows(await db.from('access_log').select('action,target,created_at,member_id').eq('family_id', fid).order('created_at', { ascending: false }).limit(100)) || [];
      // 按人聚合：谁 + 最近一次 + 次数 + 最近动作，最多 10 人，不逐条罗列。
      const byMember = new Map();
      for (const l of logs) {
        const cur = byMember.get(l.member_id);
        if (!cur) byMember.set(l.member_id, { member_id: l.member_id, count: 1, last_at: l.created_at, last_action: l.action });
        else cur.count++;
      }
      const out = [];
      for (const agg of byMember.values()) {
        const who = rows(await db.from('members').select('name,role').eq('id', agg.member_id).limit(1))?.[0];
        out.push({ who: who?.name || '家人', role: who?.role || '', count: agg.count, at: agg.last_at, action: agg.last_action });
      }
      out.sort((a, b) => new Date(b.at) - new Date(a.at));
      return Response.json({ ok: true, logs: out.slice(0, 10) });
    }

    // P26：长辈查看自己的话（按设备成员隔离），供隐私设置改可见性/删除。
    if (path === '/api/elder/messages' && method === 'GET') {
      requireRole(member, ['elder'], BackendError);
      const convs = rows(await db.from('conversations').select('id').eq('family_id', fid).eq('member_id', member.id).limit(500)) || [];
      const convIds = new Set(convs.map(c => c.id));
      const msgs = rows(await db.from('messages').select('id,text,visibility,created_at,conversation_id').eq('family_id', fid).eq('role', 'elder').order('created_at', { ascending: false }).limit(200)) || [];
      const mine = msgs.filter(m => convIds.has(m.conversation_id)).slice(0, 30);
      return Response.json({ ok: true, messages: mine.map(m => ({ id: m.id, text: m.text, visibility: m.visibility, created_at: m.created_at })) });
    }

    // ---- 可选平台 cron（惰性驱动为主，此端点供未来平台定时调用）----
    if (path === '/api/cron/escalate' && method === 'POST') {
      if (!CRON_KEY || request.headers.get('x-cron-key') !== CRON_KEY) fail('forbidden', 403);
      const fams = rows(await db.from('families').select('id').limit(500)) || [];
      for (const f of fams) await advanceEscalations(db, f.id, BackendError);
      return Response.json({ ok: true });
    }

    fail('not_found', 404);
  };
}