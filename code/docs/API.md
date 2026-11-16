# 声寻 VoiceCare API 契约

浏览器同源调用 `/functions/v1/app/api/...`。除标注「公开」外，均需 `Authorization: Bearer <token>`。
token 由配对发放，哈希存 `members.token_hash`，明文仅存设备 localStorage。老人零登录。
所有数据按 `family_id` 隔离；Function 谓词强制，越权返回 404/403。

错误体：`{ "error": "<code>", "requestId": "..." }`，HTTP 状态对应。常见 code：
`invalid_input(400)` `unauthorized(401)` `forbidden(403)` `not_found(404)` `invalid_code(400)`
`rate_limited(429)` `upload_pending(409)` `invalid_upload(422)` `service_unavailable(503)`。

## 公开
| 方法 路径 | 入参 | 出参 |
| --- | --- | --- |
| GET /api/health | — | `{ok,service}` |
| POST /api/family/create | `{name, member_name?}` | `{ok,token,family_id,member_id}` 201 |
| POST /api/family/join | `{code}` 6 位数字 | `{ok,token,family_id,member_id,family_name}` 201；老人角色 |

## 家属端（role family/caregiver）
| 方法 路径 | 入参 | 出参 / 说明 |
| --- | --- | --- |
| POST /api/family/pairing-code | — | `{ok,code,expires_in:600}` 仅 family |
| GET /api/family/overview | — | `{ok,status_line,alerts[],tasks[],brief,contacts[],simple_mode}`；推进升级链；sent→delivered |
| POST /api/family/alerts/:id/view | — | 标记 viewed，留痕 |
| POST /api/family/alerts/:id/ack | `{action:'coming'\|'contacted'}` | confirmed，停止升级 |
| POST /api/family/alerts/:id/handle | — | handled |
| POST /api/family/alerts/:id/false-positive | — | handled + ack_action=false_positive |
| POST /api/family/tasks/:id/done | — | 待办完成，老人端回执 |
| POST /api/family/contacts | `{order:[memberId], simple_mode?}` | 升级链顺序 / 极简模式 |
| POST /api/family/unbind | `{member_id}` | 解绑（revoke） |
| GET /api/family/export | — | `{ok,exported_at,messages,alerts,tasks,briefs}` |
| POST /api/family/delete-account | — | 清空业务数据 + revoke 全员 |
| POST /api/family/feedback | `{type?,content?,rating?}` | 反馈 |

## 长辈端（role elder）
| 方法 路径 | 入参 | 出参 / 说明 |
| --- | --- | --- |
| GET /api/elder/status | — | `{ok,alert_speech,alert_level,alert_id,done_tasks[],inbox[]}`；心跳推进升级链 |
| POST /api/elder/message | `{text,client_msg_id,conversation_id?}` | `{ok,reply,level,followup,safety_reply,alert_id,visibility,conversation_id,urgent}`；幂等 |
| POST /api/elder/feedback | `{rating:'up'\|'down'}` | 每周感受 |
| POST /api/elder/visibility | `{message_id,visibility:'private'\|'care'\|'shared'}` | 改可见性 |
| POST /api/elder/forget | `{message_id}` | 删除该条 |
| GET /api/elder/access-log | — | `{ok,logs:[{who,role,action,at}]}` 谁看过 |

## 留言音频（family/elder 通用）
| 方法 路径 | 入参 | 出参 |
| --- | --- | --- |
| POST /api/{family\|elder}/audio/init | `{duration≤30}` | `{ok,id,url,token,path}` 201；客户端 PUT 到 url |
| POST /api/{family\|elder}/audio/complete | `{id}` | 校验类型/大小后置 ready；family 留言落 messages |
| GET /api/{family\|elder}/audio/:id/download | — | `{url}` 短时效签名下载 |

音频类型限 audio/webm|mp4|wav|mpeg|ogg|x-m4a，≤2MB。上传未完成 complete 返回 409。

## 可选 cron
POST /api/cron/escalate，需 `x-cron-key` 匹配服务端 CRON_KEY；未配置则 403。
升级链主驱动为长辈床头心跳 + 家属轮询（serverless 无常驻定时器）。

## 分级与可见性
- L0 日常 private（不进简报）；L1 生活需求 care（生成待办）；L2 身体不适 alert（追问+提醒）；L3 红标 alert（强制紧急，模型不可降级）。
- 提醒六状态：generated→sent→delivered→viewed→confirmed→handled。老人端播报严格按状态，未确认不抢跑「马上过来」。
- 升级链：T+60s 第二联系人，T+3min 第三/备用；全部未确认→exhausted，老人端如实告知并提示 120。
- QCA 仅增强 L0/L1 自然度；未开通/失败回退规则话术，黄金路径不依赖 AI。