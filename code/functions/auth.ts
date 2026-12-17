// 应用自有鉴权：配对后发 token，哈希存 members。老人零登录，凭设备 token 访问。
// 不依赖平台登录身份；Function 代码自行校验 token + 家庭隔离。
import type { BackendErrorCtor } from './types.ts';

const enc = new TextEncoder();
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function newToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// P15：token 有效期（滑动轮换）。活跃设备每次访问续期，丢失/弃用设备到期自动失效。
const DAY = 86_400_000;
export const TOKEN_TTL_MS: Record<string, number> = { elder: 90 * DAY, family: 30 * DAY, caregiver: 30 * DAY };
export const expiryFor = (role: string, now = Date.now()) => new Date(now + (TOKEN_TTL_MS[role] || 30 * DAY)).toISOString();

export interface Member {
  id: string;
  family_id: string;
  role: 'elder' | 'family' | 'caregiver';
  name: string;
  simple_mode: boolean;
  priority: number;
  status: string;
}

// 校验请求 token，返回成员。失败抛 401/403。
export async function requireMember(
  db: any, request: Request, BackendError: BackendErrorCtor,
): Promise<Member> {
  // 平台网关会剥离 Authorization 头（保留给平台身份）；应用 token 走 X-App-Token，本地 dev 仍兼容 Authorization。
  const custom = request.headers.get('x-app-token') || '';
  const header = request.headers.get('authorization') || '';
  const token = custom.trim() || (header.startsWith('Bearer ') ? header.slice(7).trim() : '');
  if (!token || token.length > 200) throw new BackendError('unauthorized', 401);
  const hash = await sha256Hex(token);
  const found = await db.from('members')
    .select('id,family_id,role,name,simple_mode,priority,status,token_expires_at')
    .eq('token_hash', hash).limit(1);
  if (found.error) throw new BackendError('service_unavailable', 503);
  const row = found.data?.[0];
  if (!row) throw new BackendError('unauthorized', 401);
  if (row.status !== 'active') throw new BackendError('forbidden', 403);
  const now = Date.now();
  if (row.token_expires_at && new Date(row.token_expires_at).getTime() < now) {
    throw new BackendError('unauthorized', 401);
  }
  // 滑动续期：剩余不足一半有效期（或旧数据无有效期）时续期，减少写库频率。
  const ttl = TOKEN_TTL_MS[row.role] || 30 * DAY;
  const expMs = row.token_expires_at ? new Date(row.token_expires_at).getTime() : 0;
  if (!row.token_expires_at || expMs - now < ttl / 2) {
    await db.from('members').update({ token_expires_at: expiryFor(row.role, now) }).eq('id', row.id).select('id');
  }
  return row as Member;
}

export const requireRole = (member: Member, roles: string[], BackendError: BackendErrorCtor) => {
  if (!roles.includes(member.role)) throw new BackendError('forbidden', 403);
};