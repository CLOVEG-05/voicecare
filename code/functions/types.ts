// 共用类型。BackendError 由平台注入（_qoder/backend.mjs），本地夹具提供同形实现。
export type BackendErrorCtor = new (code: string, status: number) => Error;

export interface AlertRow {
  id: string;
  family_id: string;
  elder_member_id: string | null;
  level: string;
  quote: string;
  status: string;
  ack_action: string | null;
  acked_by: string | null;
  escalation_step: number;
  next_escalation_at: string | null;
  escalated_to: string | null;
  elder_acked_key: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  viewed_at: string | null;
  confirmed_at: string | null;
  handled_at: string | null;
  created_at: string;
}