// ==========================================
// OPERATION: SURABAYA — NOTIFIKASI GPS DALAM-APLIKASI
// Dialog izin lokasi bawaan browser sering tidak terlihat saat layar penuh.
// Banner ini berada di dalam halaman (DOM) sehingga tetap tampil di layar penuh,
// dan tombolnya memicu ulang permintaan izin lokasi (gesture pengguna).
// Dipanggil dari app.js lewat window.PlayerGps.{onStart,onFix,onError,onStop}.
// ==========================================
(function () {
  'use strict';

  const NO_FIX_MS = 8000;      // tanpa fix selama ini -> tampilkan banner "menunggu GPS"
  const PROMPT_HIDDEN_MS = 5000; // izin masih menggantung selama ini di layar penuh -> tawarkan keluar layar penuh

  let banner = null;
  let noFixTimer = null;
  let hiddenPromptTimer = null;
  let permStatus = null;
  let fixed = false;
  let requesting = false;
  let wasFullscreenBeforeRetry = false;

  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const isFs = () => !!fsEl();
  const gameplayOn = () => typeof gameplayOpened !== 'undefined' && gameplayOpened;

  function ensureBanner() {
    if (banner) return banner;
    banner = document.createElement('div');
    banner.id = 'gpsNotice';
    banner.className = 'gps-notice hidden';
    banner.setAttribute('role', 'alertdialog');
    banner.setAttribute('aria-live', 'assertive');
    banner.innerHTML =
      '<span class="gps-notice-icon" aria-hidden="true">⌖</span>' +
      '<div class="gps-notice-body"><strong id="gpsNoticeTitle"></strong><p id="gpsNoticeMsg"></p>' +
      '<div class="gps-notice-actions"><button type="button" id="gpsNoticeMain" class="gps-notice-btn primary"></button>' +
      '<button type="button" id="gpsNoticeAlt" class="gps-notice-btn hidden"></button></div></div>' +
      '<button type="button" id="gpsNoticeClose" class="gps-notice-close" aria-label="Tutup">×</button>';
    // Ditempel ke <body>: ikut tampil ketika <html> sedang layar penuh
    document.body.appendChild(banner);
    banner.querySelector('#gpsNoticeClose').addEventListener('click', hide);
    return banner;
  }

  function show(opts) {
    if (!gameplayOn() && !opts.force) return;
    ensureBanner();
    banner.dataset.kind = opts.kind || 'info';
    banner.querySelector('#gpsNoticeTitle').textContent = opts.title;
    banner.querySelector('#gpsNoticeMsg').textContent = opts.msg;
    const main = banner.querySelector('#gpsNoticeMain');
    const alt = banner.querySelector('#gpsNoticeAlt');
    main.textContent = opts.mainLabel || '';
    main.classList.toggle('hidden', !opts.mainLabel);
    main.disabled = !!opts.mainDisabled;
    main.onclick = opts.onMain || null;
    alt.textContent = opts.altLabel || '';
    alt.classList.toggle('hidden', !opts.altLabel);
    alt.onclick = opts.onAlt || null;
    banner.querySelector('#gpsNoticeClose').classList.toggle('hidden', !opts.closable);
    banner.classList.remove('hidden');
  }

  const okShown = () => !!banner && !banner.classList.contains('hidden') && banner.dataset.kind === 'ok';

  function hide() {
    banner?.classList.add('hidden');
    clearTimeout(hiddenPromptTimer);
  }

  // ---------- keadaan banner ----------
  function showPrompt() {
    show({
      kind: 'warn',
      title: 'AKTIFKAN GPS',
      msg: 'Izinkan akses lokasi agar posisimu tampil di peta tim dan base bisa ditentukan.',
      mainLabel: 'AKTIFKAN GPS',
      onMain: requestGps
    });
  }

  function showDenied() {
    show({
      kind: 'err',
      title: 'IZIN LOKASI DIBLOKIR',
      msg: 'Buka pengaturan situs di browser (ikon gembok/⋮ → Izin → Lokasi → Izinkan), lalu tekan COBA LAGI.',
      mainLabel: 'COBA LAGI',
      onMain: requestGps
    });
  }

  function showUnavailable() {
    show({
      kind: 'err',
      title: 'SINYAL GPS TIDAK TERSEDIA',
      msg: 'Nyalakan Lokasi/GPS di perangkat dan pindah ke area terbuka, lalu tekan COBA LAGI.',
      mainLabel: 'COBA LAGI',
      onMain: requestGps
    });
  }

  function showWaiting() {
    show({
      kind: 'info',
      title: 'MENUNGGU SINYAL GPS',
      msg: 'GPS belum mendapat posisi. Pastikan Lokasi aktif dan kamu berada di area terbuka.',
      mainLabel: 'COBA LAGI',
      onMain: requestGps
    });
  }

  function showRequesting(offerExitFullscreen) {
    show({
      kind: 'info',
      title: 'MENUNGGU IZIN LOKASI',
      msg: offerExitFullscreen
        ? 'Dialog izin mungkin tertutup oleh layar penuh. Ketuk tombol di bawah untuk keluar layar penuh sementara.'
        : 'Pilih "Izinkan" pada dialog lokasi browser.',
      mainLabel: 'MEMINTA IZIN...',
      mainDisabled: true,
      altLabel: offerExitFullscreen ? 'KELUAR LAYAR PENUH & COBA LAGI' : '',
      onAlt: retryOutsideFullscreen
    });
  }

  function showBackToFullscreen() {
    show({
      kind: 'ok',
      title: 'GPS AKTIF',
      msg: 'Izin lokasi diterima. Ketuk untuk kembali ke layar penuh.',
      mainLabel: 'KEMBALI LAYAR PENUH',
      onMain: async () => {
        await enterFullscreen();
        hide();
      },
      closable: true,
      force: true
    });
  }

  async function enterFullscreen() {
    const root = document.documentElement;
    try {
      const req = root.requestFullscreen || root.webkitRequestFullscreen;
      if (req && !isFs()) await req.call(root);
    } catch (e) { /* diabaikan */ }
    try {
      if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape');
    } catch (e) { /* iOS / tidak didukung */ }
  }

  async function exitFullscreen() {
    try {
      const ex = document.exitFullscreen || document.webkitExitFullscreen;
      if (ex && isFs()) await ex.call(document);
    } catch (e) { /* diabaikan */ }
  }

  // ---------- permintaan izin ----------
  function restartTracking() {
    if (typeof startGameplayGpsTracking === 'function' && gameplayOn()) startGameplayGpsTracking();
  }

  function requestGps() {
    if (requesting) return;
    if (!('geolocation' in navigator)) { show({ kind: 'err', title: 'GPS TIDAK DIDUKUNG', msg: 'Browser ini tidak mendukung geolokasi.' }); return; }
    requesting = true;
    showRequesting(false);
    clearTimeout(hiddenPromptTimer);
    // Jika masih menggantung di layar penuh, dialog native kemungkinan tersembunyi
    if (isFs()) hiddenPromptTimer = setTimeout(() => { if (requesting) showRequesting(true); }, PROMPT_HIDDEN_MS);

    navigator.geolocation.getCurrentPosition(
      () => {
        requesting = false;
        clearTimeout(hiddenPromptTimer);
        restartTracking();                 // watch lama mungkin sudah mati karena error izin
        if (wasFullscreenBeforeRetry && !isFs()) {
          wasFullscreenBeforeRetry = false;
          showBackToFullscreen();          // butuh ketukan pengguna untuk masuk layar penuh lagi
        } else {
          hide();
        }
      },
      (err) => {
        requesting = false;
        clearTimeout(hiddenPromptTimer);
        if (err && err.code === 1) showDenied();
        else if (err && err.code === 2) showUnavailable();
        else showWaiting();
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  }

  async function retryOutsideFullscreen() {
    wasFullscreenBeforeRetry = true;
    requesting = false;                    // batalkan permintaan yang menggantung, ulangi di luar layar penuh
    clearTimeout(hiddenPromptTimer);
    await exitFullscreen();
    setTimeout(requestGps, 300);
  }

  // ---------- status izin (Permissions API) ----------
  async function watchPermission() {
    if (permStatus || !navigator.permissions || !navigator.permissions.query) return;
    try {
      permStatus = await navigator.permissions.query({ name: 'geolocation' });
      permStatus.onchange = () => {
        if (!gameplayOn()) return;
        if (permStatus.state === 'granted') {
          if (!fixed) { restartTracking(); }
          if (!wasFullscreenBeforeRetry && !okShown()) hide();
        } else if (permStatus.state === 'denied') {
          showDenied();
        } else if (!fixed) {
          showPrompt();
        }
      };
    } catch (e) { permStatus = null; }
  }

  async function evaluateInitial() {
    await watchPermission();
    if (!gameplayOn() || fixed) return;
    const state = permStatus ? permStatus.state : 'unknown';
    if (state === 'denied') showDenied();
    else if (state === 'prompt') showPrompt();
  }

  // ---------- hook dari app.js ----------
  window.PlayerGps = {
    onStart() {
      fixed = false;
      clearTimeout(noFixTimer);
      noFixTimer = setTimeout(() => { if (!fixed && gameplayOn() && !requesting) showWaiting(); }, NO_FIX_MS);
      evaluateInitial();
    },
    onFix() {
      fixed = true;
      requesting = false;
      clearTimeout(noFixTimer);
      clearTimeout(hiddenPromptTimer);
      if (!wasFullscreenBeforeRetry && !okShown()) hide();
    },
    onError(err) {
      const code = err && err.code;
      if (code === 1) showDenied();
      else if (code === 2) showUnavailable();
      else if (code === 0) show({ kind: 'err', title: 'GPS TIDAK DIDUKUNG', msg: 'Browser ini tidak mendukung geolokasi.' });
      // code 3 (timeout): watch lanjut sendiri; banner "menunggu" muncul via noFixTimer
    },
    onStop() {
      clearTimeout(noFixTimer);
      clearTimeout(hiddenPromptTimer);
      if (!gameplayOn()) { wasFullscreenBeforeRetry = false; hide(); return; }
      if (!okShown()) hide();
    },
    request: requestGps
  };
})();
