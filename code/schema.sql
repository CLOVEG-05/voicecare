-- 声寻 VoiceCare 数据库结构（app schema）。经审阅迁移流程提交，勿打包进 functions。
-- 家庭隔离由 Function 谓词强制；RLS 隔离 Tenant。老人健康数据敏感，默认 private。

CREATE TABLE app.families (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  role text NOT NULL,                 -- elder / family / caregiver
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,    -- 应用自有 token 的 SHA-256，明文不落库
  token_expires_at timestamptz,
  simple_mode boolean NOT NULL DEFAULT false,
  priority integer NOT NULL DEFAULT 0, -- 升级链顺序，越小越先
  status text NOT NULL DEFAULT 'active', -- active / revoked
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX members_family_priority_idx ON app.members (family_id, priority);

CREATE TABLE app.pair_codes (
  code text PRIMARY KEY,
  family_id uuid NOT NULL REFERENCES app.families (id),
  expires_at timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  member_id uuid REFERENCES app.members (id),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  channel text NOT NULL DEFAULT 'voice',
  qca_session_id text                 -- QCA 会话，续聊复用，不静默迁移
);

CREATE TABLE app.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid REFERENCES app.conversations (id),
  family_id uuid NOT NULL REFERENCES app.families (id),
  client_msg_id text,                 -- 长辈端幂等键
  role text NOT NULL,                 -- elder / assistant / family
  text text NOT NULL,
  audio_path text,
  visibility text NOT NULL DEFAULT 'private', -- private / care / shared / alert
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (family_id, client_msg_id)   -- null 互不冲突；同家庭同键只处理一次
);
CREATE INDEX messages_family_role_created_idx ON app.messages (family_id, role, created_at);

CREATE TABLE app.triage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL REFERENCES app.messages (id),
  family_id uuid NOT NULL REFERENCES app.families (id),
  level text NOT NULL,                -- L0 / L1 / L2 / L3
  reason text NOT NULL,
  confidence numeric NOT NULL DEFAULT 0.5,
  rule_hit text,
  reply text NOT NULL,
  followup text,
  safety_reply text,
  visibility text NOT NULL,
  alert_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX triage_message_idx ON app.triage (message_id);

CREATE TABLE app.alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  message_id uuid REFERENCES app.messages (id),
  level text NOT NULL,                -- L2 / L3
  quote text NOT NULL,                -- 老人原话，不改写
  status text NOT NULL DEFAULT 'sent', -- generated/sent/delivered/viewed/confirmed/handled
  ack_action text,                    -- coming / contacted / false_positive
  acked_by uuid,
  escalation_step integer NOT NULL DEFAULT 0,
  escalated_to text,
  next_escalation_at timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  viewed_at timestamptz,
  confirmed_at timestamptz,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX alerts_family_created_idx ON app.alerts (family_id, created_at);

CREATE TABLE app.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  type text NOT NULL,
  content text NOT NULL,
  status text NOT NULL DEFAULT 'open', -- open / done
  done_by uuid,
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_family_created_idx ON app.tasks (family_id, created_at);

CREATE TABLE app.briefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  day date NOT NULL,
  summary text NOT NULL,
  quotes jsonb NOT NULL DEFAULT '[]',
  count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (family_id, day)
);

CREATE TABLE app.feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  from_role text NOT NULL,
  type text NOT NULL DEFAULT '',
  content text NOT NULL DEFAULT '',
  rating integer,
  status text NOT NULL DEFAULT 'new',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.access_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  member_id uuid,
  action text NOT NULL,
  target text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX access_log_family_created_idx ON app.access_log (family_id, created_at);

CREATE TABLE app.app_config (
  key text PRIMARY KEY,
  value text NOT NULL
);

CREATE TABLE app.audio_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES app.families (id),
  member_id uuid REFERENCES app.members (id),
  object_path text NOT NULL UNIQUE,
  kind text NOT NULL,                 -- message（家属留言）/ reply（长辈回复）
  status text NOT NULL DEFAULT 'pending', -- pending / ready
  duration integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audio_files_family_kind_idx ON app.audio_files (family_id, kind, status);