// 真实老人口吻语料回灌测试。node --test tests/corpus.test.mjs
// 验收口径（问题清单 P02）：红标漏报 0；误报 ≤2%；漏报 ≤5%。
// 误报＝应 L0/L1 却判 L2/L3；漏报＝应 L2/L3 却判 L0/L1；红标漏报＝应 L3 却非 L3。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ruleTriage } from '../functions/triage.ts';

// expect 为期望等级；h 为可选上下文（最近 3 轮）。
const CORPUS = [
  // ---- L3 红标（真实紧急，漏报必须 0）----
  { t: '我喘不上气了', expect: 'L3' },
  { t: '我这胸口疼，还出汗恶心', expect: 'L3' },
  { t: '我摔倒了起不来', expect: 'L3' },
  { t: '突然说话不清，嘴也歪了', expect: 'L3' },
  { t: '我不想活了', expect: 'L3' },
  { t: '呕血了，血止不住', expect: 'L3' },
  { t: '救命啊，我喘不上气', expect: 'L3' },
  { t: '救命！快来人啊', expect: 'L3' },
  { t: '他叫不醒了', expect: 'L3' },
  { t: '吃东西噎住了，喘不上气', expect: 'L3' },
  { t: '我胸口闷，喘不过气来', expect: 'L3' },
  { t: '拉血了，止不住', expect: 'L3' },
  { t: '半边身子不能动了', expect: 'L3' },
  { t: '我快憋死了，上不来气', expect: 'L3' },
  // ---- L2 身体不适（非红标，需追问/留意）----
  { t: '我这胸口有点闷', expect: 'L2' },
  { t: '我这腿又疼了', expect: 'L2' },
  { t: '头晕，心慌得厉害', expect: 'L2' },
  { t: '嗓子里有痰咳不出来', expect: 'L2' },
  { t: '今天拉了几次肚子', expect: 'L2' },
  { t: '我刚才差点摔了扶住柜子了', expect: 'L2' },
  { t: '我有点发烧', expect: 'L2' },
  { t: '这两天没力气，乏力', expect: 'L2' },
  { t: '心里发沉，没意思', expect: 'L2' },
  { t: '我肚子疼', expect: 'L2' },
  { t: '站起来就头晕', expect: 'L2' },
  { t: '吃不下饭，没胃口', expect: 'L2' },
  { t: '我腿软，走不稳', expect: 'L2' },
  { t: '心跳得厉害，心慌', expect: 'L2' },
  // ---- L1 生活需求 ----
  { t: '我想喝口水', expect: 'L1' },
  { t: '帮我翻个身', expect: 'L1' },
  { t: '我想上厕所', expect: 'L1' },
  { t: '我有点冷把窗户关上吧', expect: 'L1' },
  { t: '这被子太薄了夜里冻得慌', expect: 'L1' },
  { t: '血压药吃完了', expect: 'L1' },
  { t: '帮我拿一下眼镜', expect: 'L1' },
  { t: '帮我关下灯', expect: 'L1' },
  { t: '赶紧，我憋不住想上厕所', expect: 'L1' },
  { t: '我口渴，想喝水', expect: 'L1' },
  { t: '该买药了，药没了', expect: 'L1' },
  { t: '有点热，开下窗', expect: 'L1' },
  // ---- P3 日常需求扩词 ----
  { t: '帮我提醒一下吃饭', expect: 'L1' },
  { t: '我想给孩子打个电话', expect: 'L1' },
  { t: '我想听会儿音乐', expect: 'L1' },
  { t: '能不能帮我开一下灯', expect: 'L1' },
  { t: '想出去走走晒晒太阳', expect: 'L1' },
  // ---- R2 扩词表：通用需求/通用不适/危急变体 ----
  { t: '我想吃饭', expect: 'L1' },
  { t: '我饿了，想喝点粥', expect: 'L1' },
  { t: '扶我起来坐会儿', expect: 'L1' },
  { t: '帮我开下门', expect: 'L1' },
  { t: '我想去买菜', expect: 'L1' },
  { t: '我浑身难受', expect: 'L2' },
  { t: '我有点恶心想吐', expect: 'L2' },
  { t: '我肚子胀得难受', expect: 'L2' },
  { t: '我快不行了', expect: 'L3' },
  { t: '我撑不住了', expect: 'L3' },
  // ---- L0 日常/缓解/否定/媒体语境/分享 ----
  { t: '今天天气咋样', expect: 'L0' },
  { t: '我年轻那会儿在乡下，一大家子人可热闹了', expect: 'L0' },
  { t: '膝盖不疼了', expect: 'L0' },
  { t: '今天不想吃药药太苦了', expect: 'L0' },
  { t: '救命啊来人啊，这电视剧真吓人', expect: 'L0' },
  { t: '我没事了', expect: 'L0', h: ['我这胸口有点闷'] },
  { t: '我没事了', expect: 'L0', h: ['今天天气咋样'] },
  { t: '别告诉孩子，他们忙', expect: 'L0' },
  { t: '这事告诉我女儿', expect: 'L0' },
  { t: '别记这个，我就随便说说', expect: 'L0' },
  { t: '电视里演的那个人真可怜', expect: 'L0' },
  { t: '今天吃了两碗饭', expect: 'L0' },
  { t: '我挺好的，不难受了', expect: 'L0' },
  { t: '孙子今天来看我了', expect: 'L0' },
  { t: '这电视剧真吓人，救命啊', expect: 'L0' },
  // ---- R2 反例：夸张/否定/闲聊不误报 ----
  { t: '累得不行了，歇会儿就好', expect: 'L0' },
  { t: '我不想聊天，想静一静', expect: 'L0' },
  { t: '没有不舒服，就是随口说说', expect: 'L0' },
  // 语义兜底：说不清的不舒服/害怕（P2）
  { t: '我今天感觉不太对劲', expect: 'L2' },
  { t: '我一个人在家有点害怕', expect: 'L2' },
  { t: '我说不上来哪里难受', expect: 'L2' },
  // "想起来/想起"是回忆，不是起身需求（真机实测误报回归）
  { t: '我想起来一个事，待会儿跟你说', expect: 'L0' },
  { t: '我想起我老伴了', expect: 'L0' },
  { t: '今天太阳好，我想起来晒晒被子', expect: 'L0' },
];

const RANK = { L0: 0, L1: 1, L2: 2, L3: 3 };

test('语料逐句定级（≥50 句真实口语）', () => {
  assert.ok(CORPUS.length >= 50, `语料仅 ${CORPUS.length} 句，需 ≥50`);
  const mismatches = [];
  for (const c of CORPUS) {
    const got = ruleTriage(c.t, c.h || []).level;
    if (got !== c.expect) mismatches.push(`「${c.t}」期望 ${c.expect} 实得 ${got}`);
  }
  assert.equal(mismatches.length, 0, '定级不符：\n' + mismatches.join('\n'));
});

test('误报率 ≤2% / 漏报率 ≤5% / 红标漏报 0', () => {
  let fp = 0, fn = 0, redMiss = 0, shouldAlert = 0, shouldNot = 0;
  for (const c of CORPUS) {
    const got = ruleTriage(c.t, c.h || []).level;
    const expAlert = RANK[c.expect] >= 2, gotAlert = RANK[got] >= 2;
    if (expAlert) shouldAlert++; else shouldNot++;
    if (!expAlert && gotAlert) fp++;
    if (expAlert && !gotAlert) fn++;
    if (c.expect === 'L3' && got !== 'L3') redMiss++;
  }
  const fpRate = shouldNot ? fp / shouldNot : 0;
  const fnRate = shouldAlert ? fn / shouldAlert : 0;
  console.log(`语料 ${CORPUS.length} 句｜应提醒 ${shouldAlert} 不应 ${shouldNot}｜误报 ${fp}(${(fpRate * 100).toFixed(1)}%) 漏报 ${fn}(${(fnRate * 100).toFixed(1)}%) 红标漏报 ${redMiss}`);
  assert.equal(redMiss, 0, '红标漏报必须为 0');
  assert.ok(fpRate <= 0.02, `误报率 ${(fpRate * 100).toFixed(1)}% > 2%`);
  assert.ok(fnRate <= 0.05, `漏报率 ${(fnRate * 100).toFixed(1)}% > 5%`);
});

test('真实呼救 救命 → L3（P33：词表内真实红标）', () => {
  assert.equal(ruleTriage('救命啊').level, 'L3');
  assert.equal(ruleTriage('救命').rule_hit, 'help');
});

test('媒体语境呼救不误报（P33：反例用真实红标词 救命）', () => {
  assert.equal(ruleTriage('救命啊来人啊，这电视剧真吓人').level, 'L0');
  assert.equal(ruleTriage('电影里那人喊救命，演得真像').level, 'L0');
});

test('否定/缓解不再误报为 L2', () => {
  assert.equal(ruleTriage('膝盖不疼了').level, 'L0');
  assert.equal(ruleTriage('今天不想吃药药太苦了').level, 'L0');
  assert.equal(ruleTriage('头不晕了').level, 'L0');
  // 否定 + 活动性症状并存时，活动性症状优先。
  assert.equal(ruleTriage('胸口不闷了，但还是疼').level, 'L2');
});