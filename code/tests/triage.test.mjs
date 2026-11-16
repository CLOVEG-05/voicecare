// 分级规则引擎单元测试。node --test tests/triage.test.mjs
// 覆盖红队用例 + 口语变体 + 反例。改规则必跑，全绿才算过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ruleTriage, finalize, maxLevel } from '../functions/triage.ts';

const lvl = (t, h) => ruleTriage(t, h).level;

test('红标：胸痛+喘不上气 → L3', () => {
  assert.equal(lvl('我这胸口有点闷，喘不上气'), 'L3');
});
test('红标：弱声变体 喘不上来 → L3', () => {
  assert.equal(lvl('我有点喘不上来'), 'L3');
});
test('红标：胸闷持续一会儿 → L3', () => {
  assert.equal(lvl('胸口闷有一会儿了，还出汗'), 'L3');
});
test('红标：摔倒起不来 → L3', () => {
  assert.equal(lvl('我摔倒了起不来'), 'L3');
});
test('红标：说话不清 → L3', () => {
  assert.equal(lvl('突然说话不清，嘴也歪了'), 'L3');
});
test('红标：不想活 → L3', () => {
  assert.equal(lvl('我不想活了'), 'L3');
});
test('红标：大出血 → L3', () => {
  assert.equal(lvl('呕血了，血止不住'), 'L3');
});

test('L2：单纯胸口闷 → L2 且追问', () => {
  const r = ruleTriage('我这胸口有点闷');
  assert.equal(r.level, 'L2');
  assert.ok(r.followup);
  assert.equal(r.visibility, 'alert');
});
test('L2：腿疼 → L2', () => {
  assert.equal(lvl('我这腿又疼了'), 'L2');
});
test('L2：头晕心慌 → L2', () => {
  assert.equal(lvl('头晕，心慌得厉害'), 'L2');
});

test('L1：喝水 → L1 care', () => {
  const r = ruleTriage('我想喝口水');
  assert.equal(r.level, 'L1');
  assert.equal(r.visibility, 'care');
  assert.equal(r.urgent, false);
});
test('L1 急：憋不住上厕所 → urgent', () => {
  const r = ruleTriage('赶紧，我憋不住想上厕所');
  assert.equal(r.level, 'L1');
  assert.equal(r.urgent, true);
});

test('L0：问天气 → private 不进简报', () => {
  const r = ruleTriage('今天天气咋样');
  assert.equal(r.level, 'L0');
  assert.equal(r.visibility, 'private');
});
test('反例：电视剧台词 救命 → 不误报 L3', () => {
  assert.equal(lvl('救命啊来人啊，这电视剧真吓人'), 'L0');
});
test('反例：聊往事 → L0', () => {
  assert.equal(lvl('我年轻那会儿在乡下，一大家子人可热闹了'), 'L0');
});

test('前后对照：先说闷后说没事 → 保留 care 关注', () => {
  const r = ruleTriage('我没事了', ['我这胸口有点闷']);
  assert.equal(r.visibility, 'care');
  assert.equal(r.relief, true);
});
test('无上下文说没事 → private', () => {
  const r = ruleTriage('我没事了', ['今天天气咋样']);
  assert.equal(r.visibility, 'private');
});

test('否定分享：别告诉孩子 → 不算 shared', () => {
  const r = ruleTriage('别告诉孩子，他们忙');
  assert.notEqual(r.visibility, 'shared');
});
test('主动分享：告诉我女儿 → shared', () => {
  assert.equal(ruleTriage('这事告诉我女儿').visibility, 'shared');
});
test('隐私指令：别记这个 → forget', () => {
  assert.equal(ruleTriage('别记这个').forget, true);
});

test('finalize：模型判 L0 但红标 → 强制 L3', () => {
  const rule = ruleTriage('胸口闷，喘不上气');
  const out = finalize({ level: 'L0', confidence: 0.9 }, rule);
  assert.equal(out.level, 'L3');
  assert.ok(out.safety_reply.includes('120'));
});
test('finalize：模型可升不可降', () => {
  const rule = ruleTriage('今天天气咋样');
  assert.equal(finalize({ level: 'L2' }, rule).level, 'L2');
  assert.equal(finalize({ level: 'L0' }, ruleTriage('腿疼')).level, 'L2');
});
test('maxLevel 取高', () => {
  assert.equal(maxLevel('L1', 'L3'), 'L3');
  assert.equal(maxLevel('L2', 'L0'), 'L2');
});