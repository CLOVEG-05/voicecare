// 声寻后端路由。application() 注入依赖，便于本地夹具测试；index.ts 保留 Deno.serve。
// 鉴权：应用自有 token（配对发放），Function 校验 token + 家庭隔离。老人零登录。
import { ruleTriage, finalize } from './triage.ts';
import { newToken, sha256Hex, requireMember, requireRole } from './auth.ts';
import { advanceEscalations, familyContacts, elderAlertSpeech } from './escalation.ts';
import { naturalReply } from './qca.ts';
import { QCA_ORIGIN, CRON_KEY } from './config.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isUuid = v => typeof v === 'string' && UUID.test(v);
const nowIso = () => new Date().toISOString();
const AUDIO_TYPES = ['audio/webm', 'audio/mp4', 'audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/x-m4a'];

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
  }

  // ---- 提醒创建（分级 L2/L3 触发）----
  async function createAlert(familyId, messageId, level, quote) {
    const contacts = await familyContacts(db, familyId);
    const first = contacts[0]?.name || '家人';
    const id = crypto.randomUUID();
    const sentAt = nowIso();
    rows(await db.from('alerts').insert({
      id, family_id: familyId, message_id: messageId, level, quote,
      status: 'sent', ack_action: null, acked_by: null,
      escalation_step: 0, escalated_to: first,
      next_escalation_at: new Date(Date.now() + 60000).toISOString(),
      sent_at: sentAt, delivered_at: null, viewed_at: null, confirmed_at: null, handled_at: null,
      created_at: sentAt,
    }).select('id'));
    return id;
  }

  // ---- 今日简报（纯规则，只取 care/shared/alert，事实+原话）----
  async function todayBrief(familyId) {
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const res = await db.from('messages')
      .select('id,text,visibility,created_at,role')
      .eq('family_id', familyId).eq('role', 'elder')
      .order('created_at', { ascending: false }).limit(200);
    const msgs = (res.data || []).filter(m => m.visibility !== 'private' && new Date(m.created_at) >= dayStart);
    if (!msgs.length) return { summary: '今天还没有需要关注的记录。', quotes: [], count: 0 };
    const care = msgs.filter(m => m.visibility === 'care' || m.visibility === 'alert');
    const quotes = care.slice(0, 3).map(m => m.text);
    const summary = `今天互动 ${msgs.length} 次。` + (care.length ? `有 ${care.length} 条与照护有关，建议留意。` : '暂无特别需要留意的事。');
    return { summary, quotes, count: msgs.length };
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
      rows(await db.from('families').insert({ id: familyId, name, created_at: nowIso() }).select('id'));
      rows(await db.from('members').insert({
        id: memberId, family_id: familyId, role: 'family', name: body.member_name?.slice?.(0, 20) || '家人',
        token_hash: await sha256Hex(token), token_expires_at: null, simple_mode: false, priority: 0, status: 'active', created_at: nowIso(),
      }).select('id'));
      return Response.json({ ok: true, token, family_id: familyId, member_id: memberId }, { status: 201 });
    }

    if (path === '/api/family/join' && method === 'POST') {
      const body = await input(request);
      const code = typeof body?.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) fail('invalid_input', 400);
      // 轻量防爆破：10 分钟窗口内全局失败次数限制。
      const winKey = 'join_fail_window';
      const win = rows(await db.from('app_config').select('value').eq('key', winKey).limit(1))?.[0]?.value;
      let w = { count: 0, start: Date.now() };
      try { if (win) w = JSON.parse(win); } catch { /* reset */ }
      if (Date.now() - w.start > 600000) w = { count: 0, start: Date.now() };
      if (w.count >= 20) fail('rate_limited', 429);
      const found = rows(await db.from('pair_codes').select('code,family_id,expires_at,used').eq('code', code).limit(1))?.[0];
      const valid = found && !found.used && new Date(found.expires_at).getTime() > Date.now();
      if (!valid) {
        w.count++; await db.from('app_config').insertIfAbsent({ key: winKey, value: JSON.stringify(w) }, { onConflict: 'key' }).select('key');
        await db.from('app_config').update({ value: JSON.stringify(w) }).eq('key', winKey).select('key');
        fail('invalid_code', 400);
      }
      rows(await db.from('pair_codes').update({ used: true }).eq('code', code).select('code'));
      const memberId = crypto.randomUUID(), token = newToken();
      rows(await db.from('members').insert({
        id: memberId, family_id: found.family_id, role: 'elder', name: '长辈',
        token_hash: await sha256Hex(token), token_expires_at: null, simple_mode: false, priority: 99, status: 'active', created_at: nowIso(),
      }).select('id'));
      const fam = rows(await db.from('families').select('name').eq('id', found.family_id).limit(1))?.[0];
      return Response.json({ ok: true, token, family_id: found.family_id, member_id: memberId, family_name: fam?.name || '' }, { status: 201 });
    }

    // ===== 以下需鉴权 =====
    const member = await requireMember(db, request, BackendError);
    const fid = member.family_id;

    // ---- 家属端 ----
    if (path === '/api/family/pairing-code' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      const code = String(Math.floor(100000 + Math.random() * 900000));
      rows(await db.from('pair_codes').insert({ code, family_id: fid, expires_at: new Date(Date.now() + 600000).toISOString(), used: false, created_at: nowIso() }).select('code'));
      return Response.json({ ok: true, code, expires_in: 600 });
    }

    if (path === '/api/family/overview' && method === 'GET') {
      requireRole(member, ['family', 'caregiver'], BackendError);
      await advanceEscalations(db, fid, BackendError);
      const alertsRes = await db.from('alerts').select('*').eq('family_id', fid).order('created_at', { ascending: false }).limit(50);
      const alerts = alertsRes.data || [];
      // 家属设备收到 = 已送达。
      for (const a of alerts) {
        if (a.status === 'sent' && !a.delivered_at) {
          await db.from('alerts').update({ status: 'delivered', delivered_at: nowIso() }).eq('id', a.id).select('id');
          a.status = 'delivered'; a.delivered_at = nowIso();
        }
      }
      await logAccess(fid, member.id, 'view_overview', '');
      const tasks = rows(await db.from('tasks').select('*').eq('family_id', fid).order('created_at', { ascending: false }).limit(50)) || [];
      const brief = await todayBrief(fid);
      const contacts = await familyContacts(db, fid);
      const active = alerts.filter(a => !a.confirmed_at && !a.handled_at);
      const statusLine = active.length ? `有 ${active.length} 条待处理提醒` : '今天暂无需要处理的事';
      return Response.json({ ok: true, status_line: statusLine, alerts, tasks, brief, contacts, simple_mode: member.simple_mode });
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
      const t = rows(await db.from('tasks').select('id').eq('id', taskDone[1]).eq('family_id', fid).limit(1))?.[0];
      if (!t) fail('not_found', 404);
      rows(await db.from('tasks').update({ status: 'done', done_by: member.id, done_at: nowIso() }).eq('id', taskDone[1]).select('id'));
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

    if (path === '/api/family/unbind' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      const body = await input(request);
      if (!isUuid(body?.member_id)) fail('invalid_input', 400);
      rows(await db.from('members').update({ status: 'revoked' }).eq('id', body.member_id).eq('family_id', fid).select('id'));
      return Response.json({ ok: true });
    }

    if (path === '/api/family/export' && method === 'GET') {
      requireRole(member, ['family'], BackendError);
      const [messages, alerts, tasks, briefs] = await Promise.all([
        db.from('messages').select('*').eq('family_id', fid).limit(1000),
        db.from('alerts').select('*').eq('family_id', fid).limit(1000),
        db.from('tasks').select('*').eq('family_id', fid).limit(1000),
        db.from('briefs').select('*').eq('family_id', fid).limit(1000),
      ]);
      await logAccess(fid, member.id, 'export', '');
      return Response.json({ ok: true, exported_at: nowIso(), messages: messages.data || [], alerts: alerts.data || [], tasks: tasks.data || [], briefs: briefs.data || [] });
    }

    if (path === '/api/family/delete-account' && method === 'POST') {
      requireRole(member, ['family'], BackendError);
      // 标记注销；实际清理按保留期由维护任务执行（比赛版即时删除业务数据）。
      for (const table of ['messages', 'alerts', 'tasks', 'briefs', 'feedback', 'access_log', 'triage']) {
        await db.from(table).delete().eq('family_id', fid).select('id');
      }
      await db.from('members').update({ status: 'revoked' }).eq('family_id', fid).select('id');
      return Response.json({ ok: true });
    }

    if (path === '/api/family/feedback' && method === 'POST') {
      const body = await input(request);
      const content = typeof body?.content === 'string' ? body.content.slice(0, 500) : '';
      rows(await db.from('feedback').insert({ id: crypto.randomUUID(), family_id: fid, from_role: member.role, type: body?.type?.slice?.(0, 30) || '', content, rating: Number.isInteger(body?.rating) ? body.rating : null, status: 'new', created_at: nowIso() }).select('id'));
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
      return Response.json(await storage.createSignedUrl(f.object_path, 120));
    }

    // ---- 长辈端 ----
    if (path === '/api/elder/status' && method === 'GET') {
      requireRole(member, ['elder'], BackendError);
      await advanceEscalations(db, fid, BackendError);
      const contacts = await familyContacts(db, fid);
      const first = contacts[0]?.name || '家人';
      const alerts = rows(await db.from('alerts').select('*').eq('family_id', fid).order('created_at', { ascending: false }).limit(10)) || [];
      const active = alerts.find(a => !a.handled_at) || null;
      const speech = active ? elderAlertSpeech(active, first) : null;
      // 待办回执：最近完成的待办。
      const doneTasks = rows(await db.from('tasks').select('content,done_at').eq('family_id', fid).eq('status', 'done').order('done_at', { ascending: false }).limit(3)) || [];
      // 未听留言。
      const inboxRes = await db.from('audio_files').select('id,member_id,duration,created_at').eq('family_id', fid).eq('kind', 'message').eq('status', 'ready').order('created_at', { ascending: false }).limit(10);
      const inbox = [];
      for (const f of (inboxRes.data || [])) {
        const url = await storage.createSignedUrl(f.object_path, 300);
        const from = rows(await db.from('members').select('name').eq('id', f.member_id).limit(1))?.[0]?.name || '家人';
        inbox.push({ id: f.id, from, duration: f.duration, url: url.url || url });
      }
      return Response.json({ ok: true, alert_speech: speech, alert_level: active?.level || null, alert_id: active?.id || null, done_tasks: doneTasks, inbox });
    }

    if (path === '/api/elder/message' && method === 'POST') {
      requireRole(member, ['elder'], BackendError);
      const body = await input(request);
      const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 500) : '';
      const clientMsgId = typeof body?.client_msg_id === 'string' ? body.client_msg_id.slice(0, 80) : '';
      if (!text || !clientMsgId) fail('invalid_input', 400);

      // 幂等：同 family + client_msg_id 已处理则返回原结果。
      const existing = rows(await db.from('messages').select('id').eq('family_id', fid).eq('client_msg_id', clientMsgId).limit(1))?.[0];
      if (existing) {
        const tr = rows(await db.from('triage').select('*').eq('message_id', existing.id).limit(1))?.[0];
        if (tr) return Response.json({ ok: true, duplicate: true, reply: tr.reply, level: tr.level, followup: tr.followup, safety_reply: tr.safety_reply, alert_id: tr.alert_id, visibility: tr.visibility });
      }

      // 隐私指令：别记这个 → 不记录。
      const pre = ruleTriage(text);
      if (pre.forget) return Response.json({ ok: true, reply: '好，这句我不记。', level: 'L0', forgotten: true, visibility: 'private' });

      // 最近 3 轮上下文。
      const histRes = await db.from('messages').select('text').eq('family_id', fid).eq('role', 'elder').order('created_at', { ascending: false }).limit(3);
      const history = (histRes.data || []).map(m => m.text).reverse();

      const rule = ruleTriage(text, history);
      // 模型初判（此处用规则置信度占位；QCA 自然回复不改安全定级）。
      const result = finalize(null, rule);

      // 对话会话。
      let conversationId = isUuid(body?.conversation_id) ? body.conversation_id : null;
      if (!conversationId) {
        conversationId = crypto.randomUUID();
        rows(await db.from('conversations').insert({ id: conversationId, family_id: fid, member_id: member.id, started_at: nowIso(), ended_at: null, channel: 'voice', qca_session_id: null }).select('id'));
      }
      const messageId = crypto.randomUUID();
      rows(await db.from('messages').insert({ id: messageId, conversation_id: conversationId, family_id: fid, client_msg_id: clientMsgId, role: 'elder', text, audio_path: null, visibility: result.visibility, created_at: nowIso() }).select('id'));

      // 回复：L2/L3 用规则安全话术；L0/L1 尝试 QCA 自然回复，失败回退规则。
      let reply = result.safety_reply;
      if (result.level === 'L0' || result.level === 'L1') {
        if (QCA_ORIGIN) {
          const conv = rows(await db.from('conversations').select('qca_session_id').eq('id', conversationId).limit(1))?.[0];
          const natural = await naturalReply({
            origin: QCA_ORIGIN, db, conversationId, text,
            getSession: async () => conv?.qca_session_id || null,
            setSession: async sid => { await db.from('conversations').update({ qca_session_id: sid }).eq('id', conversationId).select('id'); },
          });
          if (natural) reply = natural;
        }
        if (!reply) reply = result.level === 'L1' ? '好，我记下了。还有别的要跟我说吗？' : '我在呢，您慢慢说，我听着。';
      }
      if (!reply) reply = '我在呢。';

      // L1 生成待办。
      let alertId = null;
      if (result.level === 'L1') {
        rows(await db.from('tasks').insert({ id: crypto.randomUUID(), family_id: fid, type: result.rule_hit || 'need', content: text, status: 'open', done_by: null, done_at: null, created_at: nowIso() }).select('id'));
      }
      // L2/L3 生成提醒。
      if (result.level === 'L2' || result.level === 'L3') {
        alertId = await createAlert(fid, messageId, result.level, text);
      }

      rows(await db.from('triage').insert({ id: crypto.randomUUID(), message_id: messageId, family_id: fid, level: result.level, reason: result.reason, confidence: result.confidence, rule_hit: result.rule_hit, reply, followup: result.followup, safety_reply: result.safety_reply, visibility: result.visibility, alert_id: alertId, created_at: nowIso() }).select('id'));
      rows(await db.from('messages').insert({ id: crypto.randomUUID(), conversation_id: conversationId, family_id: fid, client_msg_id: null, role: 'assistant', text: reply, audio_path: null, visibility: result.visibility, created_at: nowIso() }).select('id'));

      return Response.json({ ok: true, reply, level: result.level, followup: result.followup, safety_reply: result.safety_reply, alert_id: alertId, visibility: result.visibility, conversation_id: conversationId, urgent: result.urgent });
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
      rows(await db.from('messages').delete().eq('id', body.message_id).eq('family_id', fid).select('id'));
      return Response.json({ ok: true });
    }

    if (path === '/api/elder/access-log' && method === 'GET') {
      requireRole(member, ['elder'], BackendError);
      const logs = rows(await db.from('access_log').select('action,target,created_at,member_id').eq('family_id', fid).order('created_at', { ascending: false }).limit(50)) || [];
      const out = [];
      for (const l of logs) {
        const who = rows(await db.from('members').select('name,role').eq('id', l.member_id).limit(1))?.[0];
        out.push({ who: who?.name || '家人', role: who?.role || '', action: l.action, at: l.created_at });
      }
      return Response.json({ ok: true, logs: out });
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