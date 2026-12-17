/* 声寻 · 家属端（当前为示例数据演示，M3 接入真实后端） */
(function () {
  'use strict';

  var navBtns = document.querySelectorAll('.nav-btn[data-view]');
  navBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      navBtns.forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      document.querySelectorAll('section.view').forEach(function (v) { v.classList.remove('active'); });
      document.getElementById('view-' + btn.dataset.view).classList.add('active');
    });
  });

  document.querySelectorAll('[data-ack]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var item = btn.closest('.alert-item');
      item.classList.add('acked');
      item.classList.remove('urgent');
      btn.textContent = '已确认';
      btn.disabled = true;
    });
  });

  document.getElementById('feedbackBtn').addEventListener('click', function () {
    var text = document.getElementById('feedbackText').value.trim();
    var msg = document.getElementById('feedbackMsg');
    if (!text) { msg.textContent = '写一两句感受就好，不用长。'; msg.style.color = 'var(--warn)'; return; }
    // M3：POST /functions/v1/app/api/feedback
    document.getElementById('feedbackText').value = '';
    msg.textContent = '已记录（演示模式）。谢谢您，这条反馈会进入下一轮改进。';
    msg.style.color = 'var(--ok)';
  });

  document.getElementById('newCodeBtn').addEventListener('click', function () {
    var code = String(Math.floor(100000 + Math.random() * 900000));
    document.getElementById('pairCode').textContent = code;
    // M3：POST /functions/v1/app/api/family/pairing-code
  });
})();