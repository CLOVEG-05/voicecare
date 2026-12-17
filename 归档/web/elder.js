/* 声寻 · 长辈端状态机
 * 当前：本地演示模式（预置回应 + 浏览器朗读），界面与真实流程一致。
 * M2 接入：QCA Realtime 语音中继后，DEMO 关闭，走真实麦克风→云端→语音闭环。
 */
(function () {
  'use strict';

  var API = '/functions/v1/app/api';
  var demo = true; // 后端健康检查成功后置 false

  var statusEl = document.getElementById('status');
  var hintEl = document.getElementById('hint');
  var talkBtn = document.getElementById('talkBtn');
  var caption = document.getElementById('caption');
  var captionText = document.getElementById('captionText');
  var fallback = document.getElementById('textFallback');
  var textInput = document.getElementById('textInput');
  var badge = document.getElementById('modeBadge');
  var settings = document.getElementById('settings');

  var state = 'idle'; // idle | listening | thinking | speaking
  var demoTurn = 0;

  var DEMO_REPLIES = [
    '哎，我在呢。今天家里就您一个人呀？别闷着，跟我聊聊，我今天哪儿也不去，就陪着您。',
    '您说的这个我可爱听了。那时候的日子虽然苦，可人情味儿浓。您再给我讲讲，后来怎么样了？',
    '今天是星期二，您记性挺好的，还惦记着日子呢。对了，今天降温，您膝盖怕凉，护膝找出来戴上好不好？',
    '您呀，就是把孩子们都惦记遍了，唯独忘了自己。中午想吃点什么？红烧鱼怎么样，我陪您说说做法。'
  ];

  var DEMO_QUESTIONS = [
    '（演示）小暖啊，今天家里就我一个人，有点闷。',
    '（演示）我年轻那会儿在乡下，一大家子人可热闹了…',
    '（演示）今天星期几来着？',
    '（演示）孩子们都忙，我也不好老打扰他们。'
  ];

  function setState(next, statusText, hintText) {
    state = next;
    talkBtn.classList.remove('listening', 'thinking', 'speaking');
    if (next !== 'idle') talkBtn.classList.add(next);
    statusEl.textContent = statusText;
    hintEl.textContent = hintText;
  }

  function speak(text, onDone) {
    caption.hidden = false;
    captionText.textContent = text;
    if (!('speechSynthesis' in window)) { if (onDone) onDone(); return; }
    try {
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = 0.92;
      var voices = window.speechSynthesis.getVoices();
      var zh = voices.filter(function (v) { return /zh|Chinese/i.test(v.lang + v.name); });
      if (zh.length) u.voice = zh[0];
      u.onend = function () { if (onDone) onDone(); };
      u.onerror = function () { if (onDone) onDone(); };
      window.speechSynthesis.speak(u);
      // 兜底：某些环境 onend 不触发
      setTimeout(function () { if (state === 'speaking' && onDone) onDone(); }, Math.max(6000, text.length * 260));
    } catch (e) { if (onDone) onDone(); }
  }

  function finishSpeaking() {
    setState('idle', '想聊聊天，就点一下', '点一下，开口说话就行');
  }

  function handleUserText(text) {
    setState('thinking', '小暖在想…', '稍等一下下');
    setTimeout(function () {
      var reply = demo
        ? DEMO_REPLIES[demoTurn++ % DEMO_REPLIES.length]
        : '（云端回复接入中）';
      setState('speaking', '小暖在说话', '再点一下，可以打断我');
      speak(reply, finishSpeaking);
    }, demo ? 900 : 0);
  }

  /* ---- 演示模式：点击按钮模拟一轮"倾听→回应" ---- */
  function demoListen() {
    setState('listening', '我在听，您慢慢说', '说完再点一下按钮');
    var q = DEMO_QUESTIONS[demoTurn % DEMO_QUESTIONS.length];
    setTimeout(function () {
      if (state !== 'listening') return;
      caption.hidden = false;
      captionText.textContent = q;
      caption.querySelector('.who').textContent = '您（演示输入）';
      setTimeout(function () {
        if (state !== 'listening') return;
        caption.querySelector('.who').textContent = '小暖';
        handleUserText(q);
      }, 1800);
    }, 1500);
  }

  /* ---- 真实语音识别尝试（M2 前的过渡；失败自动降级打字） ---- */
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recog = null;

  function tryRealListen() {
    if (!SR) { showFallback(); return; }
    try {
      recog = new SR();
      recog.lang = 'zh-CN';
      recog.interimResults = false;
      recog.maxAlternatives = 1;
      setState('listening', '我在听，您慢慢说', '说完稍等，我在认真听');
      recog.onresult = function (ev) {
        var text = ev.results[0][0].transcript;
        caption.hidden = false;
        caption.querySelector('.who').textContent = '您';
        captionText.textContent = text;
        handleUserText(text);
      };
      recog.onerror = function () { showFallback(); };
      recog.onend = function () { if (state === 'listening') showFallback(); };
      recog.start();
    } catch (e) { showFallback(); }
  }

  function showFallback() {
    setState('idle', '没关系，打字也一样', '小暖看字也一样认真');
    fallback.hidden = false;
    textInput.focus();
  }

  talkBtn.addEventListener('click', function () {
    if (state === 'speaking') {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      finishSpeaking();
      return;
    }
    if (state === 'listening') {
      if (recog) { try { recog.stop(); } catch (e) {} }
      return;
    }
    if (state === 'thinking') return;
    fallback.hidden = true;
    if (demo) demoListen(); else tryRealListen();
  });

  fallback.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = textInput.value.trim();
    if (!text) return;
    textInput.value = '';
    fallback.hidden = true;
    caption.hidden = false;
    caption.querySelector('.who').textContent = '您';
    captionText.textContent = text;
    handleUserText(text);
  });

  /* ---- 家人设置 ---- */
  document.getElementById('gearBtn').addEventListener('click', function () { settings.showModal(); });
  document.getElementById('closeSettings').addEventListener('click', function () { settings.close(); });
  document.getElementById('joinBtn').addEventListener('click', function () {
    var code = document.getElementById('pairInput').value.trim();
    var msg = document.getElementById('joinMsg');
    if (!/^\d{6}$/.test(code)) { msg.textContent = '请输入 6 位数字配对码'; msg.style.color = 'var(--danger)'; return; }
    if (demo) {
      msg.textContent = '演示模式：部署并连接家人后，这里输入配对码即可绑定。';
      msg.style.color = 'var(--site-muted)';
      return;
    }
    fetch(API + '/family/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code })
    }).then(function (r) { return r.json(); }).then(function (d) {
      msg.textContent = d.ok ? '连上了！家人能看到您的陪伴简报了。' : (d.message || '配对码不对或已过期，请家人重新生成一个。');
      msg.style.color = d.ok ? 'var(--ok)' : 'var(--danger)';
    }).catch(function () {
      msg.textContent = '网络开小差了，稍后再试一次。';
      msg.style.color = 'var(--danger)';
    });
  });

  /* ---- 后端健康检查：成功则退出演示模式 ---- */
  fetch(API + '/health').then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.ok) {
      demo = false;
      badge.textContent = '云端陪伴已连接';
    }
  }).catch(function () { /* 保持演示模式 */ });

  if ('speechSynthesis' in window) window.speechSynthesis.getVoices();
})();