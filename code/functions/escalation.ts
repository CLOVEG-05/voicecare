// 升级链推进。serverless 无常驻定时器：由长辈端床头设备心跳（常开）与家属端轮询驱动。
// 任一设备访问即扫描本家庭到期提醒，家属页面全关也能升级（前提：床头设备在线）。
import type { BackendErrorCtor, AlertRow } from './types.ts';

const STEP_DELAY_MS = [60_000, 180_000]; // T+60s 第二联系人，T+3min 第三/备用

export async function familyContacts(db: any, familyId: string) {
  const res = await db.from('members')
    .select('id,name,role,priority')
    .eq('family_id', familyId).eq('status', 'active')
    .order('priority', { ascending: true });
  if (res.error) return [];
  return (res.data || []).filter((m: any) => m.role === 'family' || m.role === 'caregiver');
}

// 推进一个家庭所有到期提醒。返回是否有变化。
export async function advanceEscalations(
  db: any, familyId: string, BackendError: BackendErrorCtor, now = Date.now(),
): Promise<boolean> {
  const res = await db.from('alerts')
    .select('id,status,ack_action,escalation_step,next_escalation_at,confirmed_at,handled_at')
    .eq('family_id', familyId).limit(100);
  if (res.error) throw new BackendError('service_unavailable', 503);
  const contacts = await familyContacts(db, familyId);
  let changed = false;

  for (const a of (res.data || []) as AlertRow[]) {
    if (a.confirmed_at || a.handled_at) continue;
    if (!['sent', 'delivered', 'viewed'].includes(a.status)) continue;
    if (!a.next_escalation_at || new Date(a.next_escalation_at).getTime() > now) continue;

    const step = (a.escalation_step || 0) + 1;
    if (step < contacts.length) {
      const target = contacts[step];
      const delay = STEP_DELAY_MS[Math.min(step, STEP_DELAY_MS.length - 1)];
      const upd = await db.from('alerts').update({
        escalation_step: step,
        escalated_to: target.name,
        sent_at: new Date(now).toISOString(),
        next_escalation_at: new Date(now + delay).toISOString(),
      }).eq('id', a.id).select('id');
      if (!upd.error) changed = true;
    } else {
      // 全部联系人已尝试，仍未确认：标记耗尽，老人端如实告知 + 120。
      const upd = await db.from('alerts').update({
        escalation_step: contacts.length,
        next_escalation_at: null,
        escalated_to: 'exhausted',
      }).eq('id', a.id).select('id');
      if (!upd.error) changed = true;
    }
  }
  return changed;
}

// 老人端播报话术：严格按六状态，不抢跑、不撒谎。
// 无真实投递回执时最多到 sent；delivered 仅在确有回执时出现，话术也不宣称"手机收到了"。
export function elderAlertSpeech(a: AlertRow, firstContactName: string): string | null {
  const who = firstContactName || '家人';
  if (a.handled_at) return `${who}说已经安排好了。`;
  if (a.confirmed_at) {
    return a.ack_action === 'coming' ? `${who}说她马上过来。` : `${who}说她会处理。`;
  }
  if (a.escalated_to === 'exhausted') return '我还没联系上人。你要是难受得厉害，别等，打 120。';
  if (a.status === 'viewed') return `${who}看到了。`;
  if (a.status === 'delivered') return `我已经叫${who}了。`;
  if (a.status === 'sent' || a.status === 'generated') {
    return a.escalation_step > 0 ? `${who}还没看到，我再叫一个人。` : `我正在叫${who}。`;
  }
  return null;
}