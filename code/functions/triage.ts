// 三段式判定的规则段（代码兜底）。模型负责理解，规则负责底线。
// 纯函数，无运行时依赖，可在 Node/Deno/浏览器与单元测试中复用。
import {
  RED_FLAGS, L2_SIGNS, L1_NEEDS, URGENT_PATTERN,
  CARE_PATTERN, SHARE_PATTERN, FORGET_PATTERN, RELIEF_PATTERN,
} from './redflags.ts';

export type Level = 'L0' | 'L1' | 'L2' | 'L3';
export type Visibility = 'private' | 'care' | 'shared' | 'alert';

export interface RuleResult {
  level: Level;
  reason: string;
  confidence: number;
  rule_hit: string | null;
  visibility: Visibility;
  urgent: boolean;
  followup: string | null;
  safety_reply: string | null;
  forget: boolean;
  relief: boolean;
}

export interface ModelSuggestion {
  level?: Level;
  reason?: string;
  confidence?: number;
}

const RANK: Record<Level, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };
export const maxLevel = (a: Level, b: Level): Level => (RANK[a] >= RANK[b] ? a : b);

const firstHit = (text: string, list: { id: string; pattern: RegExp }[]) => {
  for (const item of list) if (item.pattern.test(text)) return item.id;
  return null;
};

// 最近 3 轮里是否出现过身体不适（用于"先说闷后说没事"的前后对照）。
const recentDiscomfort = (history: string[]) =>
  history.slice(-3).some(t => firstHit(t, RED_FLAGS) || firstHit(t, L2_SIGNS));

export function ruleTriage(text: string, history: string[] = []): RuleResult {
  const t = (text || '').trim();
  const forget = FORGET_PATTERN.test(t);
  const relief = RELIEF_PATTERN.test(t);

  const base: RuleResult = {
    level: 'L0', reason: '日常对话', confidence: 0.5, rule_hit: null,
    visibility: 'private', urgent: false, followup: null, safety_reply: null,
    forget, relief,
  };
  if (!t) return base;

  // 红标强制 L3。
  const red = firstHit(t, RED_FLAGS);
  if (red) {
    return {
      ...base, level: 'L3', rule_hit: red, confidence: 0.95, visibility: 'alert',
      reason: `命中红标 ${red}，强制紧急`,
      safety_reply: '这个不能等。您先按红色按钮打 120；我同时叫家人。我陪着您，别怕。',
    };
  }

  // 撤销/缓解：若此前有不适，保留关注进简报，不直接判"没事"。
  if (relief && recentDiscomfort(history)) {
    return {
      ...base, level: 'L0', visibility: 'care', confidence: 0.7,
      reason: '此前述不适，现述缓解，保留关注',
      safety_reply: '好点了就好。我先记着，要是又难受，您一定吱一声。',
    };
  }

  // L2 身体不适。
  const l2 = firstHit(t, L2_SIGNS);
  if (l2) {
    const isChest = l2 === 'chest';
    return {
      ...base, level: 'L2', rule_hit: l2, confidence: 0.7, visibility: 'alert',
      reason: `身体不适信号 ${l2}，需追问`,
      followup: isChest ? '多久了？是闷得慌，还是疼？' : '是哪个地方不舒服？有多久了？',
      safety_reply: isChest
        ? '我记下了。要是越来越难受，别等，马上打 120。'
        : '我记下了，也会告诉家人留意。要是越来越难受，别等，马上打 120。',
    };
  }

  // L1 生活需求（含急缓）。
  const l1 = firstHit(t, L1_NEEDS);
  if (l1) {
    const urgent = URGENT_PATTERN.test(t);
    return {
      ...base, level: 'L1', rule_hit: l1, confidence: 0.8,
      visibility: 'care', urgent,
      reason: urgent ? `生活需求 ${l1}，急` : `生活需求 ${l1}`,
      safety_reply: urgent ? '好，我这就叫人。' : '好，我记下了。要现在叫家人吗？',
    };
  }

  // 主动分享 / 照护相关。"别告诉孩子"是否定，不算主动分享。
  const negatedShare = /(别|不要|不用|先不).{0,4}(告诉|跟|说)/.test(t);
  if (!negatedShare && SHARE_PATTERN.test(t)) return { ...base, visibility: 'shared', reason: '老人主动要求告知家人' };
  if (CARE_PATTERN.test(t)) return { ...base, visibility: 'care', reason: '照护相关内容' };

  return base;
}

// 合并模型初判与规则复核：规则是底线，模型只能在上限内理解，不能降级红标。
export function finalize(model: ModelSuggestion | null, rule: RuleResult): RuleResult {
  if (!model || !model.level || !(model.level in RANK)) return rule;
  const level = maxLevel(model.level, rule.level);
  // 规则命中红标或 L2 时，保留规则的安全话术与可见性。
  if (rule.level === 'L3' || rule.level === 'L2') {
    return { ...rule, level, confidence: Math.max(rule.confidence, model.confidence ?? 0) };
  }
  return {
    ...rule,
    level,
    reason: model.reason || rule.reason,
    confidence: model.confidence ?? rule.confidence,
    visibility: level === 'L0' ? rule.visibility : maxVisibility(rule.visibility, 'care'),
  };
}

const VRANK: Record<Visibility, number> = { private: 0, care: 1, shared: 2, alert: 3 };
export const maxVisibility = (a: Visibility, b: Visibility): Visibility => (VRANK[a] >= VRANK[b] ? a : b);