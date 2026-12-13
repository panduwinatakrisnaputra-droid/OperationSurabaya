(function () {
  'use strict';
  // Modal panduan dudukan HP: dibuka dengan tombol "!" di samping tombol login.
  var btn = document.getElementById('standGuideBtn');
  var modal = document.getElementById('standGuideModal');
  var closeBtn = document.getElementById('standGuideClose');
  if (!btn || !modal || !closeBtn) return;

  function open() {
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    closeBtn.focus();
  }
  function close() {
    modal.classList.add('hidden');
    document.body.style.overflow = '';
    btn.focus();
  }

  btn.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  modal.addEventListener('click', function (e) { if (e.target === modal) close(); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) close();
  });
})();
