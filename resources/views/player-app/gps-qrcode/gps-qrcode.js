// ==========================================
// OPERATION: SURABAYA — GPS QR CODE (halaman penjaga QR upgrade senjata)
// Penjaga QR (printout) membuka halaman ini di HP, mengisi kode room + nama stasiun,
// lalu menyalakan GPS. Posisi dikirim berkala ke server dan ditampilkan di
// peta pemain (player-map.js) dan dashboard.
//
// API (lihat README.md):
//   POST /api/gps-qrcode/location  { room_code, station_id, station_name, latitude, longitude, accuracy, timestamp }
//   POST /api/gps-qrcode/stop      { room_code, station_id }
// Dapat diisi lewat URL: /gps-qrcode/?room=1F6B49C2&name=QR%20UPGRADE%201
// ==========================================
(function () {
  'use strict';

  const API_BASE = window.OPS_API_BASE ||
    (window.location.protocol === 'file:' ? 'https://operationsurabaya.pipip.my.id' : window.location.origin);
  const SEND_MS = 4000;          // jarak minimum antar pengiriman saat ada fix baru
  const HEARTBEAT_MS = 10000;    // kirim ulang walau posisi tidak berubah (penanda "masih hidup")
  const WEAK_ACCURACY_M = 50;    // akurasi lebih buruk dari ini → beri peringatan
  const REQ_TIMEOUT_MS = 8000;

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
  };

  // ID stasiun tetap per HP: reload / sambung ulang memperbarui marker yang sama
  function stationId() {
    let id = store.get('gpsqr_station_id');
    if (!id) {
      const b = new Uint8Array(4);
      (window.crypto || window.msCrypto).getRandomValues(b);
      id = 'QR-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      store.set('gpsqr_station_id', id);
    }
    return id;
  }
  const STATION_ID = stationId();

  let active = false;
  let watchId = null;
  let tickTimer = null;
  let hintTimer = null;      // petunjuk bila GPS tak kunjung dapat sinyal
  let wakeLock = null;
  let lastFix = null;        // { lat, lng, acc, at }
  let lastSentFixAt = 0;
  let lastSentAt = 0;
  let sentCount = 0;
  let sending = false;
  let room = '';
  let name = '';

  function setPill(kind, text) {
    const p = $('gqPill');
    p.className = 'gq-pill ' + kind;
    p.textContent = text;
  }
  function setMsg(text, kind) {
    const m = $('gqMsg');
    m.textContent = text;
    m.className = 'gq-msg' + (kind ? ' ' + kind : '');
  }
  const pad = (n) => String(n).padStart(2, '0');
  const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  function renderFix() {
    if (!lastFix) return;
    $('gqLat').textContent = lastFix.lat.toFixed(6);
    $('gqLng').textContent = lastFix.lng.toFixed(6);
    $('gqAcc').textContent = lastFix.acc != null ? `±${Math.round(lastFix.acc)} m` : '—';
  }

  // ---------- KIRIM KE SERVER ----------
  async function post(path, body) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
    try {
      const res = await fetch(API_BASE + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        let msg = data.detail || data.message || `HTTP ${res.status}`;
        if (Array.isArray(msg)) msg = msg.map((e) => e.msg || JSON.stringify(e)).join('; ');
        else if (typeof msg === 'object') msg = msg.message || msg.msg || JSON.stringify(msg);
        throw new Error(msg);
      }
      return data;
    } finally { clearTimeout(t); }
  }

  async function sendLocation() {
    if (!active || !lastFix || sending) return;
    sending = true;
    const fix = lastFix;
    try {
      await post('/api/gps-qrcode/location', {
        room_code: room,
        station_id: STATION_ID,
        station_name: name,
        latitude: fix.lat,
        longitude: fix.lng,
        accuracy: fix.acc,
        timestamp: new Date(fix.at).toISOString()
      });
      sentCount += 1;
      lastSentFixAt = fix.at;
      lastSentAt = Date.now();
      $('gqSent').textContent = sentCount + '×';
      $('gqLast').textContent = clock(new Date(lastSentAt));
      setPill('on', 'ON');
      if (fix.acc != null && fix.acc > WEAK_ACCURACY_M) {
        setMsg(`GPS menyala, tetapi akurasi lemah (±${Math.round(fix.acc)} m). Pindah ke tempat terbuka.`, 'warn');
      } else {
        setMsg('GPS menyala. Posisimu tampil di peta pemain & dashboard.', 'ok');
      }
    } catch (e) {
      setPill('err', 'GAGAL KIRIM');
      setMsg('Gagal mengirim lokasi: ' + (e.name === 'AbortError' ? 'koneksi timeout' : e.message) + '. Mencoba lagi...', 'err');
    } finally { sending = false; }
  }

  function tick() {
    if (!active || !lastFix) return;
    const now = Date.now();
    const sinceSend = now - lastSentAt;
    const newFix = lastFix.at > lastSentFixAt;
    if ((newFix && sinceSend >= SEND_MS) || sinceSend >= HEARTBEAT_MS) sendLocation();
  }

  // ---------- GPS ----------
  function clearHint() { clearTimeout(hintTimer); hintTimer = null; }

  // Browser bawaan aplikasi (WhatsApp/Instagram/Facebook/Line/TikTok dll.) sering tidak menampilkan
  // permintaan izin lokasi sama sekali, sehingga halaman macet di "mencari sinyal".
  function inAppBrowser() {
    return /FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger|TikTok|musical_ly|Snapchat|Twitter|GSA\/|; wv\)|WhatsApp/i
      .test(navigator.userAgent || '');
  }

  function showNoFixHint() {
    if (!active || lastFix) return;
    const tips = inAppBrowser()
      ? 'Kamu membuka halaman ini di browser dalam aplikasi (WhatsApp/Instagram/dll.). Buka lewat Chrome atau Safari: ketuk menu ⋮ lalu "Buka di browser".'
      : 'Belum dapat lokasi. Cek: (1) Lokasi/GPS HP menyala, (2) izin lokasi untuk browser = Diizinkan (di iPhone: Pengaturan > Privasi > Layanan Lokasi > Safari/Chrome), (3) pindah ke tempat terbuka, (4) izinkan jika muncul pop-up izin.';
    setMsg(tips, 'warn');
  }

  function onFix(pos) {
    clearHint();
    const c = pos.coords;
    lastFix = { lat: c.latitude, lng: c.longitude, acc: Number.isFinite(c.accuracy) ? c.accuracy : null, at: Date.now() };
    renderFix();
    if (!lastSentAt) sendLocation();   // fix pertama langsung dikirim
  }

  function onGeoError(err) {
    const map = {
      1: 'Izin lokasi ditolak. Aktifkan izin lokasi untuk situs ini di pengaturan browser, lalu coba lagi.',
      2: 'Posisi tidak tersedia. Pastikan GPS/Lokasi HP menyala dan sinyal cukup.',
      3: 'GPS terlalu lama mendapat sinyal. Pindah ke tempat terbuka.'
    };
    setMsg(map[err.code] || 'GPS bermasalah: ' + (err.message || 'tidak diketahui'), 'err');
    if (err.code === 1) { stop(false); setPill('err', 'IZIN DITOLAK'); }
    else setPill('wait', 'MENCARI GPS');
  }

  async function takeWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) { /* tidak didukung / ditolak: abaikan */ }
  }
  function dropWakeLock() {
    try { wakeLock && wakeLock.release(); } catch (_) {}
    wakeLock = null;
  }

  // ---------- START / STOP ----------
  function lockForm(on) {
    $('gqRoom').disabled = on;
    $('gqName').disabled = on;
    const b = $('gqToggle');
    b.textContent = on ? 'MATIKAN GPS' : 'NYALAKAN GPS';
    b.className = 'gq-btn ' + (on ? 'stop' : 'primary');
  }

  function start() {
    room = $('gqRoom').value.trim().toUpperCase();
    name = $('gqName').value.trim();
    if (!/^[A-Z0-9]{4,12}$/.test(room)) { setMsg('Kode room tidak valid (4–12 huruf/angka).', 'err'); $('gqRoom').focus(); return; }
    if (!name) { setMsg('Isi nama stasiun QR terlebih dahulu.', 'err'); $('gqName').focus(); return; }
    if (!('geolocation' in navigator)) { setMsg('Browser ini tidak mendukung GPS.', 'err'); setPill('err', 'TIDAK DIDUKUNG'); return; }

    store.set('gpsqr_room', room);
    store.set('gpsqr_name', name);

    active = true;
    lastFix = null; lastSentAt = 0; lastSentFixAt = 0; sentCount = 0;
    $('gqSent').textContent = '0×';
    $('gqLast').textContent = '—';
    lockForm(true);
    setPill('wait', 'MENCARI GPS');
    setMsg('Meminta izin lokasi & mencari sinyal GPS...', 'warn');

    // Fix cepat (akurasi rendah: Wi-Fi/sinyal seluler) supaya tidak menunggu GPS satelit yang lambat,
    // lalu watchPosition akurasi tinggi menggantikannya begitu satelit terkunci.
    navigator.geolocation.getCurrentPosition(
      (pos) => { if (active && !lastFix) onFix(pos); },
      () => { /* diabaikan: watchPosition yang melaporkan error */ },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 15000 }
    );
    watchId = navigator.geolocation.watchPosition(onFix, onGeoError, {
      enableHighAccuracy: true, maximumAge: 2000, timeout: 30000
    });
    clearHint();
    hintTimer = setTimeout(showNoFixHint, 12000);
    // Jika izin sudah diblokir sebelumnya, tidak akan ada pop-up: beri tahu langsung.
    try {
      navigator.permissions && navigator.permissions.query({ name: 'geolocation' }).then((r) => {
        if (r.state === 'denied' && active && !lastFix) {
          setMsg('Izin lokasi untuk situs ini diblokir. Ketuk ikon gembok/pengaturan situs di address bar, ubah Lokasi menjadi Izinkan, lalu muat ulang halaman.', 'err');
          setPill('err', 'IZIN DITOLAK');
        }
      }).catch(() => {});
    } catch (_) {}
    tickTimer = setInterval(tick, 1000);
    takeWakeLock();
  }

  async function stop(notify = true) {
    const wasActive = active;
    active = false;
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    clearInterval(tickTimer); tickTimer = null;
    clearHint();
    dropWakeLock();
    lockForm(false);
    setPill('off', 'OFF');
    if (notify) setMsg('GPS dimatikan. Marker stasiun dihapus dari peta.', '');
    if (wasActive && notify) {
      try { await post('/api/gps-qrcode/stop', { room_code: room, station_id: STATION_ID }); }
      catch (_) { /* server akan menganggap offline sendiri bila tidak ada update */ }
    }
  }

  // ---------- INIT ----------
  const q = new URLSearchParams(location.search);
  $('gqRoom').value = (q.get('room') || store.get('gpsqr_room') || '').toUpperCase();
  $('gqName').value = q.get('name') || store.get('gpsqr_name') || '';
  $('gqStationId').textContent = STATION_ID;
  $('gqRoom').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  $('gqToggle').addEventListener('click', () => (active ? stop(true) : start()));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && active) takeWakeLock(); });
  window.addEventListener('pagehide', () => {
    // upaya terbaik memberi tahu server saat tab ditutup
    if (!active) return;
    try {
      const blob = new Blob([JSON.stringify({ room_code: room, station_id: STATION_ID })], { type: 'application/json' });
      navigator.sendBeacon && navigator.sendBeacon(API_BASE + '/api/gps-qrcode/stop', blob);
    } catch (_) {}
  });
})();
