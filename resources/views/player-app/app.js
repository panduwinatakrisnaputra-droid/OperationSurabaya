// ==========================================
// OPERATION: SURABAYA
// PLAYER PORTAL - APP.JS (SYNCED COMMS + YOLO WEAPON & PLATE LOOP + CROSSHAIR)
// ==========================================

const API_BASE = window.OPS_API_BASE || (window.location.protocol === 'file:' ? 'https://operationsurabaya.pipip.my.id' : window.location.origin);
window.OPS_API_BASE = API_BASE;

const $ = (id) => document.getElementById(id);

let player = null;
let match = null;
let roomsCache = [];
let pollHandle = null;
let accessToken = localStorage.getItem('access_token') || sessionStorage.getItem('access_token');

let cameraStream = null;
let gameplayOpened = false;
let healthPollHandle = null;
let playerEliminated = false;
let shootCooldown = false;
let timerTickHandle = null;
let timerSyncHandle = null;

// Weapon & Target Detection State
let gunDetectHandle = null;
let gunDetectInFlight = false;
let latestGunDetection = {
  detected: false,
  on_target: false,
  confidence: 0,
  box: null,
  plat: null,
  require_gun: true,
  gun_detected: false,
  relation: 'unknown',
  can_shoot: false,
  updatedAt: 0
};
let latestMatchPlayers = [];
let latestMatchBases = [];   // HP base tiap tim dari /health (fitur Base HP)

// QR & Tactical Objective State
let weaponQrScanner = null;
let weaponQrBusy = false;
let weaponQrRestartGameplayCamera = false;
let ghostQrScanner = null;
let ghostQrBusy = false;
let ghostQrRestartGameplayCamera = false;
let ghostModeUntil = null;
let ghostModeTickHandle = null;


// [TAMBAHAN GPS]
let gpsWatchId = null;
let gpsSendTimer = null;
let latestGpsCoords = null;

// ==========================================
// API CONFIGURATION & STATE BROADCASTER
// ==========================================

async function api(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    ...(options.headers || {})
  };

  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    let errMsg = body.detail || body.message || `HTTP ${response.status}`;
    if (Array.isArray(errMsg)) {
      errMsg = errMsg.map((e) => e.msg || JSON.stringify(e)).join('; ');
    } else if (typeof errMsg === 'object') {
      errMsg = errMsg.message || errMsg.msg || JSON.stringify(errMsg);
    }
    throw new Error(errMsg);
  }

  return body;
}

function saveToken(token) {
  accessToken = token || null;

  if (accessToken) {
    localStorage.setItem('access_token', accessToken);
    sessionStorage.removeItem('access_token');
  } else {
    localStorage.removeItem('access_token');
    sessionStorage.removeItem('access_token');
    localStorage.removeItem('player_portal_context');
    broadcastPlayerPortalSync('logged_out');
  }
}

// Sinkronkan state player-app ke localStorage & Tactical Comms secara real-time
function broadcastPlayerPortalSync(reason = 'state_update') {
  const context = accessToken && player ? {
    player,
    match: match || null,
    teamCode: window.currentPlayerTeam || null,
    view: gameplayOpened ? 'gameplay' : match ? 'lobby' : 'rooms',
    matchStatus: match?.status || null,
    players: latestMatchPlayers,
    savedAt: Date.now()
  } : null;

  if (context) {
    localStorage.setItem('player_portal_context', JSON.stringify(context));
  }

  window.dispatchEvent(new CustomEvent('ops-player-state-sync', {
    detail: { reason, context }
  }));
}

function persistPortalContext(view = null) {
  if (!accessToken || !player) return;
  const context = {
    player,
    match: match || null,
    teamCode: window.currentPlayerTeam || null,
    view: view || (gameplayOpened ? 'gameplay' : match ? 'lobby' : 'rooms'),
    matchStatus: match?.status || null,
    players: latestMatchPlayers,
    savedAt: Date.now()
  };
  localStorage.setItem('player_portal_context', JSON.stringify(context));
  window.dispatchEvent(new CustomEvent('ops-player-state-sync', {
    detail: { reason: 'persist', context }
  }));
}

async function restorePortalSession() {
  if (!accessToken) return;
  let context = null;
  try {
    context = JSON.parse(localStorage.getItem('player_portal_context') || 'null');
  } catch (_) {}

  if (!context || !context.player || !context.player.id) {
    saveToken(null);
    return;
  }

  player = context.player;
  match = context.match || null;
  window.currentPlayerTeam = context.teamCode || null;
  latestMatchPlayers = Array.isArray(context.players) ? context.players : [];

  $('loginPanel').classList.add('hidden');
  $('teamPanel').classList.add('hidden');
  $('lobbyPanel').classList.add('hidden');
  $('gameplayPanel').classList.add('hidden');
  document.body.classList.remove('in-gameplay');

  if (match && match.id && context.teamCode) {
    $('roomPanel').classList.add('hidden');
    $('lobbyPanel').classList.remove('hidden');
    $('lobbyWelcome').textContent = `${player.player_number ? `#${player.player_number} · ` : ''}${player.full_name} (@${player.username})`;
    $('operationStatus').textContent = 'LOBBY';
    persistPortalContext('lobby');

    await refreshLobby();
    if (match && !gameplayOpened) {
      if (pollHandle) clearInterval(pollHandle);
      pollHandle = setInterval(refreshLobby, 3000);
    }
    return;
  }

  match = null;
  window.currentPlayerTeam = null;
  await continueToTeam(player);
}

function getPlayer(result) {
  if (result.player) return result.player;
  if (Array.isArray(result.data)) return result.data[0];
  if (result.data) return result.data;
  return null;
}

// ==========================================
// HINT MESSAGE
// ==========================================

function setHint(id, message, isError = false) {
  const element = $(id);
  if (!element) return;
  element.textContent = message;
  element.style.color = isError ? '#ff858a' : '';
}

// ==========================================
// CAMERA MANAGEMENT & FRAME CAPTURE
// ==========================================

// ---------- Balik kamera depan / belakang (dipakai kamera tembak & scanner QR) ----------
// Pilihan disimpan per bagian: kamera tembak (ops_game_facing) dan scanner QR (ops_qr_facing).
// Tombol ⇄ hanya muncul bila perangkat punya ≥ 2 kamera.
const QR_FACING_KEY = 'ops_qr_facing';
const GAME_FACING_KEY = 'ops_game_facing';
const facingMem = {};

function bacaFacing(key) {
  let v = facingMem[key];
  try { v = localStorage.getItem(key) || v; } catch (_) {}
  return v === 'user' ? 'user' : 'environment';
}
function simpanFacing(key, v) {
  facingMem[key] = v;
  try { localStorage.setItem(key, v); } catch (_) {}
}
function qrFacing() { return bacaFacing(QR_FACING_KEY); }

/** Jumlah kamera di perangkat (lengkap setelah izin kamera diberikan). */
async function jumlahKamera() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(d => d.kind === 'videoinput').length;
  } catch (_) { return 1; }
}

function buatTombolBalik(facing, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cam-flip-btn';
  btn.textContent = facing === 'user' ? '⇄ PAKAI KAMERA BELAKANG' : '⇄ PAKAI KAMERA DEPAN';
  btn.setAttribute('aria-label', 'Balik kamera depan / belakang');
  btn.addEventListener('click', onClick);
  return btn;
}

let gameplayFlipBusy = false;
async function flipGameplayCamera() {
  if (gameplayFlipBusy) return;
  gameplayFlipBusy = true;
  const sebelum = bacaFacing(GAME_FACING_KEY);
  simpanFacing(GAME_FACING_KEY, sebelum === 'user' ? 'environment' : 'user');
  try {
    await startGameplayCamera();
    if (!cameraStream) {                     // kamera yang diminta gagal → kembali
      simpanFacing(GAME_FACING_KEY, sebelum);
      await startGameplayCamera();
    }
  } finally {
    gameplayFlipBusy = false;
  }
}

async function attachGameplayFlip() {
  document.querySelectorAll('.game-flip').forEach(el => el.remove());
  const host = $('gameplayPanel');
  if (!host || !cameraStream || (await jumlahKamera()) < 2 || !cameraStream) return;
  const btn = buatTombolBalik(bacaFacing(GAME_FACING_KEY), flipGameplayCamera);
  btn.classList.add('game-flip');
  host.appendChild(btn);
}

function stopGameplayCamera() {
  stopGunDetectionLoop();
  document.querySelectorAll('.game-flip').forEach(el => el.remove());
  detachGameplayZoom();
  if (cameraStream) {
    cameraStream.getTracks().forEach(track => track.stop());
    cameraStream = null;
  }

  const video = $('gameplayCamera');
  if (video) {
    video.srcObject = null;
  }
}

function captureGameplayFrameBase64(quality = 0.72, maxWidth = 640) {
  const video = $('gameplayCamera');
  if (!video || !cameraStream || video.paused || video.ended || video.videoWidth === 0) {
    return null;
  }

  // Zoom digital (bila kamera tidak punya zoom hardware): kirim hanya bagian tengah 1/zoom
  // dari frame, sama persis dengan yang terlihat di layar → objek jauh tampak lebih besar
  // bagi detektor pistol & plat. Koordinat kotak deteksi tetap cocok dengan tampilan.
  const z = gameplayDigitalZoom();
  const sw = video.videoWidth / z;
  const sh = video.videoHeight / z;
  const sx = (video.videoWidth - sw) / 2;
  const sy = (video.videoHeight - sh) / 2;

  const scale = Math.min(1, maxWidth / sw);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));

  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

async function startGameplayCamera() {
  const video = $('gameplayCamera');
  const placeholder = $('cameraPlaceholder');
  const message = $('cameraMessage');
  const status = $('cameraStatus');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (message) {
      message.textContent = 'Browser tidak mendukung kamera atau halaman belum menggunakan HTTPS/localhost.';
    }
    if (status) status.textContent = 'CAMERA UNAVAILABLE';
    return;
  }

  try {
    if (status) status.textContent = 'REQUESTING CAMERA...';
    if (message) message.textContent = 'Meminta izin akses kamera...';

    stopGameplayCamera();
    stopAuthCamera();
    // beri waktu OS melepas kamera sebelum dibuka lagi (penting di Android)
    await new Promise(resolve => setTimeout(resolve, 300));

    // Kamera depan/belakang sesuai pilihan pemain (tombol ⇄). 'exact' dicoba dulu agar HP benar-benar
    // berpindah lensa; bila tidak ada (mis. laptop 1 webcam) turun ke 'ideal' lalu kamera apa saja.
    const facing = bacaFacing(GAME_FACING_KEY);
    const constraintAttempts = [
      { audio: false, video: { facingMode: { exact: facing }, width: { ideal: 1280 }, height: { ideal: 720 } } },
      { audio: false, video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } } },
      { audio: false, video: { facingMode: { ideal: facing } } },
      { audio: false, video: true }
    ];

    let lastError = null;
    cameraStream = null;
    for (const constraints of constraintAttempts) {
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastError = err;
        // izin ditolak / kamera tidak ada: percuma dicoba ulang dengan constraint lain
        // NotFoundError di sini bisa berarti "kamera depan/belakang yang diminta tidak ada"
        // (mis. laptop 1 webcam) → tetap coba constraint berikutnya; izin ditolak → berhenti.
        if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    if (!cameraStream) throw lastError || new Error('Kamera tidak tersedia');

    if (video) {
      video.srcObject = cameraStream;
      await video.play();
    }

    if (placeholder) placeholder.classList.add('hidden');
    if (status) status.textContent = 'CAMERA CONNECTED';
    if (message) message.textContent = 'Kamera berhasil diaktifkan.';

    attachGameplayZoom().catch(e => console.warn('Zoom kamera tembak tidak bisa dipasang:', e));
    attachGameplayFlip().catch(e => console.warn('Tombol balik kamera tidak bisa dipasang:', e));
    startGunDetectionLoop();
  } catch (error) {
    console.error('Kamera gagal diaktifkan:', error);
    if (placeholder) placeholder.classList.remove('hidden');
    if (status) status.textContent = 'CAMERA ERROR';

    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      if (message) message.textContent = 'Izin kamera ditolak. Izinkan akses kamera melalui pengaturan browser.';
    } else if (error.name === 'NotFoundError') {
      if (message) message.textContent = 'Kamera tidak ditemukan pada perangkat ini.';
    } else if (error.name === 'NotReadableError' || error.name === 'AbortError') {
      if (message) message.textContent = 'Kamera sedang dipakai aplikasi/tab lain. Tutup tab atau aplikasi yang memakai kamera, lalu tekan AKTIFKAN KAMERA lagi.';
    } else if (error.name === 'SecurityError') {
      if (message) message.textContent = 'Akses kamera diblokir oleh kebijakan keamanan browser/server (' + error.name + ').';
    } else {
      if (message) message.textContent = 'Kamera gagal diaktifkan (' + (error.name || 'Error') + (error.message ? ': ' + error.message : '') + ').';
    }
    updateShootButtonReadiness();
  }
}

// ==========================================
// ZOOM KAMERA TEMBAK (layar gameplay)
// Panel ZOOM di kiri bawah (seberang tombol FIRE): slider, tombol −/+, dan cubit dua jari.
//   • Kamera punya zoom hardware (umumnya HP Android/Chrome) → zoom asli lensa/sensor.
//   • Tidak punya (webcam laptop, sebagian HP) → ZOOM DIGITAL 1–4×: tampilan diperbesar dan
//     frame yang dikirim ke detektor pistol/plat ikut dipotong (captureGameplayFrameBase64),
//     jadi musuh yang jauh benar-benar lebih mudah terdeteksi, bukan sekadar tampilan.
// ==========================================
const GAME_ZOOM_KEY = 'ops_game_zoom';
const GAME_DIGITAL_ZOOM = { min: 1, max: 4, step: 0.1 };
let gameZoom = { mode: 'none', value: 1, cleanup: null, token: 0 };

function gameplayDigitalZoom() {
  return gameZoom.mode === 'digital' ? Math.max(1, Number(gameZoom.value) || 1) : 1;
}

function applyGameplayVideoZoom() {
  const video = $('gameplayCamera');
  if (!video) return;
  const z = gameplayDigitalZoom();
  video.style.transformOrigin = 'center center';
  video.style.transform = z > 1 ? `scale(${z})` : '';
}

function detachGameplayZoom() {
  gameZoom.token++;
  if (gameZoom.cleanup) { try { gameZoom.cleanup(); } catch (_) {} }
  gameZoom = { mode: 'none', value: 1, cleanup: null, token: gameZoom.token };
  document.querySelectorAll('.game-zoom').forEach(el => el.remove());
  applyGameplayVideoZoom();
}

function readHardwareZoom(track) {
  try {
    const caps = track?.getCapabilities?.() || {};
    const zoom = caps.zoom;
    if (zoom && Number(zoom.max) > Number(zoom.min)) return { min: Number(zoom.min), max: Number(zoom.max), step: Number(zoom.step) || 0.1 };
  } catch (_) { /* browser tanpa getCapabilities (mis. Firefox) */ }
  return null;
}

async function attachGameplayZoom() {
  detachGameplayZoom();
  const token = gameZoom.token;
  const host = $('gameplayPanel');
  const track = cameraStream?.getVideoTracks?.()[0];
  if (!host || !track) return;

  const build = (mode, range) => {
    if (token !== gameZoom.token) return;
    if (gameZoom.cleanup) { try { gameZoom.cleanup(); } catch (_) {} }
    document.querySelectorAll('.game-zoom').forEach(el => el.remove());

    const { min, max, step } = range;
    const panel = document.createElement('div');
    panel.className = 'qr-zoom game-zoom';
    panel.dataset.mode = mode;
    panel.innerHTML =
      '<span class="qr-zoom-label">ZOOM</span>' +
      '<button type="button" class="qr-zoom-btn" data-arah="-1" aria-label="Perkecil zoom">−</button>' +
      `<input type="range" class="qr-zoom-range" min="${min}" max="${max}" step="${step}" aria-label="Level zoom kamera tembak">` +
      '<button type="button" class="qr-zoom-btn" data-arah="1" aria-label="Perbesar zoom">+</button>' +
      '<b class="qr-zoom-val"></b>' +
      `<small class="game-zoom-mode" title="${mode === 'hardware' ? 'Zoom asli kamera HP/perangkat' : 'Zoom digital dari website (kamera tidak punya zoom)'}">${mode === 'hardware' ? 'KAMERA' : 'DIGITAL'}</small>`;
    host.appendChild(panel);

    const rangeEl = panel.querySelector('.qr-zoom-range');
    const label = panel.querySelector('.qr-zoom-val');
    const clamp = v => Math.min(max, Math.max(min, Number(v) || min));
    const show = v => { rangeEl.value = v; label.textContent = `${Number(v).toFixed(1)}×`; };

    let busy = false, pending = null;
    async function setZoom(v) {
      v = clamp(v); show(v); pending = v;
      if (mode === 'digital') {
        pending = null;
        gameZoom.value = v;
        applyGameplayVideoZoom();
        try { localStorage.setItem(GAME_ZOOM_KEY, String(v)); } catch (_) {}
        return;
      }
      if (busy) return;
      busy = true;
      try {
        while (pending !== null && token === gameZoom.token) {
          const target = pending; pending = null;
          try {
            await track.applyConstraints({ advanced: [{ zoom: target }] });
            gameZoom.value = target;
            try { localStorage.setItem(GAME_ZOOM_KEY, String(target)); } catch (_) {}
          } catch (e) {
            console.warn('Zoom hardware gagal, beralih ke zoom digital:', e);
            gameZoom.mode = 'digital';
            build('digital', GAME_DIGITAL_ZOOM);
            return;
          }
        }
      } finally { busy = false; }
    }

    gameZoom.mode = mode;
    let saved = NaN;
    try { saved = Number(localStorage.getItem(GAME_ZOOM_KEY)); } catch (_) {}
    let current = min;
    if (mode === 'hardware') { try { current = Number(track.getSettings?.().zoom) || min; } catch (_) {} }
    const awal = Number.isFinite(saved) && saved >= min && saved <= max ? saved : current;
    show(awal);
    gameZoom.value = mode === 'digital' ? awal : current;
    applyGameplayVideoZoom();               // digital → perbesar tampilan; hardware → reset
    if (mode === 'hardware' && awal !== current) setZoom(awal);

    rangeEl.addEventListener('input', () => setZoom(rangeEl.value));
    panel.querySelectorAll('.qr-zoom-btn').forEach(btn => btn.addEventListener('click', () => {
      const langkah = Math.max(step, (max - min) / 20);
      setZoom(Number(rangeEl.value) + Number(btn.dataset.arah) * langkah);
    }));

    // Cubit (pinch) dua jari di area kamera
    const stage = $('gameplayCamera')?.parentElement || host;
    let jarakAwal = 0, zoomAwal = awal;
    const jarak = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onStart = e => { if (e.touches.length === 2) { jarakAwal = jarak(e.touches); zoomAwal = Number(rangeEl.value); } };
    const onMove = e => {
      if (e.touches.length !== 2 || !jarakAwal) return;
      e.preventDefault();
      setZoom(zoomAwal * (jarak(e.touches) / jarakAwal));
    };
    const onEnd = e => { if (e.touches.length < 2) jarakAwal = 0; };
    stage.addEventListener('touchstart', onStart, { passive: true });
    stage.addEventListener('touchmove', onMove, { passive: false });
    stage.addEventListener('touchend', onEnd);
    gameZoom.cleanup = () => {
      stage.removeEventListener('touchstart', onStart);
      stage.removeEventListener('touchmove', onMove);
      stage.removeEventListener('touchend', onEnd);
    };
  };

  // Langsung tampilkan panel; HP Android kadang baru mengisi kemampuan zoom sesaat
  // setelah kamera berjalan → cek ulang hingga ±2 dtk lalu naikkan ke zoom hardware.
  let hw = readHardwareZoom(track);
  build(hw ? 'hardware' : 'digital', hw || GAME_DIGITAL_ZOOM);
  for (let i = 0; !hw && i < 8; i++) {
    await new Promise(r => setTimeout(r, 250));
    if (token !== gameZoom.token || track.readyState !== 'live') return;
    hw = readHardwareZoom(track);
    if (hw) build('hardware', hw);
  }
}

// ==========================================
// YOLOv4-TINY WEAPON & YOLO11 PLATE DETECTION
// ==========================================

function syncEnemyTargets(playersList = []) {
  const select = $('targetSelect');
  if (!select || !player) return;

  const myTeam = String(window.currentPlayerTeam || '').toUpperCase();
  const previousValue = select.value;

  const enemies = (playersList || []).filter((p) => {
    if (!p || p.player_id === player.id) return false;
    if (p.is_eliminated || (p.current_health !== null && Number(p.current_health) <= 0)) return false;
    const targetTeam = String(p.team_code || '').toUpperCase();
    return myTeam && targetTeam && targetTeam !== myTeam;
  });

  select.innerHTML = '';

  if (!enemies.length) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'TARGET: TIDAK ADA MUSUH AKTIF';
    select.appendChild(emptyOpt);
    updateShootButtonReadiness();
    return;
  }

  enemies.forEach((enemy) => {
    const opt = document.createElement('option');
    opt.value = enemy.player_id;
    const numTag = enemy.player_number ? `#${enemy.player_number} ` : '';
    const name = enemy.full_name || enemy.username || 'ENEMY';
    const hp = enemy.current_health ?? 100;
    opt.textContent = `${numTag}${name} [${enemy.team_code}] (${hp} HP)`;
    select.appendChild(opt);
  });

  if (enemies.some((e) => String(e.player_id) === String(previousValue))) {
    select.value = previousValue;
  } else {
    select.value = enemies[0].player_id;
  }

  updateShootButtonReadiness();
}

function getOrCreateWeaponBox() {
  const gunBox = $('gunBox');
  if (!gunBox || !gunBox.parentElement) return { weaponBox: null, weaponLabel: null };
  let weaponBox = $('weaponBox');
  if (!weaponBox) {
    weaponBox = gunBox.cloneNode(true);
    weaponBox.id = 'weaponBox';
    weaponBox.classList.remove('ghost');
    const lbl = weaponBox.querySelector('#gunBoxLabel');
    if (lbl) lbl.id = 'weaponBoxLabel';
    gunBox.parentElement.appendChild(weaponBox);
  }
  return { weaponBox, weaponLabel: $('weaponBoxLabel') };
}

function renderGunDetectionOverlay(detection) {
  const boxEl = $('gunBox');
  const labelEl = $('gunBoxLabel');
  const statusEl = $('gunStatus');
  const crosshairEl = $('crosshair');
  const targetPlate = detection?.plat?.target_plate || null;
  const relation = detection?.relation || 'unknown';
  const isTeammate = relation === 'teammate';
  const requireGun = detection?.require_gun !== false;
  const gunDetected = !requireGun || Boolean(detection?.gun_detected);
  const plateTarget = !isTeammate ? findPlateTarget(targetPlate) : null;
  const ghostSeconds = ghostRemainingSeconds(plateTarget);
  const isGhostTarget = ghostSeconds > 0;
  const isReadyToFire = Boolean(targetPlate && !isTeammate && gunDetected && !isGhostTarget);

  if (plateTarget && $('targetSelect')) $('targetSelect').value = plateTarget.player_id;

  if (crosshairEl) crosshairEl.classList.toggle('on-target', isReadyToFire);
  const plateBox = targetPlate?.box;
  if (boxEl) {
    if (plateBox) {
      boxEl.classList.remove('hidden');
      boxEl.style.left = `${Math.max(0, Math.min(100, plateBox.x * 100))}%`;
      boxEl.style.top = `${Math.max(0, Math.min(100, plateBox.y * 100))}%`;
      boxEl.style.width = `${Math.max(2, Math.min(100, plateBox.w * 100))}%`;
      boxEl.style.height = `${Math.max(2, Math.min(100, plateBox.h * 100))}%`;
      boxEl.style.borderColor = isTeammate ? '#3b82f6' : isGhostTarget ? '#55cdff' : gunDetected ? '#00ff88' : '#000000';
      boxEl.classList.toggle('ghost', isGhostTarget);
      if (labelEl) labelEl.textContent = isGhostTarget
        ? `👻 ${targetPlate.team_code} #${targetPlate.nomor} · GHOST`
        : `${targetPlate.team_code} #${targetPlate.nomor}`;
    } else boxEl.classList.add('hidden');
  }

  const { weaponBox, weaponLabel } = getOrCreateWeaponBox();
  const gunCoord = requireGun ? detection?.box : null;
  if (weaponBox) {
    if (gunCoord) {
      weaponBox.classList.remove('hidden', 'ghost');
      weaponBox.style.left = `${Math.max(0, Math.min(100, gunCoord.x * 100))}%`;
      weaponBox.style.top = `${Math.max(0, Math.min(100, gunCoord.y * 100))}%`;
      weaponBox.style.width = `${Math.max(2, Math.min(100, gunCoord.w * 100))}%`;
      weaponBox.style.height = `${Math.max(2, Math.min(100, gunCoord.h * 100))}%`;
      weaponBox.style.borderColor = '#facc15';
      if (weaponLabel) {
        weaponLabel.textContent = 'GUN';
        weaponLabel.style.background = '#facc15';
        weaponLabel.style.color = '#0f172a';
      }
    } else {
      weaponBox.classList.add('hidden');
    }
  }

  if (statusEl) {
    statusEl.classList.toggle('locked', isReadyToFire);
    if (!cameraStream) {
      statusEl.textContent = 'CAMERA OFF';
      statusEl.style.color = '#94a3b8';
    } else if (!targetPlate) {
      statusEl.textContent = requireGun && !gunDetected
        ? 'ARAHKAN PROP SENJATA & PLAT...'
        : 'SCANNING PLAYER PLATE...';
      statusEl.style.color = '#94a3b8';
    } else if (isTeammate) {
      statusEl.textContent = `TEMAN (${targetPlate.team_code} #${targetPlate.nomor}) · DILARANG TEMBAK`;
      statusEl.style.color = '#3b82f6';
    } else if (isGhostTarget) {
      statusEl.textContent = `GHOST MODE (${targetPlate.team_code} #${targetPlate.nomor}) · TIDAK BISA DITEMBAK · ${formatMmSs(ghostSeconds)}`;
      statusEl.style.color = '#55cdff';
    } else if (!gunDetected) {
      statusEl.textContent = `PLAT (${targetPlate.team_code} #${targetPlate.nomor}) · PROP SENJATA BELUM TERDETEKSI`;
      statusEl.style.color = '#000000';
    } else {
      statusEl.textContent = `ENEMY (${targetPlate.team_code} #${targetPlate.nomor}) · SIAP TEMBAK`;
      statusEl.style.color = '#00ff88';
    }
  }
}

// ---------- GHOST MODE TARGET (info di tampilan tembak utama) ----------
let latestHealthFetchedAt = 0;   // Date.now() saat /health terakhir diterima
let ghostTargetBannerTimer = null;

/** Baris pemain lawan (hidup) yang cocok dengan plat terdeteksi, atau null. */
function findPlateTarget(targetPlate) {
  if (!targetPlate) return null;
  return (latestMatchPlayers || []).find((p) =>
    String(p.team_code || '').toUpperCase() === String(targetPlate.team_code || '').toUpperCase() &&
    Number(p.player_number) === Number(targetPlate.nomor) &&
    !p.is_eliminated && Number(p.current_health ?? 100) > 0
  ) || null;
}

/** Sisa detik Ghost Mode pemain (0 = tidak kebal). Memakai hitungan server bila ada. */
function ghostRemainingSeconds(row) {
  if (!row || row.is_eliminated) return 0;
  if (row.ghost_mode_remaining_seconds !== undefined && row.ghost_mode_remaining_seconds !== null) {
    const elapsed = latestHealthFetchedAt ? (Date.now() - latestHealthFetchedAt) / 1000 : 0;
    return Math.max(0, Math.ceil(Number(row.ghost_mode_remaining_seconds) - elapsed));
  }
  if (!row.ghost_mode_until) return 0;
  const until = new Date(row.ghost_mode_until).getTime();
  return Number.isNaN(until) ? 0 : Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

const formatMmSs = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

function getGhostTargetBanner() {
  let el = $('ghostTargetBanner');
  if (el) return el;
  const stage = document.querySelector('#gameplayPanel .camera-stage');
  if (!stage) return null;
  el = document.createElement('div');
  el.id = 'ghostTargetBanner';
  el.className = 'ghost-target-banner hidden';
  el.setAttribute('role', 'alert');
  el.setAttribute('aria-live', 'assertive');
  el.innerHTML = '<span class="ghost-target-icon" aria-hidden="true">👻</span>' +
    '<div><strong class="ghost-target-title">PLAYER INI SEDANG GHOST MODE</strong>' +
    '<p class="ghost-target-message"></p></div>';
  stage.appendChild(el);
  return el;
}

/** Tampilkan / sembunyikan info "target sedang Ghost Mode" di atas kamera tembak. */
function renderGhostTargetBanner(row, { pulse = false, message = null } = {}) {
  const el = getGhostTargetBanner();
  if (!el) return;
  const remaining = ghostRemainingSeconds(row);
  if (!row || (remaining <= 0 && !message)) {
    if (!ghostTargetBannerTimer) el.classList.add('hidden');
    return;
  }
  const who = `${row.full_name || row.username || 'Pemain'} (${row.team_code} #${row.player_number ?? '-'})`;
  el.querySelector('.ghost-target-message').textContent = message
    || `${who} sedang melakukan Ghost Mode, kamu tidak bisa menembaknya.` + (remaining > 0 ? ` Kebal ${formatMmSs(remaining)} lagi.` : '');
  el.classList.remove('hidden');
  if (pulse) {
    el.classList.remove('pulse');
    void el.offsetWidth;
    el.classList.add('pulse');
    // pesan dari klik tembak tetap terlihat minimal 2,5 dtk
    if (ghostTargetBannerTimer) clearTimeout(ghostTargetBannerTimer);
    ghostTargetBannerTimer = setTimeout(() => {
      ghostTargetBannerTimer = null;
      const current = findPlateTarget(latestGunDetection.plat?.target_plate);
      if (!current || ghostRemainingSeconds(current) <= 0) el.classList.add('hidden');
    }, 2500);
  }
}

function updateShootButtonReadiness() {
  const button = $('shootBtn');
  if (!button) return;
  if (playerEliminated || match?.status === 'completed') {
    button.disabled = true;
    button.classList.remove('ready-to-fire', 'ghost-target');
    renderGhostTargetBanner(null);
    return;
  }
  if (shootCooldown) return;

  const isFresh = Boolean(latestGunDetection.updatedAt && (Date.now() - latestGunDetection.updatedAt) < 4500);
  const targetPlate = latestGunDetection.plat?.target_plate || null;
  const plateTeam = String(targetPlate?.team_code || '').trim().toUpperCase();
  const plateNum = Number(targetPlate?.nomor);
  const myTeam = String(window.currentPlayerTeam || '').trim().toUpperCase();
  const isTeammate = latestGunDetection.relation === 'teammate' || Boolean(plateTeam && myTeam && plateTeam === myTeam);
  const requireGun = latestGunDetection.require_gun !== false;
  const gunOk = !requireGun || Boolean(latestGunDetection.gun_detected);

  const sameSlotPlayer = (targetPlate && plateTeam && !Number.isNaN(plateNum))
    ? (latestMatchPlayers || []).find((p) =>
        String(p.team_code || '').trim().toUpperCase() === plateTeam &&
        Number(p.player_number) === plateNum
      )
    : null;
  const isTargetEliminated = Boolean(
    sameSlotPlayer && (sameSlotPlayer.is_eliminated || Number(sameSlotPlayer.current_health ?? 100) <= 0)
  );
  const detectedTarget = (sameSlotPlayer && !isTargetEliminated) ? sameSlotPlayer : null;

  if (detectedTarget && !isTeammate && $('targetSelect') && String($('targetSelect').value) !== String(detectedTarget.player_id)) {
    $('targetSelect').value = detectedTarget.player_id;
  }
  const selectedTargetId = $('targetSelect')?.value || '';
  const hasTarget = Boolean(selectedTargetId && detectedTarget && String(detectedTarget.player_id) === String(selectedTargetId));
  const ghostTarget = Boolean(cameraStream && isFresh && hasTarget && !isTeammate && ghostRemainingSeconds(detectedTarget) > 0);
  const canFire = Boolean(cameraStream && hasTarget && isFresh && targetPlate && !isTeammate && gunOk && !ghostTarget);

  // Target Ghost Mode: tombol tetap bisa ditekan, tetapi hanya menampilkan info (tidak mengirim tembakan)
  button.disabled = !canFire && !ghostTarget;
  button.classList.toggle('ready-to-fire', canFire);
  button.classList.toggle('ghost-target', ghostTarget);
  button.classList.toggle('no-target', !canFire && !ghostTarget);
  renderGhostTargetBanner(ghostTarget ? detectedTarget : null);

  const label = button.querySelector('.shoot-label');
  if (label && !label.textContent.startsWith('SHOT')) {
    label.textContent = !cameraStream
      ? 'NO CAM'
      : !isFresh
        ? 'SYNCING...'
        : !targetPlate
          ? 'NO PLATE'
          : isTeammate
            ? 'TEAMMATE'
            : !sameSlotPlayer
              ? `NO ${plateTeam || '?'} #${targetPlate.nomor ?? '?'}`
              : isTargetEliminated
                ? 'ELIMINATED'
                : !hasTarget
                  ? 'NO TARGET'
                  : ghostTarget
                    ? 'GHOST'
                    : !gunOk
                      ? 'NO GUN'
                      : 'FIRE';
  }
}

let lastSolidGun = { box: null, confidence: 0, at: 0 };
let lastSolidPlate = { target_plate: null, relation: 'unknown', at: 0 };

async function runSingleGunDetectionTick() {
  if (!gameplayOpened || !player || !match || playerEliminated || match.status === 'completed') return;
  if (gunDetectInFlight || !cameraStream) return;

  const frameBase64 = captureGameplayFrameBase64(0.78, 640);
  if (!frameBase64) return;

  gunDetectInFlight = true;
  try {
    const res = await api(`/api/matches/${match.id}/detect-plate`, {
      method: 'POST',
      body: JSON.stringify({
        image: frameBase64,
        player_id: player.id
      })
    });

    const now = Date.now();
    if (res.detected && res.box) {
      lastSolidGun = { box: res.box, confidence: Number(res.confidence || 0), at: now };
    }
    const rawPlate = res.plat?.target_plate || null;
    if (rawPlate) {
      lastSolidPlate = { target_plate: rawPlate, relation: res.relation || 'unknown', at: now };
    }

    // Pertahankan kotak selama 1.2 detik jika 1-2 frame sempat berkedip
    const keepGun = res.detected || (now - lastSolidGun.at < 3500 && lastSolidGun.box);
    const keepPlate = rawPlate || (now - lastSolidPlate.at < 3500 ? lastSolidPlate.target_plate : null);

    const requireGun = res.require_gun !== false;
    const gunDetected = !requireGun || Boolean(res.gun_detected);

    latestGunDetection = {
      detected: Boolean(keepGun),
      on_target: Boolean(keepGun),
      confidence: res.detected ? Number(res.confidence || 0) : lastSolidGun.confidence,
      box: res.detected ? res.box : (keepGun ? lastSolidGun.box : null),
      plat: { ...(res.plat || {}), target_plate: keepPlate },
      require_gun: requireGun,
      gun_detected: gunDetected,
      relation: rawPlate ? (res.relation || 'unknown') : (keepPlate ? lastSolidPlate.relation : 'unknown'),
      can_shoot: Boolean(keepGun && keepPlate && gunDetected && (rawPlate ? res.relation : lastSolidPlate.relation) !== 'teammate'),
      updatedAt: now
    };

    renderGunDetectionOverlay(latestGunDetection);
  } catch (err) {
    latestGunDetection = {
      detected: false,
      on_target: false,
      confidence: 0,
      box: null,
      plat: null,
      relation: 'unknown',
      can_shoot: false,
      updatedAt: 0
    };
    renderGunDetectionOverlay(null);
    if ($('gunStatus')) {
      $('gunStatus').textContent = 'PLATE DETECTOR STANDBY';
    }
  } finally {
    gunDetectInFlight = false;
    updateShootButtonReadiness();
  }
}

function startGunDetectionLoop() {
  stopGunDetectionLoop();
  latestGunDetection = {
    detected: false,
    on_target: false,
    confidence: 0,
    box: null,
    plat: null,
    relation: 'unknown',
    can_shoot: false,
    updatedAt: 0
  };
  updateShootButtonReadiness();
  gunDetectHandle = setInterval(runSingleGunDetectionTick, 450);
}

function stopGunDetectionLoop() {
  if (gunDetectHandle) {
    clearInterval(gunDetectHandle);
    gunDetectHandle = null;
  }
  gunDetectInFlight = false;
  lastSolidGun = { box: null, confidence: 0, at: 0 };
  lastSolidPlate = { target_plate: null, relation: 'unknown', at: 0 };
  latestGunDetection = {
    detected: false,
    on_target: false,
    confidence: 0,
    box: null,
    plat: null,
    relation: 'unknown',
    can_shoot: false,
    updatedAt: 0
  };
  renderGunDetectionOverlay(null);
  updateShootButtonReadiness();
}

// ==========================================
// GAMEPLAY SCREEN
// ==========================================

// ==========================================
// GAMEPLAY GPS LOCATION TRACKING [TAMBAHAN GPS]
// ==========================================

function setGpsBadge(text, confirmed = false) {
  const badge = $('gpsStatus');
  if (!badge) return;
  badge.textContent = text;
  badge.style.color = confirmed ? '#00ff88' : '';
  badge.style.borderColor = confirmed ? 'rgba(0, 255, 136, 0.45)' : '';
}

async function sendCurrentGpsLocation() {
  if (!player || !match || !gameplayOpened || !latestGpsCoords) return;

  try {
    const res = await api(`/api/matches/${match.id}/movement`, {
      method: 'POST',
      body: JSON.stringify({
        player_id: player.id,
        latitude: latestGpsCoords.latitude,
        longitude: latestGpsCoords.longitude
      })
    });
    setGpsBadge('GPS CONFIRMED', true);
    console.log('[GPS] Terkirim:', res);
  } catch (error) {
    setGpsBadge('GPS SYNC ERROR', false);
    console.warn('[GPS] Gagal mengirim lokasi:', error.message);
  }
}

function startGameplayGpsTracking() {
  stopGameplayGpsTracking();

  if (!('geolocation' in navigator)) {
    setGpsBadge('GPS UNSUPPORTED', false);
    window.PlayerGps?.onError?.({ code: 0 });
    console.warn('[GPS] Geolocation tidak didukung pada browser ini.');
    return;
  }

  setGpsBadge('LOCATING GPS...', false);
  window.PlayerGps?.onStart?.();
  console.log('[GPS] Memulai pelacakan lokasi pemain...');

  gpsWatchId = navigator.geolocation.watchPosition(
    (position) => {
      const isFirstFix = !latestGpsCoords;
      window.PlayerGps?.onFix?.();
      latestGpsCoords = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude
      };
      if (isFirstFix) {
        sendCurrentGpsLocation();
      }
    },
    (error) => {
      setGpsBadge('GPS BLOCKED / ERROR', false);
      console.warn('[GPS] Tracking error:', error.message);
      window.PlayerGps?.onError?.(error);
    },
    {
      enableHighAccuracy: true,
      maximumAge: 2000,
      timeout: 10000
    }
  );

  gpsSendTimer = setInterval(sendCurrentGpsLocation, 3000);
}

function stopGameplayGpsTracking() {
  if (gpsWatchId !== null && 'geolocation' in navigator) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
  }
  if (gpsSendTimer) {
    clearInterval(gpsSendTimer);
    gpsSendTimer = null;
  }
  latestGpsCoords = null;
  setGpsBadge('GPS STANDBY', false);
  window.PlayerGps?.onStop?.();
}
function openGameplay() {
  if (gameplayOpened) return;

  gameplayOpened = true;
  if (match) match.status = 'active';
  document.body.classList.add('in-gameplay');
  persistPortalContext('gameplay');

  if (pollHandle) {
    clearInterval(pollHandle);
    pollHandle = null;
  }

  $('loginPanel').classList.add('hidden');
  $('teamPanel').classList.add('hidden');
  $('lobbyPanel').classList.add('hidden');
  $('gameplayPanel').classList.remove('hidden');

  $('operationStatus').textContent = 'ACTIVE';
  $('gameplayStatus').textContent = 'ACTIVE';
  startBaseShutdownNotificationPolling();

  $('gameplayMatchName').textContent = match?.match_name || 'OPERATION: SURABAYA';
  $('gameplayPlayerInfo').textContent = `${player?.full_name || 'PLAYER'} · ${
    player?.username ? '@' + player.username : ''
  }`;

  const teamName = window.currentPlayerTeam || 'TEAM';
  $('gameplayTeamBadge').textContent = teamName;
  $('gameplayTeamBadge').className = `team-badge ${teamName.toLowerCase()}`;
  $('gameplayTeamBadge').style.color = teamColor(teamName);

  startGameplayCamera();
  startGameplayGpsTracking();
  startGameplayHealthPolling();
  startGameplayTimer();
  refreshGameplayWeapon();
}

// ==========================================
// AUTHENTICATION UI
// ==========================================

function showAuth(mode) {
  const isLogin = mode === 'login';
  $('loginFields').classList.toggle('hidden', !isLogin);
  $('registerFields').classList.toggle('hidden', isLogin);
  $('showLogin').classList.toggle('active', isLogin);
  $('showRegister').classList.toggle('active', !isLogin);
  $('authTitle').textContent = isLogin ? 'Player login' : 'Create player account';
}

$('showLogin').addEventListener('click', () => showAuth('login'));
$('showRegister').addEventListener('click', () => showAuth('register'));

// ==========================================
// CONTINUE AFTER LOGIN
// ==========================================

async function continueToTeam(profile) {
  if (!profile) throw new Error('Profil pemain tidak ditemukan dari respons backend.');
  player = profile;
  match = null;
  window.currentPlayerTeam = null;
  latestMatchPlayers = [];
  document.body.classList.remove('in-gameplay');
  persistPortalContext('rooms');

  $('loginPanel').classList.add('hidden');
  $('teamPanel').classList.add('hidden');
  $('lobbyPanel').classList.add('hidden');
  $('roomPanel').classList.remove('hidden');
  $('roomWelcome').textContent = `Logged in as ${player.full_name} (@${player.username})`;
  $('roomPlayerName').textContent = `${player.player_number ? `#${player.player_number} · ` : ''}${player.username || player.full_name}`;
  $('operationStatus').textContent = 'ROOM BROWSER';
  await loadRooms();
}

// ==========================================
// ROOM BROWSER / CREATE / JOIN
// ==========================================

function showRoomHint(id, message, isError = false) {
  setHint(id, message, isError);
}

async function loadRooms(search = '') {
  const container = $('roomList');
  container.innerHTML = '<p class="hint">Memuat daftar room...</p>';
  try {
    const query = new URLSearchParams({ status: 'waiting', page: '1', page_size: '50' });
    if (search) query.set('search', search);
    const result = await api(`/api/rooms?${query.toString()}`);
    roomsCache = result.data || [];
    renderRooms(roomsCache);
    $('roomListHint').textContent = `${result.total_rooms || roomsCache.length} room tersedia.`;
  } catch (error) {
    container.innerHTML = '<p class="hint">Daftar room gagal dimuat.</p>';
    showRoomHint('roomListHint', error.message, true);
  }
}

const TEAM_CATALOG = [
  { code: 'RED', color: '#EF4444' },
  { code: 'BLUE', color: '#3B82F6' },
  { code: 'GREEN', color: '#22C55E' },
  { code: 'BLACK', color: '#000000' }
];
let createTeamCount = 2;

function teamColor(code) {
  return TEAM_CATALOG.find(t => t.code === code)?.color || '#64748B';
}

function renderCreateTeamEditor() {
  const root = $('createTeamEditor');
  if (!root) return;
  root.innerHTML = '';
  TEAM_CATALOG.slice(0, createTeamCount).forEach((team, index) => {
    const row = document.createElement('div');
    row.className = 'dynamic-team-row';
    const swatch = document.createElement('span');
    swatch.className = 'dynamic-team-swatch';
    swatch.style.background = team.color;
    const name = document.createElement('strong');
    name.textContent = `${team.code} TEAM`;
    const capacityWrap = document.createElement('div');
    const label = document.createElement('label');
    label.textContent = 'KAPASITAS';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.max = '50';
    input.value = '5';
    input.dataset.teamCode = team.code;
    input.className = 'team-capacity-input';
    capacityWrap.append(label, input);
    row.append(swatch, name, capacityWrap);

    if (index === createTeamCount - 1 && index >= 2) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn outline';
      remove.textContent = '×';
      remove.title = 'Hapus tim';
      remove.addEventListener('click', () => {
        createTeamCount--;
        renderCreateTeamEditor();
      });
      row.append(remove);
    }
    root.appendChild(row);
  });

  const add = $('addTeamBtn');
  if (add) add.disabled = createTeamCount >= TEAM_CATALOG.length;

  const host = $('hostTeam');
  const previous = host.value;
  host.innerHTML = '';
  TEAM_CATALOG.slice(0, createTeamCount).forEach(t => {
    const o = document.createElement('option');
    o.value = t.code;
    o.textContent = `${t.code} TEAM`;
    host.append(o);
  });
  host.value = TEAM_CATALOG.slice(0, createTeamCount).some(t => t.code === previous) ? previous : 'RED';
}

$('addTeamBtn')?.addEventListener('click', () => {
  if (createTeamCount < TEAM_CATALOG.length) {
    createTeamCount++;
    renderCreateTeamEditor();
  }
});
renderCreateTeamEditor();

function renderRooms(rooms) {
  const container = $('roomList');
  container.innerHTML = '';
  if (!rooms.length) {
    container.innerHTML = '<p class="hint">Belum ada room yang tersedia. Kamu bisa membuat room baru atau bergabung menggunakan kode.</p>';
    return;
  }
  rooms.forEach(room => {
    const card = document.createElement('article');
    card.className = 'room-card';
    const title = document.createElement('div');
    title.className = 'room-card-title';
    const name = document.createElement('h4');
    name.textContent = room.match_name || 'Untitled Room';
    const code = document.createElement('span');
    code.className = 'room-code';
    code.textContent = room.room_code || 'NO CODE';
    title.append(name, code);

    const meta = document.createElement('p');
    meta.textContent = `${room.arena_name || 'Arena'} · ${String(room.status || '').toUpperCase()}`;

    const teams = document.createElement('div');
    teams.className = 'room-team-capacity';
    (room.teams || []).forEach(t => {
      const item = document.createElement('span');
      item.style.setProperty('--team-color', t.team_color || teamColor(t.team_code));
      item.textContent = `${t.team_name} ${t.total}/${t.capacity}`;
      teams.append(item);
    });

    const controls = document.createElement('div');
    controls.className = 'room-card-controls';
    const select = document.createElement('select');
    (room.teams || []).forEach(t => {
      const option = document.createElement('option');
      option.value = t.team_code;
      option.textContent = `${t.team_name} · ${t.total}/${t.capacity}${t.available <= 0 ? ' · FULL' : ''}`;
      option.disabled = t.available <= 0;
      select.append(option);
    });
    const join = document.createElement('button');
    join.type = 'button';
    join.className = 'btn primary';
    join.textContent = 'JOIN';
    join.disabled = !(room.teams || []).some(t => t.available > 0);
    join.addEventListener('click', () => joinRoom(room.room_code, select.value));
    controls.append(select, join);
    card.append(title, meta, teams, controls);
    container.appendChild(card);
  });
}

function enterLobby(room, teamCode) {
  match = { ...room };
  window.currentPlayerTeam = teamCode;
  document.body.classList.remove('in-gameplay');
  persistPortalContext('lobby');

  $('lobbyRoomCode').textContent = room.room_code || 'ROOM CODE UNAVAILABLE';
  $('assignment').textContent = `${teamCode} TEAM${player.player_number ? ` · #${player.player_number}` : ''}`;
  $('assignment').className = 'assignment';
  $('assignment').style.borderColor = teamColor(teamCode);
  $('assignment').style.color = teamColor(teamCode);
  $('lobbyWelcome').textContent = `${player.player_number ? `#${player.player_number} · ` : ''}${player.full_name} (@${player.username})`;

  $('roomPanel').classList.add('hidden');
  $('teamPanel').classList.add('hidden');
  $('lobbyPanel').classList.remove('hidden');
  $('operationStatus').textContent = 'LOBBY';

  refreshLobby();
  if (pollHandle) clearInterval(pollHandle);
  pollHandle = setInterval(refreshLobby, 3000);
}

async function joinRoom(roomCode, teamCode) {
  if (!player) return;
  const button = $('joinRoomBtn');
  if (button) button.disabled = true;
  showRoomHint('joinRoomHint', 'Menghubungkan ke room...');
  try {
    const result = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({
        room_code: roomCode.trim().toUpperCase(),
        player_id: player.id,
        team_code: teamCode
      })
    });
    const assignedNum = result?.join_result?.player_number ?? result?.join_result?.player?.player_number ?? null;
    if (assignedNum != null) player.player_number = assignedNum;
    const refreshed = await api(`/api/rooms?status=waiting&search=${encodeURIComponent(roomCode.trim().toUpperCase())}&page=1&page_size=10`);
    const room = (refreshed.data || []).find(item => item.room_code === roomCode.trim().toUpperCase());
    if (!room) throw new Error('Berhasil join, tetapi data room tidak ditemukan. Refresh Room Browser.');
    showRoomHint('joinRoomHint', result.message || 'Berhasil bergabung.');
    enterLobby(room, teamCode);
  } catch (error) {
    showRoomHint('joinRoomHint', error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

$('createRoomBtn').addEventListener('click', async () => {
  if (!player) return;
  const teams = Array.from(document.querySelectorAll('.team-capacity-input')).map(input => ({
    team_code: input.dataset.teamCode,
    capacity: Number(input.value)
  }));
  const payload = {
    match_name: $('createRoomName').value.trim(),
    host_player_id: player.id,
    team_code: $('hostTeam').value,
    teams,
    arena_name: $('roomArena').value.trim()
  };
  if (!payload.match_name || !payload.arena_name) {
    showRoomHint('createRoomHint', 'Nama room dan arena wajib diisi.', true);
    return;
  }
  if (teams.length < 2 || teams.some(t => !Number.isInteger(t.capacity) || t.capacity < 1 || t.capacity > 50)) {
    showRoomHint('createRoomHint', 'Kapasitas setiap tim harus antara 1–50 pemain.', true);
    return;
  }
  if (teams.find(t => t.team_code === payload.team_code).capacity < 1) {
    showRoomHint('createRoomHint', 'Kapasitas tim Host tidak valid.', true);
    return;
  }

  const button = $('createRoomBtn');
  button.disabled = true;
  showRoomHint('createRoomHint', 'Membuat room...');
  try {
    const result = await api('/api/rooms/create', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const assignedNum = result?.host?.player_number ?? result?.host?.player?.player_number ?? null;
    if (assignedNum != null) player.player_number = assignedNum;
    showRoomHint('createRoomHint', `Room dibuat. Kode: ${result.room.room_code}`);
    enterLobby(result.room, payload.team_code);
  } catch (error) {
    showRoomHint('createRoomHint', error.message, true);
  } finally {
    button.disabled = false;
  }
});

async function loadJoinTeamsForCode() {
  const code = $('joinRoomCode').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(code)) return;
  try {
    const result = await api(`/api/rooms?status=waiting&search=${encodeURIComponent(code)}&page=1&page_size=5`);
    const room = (result.data || []).find(item => item.room_code === code);
    if (!room) return;
    const select = $('joinTeam');
    select.innerHTML = '';
    (room.teams || []).forEach(team => {
      const option = document.createElement('option');
      option.value = team.team_code;
      option.textContent = `${team.team_name} · ${team.total}/${team.capacity}${team.available <= 0 ? ' · FULL' : ''}`;
      option.disabled = team.available <= 0;
      select.append(option);
    });
  } catch (error) {
    console.warn('Gagal memuat konfigurasi tim room:', error);
  }
}

$('joinRoomCode').addEventListener('change', loadJoinTeamsForCode);
$('joinRoomCode').addEventListener('blur', loadJoinTeamsForCode);

$('joinRoomBtn').addEventListener('click', () => {
  const code = $('joinRoomCode').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(code)) {
    showRoomHint('joinRoomHint', 'Kode room harus terdiri dari 8 karakter.', true);
    return;
  }
  joinRoom(code, $('joinTeam').value);
});

$('refreshRoomsBtn').addEventListener('click', () => loadRooms());
$('roomLogoutBtn').addEventListener('click', async () => {
  try {
    if (accessToken) {
      await api('/api/players/logout', { method: 'POST', body: JSON.stringify({ access_token: accessToken }) });
    }
  } catch (error) {
    console.warn('Logout API:', error);
  }
  resetPortal('Logout berhasil. Silakan login kembali.');
});

// ==========================================
// REFRESH WAITING LOBBY
// ==========================================

async function refreshLobby() {
  if (!match || !player) return;
  try {
    const result = await api(`/api/matches/${match.id}/lobby`);
    const lobby = result.lobby;
    match = {
      ...match,
      ...result.match,
      teams: lobby.teams || match.teams || []
    };

    $('lobbyRoomCode').textContent = result.match.room_code || match.room_code || 'ROOM CODE UNAVAILABLE';
    const root = $('lobbyTeams');
    root.innerHTML = '';
    let ownTeam = null;

    (lobby.teams || []).forEach(team => {
      const section = document.createElement('section');
      section.className = 'lobby-team';
      section.dataset.team = team.team_code;
      section.style.setProperty('--team-color', team.team_color || teamColor(team.team_code));

      const head = document.createElement('div');
      head.className = 'lobby-team-head';
      const title = document.createElement('div');
      title.className = 'lobby-team-title';
      const h = document.createElement('h3');
      h.textContent = `${team.team_name} TEAM`;
      const code = document.createElement('small');
      code.className = 'team-code-label';
      code.textContent = `TEAM CODE: ${team.team_code}`;
      title.append(h, code);

      const count = document.createElement('span');
      count.textContent = `${team.total} / ${team.capacity} PLAYERS`;
      head.append(title, count);

      const wrapper = document.createElement('div');
      wrapper.className = 'team-table-wrapper';
      const table = document.createElement('table');
      table.className = 'team-table';
      table.innerHTML = '<thead><tr><th>NO.</th><th>PLAYER NAME</th><th>STATUS</th></tr></thead>';
      const tbody = document.createElement('tbody');
      const players = team.players || [];

      if (!players.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 3;
        td.className = 'empty-team';
        td.textContent = 'Belum ada pemain.';
        tr.append(td);
        tbody.append(tr);
      }

      players.forEach((item, index) => {
        const p = item.player || {};
        const tr = document.createElement('tr');
        const n = document.createElement('td');
        n.textContent = String(p.player_number ?? item.player_number ?? (index + 1)).padStart(2, '0');
        const name = document.createElement('td');
        const strong = document.createElement('strong');
        strong.textContent = p.full_name || p.username || 'Unknown';
        const small = document.createElement('small');
        small.textContent = `@${p.username || '-'}`;
        name.append(strong, document.createElement('br'), small);
        const status = document.createElement('td');
        const badge = document.createElement('span');
        badge.className = 'table-player-status';
        badge.textContent = (item.player_status || 'JOINED').toUpperCase();
        status.append(badge);
        tr.append(n, name, status);
        tbody.append(tr);
      });

      table.append(tbody);
      wrapper.append(table);
      section.append(head, wrapper);
      root.appendChild(section);

      if (players.some(item => item.player?.id === player.id)) ownTeam = team;
    });

    const ownEntry = ownTeam ? (ownTeam.players || []).find(item => item.player?.id === player.id) : null;
    const ownNumber = ownEntry?.player?.player_number ?? ownEntry?.player_number ?? null;
    if (ownNumber != null) player.player_number = ownNumber;

    const teamCode = ownTeam?.team_code || window.currentPlayerTeam || 'UNKNOWN';
    $('assignment').textContent = teamCode === 'UNKNOWN' ? 'NOT ASSIGNED' : `${teamCode} TEAM${player.player_number ? ` · #${player.player_number}` : ''}`;
    $('assignment').style.color = ownTeam?.team_color || '';
    $('assignment').style.borderColor = ownTeam?.team_color || '';
    $('lobbyWelcome').textContent = `${player.player_number ? `#${player.player_number} · ` : ''}${player.full_name} (@${player.username})`;
    $('lobbyState').textContent = result.match.status.toUpperCase();
    $('operationStatus').textContent = result.match.status.toUpperCase();

    if (teamCode !== 'UNKNOWN') {
      window.currentPlayerTeam = teamCode;
    }

    // Sinkronkan setiap perubahan lobby ke Comms
    persistPortalContext(gameplayOpened ? 'gameplay' : 'lobby');

    if (result.match.status === 'active' && ownTeam) {
      openGameplay();
      return;
    }

    const note = result.match.status === 'active'
      ? 'Pertandingan telah dimulai. Ikuti instruksi admin.'
      : result.match.status === 'completed'
      ? 'Pertandingan telah berakhir.'
      : 'Menunggu admin memulai pertandingan.';
    const statusEl = document.querySelector('.lobby-status small');
    if (statusEl) statusEl.textContent = `${note} (${lobby.total_players}/${lobby.max_players} pemain)`;
  } catch (error) {
    console.error('Gagal memperbarui lobby:', error);
  }
}

// ==========================================
// GAMEPLAY REAL-TIME DIGITAL CLOCK
// ==========================================

function renderMatchTimer() {
  const clock = $('gameplayTimer');
  const status = $('gameplayTimerStatus');
  if (!clock) return;

  const now = new Date();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  clock.textContent = `${hours}:${minutes}:${seconds}`;
  if (status) status.textContent = 'REAL-TIME CLOCK';
}

function startGameplayTimer() {
  stopGameplayTimer();
  renderMatchTimer();
  timerTickHandle = setInterval(renderMatchTimer, 1000);
}

function stopGameplayTimer() {
  if (timerTickHandle) clearInterval(timerTickHandle);
  if (timerSyncHandle) clearInterval(timerSyncHandle);
  timerTickHandle = null;
  timerSyncHandle = null;
}

// ==========================================
// GAMEPLAY HEALTH, MATCH STATUS & TARGET POLLING
// ==========================================

function showEliminatedScreen() {
  if (playerEliminated) return;
  playerEliminated = true;
  document.body.classList.add('player-down');
  stopGunDetectionLoop();

  const overlay = $('eliminatedOverlay');
  if (overlay) overlay.classList.remove('hidden');

  const shootButton = $('shootBtn');
  if (shootButton) {
    shootButton.disabled = true;
    const shootLabel = shootButton.querySelector('.shoot-label');
    if (shootLabel) shootLabel.textContent = 'ELIMINATED';
  }
}

// ==========================================
// EFEK PEMAIN TERTEMBAK
// ==========================================
// Dipicu dari dua jalur (dengan dedupe):
//  1) event `player_damage` yang targetnya pemain ini (cepat), dan
//  2) penurunan HP di polling /health (cadangan, juga yang menggerakkan ghost bar).
let lastOwnHp = null;
let lastOwnHpMatchId = null;
let hitFxAccountedDamage = 0;   // damage yang sudah dibunyikan lewat event, belum terlihat di polling HP
let hitFxAccountedAt = 0;
let hitFxShakeTimer = null;

function ensureHitFxLayer() {
  let layer = $('hitFx');
  if (layer) return layer;
  layer = document.createElement('div');
  layer.id = 'hitFx';
  layer.className = 'hit-fx';
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = '<div class="hit-fx-low"></div><div class="hit-fx-vignette"></div><div class="hit-fx-label"></div>';
  document.body.appendChild(layer);
  return layer;
}

function playHitSound(heavy = false) {
  if (baseAlarmMuted) return;
  const ctx = getBaseAlarmAudio();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t = ctx.currentTime;
    // "thud" rendah
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(heavy ? 150 : 220, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + .22);
    gain.gain.setValueAtTime(.0001, t);
    gain.gain.exponentialRampToValueAtTime(.3, t + .01);
    gain.gain.exponentialRampToValueAtTime(.0001, t + .26);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + .28);
    // semburan noise pendek (kesan impact)
    const len = Math.floor(ctx.sampleRate * .08);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const noise = ctx.createBufferSource();
    const noiseGain = ctx.createGain();
    noise.buffer = buf;
    noiseGain.gain.value = .22;
    noise.connect(noiseGain).connect(ctx.destination);
    noise.start(t);
  } catch (_) { /* audio opsional */ }
}

/** Efek utama: flash vignette merah, label, shake HUD HP, angka damage, suara. */
function triggerPlayerHitFx({ damage = null, max = null, eliminated = false } = {}) {
  const layer = ensureHitFxLayer();
  const dmg = Number(damage) || 0;
  const heavy = eliminated || (dmg > 0 && Number(max) > 0 && dmg / Number(max) >= 0.25);

  layer.classList.remove('hit', 'heavy');
  void layer.offsetWidth; // restart animasi bila kena beruntun
  layer.classList.add('hit');
  layer.classList.toggle('heavy', Boolean(heavy));
  const label = layer.querySelector('.hit-fx-label');
  if (label) label.textContent = eliminated ? 'GUGUR' : (dmg > 0 ? `TERTEMBAK  -${dmg}` : 'TERTEMBAK');

  const hud = document.querySelector('#gameplayPanel .gameplay-health');
  if (hud) {
    hud.classList.remove('hit-shake');
    void hud.offsetWidth;
    hud.classList.add('hit-shake');
    if (hitFxShakeTimer) clearTimeout(hitFxShakeTimer);
    hitFxShakeTimer = setTimeout(() => hud.classList.remove('hit-shake'), 450);
    if (dmg > 0) {
      const num = document.createElement('span');
      num.className = 'hit-fx-dmg';
      num.textContent = `-${dmg}`;
      hud.appendChild(num);
      setTimeout(() => num.remove(), 1000);
    }
  }
  playHitSound(heavy);
}

/** Bar merah "ghost" yang turun pelan menunjukkan HP yang baru hilang. */
function showHealthGhost(fromPercent, toPercent) {
  const fill = $('gameplayHealthFill');
  const bar = fill && fill.parentElement;
  if (!bar) return;
  let ghost = bar.querySelector('.health-ghost');
  if (!ghost) {
    ghost = document.createElement('div');
    ghost.className = 'health-ghost';
    bar.insertBefore(ghost, bar.firstChild);
  }
  ghost.style.transition = 'none';
  ghost.style.width = `${Math.max(parseFloat(ghost.style.width) || 0, fromPercent)}%`;
  void ghost.offsetWidth;
  ghost.style.transition = '';
  ghost.style.width = `${toPercent}%`;
}

/** Dipanggil tiap polling /health: deteksi HP turun, atur mode HP rendah. */
function handleOwnHealthChange(hp, maxHp, percentage, matchId) {
  const sameMatch = lastOwnHpMatchId === matchId;
  if (!sameMatch) hitFxAccountedDamage = 0;
  if (sameMatch && lastOwnHp !== null && hp < lastOwnHp) {
    const drop = lastOwnHp - hp;
    showHealthGhost(maxHp > 0 ? Math.min(100, (lastOwnHp / maxHp) * 100) : 0, percentage);
    if (Date.now() - hitFxAccountedAt > 10000) hitFxAccountedDamage = 0;
    const unexplained = drop - hitFxAccountedDamage;
    hitFxAccountedDamage = Math.max(0, hitFxAccountedDamage - drop);
    if (unexplained > 0) triggerPlayerHitFx({ damage: unexplained, max: maxHp, eliminated: hp <= 0 });
  }
  lastOwnHp = hp;
  lastOwnHpMatchId = matchId;
  document.body.classList.toggle('low-hp', hp > 0 && percentage <= 25);
}

function resetOwnHitFxState() {
  lastOwnHp = null;
  lastOwnHpMatchId = null;
  hitFxAccountedDamage = 0;
  document.body.classList.remove('low-hp', 'player-down');
}

/** Apakah event ini menunjukkan pemain ini yang menjadi target? (nama field dicek beberapa kemungkinan) */
function isOwnHitEvent(eventData) {
  if (!player || !eventData) return false;
  return [eventData.target_player_id, eventData.defender_player_id, eventData.victim_player_id, eventData.target_id]
    .some(v => v !== undefined && v !== null && String(v) === String(player.id));
}

function onOwnPlayerHitEvent(eventData) {
  const dmg = Number(eventData.damage_applied) || 0;
  hitFxAccountedDamage += dmg;
  hitFxAccountedAt = Date.now();
  triggerPlayerHitFx({ damage: dmg, max: eventData.max_health || null, eliminated: Boolean(eventData.target_eliminated) });
}

function renderGhostMode(until) {
  const indicator = $('ghostModeIndicator');
  const countdown = $('ghostModeCountdown');
  if (!indicator || !countdown) return;
  ghostModeUntil = until || null;
  if (ghostModeTickHandle) clearInterval(ghostModeTickHandle);

  const tick = () => {
    if (!ghostModeUntil) {
      indicator.classList.add('hidden');
      document.body.classList.remove('ghost-mode-active');
      return;
    }
    const remaining = Math.max(0, Math.ceil((new Date(ghostModeUntil).getTime() - Date.now()) / 1000));
    if (remaining <= 0) {
      ghostModeUntil = null;
      indicator.classList.add('hidden');
      document.body.classList.remove('ghost-mode-active');
      if (ghostModeTickHandle) clearInterval(ghostModeTickHandle);
      ghostModeTickHandle = null;
      return;
    }
    indicator.classList.remove('hidden');
    document.body.classList.add('ghost-mode-active');
    countdown.textContent = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
  };
  tick();
  ghostModeTickHandle = setInterval(tick, 1000);
}

// ---------- ALARM BASE DISERANG (visual + audio) ----------
// Tampil di atas semua panel (termasuk Pose Heal) karena pemain yang sedang heal berada di base.
const BASE_ALARM_MUTE_KEY = 'ops_base_alarm_muted';
const BASE_ALARM_SOUND_GAP_MS = 2200;   // sirene tidak diulang lebih rapat dari ini
const BASE_ALARM_VISIBLE_MS = 7000;     // lama alarm terlihat setelah serangan terakhir
let baseAlarmAudioCtx = null;
let baseAlarmLastSoundAt = 0;
let baseAlarmLastTriggerAt = 0;
let baseAlarmHideTimer = null;
let baseAlarmHits = 0;
let baseAlarmMuted = false;
try { baseAlarmMuted = localStorage.getItem(BASE_ALARM_MUTE_KEY) === '1'; } catch (_) {}

function getBaseAlarmAudio() {
  try {
    baseAlarmAudioCtx = baseAlarmAudioCtx || new (window.AudioContext || window.webkitAudioContext)();
    return baseAlarmAudioCtx;
  } catch (_) { return null; }
}
// Browser hanya mengizinkan audio setelah interaksi: siapkan AudioContext pada sentuhan pertama.
document.addEventListener('pointerdown', () => {
  const ctx = getBaseAlarmAudio();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
}, { passive: true });

function playBaseAlarmSound(destroyed = false) {
  if (baseAlarmMuted) return;
  const now = Date.now();
  if (!destroyed && now - baseAlarmLastSoundAt < BASE_ALARM_SOUND_GAP_MS) return;
  baseAlarmLastSoundAt = now;
  const ctx = getBaseAlarmAudio();
  if (!ctx) return;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const t0 = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.18;
  master.connect(ctx.destination);
  if (destroyed) {
    // nada turun panjang: base hancur
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(880, t0);
    osc.frequency.exponentialRampToValueAtTime(110, t0 + 1.6);
    const g = ctx.createGain();
    g.gain.setValueAtTime(1, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 1.7);
    osc.connect(g).connect(master);
    osc.start(t0); osc.stop(t0 + 1.75);
    return;
  }
  // sirene dua nada (3 siklus ±1,4 dtk)
  for (let i = 0; i < 6; i++) {
    const start = t0 + i * 0.23;
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(i % 2 ? 660 : 990, start);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(1, start + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, start + 0.21);
    osc.connect(g).connect(master);
    osc.start(start); osc.stop(start + 0.22);
  }
}

function getBaseAlarmOverlay() {
  let el = $('baseAlarm');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'baseAlarm';
  el.className = 'base-alarm hidden';
  el.innerHTML = `
    <div class="base-alarm-vignette" aria-hidden="true"></div>
    <div class="base-alarm-card" role="alert" aria-live="assertive">
      <span class="base-alarm-icon" aria-hidden="true">⚠</span>
      <div class="base-alarm-body">
        <strong class="base-alarm-title">BASE DISERANG!</strong>
        <p class="base-alarm-message"></p>
        <div class="base-alarm-hp"><i></i></div>
        <small class="base-alarm-meta"></small>
      </div>
      <div class="base-alarm-actions">
        <button type="button" class="base-alarm-mute" aria-label="Bisukan alarm"></button>
        <button type="button" class="base-alarm-close" aria-label="Tutup alarm">×</button>
      </div>
    </div>`;
  document.body.appendChild(el);
  const syncMute = () => {
    const btn = el.querySelector('.base-alarm-mute');
    btn.textContent = baseAlarmMuted ? '🔇' : '🔊';
    btn.title = baseAlarmMuted ? 'Suara alarm mati (klik untuk menyalakan)' : 'Bisukan suara alarm';
  };
  el.querySelector('.base-alarm-mute').addEventListener('click', () => {
    baseAlarmMuted = !baseAlarmMuted;
    try { localStorage.setItem(BASE_ALARM_MUTE_KEY, baseAlarmMuted ? '1' : '0'); } catch (_) {}
    syncMute();
  });
  el.querySelector('.base-alarm-close').addEventListener('click', hideBaseAlarm);
  syncMute();
  return el;
}

function hideBaseAlarm() {
  const el = $('baseAlarm');
  if (el) el.classList.add('hidden');
  document.body.classList.remove('base-under-attack');
  if (baseAlarmHideTimer) clearTimeout(baseAlarmHideTimer);
  baseAlarmHideTimer = null;
  baseAlarmHits = 0;
}

/** Alarm base tim sendiri: kedip merah layar penuh + kartu info + sirene + getar. */
function triggerBaseAlarm({ attacker = 'LAWAN', damage = null, hp = null, max = 300, destroyed = false } = {}) {
  const el = getBaseAlarmOverlay();
  const own = myTeamCode() || 'KAMU';
  const now = Date.now();
  baseAlarmHits = now - baseAlarmLastTriggerAt < BASE_ALARM_VISIBLE_MS ? baseAlarmHits + 1 : 1;
  baseAlarmLastTriggerAt = now;

  el.classList.toggle('destroyed', destroyed);
  el.querySelector('.base-alarm-title').textContent = destroyed ? `BASE ${own} HANCUR!` : `BASE ${own} DISERANG!`;
  el.querySelector('.base-alarm-message').textContent = destroyed
    ? `Base dihancurkan Tim ${attacker}. Tim kamu kalah.`
    : `Tim ${attacker} menembak base kalian${damage ? ` (-${damage} HP)` : ''}. Segera kembali dan pertahankan base!`;
  const percent = hp !== null && hp !== undefined ? Math.max(0, Math.min(100, (Number(hp) / (Number(max) || 300)) * 100)) : null;
  const bar = el.querySelector('.base-alarm-hp');
  bar.hidden = percent === null;
  if (percent !== null) {
    bar.querySelector('i').style.width = `${percent}%`;
    bar.classList.toggle('low', percent <= 30);
  }
  el.querySelector('.base-alarm-meta').textContent = [
    hp !== null && hp !== undefined ? `HP BASE ${Math.max(0, Number(hp))} / ${Number(max) || 300}` : '',
    baseAlarmHits > 1 ? `${baseAlarmHits}× serangan beruntun` : ''
  ].filter(Boolean).join(' · ');

  el.classList.remove('hidden', 'hit');
  void el.offsetWidth;   // ulang animasi kedip
  el.classList.add('hit');
  document.body.classList.add('base-under-attack');
  playBaseAlarmSound(destroyed);
  navigator.vibrate?.(destroyed ? [400, 120, 400, 120, 600] : [200, 80, 200]);

  if (baseAlarmHideTimer) clearTimeout(baseAlarmHideTimer);
  baseAlarmHideTimer = setTimeout(hideBaseAlarm, destroyed ? BASE_ALARM_VISIBLE_MS * 2 : BASE_ALARM_VISIBLE_MS);
}

// ---------- BASE HP di HUD (base tim sendiri) ----------
let lastOwnBaseHp = null;
let lastOwnBaseMatchId = null;
let baseHitFlashTimer = null;

function flashBaseHud() {
  const box = $('baseHpHud');
  if (!box) return;
  box.classList.remove('base-hit');
  void box.offsetWidth; // restart animasi
  box.classList.add('base-hit');
  if (baseHitFlashTimer) clearTimeout(baseHitFlashTimer);
  baseHitFlashTimer = setTimeout(() => box.classList.remove('base-hit'), 800);
}

function renderBaseHud() {
  const box = $('baseHpHud');
  if (!box) return;
  const own = String(window.currentPlayerTeam || '').toUpperCase();
  const base = latestMatchBases.find((item) => String(item.team_code || '').toUpperCase() === own);

  // migrasi base_health belum dijalankan / data belum ada -> sembunyikan bar
  if (!base || base.base_health === null || base.base_health === undefined) {
    box.hidden = true;
    return;
  }

  const max = Number(base.base_max_health) || 300;
  const hp = Math.max(0, Number(base.base_health) || 0);
  const percent = Math.max(0, Math.min(100, (hp / max) * 100));
  const destroyed = Boolean(base.destroyed) || hp <= 0;

  box.hidden = false;
  box.style.setProperty('--base-color', teamColor(own));
  $('baseHpLabel').textContent = `BASE ${own}`;
  $('baseHpText').textContent = destroyed ? 'HANCUR' : `${hp} / ${max}`;
  const fill = $('baseHpFill');
  fill.style.width = `${percent}%`;
  fill.classList.toggle('low', percent <= 30);

  // kedip saat HP base turun (hanya untuk match yang sama)
  if (lastOwnBaseMatchId === match?.id && lastOwnBaseHp !== null && hp < lastOwnBaseHp) {
    flashBaseHud();
    // Cadangan bila event base_damage terlewat: alarm tetap berbunyi dari penurunan HP
    if (Date.now() - baseAlarmLastTriggerAt > 3000) {
      triggerBaseAlarm({ attacker: 'LAWAN', damage: lastOwnBaseHp - hp, hp, max, destroyed });
    }
  }
  lastOwnBaseMatchId = match?.id || null;
  lastOwnBaseHp = hp;
}

let lastGameplayTimerSyncAt = 0;

async function refreshGameplayHealth() {
  if (!player || !match || !gameplayOpened) return;

  try {
    const now = Date.now();
    const shouldSyncTimer = (now - lastGameplayTimerSyncAt) >= 10000;
    const [result, timerResult] = await Promise.all([
      api(`/api/matches/${match.id}/health`),
      shouldSyncTimer
        ? api(`/api/matches/${match.id}/timer`).then(res => { lastGameplayTimerSyncAt = Date.now(); return res; }).catch(() => null)
        : Promise.resolve(null)
    ]);

    latestMatchPlayers = result.players || [];
    latestHealthFetchedAt = Date.now();
    latestMatchBases = result.bases || [];
    renderBaseHud();

    // Perbarui daftar target musuh yang hidup di Target Picker
    syncEnemyTargets(latestMatchPlayers);

    // Deteksi jika pertandingan sudah selesai (completed)
    if (timerResult && timerResult.status === 'completed') {
      match.status = 'completed';
      $('operationStatus').textContent = 'COMPLETED';
      $('gameplayStatus').textContent = 'COMPLETED';
      showMatchResult();
      return;
    }

    const health = latestMatchPlayers.find(item => item.player_id === player.id);
    if (!health) {
      console.warn('Data health pemain tidak ditemukan.');
      return;
    }

    // Pastikan teamCode selalu ter-sync dari data otoritatif server
    if (health.team_code && window.currentPlayerTeam !== health.team_code) {
      window.currentPlayerTeam = health.team_code;
      $('gameplayTeamBadge').textContent = health.team_code;
      $('gameplayTeamBadge').className = `team-badge ${health.team_code.toLowerCase()}`;
      $('gameplayTeamBadge').style.color = teamColor(health.team_code);
    }

    persistPortalContext('gameplay');
    renderGhostMode(health.ghost_mode_until);

    const hp = Number(health.current_health);
    const maxHp = Number(health.max_health);
    if (lastOwnPlayerMatchId === match?.id && lastOwnPlayerHp !== null && hp < lastOwnPlayerHp) {
      const dmgTaken = lastOwnPlayerHp - hp;
      playCombatSfx('damaged');
      flashDamageScreen();
      showCombatHudBanner({
        kind: 'damaged',
        title: 'TERTEMBAK!',
        detail: `-${dmgTaken} HP (${Math.max(0, hp)}/${maxHp})`
      });
      navigator.vibrate?.([140, 60, 140]);
    }
    lastOwnPlayerMatchId = match?.id || null;
    lastOwnPlayerHp = hp;
    const percentage = maxHp > 0 ? Math.max(0, Math.min(100, (hp / maxHp) * 100)) : 0;

    const fill = $('gameplayHealthFill');
    const text = $('gameplayHealthText');
    const status = $('gameplayHealthStatus');

    if (text) text.textContent = `${hp} / ${maxHp} HP`;
    if (fill) {
      fill.style.width = `${percentage}%`;
      fill.classList.toggle('low', percentage <= 25);
    }

    handleOwnHealthChange(hp, maxHp, percentage, match?.id);

    if (!status) return;
    status.className = 'health-status';

    if (health.is_eliminated || hp <= 0) {
      status.textContent = 'ELIMINATED';
      status.classList.add('eliminated');
      showEliminatedScreen();
    } else if (health.is_healing) {
      status.textContent = 'HEALING';
      status.classList.add('healing');
    } else {
      status.textContent = 'ALIVE';
    }
  } catch (error) {
    console.error('Gagal mengambil health:', error);
  }
}

function startGameplayHealthPolling() {
  if (healthPollHandle) clearInterval(healthPollHandle);
  lastGameplayTimerSyncAt = 0;
  refreshGameplayHealth();
  healthPollHandle = setInterval(refreshGameplayHealth, 4000);
}

function stopGameplayHealthPolling() {
  resetOwnHitFxState();
  if (healthPollHandle) {
    clearInterval(healthPollHandle);
    healthPollHandle = null;
  }
}

// ==========================================
// MATCH RESULT SCREEN
// ==========================================

let matchResultShownFor = null;   // id match yang hasilnya sudah ditampilkan
let matchResultLoading = false;
let matchResultData = null;

function formatMatchDuration(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined || Number.isNaN(Number(totalSeconds))) return '--:--';
  const total = Math.max(0, Math.floor(Number(totalSeconds)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatResultDistance(meters) {
  const value = Number(meters) || 0;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace('.', ',')} km`;
  return `${Math.round(value)} m`;
}

function formatResultAccuracy(percent) {
  // dibulatkan ke bawah agar 99,9% tidak tampil sebagai 100%
  return `${Math.floor(Number(percent) || 0)}%`;
}

function resultPlayerName(entry) {
  return entry.username || entry.full_name || 'Unknown';
}

function resetMatchResultView() {
  $('matchResultCard')?.style.setProperty('--result-color', '#8493a2');
  $('matchResultTitle').textContent = 'MATCH SELESAI';
  $('matchResultReason').textContent = 'Menghitung hasil...';
  $('matchResultDuration').textContent = '--:--';
  ['resultShots', 'resultAccuracy', 'resultHits', 'resultReceived', 'resultHeal', 'resultDistance']
    .forEach(id => { const el = $(id); if (el) el.textContent = '-'; });
  const board = $('matchScoreboard');
  if (board) board.innerHTML = '';
  const body = $('matchResultDetailBody');
  if (body) body.innerHTML = '';
  $('matchResultDetail')?.classList.add('hidden');
  const error = $('matchResultError');
  if (error) { error.textContent = ''; error.classList.add('hidden'); }
  const detailBtn = $('matchResultDetailBtn');
  if (detailBtn) { detailBtn.textContent = 'LIHAT DETAIL'; detailBtn.disabled = false; }
}

function renderMatchResult(result) {
  const winner = result.winner_team_code ? String(result.winner_team_code).toUpperCase() : null;
  $('matchResultCard').style.setProperty('--result-color', winner ? teamColor(winner) : '#8493a2');
  $('matchResultTitle').textContent = winner ? `${winner} WIN` : 'MATCH SELESAI';
  $('matchResultReason').textContent = result.reason_text || '';
  $('matchResultDuration').textContent = formatMatchDuration(result.duration_seconds);

  const players = Array.isArray(result.players) ? result.players : [];
  const mine = players.find(item => String(item.player_id) === String(player?.id));

  $('resultShots').textContent = mine ? mine.total_shots ?? 0 : '-';
  $('resultAccuracy').textContent = mine ? formatResultAccuracy(mine.accuracy_percent) : '-';
  $('resultHits').textContent = mine ? mine.total_hit_given ?? 0 : '-';
  $('resultReceived').textContent = mine ? mine.total_hit_received ?? 0 : '-';
  $('resultHeal').textContent = mine ? mine.total_heal ?? 0 : '-';
  $('resultDistance').textContent = mine ? formatResultDistance(mine.distance_meters) : '-';

  // Scoreboard (nama pemain berasal dari input user, jadi pakai textContent, bukan innerHTML)
  const board = $('matchScoreboard');
  board.innerHTML = '';
  if (!players.length) {
    const empty = document.createElement('li');
    empty.className = 'match-scoreboard-empty';
    empty.textContent = 'Belum ada data pemain.';
    board.appendChild(empty);
  }
  players.forEach(entry => {
    const li = document.createElement('li');
    if (mine && entry.player_id === mine.player_id) li.classList.add('me');

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = teamColor(String(entry.team_code || '').toUpperCase());

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `${entry.rank} ${resultPlayerName(entry)}`;

    li.append(dot, name);

    if (entry.is_mvp) {
      const mvp = document.createElement('span');
      mvp.className = 'mvp';
      mvp.textContent = 'MVP';
      li.appendChild(mvp);
    }

    const score = document.createElement('span');
    score.className = 'score';
    score.textContent = entry.total_hit_given ?? 0;
    li.appendChild(score);
    board.appendChild(li);
  });

  // Tabel detail
  const body = $('matchResultDetailBody');
  body.innerHTML = '';
  players.forEach(entry => {
    const tr = document.createElement('tr');
    if (mine && entry.player_id === mine.player_id) tr.classList.add('me');
    [
      resultPlayerName(entry),
      entry.team_code || '-',
      entry.total_shots ?? 0,
      entry.total_hit_given ?? 0,
      entry.total_hit_received ?? 0,
      formatResultAccuracy(entry.accuracy_percent),
      entry.total_heal ?? 0,
      formatResultDistance(entry.distance_meters)
    ].forEach(value => {
      const td = document.createElement('td');
      td.textContent = value;
      tr.appendChild(td);
    });
    body.appendChild(tr);
  });
}

async function loadMatchResult(matchId) {
  const error = $('matchResultError');
  const detailBtn = $('matchResultDetailBtn');
  try {
    if (error) { error.textContent = ''; error.classList.add('hidden'); }
    if (detailBtn) detailBtn.disabled = true;
    const result = await api(`/api/matches/${matchId}/result`);
    matchResultData = result;
    matchResultShownFor = matchId;
    renderMatchResult(result);
    if (detailBtn) detailBtn.textContent = 'LIHAT DETAIL';
    return true;
  } catch (err) {
    matchResultData = null;
    $('matchResultReason').textContent = 'Pertandingan telah selesai.';
    if (error) {
      error.textContent = `Statistik gagal dimuat: ${err.message || 'terjadi kesalahan'}`;
      error.classList.remove('hidden');
    }
    if (detailBtn) detailBtn.textContent = 'COBA LAGI';
    return false;
  } finally {
    if (detailBtn) detailBtn.disabled = false;
  }
}

async function showMatchResult() {
  if (!match || !player) return;
  const matchId = match.id;
  if (matchResultShownFor === matchId || matchResultLoading) return;
  matchResultLoading = true;

  try {
    // Hentikan seluruh aktivitas gameplay (gameplayOpened=false mencegah kamera di-restart oleh scanner QR)
    gameplayOpened = false;
    stopGameplayHealthPolling();
    stopGunDetectionLoop();
    stopGameplayGpsTracking();
    stopGameplayCamera();
    stopBaseShutdownNotificationPolling();
    if (ghostModeTickHandle) { clearInterval(ghostModeTickHandle); ghostModeTickHandle = null; }
    stopGameplayTimer();
    await Promise.allSettled([
      stopWeaponQrScanner(false),
      stopGhostQrScanner(false),
      stopHealingQrScanner(false),
      stopBaseShutdownScanner(false)
    ]);

    $('eliminatedOverlay')?.classList.add('hidden');
    $('baseDefenseNotification')?.classList.remove('visible');
    match.status = 'completed';
    $('operationStatus').textContent = 'COMPLETED';
    $('gameplayStatus').textContent = 'COMPLETED';
    persistPortalContext('gameplay');

    matchResultData = null;
    resetMatchResultView();
    $('matchResultOverlay').classList.remove('hidden');
    await loadMatchResult(matchId);
  } finally {
    matchResultLoading = false;
  }
}

async function returnToLobbyAfterMatch({
  button = $('matchResultLobbyBtn'),
  hint = 'Pertandingan selesai. Pilih room lain atau buat room baru.'
} = {}) {
  if (button) button.disabled = true;
  try {
    $('matchResultOverlay').classList.add('hidden');
    $('eliminatedOverlay')?.classList.add('hidden');
    matchResultData = null;

    stopGameplayHealthPolling();
    stopGameplayGpsTracking();
    stopGameplayCamera();
    if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
    gameplayOpened = false;
    shootCooldown = false;
    playerEliminated = false;
    document.body.classList.remove('player-down', 'low-hp');

    // Layar penuh + landscape sengaja dipertahankan sampai pemain keluar sendiri.

    const shootButton = $('shootBtn');
    if (shootButton) {
      shootButton.disabled = false;
      shootButton.classList.remove('ready-to-fire', 'no-target');
      const shootLabel = shootButton.querySelector('.shoot-label');
      if (shootLabel) shootLabel.textContent = 'FIRE';
    }

    document.body.classList.remove('in-gameplay');
    $('gameplayPanel').classList.add('hidden');
    $('loginPanel').classList.add('hidden');
    $('teamPanel').classList.add('hidden');
    $('lobbyPanel').classList.add('hidden');
    $('roomPanel').classList.remove('hidden');

    match = null;
    if (player) player.player_number = null;
    window.currentPlayerTeam = null;
    latestMatchPlayers = [];
    persistPortalContext('rooms');

    $('operationStatus').textContent = 'ROOM BROWSER';
    $('roomWelcome').textContent = `Logged in as ${player.full_name} (@${player.username})`;
    $('roomPlayerName').textContent = `${player.player_number ? `#${player.player_number} · ` : ''}${player.username || player.full_name}`;
    showRoomHint('roomListHint', hint);
    await loadRooms();
  } catch (error) {
    console.error('Gagal kembali ke lobby:', error);
  } finally {
    if (button) button.disabled = false;
  }
}

$('matchResultLobbyBtn')?.addEventListener('click', () => returnToLobbyAfterMatch());

// Pemain yang sudah gugur boleh keluar ke lobby tanpa menunggu pertandingan selesai.
$('eliminatedLobbyBtn')?.addEventListener('click', async () => {
  const button = $('eliminatedLobbyBtn');
  if (button) button.disabled = true;
  try {
    // hentikan semua aktivitas gameplay yang masih berjalan di latar belakang
    gameplayOpened = false;
    stopGameplayHealthPolling();
    stopGunDetectionLoop();
    stopGameplayGpsTracking();
    stopBaseShutdownNotificationPolling();
    if (ghostModeTickHandle) { clearInterval(ghostModeTickHandle); ghostModeTickHandle = null; }
    stopGameplayTimer();
    await Promise.allSettled([
      stopWeaponQrScanner(false),
      stopGhostQrScanner(false),
      stopHealingQrScanner(false),
      stopBaseShutdownScanner(false)
    ]);
    $('baseDefenseNotification')?.classList.remove('visible');
  } finally {
    await returnToLobbyAfterMatch({
      button,
      hint: 'Kamu sudah gugur. Pilih room lain atau buat room baru.'
    });
  }
});
$('matchResultDetailBtn')?.addEventListener('click', async () => {
  // tidak ada data (gagal dimuat) -> tombol berfungsi sebagai "coba lagi"
  if (!matchResultData) {
    if (match) await loadMatchResult(match.id);
    return;
  }
  const detail = $('matchResultDetail');
  const button = $('matchResultDetailBtn');
  const willShow = detail.classList.contains('hidden');
  detail.classList.toggle('hidden', !willShow);
  button.textContent = willShow ? 'SEMBUNYIKAN DETAIL' : 'LIHAT DETAIL';
  if (willShow) detail.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

// ==========================================
// ZOOM KAMERA SCANNER QR (dari proyek "simulasi ai")
// Berlaku otomatis untuk SEMUA scanner Html5Qrcode (Weapon Upgrade, Ghost/Rover, Scan Base,
// Base Shutdown): saat scanner mulai, panel zoom muncul di bawah kamera; saat berhenti, dilepas.
// Memakai zoom HARDWARE kamera (Chrome/Edge Android, sebagian Safari iOS 17+, webcam PTZ),
// sehingga gambar tetap tajam dan QR jauh lebih mudah terbaca. Bila perangkat tidak mendukung,
// hanya muncul keterangan (zoom digital tidak dipakai karena Html5Qrcode membaca QR langsung
// dari stream kamera). Di HP, zoom juga bisa dengan cubit (pinch) dua jari di area kamera.
// ==========================================
const QR_SCANNER_STATE_SCANNING = 2;        // Html5QrcodeScannerState.SCANNING

function detachQrZoom(readerId) {
  document.querySelectorAll(`.qr-zoom[data-zoom-for="${readerId}"]`).forEach(el => el.remove());
  const reader = $(readerId);
  if (reader && reader._qrZoomCleanup) { reader._qrZoomCleanup(); reader._qrZoomCleanup = null; }
}

// ---------- Balik kamera depan / belakang: scanner QR (helper umum ada di CAMERA MANAGEMENT) ----------
async function flipQrScanner(scanner) {
  const args = scanner._opsStartArgs;
  if (!args || scanner._opsFlipping) return;
  scanner._opsFlipping = true;
  const sebelum = qrFacing();
  simpanFacing(QR_FACING_KEY, sebelum === 'user' ? 'environment' : 'user');
  try {
    if (scanner.getState?.() === QR_SCANNER_STATE_SCANNING) await scanner.stop();
    await scanner.start(...args);
  } catch (e) {
    // Kamera yang diminta tidak bisa dibuka → kembali ke kamera sebelumnya
    console.warn('Gagal membalik kamera QR:', e);
    simpanFacing(QR_FACING_KEY, sebelum);
    try { await scanner.start(...args); } catch (_) {}
  } finally {
    scanner._opsFlipping = false;
  }
}

/** Tombol ⇄ di bawah panel zoom; hanya bila perangkat punya ≥ 2 kamera. */
async function pasangTombolBalikQr(scanner, panel) {
  if ((await jumlahKamera()) < 2 || !panel.isConnected) return;
  const baris = document.createElement('div');
  baris.className = 'qr-zoom qr-flip';
  baris.dataset.zoomFor = panel.dataset.zoomFor;   // ikut dilepas oleh detachQrZoom
  baris.appendChild(buatTombolBalik(qrFacing(), () => flipQrScanner(scanner)));
  panel.insertAdjacentElement('afterend', baris);
}

async function attachQrZoom(scanner) {
  const readerId = scanner && scanner.elementId;
  const reader = readerId && $(readerId);
  if (!reader) return;
  detachQrZoom(readerId);

  // Panel langsung muncul (status "memeriksa"), supaya pemain tahu fitur zoom ada
  const cek = document.createElement('div');
  cek.className = 'qr-zoom';
  cek.dataset.zoomFor = readerId;
  cek.innerHTML = '<span class="qr-zoom-note">ZOOM · memeriksa kamera...</span>';
  reader.insertAdjacentElement('afterend', cek);

  // Kamera bisa belum siap tepat saat start() selesai, dan beberapa HP Android baru mengisi
  // kemampuan zoom sesaat kemudian → tunggu & coba ulang. Pembacaan yang gagal (kamera belum
  // siap) tidak dihitung; maksimal 8 pembacaan berhasil atau 3 detik.
  let feature = null, dibaca = 0;
  const batasWaktu = Date.now() + 3000;
  while (!feature && dibaca < 8 && Date.now() < batasWaktu) {
    if (scanner.getState?.() === QR_SCANNER_STATE_SCANNING) {
      try {
        const f = scanner.getRunningTrackCameraCapabilities().zoomFeature();
        dibaca++;
        if (f.isSupported() && f.max() > f.min()) feature = f;
      } catch (_) { /* kamera belum siap */ }
    }
    if (!feature) await new Promise(r => setTimeout(r, 150));
  }
  if (scanner.getState?.() !== QR_SCANNER_STATE_SCANNING) { cek.remove(); reader.dataset.zoomStatus = 'scanner-berhenti'; return; }
  detachQrZoom(readerId);
  reader.dataset.zoomStatus = feature ? 'hardware' : (dibaca ? 'tidak-didukung' : 'kamera-belum-siap');

  const panel = document.createElement('div');
  panel.className = 'qr-zoom';
  panel.dataset.zoomFor = readerId;
  reader.insertAdjacentElement('afterend', panel);
  pasangTombolBalikQr(scanner, panel);
  if (!feature) {
    panel.innerHTML = '<span class="qr-zoom-note qr-zoom-unsupported">ZOOM TIDAK TERSEDIA — kamera perangkat ini tidak punya fitur zoom. Dekatkan kamera ke QR.</span>';
    return;
  }

  const min = feature.min(), max = feature.max(), step = feature.step() || 0.1;
  panel.innerHTML =
    '<span class="qr-zoom-label">ZOOM</span>' +
    '<button type="button" class="qr-zoom-btn" data-arah="-1" aria-label="Perkecil zoom">−</button>' +
    `<input type="range" class="qr-zoom-range" min="${min}" max="${max}" step="${step}" aria-label="Level zoom kamera">` +
    '<button type="button" class="qr-zoom-btn" data-arah="1" aria-label="Perbesar zoom">+</button>' +
    '<b class="qr-zoom-val"></b>';
  const range = panel.querySelector('.qr-zoom-range');
  const label = panel.querySelector('.qr-zoom-val');
  const clamp = v => Math.min(max, Math.max(min, Number(v) || min));
  const show = v => { range.value = v; label.textContent = `${Number(v).toFixed(1)}×`; };

  // applyConstraints tidak boleh bertumpuk: simpan permintaan terakhir saat masih sibuk
  let busy = false, pending = null;
  async function setZoom(v) {
    v = clamp(v); show(v); pending = v;
    if (busy) return;
    busy = true;
    try {
      while (pending !== null) {
        const target = pending; pending = null;
        try {
          await feature.apply(target);
        } catch (e) { console.warn('Zoom kamera gagal:', e); }
      }
    } finally { busy = false; }
  }

  // Scanner selalu mulai di zoom normal (1×). Dulu zoom terakhir dipakai lagi, sehingga kamera
  // sering terbuka dalam keadaan ter-zoom dan pemain harus memperkecil dulu.
  const awal = clamp(1);
  show(awal);
  if (awal !== feature.value()) setZoom(awal);

  range.addEventListener('input', () => setZoom(range.value));
  panel.querySelectorAll('.qr-zoom-btn').forEach(btn => btn.addEventListener('click', () => {
    const langkah = Math.max(step, (max - min) / 20);   // ±5% rentang per klik
    setZoom(Number(range.value) + Number(btn.dataset.arah) * langkah);
  }));

  // Cubit (pinch) dua jari di area kamera
  let jarakAwal = 0, zoomAwal = awal;
  const jarak = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const onStart = e => { if (e.touches.length === 2) { jarakAwal = jarak(e.touches); zoomAwal = Number(range.value); } };
  const onMove = e => {
    if (e.touches.length !== 2 || !jarakAwal) return;
    e.preventDefault();
    setZoom(zoomAwal * (jarak(e.touches) / jarakAwal));
  };
  const onEnd = e => { if (e.touches.length < 2) jarakAwal = 0; };
  reader.addEventListener('touchstart', onStart, { passive: true });
  reader.addEventListener('touchmove', onMove, { passive: false });
  reader.addEventListener('touchend', onEnd);
  reader.style.touchAction = 'pan-x pan-y';
  reader._qrZoomCleanup = () => {
    reader.removeEventListener('touchstart', onStart);
    reader.removeEventListener('touchmove', onMove);
    reader.removeEventListener('touchend', onEnd);
    reader.style.touchAction = '';
  };
}

// ==========================================
// KUNCI QR 1,8 DETIK (lock hold, dari proyek "simulasi ai")
// QR yang jauh/goyang sering hanya terbaca sepersekian detik. Begitu terbaca, QR dianggap
// "terkunci" selama QR_LOCK_HOLD_MS sejak TERAKHIR terlihat: bingkai kamera menjadi hijau dan
// muncul label "✓ QR TERKUNCI" + hitung mundur, walau QR sudah keluar dari bidikan.
// Hasil scan tetap langsung diproses (tidak ditunda). Mode tembak base memakai kunci yang
// sama untuk tombol TEMBAK BASE (BASE_LOCK_HOLD_MS).
// ==========================================
const QR_LOCK_HOLD_MS = 1800;
const QR_SCAN_MIN_FPS = 10;                  // selaras dengan konfigurasi scanner; kurangi kerja kamera tanpa mengubah alur scan

function qrLockLabel(text) {
  const t = String(text || '').trim();
  const isi = t.includes(':') ? t.slice(t.indexOf(':') + 1) : t;
  return isi.length > 22 ? `${isi.slice(0, 21)}…` : isi;
}

function renderQrLock(scanner) {
  const lock = scanner._opsLock;
  const reader = lock && $(scanner.elementId);
  if (!reader) return;
  const sisa = lock.until - Date.now();
  const aktif = sisa > 0;
  reader.classList.toggle('qr-locked', aktif);
  let el = reader.querySelector(':scope > .qr-lock');
  if (!aktif) { el?.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.className = 'qr-lock';
    el.setAttribute('role', 'status');
    reader.appendChild(el);
  }
  el.textContent = Date.now() - lock.seenAt < 250
    ? `✓ QR TERKUNCI · ${lock.label}`
    : `◎ QR TERKUNCI · ${lock.label} · tahan ${(sisa / 1000).toFixed(1)} dtk`;
}

function markQrLock(scanner, text) {
  const now = Date.now();
  if (!scanner._opsLock) scanner._opsLock = {};
  Object.assign(scanner._opsLock, { label: qrLockLabel(text), seenAt: now, until: now + QR_LOCK_HOLD_MS });
  if (!scanner._opsLock.timer) {
    scanner._opsLock.timer = setInterval(() => {
      renderQrLock(scanner);
      if (Date.now() >= scanner._opsLock.until) clearQrLock(scanner, false);
    }, 100);
  }
  renderQrLock(scanner);
}

function clearQrLock(scanner, total = true) {
  const lock = scanner._opsLock;
  if (lock?.timer) { clearInterval(lock.timer); lock.timer = null; }
  const reader = scanner.elementId && $(scanner.elementId);
  if (reader) {
    reader.classList.remove('qr-locked');
    reader.querySelector(':scope > .qr-lock')?.remove();
  }
  if (total) scanner._opsLock = null;
}

function enableQrZoomForAllScanners() {
  if (typeof Html5Qrcode === 'undefined' || Html5Qrcode.prototype._opsZoomPatched) return;
  const proto = Html5Qrcode.prototype;
  const asliStart = proto.start;
  const asliStop = proto.stop;
  proto.start = function (camera, config, onSuccess, onError) {
    const scanner = this;
    // Simpan argumen asli agar scanner bisa di-restart saat kamera dibalik (flipQrScanner)
    this._opsStartArgs = [camera, config, onSuccess, onError];
    // Kamera depan/belakang mengikuti pilihan pemain (tombol ⇄ di bawah kamera)
    if (camera && typeof camera === 'object' && 'facingMode' in camera) camera = { facingMode: qrFacing() };
    const cfg = { ...(config || {}) };
    cfg.fps = Math.max(Number(cfg.fps) || 0, QR_SCAN_MIN_FPS);
    const suksesTerkunci = typeof onSuccess === 'function'
      ? (text, result) => { try { markQrLock(scanner, text); } catch (_) {} return onSuccess(text, result); }
      : onSuccess;
    const hasil = asliStart.call(this, camera, cfg, suksesTerkunci, onError);
    Promise.resolve(hasil).then(() => attachQrZoom(this)).catch(e => console.warn('Zoom kamera QR tidak bisa dipasang:', e));
    return hasil;
  };
  proto.stop = function (...args) {
    clearQrLock(this);
    if (this.elementId) detachQrZoom(this.elementId);
    return asliStop.apply(this, args);
  };
  proto._opsZoomPatched = true;
}

/** Opsi konstruktor Html5Qrcode untuk scanner kamera: pakai pembaca QR bawaan HP
 *  (BarcodeDetector, Chrome Android) bila ada — lebih cepat & lebih kuat untuk QR jauh. */
function qrScannerOptions() {
  return {
    verbose: false,
    formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
    experimentalFeatures: { useBarCodeDetectorIfSupported: true }
  };
}
enableQrZoomForAllScanners();
window.addEventListener('load', enableQrZoomForAllScanners);   // bila library dimuat dari CDN cadangan

// ==========================================
// GAMEPLAY WEAPON HUD & QR UPGRADE
// ==========================================

async function refreshGameplayWeapon() {
  if (!player || !match || !gameplayOpened) return;
  try {
    const result = await api(`/api/matches/${match.id}/weapon/${player.id}`);
    if ($('weaponName')) $('weaponName').textContent = result.weapon_name || 'TACTICAL RIFLE';
    if ($('weaponLevel')) $('weaponLevel').textContent = `WEAPON LEVEL ${result.weapon_level}`;
    if ($('weaponDamage')) $('weaponDamage').textContent = result.damage;
  } catch (error) {
    console.error('Gagal mengambil data senjata:', error);
    if ($('weaponLevel')) $('weaponLevel').textContent = 'WEAPON DATA UNAVAILABLE';
  }
}

function setWeaponScanStatus(message, isError = false) {
  const status = $('weaponScanStatus');
  if (!status) return;
  status.textContent = message;
  status.classList.add('visible');
  status.style.color = isError ? '#ff858a' : '#c7f36b';
}

function setWeaponQrModalStatus(message, isError = false) {
  const status = $('weaponQrModalStatus');
  if (!status) return;
  status.textContent = message;
  status.style.color = isError ? '#ff858a' : '#c7f36b';
}

async function stopWeaponQrScanner(restartGameplay = true) {
  const scanner = weaponQrScanner;
  weaponQrScanner = null;
  if (scanner) {
    try {
      const state = scanner.getState ? scanner.getState() : null;
      if (state === 2 || state === 1) await scanner.stop();
    } catch (error) {
      console.warn('QR scanner stop:', error);
    }
    try { scanner.clear(); } catch (_) {}
  }
  const modal = $('weaponQrModal');
  if (modal) modal.classList.add('hidden');
  const button = $('scanWeaponQrBtn');
  if (button) { button.disabled = false; button.innerHTML = '<span>01</span> SCAN QR UPGRADE'; }
  if (restartGameplay && weaponQrRestartGameplayCamera && gameplayOpened && !playerEliminated) {
    weaponQrRestartGameplayCamera = false;
    try { await startGameplayCamera(); } catch (error) { console.warn('Gameplay camera restart:', error); }
  } else {
    weaponQrRestartGameplayCamera = false;
  }
}

async function processWeaponQrPayload(qrPayload) {
  if (!player || !match || weaponQrBusy) return;
  weaponQrBusy = true;
  setWeaponScanStatus('Memvalidasi QR Weapon Upgrade...');
  setWeaponQrModalStatus('QR terbaca. Memvalidasi upgrade...');
  try {
    const result = await api(`/api/matches/${match.id}/weapon/upgrade/scan`, {
      method: 'POST',
      body: JSON.stringify({ player_id: player.id, qr_payload: qrPayload })
    });
    setWeaponScanStatus(result.message || 'Upgrade berhasil.');
    setWeaponQrModalStatus(result.message || 'Upgrade berhasil.');
    await refreshGameplayWeapon();
  } catch (error) {
    setWeaponScanStatus(error.message || 'QR tidak dapat diproses.', true);
    setWeaponQrModalStatus(error.message || 'QR tidak dapat diproses.', true);
  } finally {
    await stopWeaponQrScanner(true);
    weaponQrBusy = false;
  }
}

async function startWeaponQrScanner() {
  if (!gameplayOpened || !player || !match || playerEliminated) return;
  if (weaponQrScanner) { await stopWeaponQrScanner(true); return; }
  if (typeof Html5Qrcode === 'undefined') {
    setWeaponScanStatus('Library QR scanner gagal dimuat. Periksa koneksi internet.', true);
    return;
  }

  const modal = $('weaponQrModal');
  const button = $('scanWeaponQrBtn');
  if (modal) modal.classList.remove('hidden');
  if (button) { button.disabled = true; button.textContent = 'OPENING...'; }
  setWeaponQrModalStatus('Meminta izin kamera...');

  try {
    weaponQrRestartGameplayCamera = !!cameraStream;
    if (cameraStream) stopGameplayCamera();

    weaponQrScanner = new Html5Qrcode('weaponQrReader', qrScannerOptions());
    const config = {
      fps: 10,
      qrbox: (viewWidth, viewHeight) => {
        const size = Math.max(160, Math.min(260, Math.floor(Math.min(viewWidth, viewHeight) * 0.72)));
        return { width: size, height: size };
      },
      aspectRatio: 1.0
    };
    await weaponQrScanner.start(
      { facingMode: 'environment' },
      config,
      async (decodedText) => {
        if (weaponQrBusy) return;
        await processWeaponQrPayload(decodedText);
      },
      () => {}
    );
    if (button) { button.disabled = false; button.innerHTML = '<span>01</span> CANCEL SCAN'; }
    setWeaponQrModalStatus('Kamera aktif. Arahkan ke QR Code stasiun upgrade.');
  } catch (error) {
    console.warn('Camera QR scanner error:', error);
    setWeaponQrModalStatus('Kamera tidak dapat dibuka. Coba pilih gambar QR dari galeri.', true);
    if (button) { button.disabled = false; button.innerHTML = '<span>01</span> SCAN QR UPGRADE'; }
  }
}

async function scanWeaponQrImage(file) {
  if (!file || !player || !match || typeof Html5Qrcode === 'undefined') return;
  setWeaponQrModalStatus('Membaca gambar QR...');
  const imageScanner = new Html5Qrcode('weaponQrReader', { verbose: false });
  try {
    const decodedText = await imageScanner.scanFile(file, true);
    await processWeaponQrPayload(decodedText);
  } catch (error) {
    setWeaponQrModalStatus('QR tidak ditemukan pada gambar. Coba foto yang lebih jelas.', true);
  } finally {
    try { imageScanner.clear(); } catch (_) {}
    $('weaponQrFile').value = '';
  }
}

// ==========================================
// GHOST MODE TREASURE QR SCANNER
// ==========================================

async function stopGhostQrScanner(restartGameplay = true) {
  const scanner = ghostQrScanner;
  ghostQrScanner = null;
  if (scanner) {
    try {
      const state = scanner.getState ? scanner.getState() : null;
      if (state === 2 || state === 1) await scanner.stop();
    } catch (error) { console.warn('Ghost QR scanner stop:', error); }
    try { scanner.clear(); } catch (_) {}
  }
  $('ghostQrModal')?.classList.add('hidden');
  const button = $('scanGhostQrBtn');
  if (button) { button.disabled = false; button.innerHTML = '<span>02</span> GHOST / ROVER'; }
  if (restartGameplay && ghostQrRestartGameplayCamera && gameplayOpened && !playerEliminated) {
    ghostQrRestartGameplayCamera = false;
    try { await startGameplayCamera(); } catch (error) { console.warn('Gameplay camera restart:', error); }
  } else {
    ghostQrRestartGameplayCamera = false;
  }
}

/** Popup besar saat treasure QR ditolak; tetap tampil walau scanner sudah ditutup. */
let treasureNoticeTimer = 0;
function showTreasureNotice(title, message) {
  let el = $('treasureNotice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'treasureNotice';
    el.className = 'treasure-notice';
    el.setAttribute('role', 'alertdialog');
    el.innerHTML = '<div class="treasure-notice-box"><span class="treasure-notice-icon">⛔</span>'
      + '<strong></strong><p></p><button type="button">OK, MENGERTI</button></div>';
    document.body.appendChild(el);
    el.querySelector('button').addEventListener('click', () => el.classList.add('hidden'));
  }
  el.querySelector('strong').textContent = title;
  el.querySelector('p').textContent = message;
  el.classList.remove('hidden');
  if (navigator.vibrate) navigator.vibrate([180, 80, 180]);
  clearTimeout(treasureNoticeTimer);
  treasureNoticeTimer = setTimeout(() => el.classList.add('hidden'), 8000);
}

async function processGhostQrPayload(qrPayload) {
  if (!player || !match || ghostQrBusy) return;
  ghostQrBusy = true;
  $('ghostQrModalStatus').textContent = 'QR terbaca. Memvalidasi treasure...';
  try {
    const result = await api(`/api/matches/${match.id}/ghost-mode/scan`, {
      method: 'POST',
      body: JSON.stringify({ player_id: player.id, qr_payload: qrPayload })
    });
    $('ghostQrModalStatus').textContent = result.message || 'Ghost Mode berhasil diaktifkan.';
    appendGameplayEvent(`${String(result.feature || 'ghost_mode').toUpperCase()} AKTIF · ${result.duration_seconds || 0} DETIK`, 'special');
    renderGhostMode(result.ghost_mode_until);
    // Scanner masih menyala 1,2 dtk: ghostQrBusy TETAP true sampai tertutup, agar QR yang sama
    // tidak terbaca lagi lalu ditolak sebagai "sudah dipakai".
    setTimeout(async () => {
      try { await stopGhostQrScanner(true); } finally { ghostQrBusy = false; }
    }, 1200);
  } catch (error) {
    $('ghostQrModalStatus').textContent = error.message || 'QR tidak dapat diproses.';
    $('ghostQrModalStatus').style.color = '#ff858a';
    const pesan = error.message || 'QR tidak dapat diproses.';
    const fitur = String(qrPayload).startsWith('OPS-ROVER:') ? 'ROVER' : 'GHOST MODE';
    const sudahDipakai = /sudah.*(pakai|diambil)/i.test(pesan);
    // popup hanya untuk QR yang memang sudah digunakan
    if (sudahDipakai) showTreasureNotice(`${fitur} TIDAK DAPAT DIAKTIFKAN`, `QR ini sudah dipakai. (${pesan})`);
    appendGameplayEvent(`${fitur} DITOLAK · ${sudahDipakai ? 'QR SUDAH DIPAKAI' : pesan}`, 'special');
    await stopGhostQrScanner(true);
    ghostQrBusy = false;
  }
}

async function startGhostQrScanner() {
  if (!gameplayOpened || !player || !match || playerEliminated) return;
  if (ghostQrScanner) { await stopGhostQrScanner(true); return; }
  if (typeof Html5Qrcode === 'undefined') { alert('Library QR scanner belum dimuat.'); return; }
  $('ghostQrModal').classList.remove('hidden');
  $('ghostQrModalStatus').textContent = 'Meminta izin kamera...';
  const button = $('scanGhostQrBtn');
  if (button) { button.disabled = true; button.textContent = 'OPENING...'; }
  try {
    ghostQrRestartGameplayCamera = !!cameraStream;
    if (cameraStream) stopGameplayCamera();
    ghostQrScanner = new Html5Qrcode('ghostQrReader', qrScannerOptions());
    await ghostQrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: (w, h) => { const size = Math.max(160, Math.min(260, Math.floor(Math.min(w, h) * 0.72))); return { width: size, height: size }; }, aspectRatio: 1 },
      async decoded => { if (!ghostQrBusy) await processGhostQrPayload(decoded); },
      () => {}
    );
    if (button) { button.disabled = false; button.innerHTML = '<span>02</span> CANCEL SCAN'; }
    $('ghostQrModalStatus').textContent = 'Kamera aktif. Arahkan ke QR Treasure Ghost Mode.';
  } catch (error) {
    console.warn('Ghost QR camera error:', error);
    $('ghostQrModalStatus').textContent = 'Kamera tidak dapat dibuka. Pilih gambar QR dari galeri.';
    $('ghostQrModalStatus').style.color = '#ff858a';
    if (button) { button.disabled = false; button.innerHTML = '<span>02</span> GHOST / ROVER'; }
  }
}

async function scanGhostQrImage(file) {
  if (!file || !player || !match || typeof Html5Qrcode === 'undefined') return;
  $('ghostQrModalStatus').textContent = 'Membaca gambar QR...';
  const scanner = new Html5Qrcode('ghostQrReader', { verbose: false });
  try {
    const decoded = await scanner.scanFile(file, true);
    await processGhostQrPayload(decoded);
  } catch (error) {
    $('ghostQrModalStatus').textContent = 'QR tidak ditemukan pada gambar.';
    $('ghostQrModalStatus').style.color = '#ff858a';
  } finally {
    try { scanner.clear(); } catch (_) {}
    $('ghostQrFile').value = '';
  }
}

// ==========================================
// SCAN BASE: POSE DETECTION FOR HEAL (base sendiri) + TEMBAK BASE (base lawan)
// Digabung dari proyek "simulasi ai". Satu QR per base: OPS-HEALING:BASE-<TIM>
// (OPS-BASE-ATTACK:BASE-<TIM> dari simulasi juga diterima).
//   • Base tim sendiri → panel Pose Heal (pose-heal/poseHeal.js): server mengacak 2 gerakan;
//     tiap gerakan: animasi → bersiap 5 dtk → 6 dtk benar dalam 10 dtk = +5 HP (POST /heal).
//   • Base lawan       → mode tembak base: kamera tetap menyala, tombol TEMBAK BASE aktif
//     selama QR base terlihat; damage = level senjata (POST /base/attack).
// ==========================================

// QR Base Shutdown lama (OPS-BASE-SHUTDOWN:) juga diterima: base kini berbasis HP, jadi QR yang
// sudah tercetak dipakai untuk tembak base lawan / pose heal di base sendiri.
const BASE_QR_PREFIXES = ['OPS-HEALING:', 'OPS-BASE-ATTACK:', 'OPS-BASE-SHUTDOWN:'];
const BASE_LOCK_HOLD_MS = 1800;      // QR base tetap "terkunci" sesaat setelah terakhir terlihat
const BASE_FIRE_GAP_MS = 1000;       // = SHOOT_COOLDOWN_SECONDS di backend

let healingQrScanner = null;
let healingQrBusy = false;
let healingQrRestartGameplayCamera = false;
let healingStationPayload = null;

let baseAttackPayload = null;
let baseAttackTeam = null;
let baseAttackLockUntil = 0;
let baseAttackBusy = false;
let baseAttackTickHandle = null;

let poseHealCtrl = null;

function setHealingStatus(message, isError = false) {
  const el = $('healingQrStatus');
  if (el) { el.textContent = message; el.style.color = isError ? '#ff858a' : '#9bf0c9'; }
}

function parseBaseQr(payload) {
  const text = String(payload || '').trim();
  const prefix = BASE_QR_PREFIXES.find(p => text.startsWith(p));
  if (!prefix) return null;
  const station = text.slice(prefix.length).trim().toUpperCase();
  if (!station.startsWith('BASE-') || station.length <= 5) return null;
  return { payload: text, station, team: station.slice(5) };
}

const myTeamCode = () => String(window.currentPlayerTeam || '').toUpperCase();
/** Pilihan 'gambar dari galeri' hanya untuk heal; disembunyikan di mode tembak base. */
function setHealingGalleryVisible(visible) {
  const modal = $('healingQrModal');
  [$('healingQrFile'), modal?.querySelector('.weapon-qr-divider'), modal?.querySelector('label[for="healingQrFile"]')]
    .forEach(el => el?.classList.toggle('hidden', !visible));
}
const myHealthRow = () => latestMatchPlayers.find(item => item.player_id === player?.id) || null;
const baseRow = team => latestMatchBases.find(b => String(b.team_code).toUpperCase() === team) || null;

async function stopHealingQrScanner(restartGameplay = true) {
  stopBaseAttackMode();
  healingStationPayload = null;
  const scanner = healingQrScanner; healingQrScanner = null;
  if (scanner) {
    try { const state = scanner.getState?.(); if (state === 2 || state === 1) await scanner.stop(); } catch (_) {}
    try { scanner.clear(); } catch (_) {}
  }
  $('healingQrModal')?.classList.add('hidden');
  if (restartGameplay && healingQrRestartGameplayCamera && gameplayOpened && !playerEliminated) {
    healingQrRestartGameplayCamera = false;
    try { await startGameplayCamera(); } catch (e) { console.warn(e); }
  } else healingQrRestartGameplayCamera = false;
}

async function processHealingQrPayload(payload, fromCamera = false) {
  if (!player || !match) return;
  const base = parseBaseQr(payload);

  // Sudah di mode tembak base: QR base yang sama terlihat lagi → perpanjang kunci bidikan
  if (baseAttackPayload) {
    if (base && base.team === baseAttackTeam) lockBaseTarget();
    return;
  }
  if (healingQrBusy) return;
  healingQrBusy = true;
  try {
    if (!base) throw new Error('QR bukan QR Base. Gunakan QR yang terpasang di base.');
    const myTeam = myTeamCode();
    if (!myTeam) throw new Error('Tim kamu belum terbaca. Tunggu sebentar lalu scan lagi.');
    if (base.team === myTeam) {
      const stop = cekPoseHealAktif();
      if (stop) throw new Error(`${stop}. Pose Heal tidak tersedia.`);
      const me = myHealthRow();
      if (me && Number(me.current_health) >= Number(me.max_health || 100)) {
        throw new Error('HP kamu sudah penuh. Pose Heal belum diperlukan.');
      }
      await openPoseHeal(base.payload);
    } else {
      if (!fromCamera) throw new Error('Mode tembak base butuh kamera langsung, tidak bisa dari gambar galeri.');
      startBaseAttackMode(base);
    }
  } catch (e) {
    setHealingStatus(e.message || 'QR tidak valid.', true);
  } finally {
    healingQrBusy = false;
  }
}

async function startHealingQrScanner() {
  if (!gameplayOpened || !player || !match || playerEliminated) return;
  if (typeof Html5Qrcode === 'undefined') { setHealingStatus('Library QR scanner gagal dimuat.', true); return; }
  stopBaseAttackMode();
  $('healingQrModal')?.classList.remove('hidden');
  $('healingQrReader')?.classList.remove('hidden');
  setHealingGalleryVisible(true);
  setHealingStatus('Meminta izin kamera...');
  try {
    healingQrRestartGameplayCamera = healingQrRestartGameplayCamera || !!cameraStream;
    if (cameraStream) stopGameplayCamera();
    healingQrScanner = new Html5Qrcode('healingQrReader', qrScannerOptions());
    await healingQrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: (w, h) => { const z = Math.max(160, Math.min(260, Math.floor(Math.min(w, h) * 0.72))); return { width: z, height: z }; }, aspectRatio: 1 },
      decoded => { processHealingQrPayload(decoded, true); },
      () => {}
    );
    setHealingStatus('Kamera aktif. Scan QR base: base sendiri = heal, base lawan = tembak.');
  } catch (e) {
    setHealingStatus('Kamera tidak tersedia. Pilih gambar QR dari galeri (khusus heal).', true);
  }
}

async function scanHealingQrImage(file) {
  if (!file || typeof Html5Qrcode === 'undefined') return;
  const scanner = new Html5Qrcode('healingQrReader', { verbose: false });
  try { const decoded = await scanner.scanFile(file, true); await processHealingQrPayload(decoded, false); }
  catch (_) { setHealingStatus('QR tidak ditemukan pada gambar.', true); }
  finally { try { scanner.clear(); } catch (_) {} $('healingQrFile').value = ''; }
}

// ---------- Mode tembak base ----------

function startBaseAttackMode(base) {
  baseAttackPayload = base.payload;
  baseAttackTeam = base.team;
  $('baseAttackTeam').textContent = base.team;
  $('baseAttackPanel')?.classList.remove('hidden');
  setHealingGalleryVisible(false);
  setHealingStatus(`Base ${base.team} adalah base lawan. Arahkan kamera ke QR base, lalu tekan TEMBAK BASE.`);
  renderBaseAttackHp();
  lockBaseTarget();
  if (baseAttackTickHandle) clearInterval(baseAttackTickHandle);
  baseAttackTickHandle = setInterval(() => { updateBaseAttackLock(); renderBaseAttackHp(); }, 250);
}

function stopBaseAttackMode() {
  if (baseAttackTickHandle) clearInterval(baseAttackTickHandle);
  baseAttackTickHandle = null;
  baseAttackPayload = null;
  baseAttackTeam = null;
  baseAttackLockUntil = 0;
  $('baseAttackPanel')?.classList.add('hidden');
}

function lockBaseTarget() {
  baseAttackLockUntil = Date.now() + BASE_LOCK_HOLD_MS;
  updateBaseAttackLock();
}

function updateBaseAttackLock() {
  const lock = $('baseAttackLock');
  const button = $('baseAttackBtn');
  if (!lock || !button) return;
  const locked = Date.now() < baseAttackLockUntil;
  const base = baseRow(baseAttackTeam);
  const destroyed = !!base?.destroyed;
  lock.textContent = destroyed ? `BASE ${baseAttackTeam} SUDAH HANCUR`
    : locked ? `✓ BASE ${baseAttackTeam} TERKUNCI` : 'ARAHKAN KAMERA KE QR BASE';
  lock.classList.toggle('locked', locked && !destroyed);
  button.disabled = !locked || destroyed || baseAttackBusy || playerEliminated || match?.status === 'completed';
}

function renderBaseAttackHp(hp, maxHp) {
  const base = baseRow(baseAttackTeam);
  const value = hp ?? base?.base_health;
  const max = maxHp ?? base?.base_max_health ?? 300;
  const fill = $('baseAttackHpFill');
  const text = $('baseAttackHpText');
  if (value === undefined || value === null) { if (text) text.textContent = 'HP BASE -'; return; }
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, (value / max) * 100))}%`;
  if (text) text.textContent = `HP BASE ${baseAttackTeam}: ${value} / ${max}`;
}

async function fireAtBase() {
  if (!baseAttackPayload || baseAttackBusy || !player || !match) return;
  if (Date.now() >= baseAttackLockUntil) {
    setHealingStatus('QR base tidak terlihat. Arahkan kamera ke QR base.', true);
    return;
  }
  baseAttackBusy = true;
  updateBaseAttackLock();
  playCombatSfx('shoot');
  try {
    const result = await api(`/api/matches/${match.id}/base/attack`, {
      method: 'POST',
      body: JSON.stringify({ player_id: player.id, qr_payload: baseAttackPayload })
    });
  playCombatSfx('hit');

    const base = baseRow(result.defender_team_code);
    if (base) { base.base_health = result.base_health; base.destroyed = result.destroyed; }
    renderBaseAttackHp(result.base_health, result.base_max_health);
    setHealingStatus(result.message, false);
    if (result.match_status === 'completed') {
      match.status = 'completed';
      if ($('gameplayStatus')) $('gameplayStatus').textContent = `${result.winner_team_code} WIN`;
      stopGunDetectionLoop();
      persistPortalContext('gameplay');
    }
    refreshGameplayHealth();
  } catch (e) {
    setHealingStatus(e.message || 'Tembakan ke base gagal.', true);
  } finally {
    setTimeout(() => { baseAttackBusy = false; updateBaseAttackLock(); }, BASE_FIRE_GAP_MS);
  }
}

$('baseAttackBtn')?.addEventListener('click', fireAtBase);

// ---------- Pose Detection for Heal (gerakan acak) ----------
// Scan QR base sendiri → POST /pose-heal/session: server mengacak 2 gerakan.
// Tiap gerakan yang lulus (6 dtk benar dalam 10 dtk) → POST /heal (pose_session_id + pose_move) = +5 HP.

function getPoseHealPlayer() {
  const me = myHealthRow();
  return {
    id: player?.id,
    label: me?.player_number != null ? `#${me.player_number}` : (player?.username || ''),
    team: me?.team_code || myTeamCode(),
    hp: me ? Number(me.current_health) : 0,
    maxHp: me ? Number(me.max_health || 100) : 100,
  };
}

function cekPoseHealAktif() {
  const me = myHealthRow();
  if (match?.status === 'completed') return 'Pertandingan sudah selesai';
  if (playerEliminated || me?.is_eliminated || (me && Number(me.current_health) <= 0)) return 'Kamu sudah gugur';
  if (baseRow(myTeamCode())?.destroyed) return 'Base tim kamu sudah hancur';
  return null;
}

async function poseHealAksi(event) {
  if (event.type === 'poseHealSesi') {
    const stop = cekPoseHealAktif();
    if (stop) return { ok: false, alasan: stop };
    try {
      const result = await api(`/api/matches/${match.id}/pose-heal/session`, {
        method: 'POST',
        body: JSON.stringify({ player_id: player.id, qr_payload: healingStationPayload })
      });
      const me = myHealthRow();
      if (me && result.current_health != null) me.current_health = result.current_health;
      return {
        ok: true,
        alasan: '',
        sessionId: result.session_id,
        moves: result.moves || [],
        healPerMove: result.heal_per_move,
      };
    } catch (e) {
      return { ok: false, alasan: e.message || 'Gerakan tidak dapat diacak.' };
    }
  }
  if (event.type === 'poseHealSelesai') {
    if (!event.berhasil) return { ok: false, alasan: 'Gerakan gagal. HP tidak bertambah.' };
    try {
      const result = await api(`/api/matches/${match.id}/heal`, {
        method: 'POST',
        body: JSON.stringify({
          player_id: player.id,
          qr_payload: healingStationPayload,
          pose_verified: true,
          pose_move: event.gerakan,
          pose_session_id: event.sessionId
        })
      });
      const me = myHealthRow();
      if (me) me.current_health = result.current_health;
      refreshGameplayHealth();
      appendGameplayEvent(`POSE HEAL · +${result.healed_amount} HP (${result.current_health}/${result.max_health})`, 'special');
      return {
        ok: true,
        healed: result.healed_amount,
        alasan: `${result.message || 'Healing berhasil'} HP ${result.current_health}/${result.max_health}.`
      };
    } catch (e) {
      return { ok: false, alasan: e.message || 'Hasil heal gagal disimpan.' };
    }
  }
  return { ok: false, alasan: event.alasan || 'Gerakan dibatalkan' };
}

async function openPoseHeal(stationPayload) {
  // Lepas kamera QR (belakang) dulu: panel pose memakai kamera depan
  const scanner = healingQrScanner; healingQrScanner = null;
  if (scanner) {
    try { await scanner.stop(); } catch (_) {}
    try { scanner.clear(); } catch (_) {}
  }
  $('healingQrModal')?.classList.add('hidden');
  healingStationPayload = stationPayload;
  try {
    if (!poseHealCtrl) {
      const mod = await import('./pose-heal/poseHeal.js?v=5');
      poseHealCtrl = mod.buatPoseHeal({
        root: $('poseHealPanel'),
        getPlayer: getPoseHealPlayer,
        cekAktif: cekPoseHealAktif,
        aksi: poseHealAksi,
        onTutup: () => stopHealingQrScanner(true),
      });
    }
    poseHealCtrl.buka(player.id);
  } catch (e) {
    console.error(e);
    $('healingQrModal')?.classList.remove('hidden');
    setHealingStatus(`Pose Detection gagal dimuat: ${e.message || e}`, true);
  }
}

// ==========================================
// GAMEPLAY SHOOT ACTION (VALIDATED WITH WEAPON + PLATE + TEAM CHECK)
// ==========================================

let lastOwnPlayerHp = null;
let lastOwnPlayerMatchId = null;
let combatHudTimer = null;

function playCombatSfx(type = 'shoot') {
  const ctx = getBaseAlarmAudio();
  if (!ctx) return;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const t0 = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.22;
  master.connect(ctx.destination);

  if (type === 'shoot') {
    // Suara tembakan taktis langsung saat tombol ditekan
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(760, t0);
    osc.frequency.exponentialRampToValueAtTime(130, t0 + 0.14);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.9, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.15);
    osc.connect(g).connect(master);
    osc.start(t0);
    osc.stop(t0 + 0.16);
    return;
  }

  if (type === 'hit') {
    // Bunyi hit-marker ganda saat tembakan dikonfirmasi masuk
    [1180, 1620].forEach((freq, idx) => {
      const start = t0 + idx * 0.065;
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.85, start);
      g.gain.exponentialRampToValueAtTime(0.001, start + 0.075);
      osc.connect(g).connect(master);
      osc.start(start);
      osc.stop(start + 0.08);
    });
    return;
  }

  if (type === 'damaged') {
    // Bunyi peringatan saat diri sendiri tertembak
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(240, t0);
    osc.frequency.exponentialRampToValueAtTime(95, t0 + 0.24);
    const g = ctx.createGain();
    g.gain.setValueAtTime(1, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.26);
    osc.connect(g).connect(master);
    osc.start(t0);
    osc.stop(t0 + 0.27);
  }
}

function flashDamageScreen() {
  const stage = document.querySelector('#gameplayPanel .camera-stage') || $('gameplayPanel');
  if (!stage) return;
  let flash = $('playerDamageFlash');
  if (!flash) {
    flash = document.createElement('div');
    flash.id = 'playerDamageFlash';
    Object.assign(flash.style, {
      position: 'absolute',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '28',
      boxShadow: 'inset 0 0 70px rgba(255, 42, 62, 0.85)',
      background: 'rgba(255, 30, 50, 0.14)',
      opacity: '0',
      transition: 'opacity 0.35s ease-out'
    });
    stage.appendChild(flash);
  }
  flash.style.transition = 'none';
  flash.style.opacity = '1';
  void flash.offsetWidth;
  flash.style.transition = 'opacity 0.35s ease-out';
  flash.style.opacity = '0';
}

function showCombatHudBanner({ kind = 'hit', title = '', detail = '' } = {}) {
  const stage = document.querySelector('#gameplayPanel .camera-stage') || $('gameplayPanel');
  if (!stage) return;
  let el = $('combatHudBanner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'combatHudBanner';
    Object.assign(el.style, {
      position: 'absolute',
      left: '50%',
      bottom: '56px',
      transform: 'translateX(-50%)',
      zIndex: '29',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '7px 14px',
      borderRadius: '8px',
      backdropFilter: 'blur(6px)',
      fontFamily: '"DM Mono", monospace',
      fontSize: '12px',
      letterSpacing: '0.06em',
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
      boxShadow: '0 6px 20px rgba(0, 0, 0, 0.45)',
      transition: 'opacity 0.2s ease'
    });
    el.innerHTML = '<strong class="combat-hud-title"></strong><span class="combat-hud-detail"></span>';
    stage.appendChild(el);
  }

  const isHit = kind === 'hit';
  el.style.background = isHit ? 'rgba(7, 26, 36, 0.88)' : 'rgba(46, 10, 16, 0.9)';
  el.style.border = isHit ? '1px solid rgba(0, 255, 136, 0.7)' : '1px solid rgba(255, 77, 90, 0.85)';
  el.style.color = isHit ? '#d1fae5' : '#ffe4e6';

  const titleEl = el.querySelector('.combat-hud-title');
  const detailEl = el.querySelector('.combat-hud-detail');
  if (titleEl) {
    titleEl.textContent = title;
    titleEl.style.color = isHit ? '#00ff88' : '#ff6b78';
  }
  if (detailEl) detailEl.textContent = detail;

  el.classList.remove('hidden');
  el.style.opacity = '1';
  if (combatHudTimer) clearTimeout(combatHudTimer);
  combatHudTimer = setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.classList.add('hidden'), 200);
  }, 2000);
}

async function sendShootEvent() {
  const button = $('shootBtn');
  const targetPlayerId = $('targetSelect')?.value || '';
  const detectedPlate = latestGunDetection.plat?.target_plate || null;
  const detectedTarget = detectedPlate ? (latestMatchPlayers || []).find((p) => String(p.team_code || '').toUpperCase() === String(detectedPlate.team_code || '').toUpperCase() && Number(p.player_number) === Number(detectedPlate.nomor) && !p.is_eliminated && Number(p.current_health ?? 100) > 0) : null;
  if (!player || !match || playerEliminated || shootCooldown || !button || button.disabled) return;
  if (!targetPlayerId || !detectedPlate || !detectedTarget || String(detectedTarget.player_id) !== String(targetPlayerId)) {
    if ($('gunStatus')) { $('gunStatus').textContent = 'PLAT TARGET BELUM TERDETEKSI'; $('gunStatus').style.color = '#ff858a'; }
    return;
  }
  if (latestGunDetection.relation === 'teammate') {
    if ($('gunStatus')) { $('gunStatus').textContent = 'DILARANG MENEMBAK REKAN SATU TIM'; $('gunStatus').style.color = '#ff858a'; }
    return;
  }
  if (ghostRemainingSeconds(detectedTarget) > 0) {
    renderGhostTargetBanner(detectedTarget, { pulse: true });
    navigator.vibrate?.([40, 40, 40]);
    if ($('gunStatus')) { $('gunStatus').textContent = 'PLAYER INI SEDANG GHOST MODE · TIDAK BISA DITEMBAK'; $('gunStatus').style.color = '#55cdff'; }
    return;
  }
  shootCooldown = true;
  button.disabled = true;
  playCombatSfx('shoot');
  const shootLabel = button.querySelector('.shoot-label');
  if (shootLabel) shootLabel.textContent = 'FIRING...';
  try {
    const requireGun = latestGunDetection.require_gun !== false;
    const shotImage = requireGun ? captureGameplayFrameBase64(0.72, 640) : null;
    const result = await api(`/api/matches/${match.id}/shoot`, {
      method: 'POST',
      body: JSON.stringify({
        player_id: player.id,
        target_player_id: targetPlayerId,
        ...(shotImage ? { image: shotImage } : {})
      })
    });
    const dmg = result.damage_applied ?? result.weapon_damage ?? 10;
    if (shootLabel) shootLabel.textContent = result.blocked_by_ghost_mode ? 'GHOST BLOCKED' : `SHOT · -${dmg} HP`;
    if (result.blocked_by_ghost_mode) {
      const row = latestMatchPlayers.find((p) => String(p.player_id) === String(result.target_player_id)) || detectedTarget;
      if (row && result.ghost_mode_remaining_seconds) {
        const sinceFetch = latestHealthFetchedAt ? (Date.now() - latestHealthFetchedAt) / 1000 : 0;
        row.ghost_mode_remaining_seconds = Number(result.ghost_mode_remaining_seconds) + sinceFetch;
      }
      renderGhostTargetBanner(row, { pulse: true, message: result.message });
   } else {
      const isKill = Boolean(result.target_eliminated || (result.target_health !== undefined && Number(result.target_health) <= 0));
      playCombatSfx('hit');
      showCombatHudBanner({
        kind: 'hit',
        title: isKill ? 'ELIMINATED!' : 'HIT!',
        detail: `${detectedTarget.team_code} #${detectedTarget.player_number} (-${dmg} HP)`
      });
    }
    await refreshGameplayHealth();
  } catch (error) {
    console.error('Shoot gagal:', error);
    if (shootLabel) shootLabel.textContent = 'MISSED';
    if ($('gunStatus')) { $('gunStatus').textContent = error.message || 'TEMBAKAN GAGAL'; $('gunStatus').style.color = '#ff858a'; }
  } finally {
    setTimeout(() => {
      shootCooldown = false;
      if (!playerEliminated && button) { if (shootLabel) shootLabel.textContent = 'FIRE'; updateShootButtonReadiness(); }
    }, 1000);
  }
}

function showGameplayToast(title, message, type = 'info') {
  let toast = $('gameplayToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'gameplayToast';
    toast.className = 'gameplay-toast hidden';
    toast.setAttribute('role', 'status');
    toast.innerHTML = '<strong class="gameplay-toast-title"></strong><span class="gameplay-toast-message"></span>';
    const panel = $('gameplayPanel') || document.body;
    panel.prepend(toast);
  }
  toast.className = `gameplay-toast toast-${type}`;
  toast.querySelector('.gameplay-toast-title').textContent = title;
  toast.querySelector('.gameplay-toast-message').textContent = message;
  if (toast._hideTimer) clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => toast.classList.add('hidden'), 6500);
}

function appendGameplayEvent(message, type = 'info', timeValue = null) {
  const feed = $('gameplayEventLog');
  if (!feed) return;
  const empty = feed.querySelector('.gameplay-event-empty');
  if (empty) empty.remove();
  const item = document.createElement('div');
  item.className = `gameplay-event-item event-${type}`;
  const time = timeValue ? new Date(timeValue) : new Date();
  const stamp = Number.isNaN(time.getTime()) ? '--:--:--' : time.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const stampEl = document.createElement('time');
  stampEl.textContent = stamp;
  const messageEl = document.createElement('span');
  messageEl.textContent = message;
  item.append(stampEl, messageEl);
  feed.prepend(item);
  while (feed.children.length > 40) feed.lastElementChild.remove();
}

// ==========================================
// BASE SHUTDOWN QR & NOTIFICATIONS
// ==========================================

let baseShutdownScanner = null;
let baseShutdownBusy = false;
let baseShutdownTimer = null;
let baseShutdownRestartGameplayCamera = false;
let baseShutdownInProgress = false;
let baseShutdownEventPollHandle = null;
let seenBaseShutdownEventIds = new Set();
let baseShutdownEventsInitialized = false;
let baseShutdownLastEventTs = null;
let baseDefenseNotificationTimer = null;

function showBaseDefenseNotification(attackerTeam, custom = null) {
  const panel = $('baseDefenseNotification');
  if (!panel) return;
  $('baseDefenseNotificationTitle').textContent = custom?.title || 'BASE UNDER ATTACK!';
  $('baseDefenseNotificationMessage').textContent = custom?.message || `Tim ${attackerTeam} sedang mencoba menonaktifkan base ${window.currentPlayerTeam}. Segera pertahankan base kalian!`;
  panel.classList.remove('hidden');
  panel.classList.add('visible');
  if (baseDefenseNotificationTimer) clearTimeout(baseDefenseNotificationTimer);
  baseDefenseNotificationTimer = setTimeout(() => panel.classList.remove('visible'), 10000);
}

async function pollBaseShutdownNotifications() {
  if (!player || !match || !gameplayOpened) return;
  try {
    const qs = baseShutdownLastEventTs
      ? `limit=50&since=${encodeURIComponent(baseShutdownLastEventTs)}`
      : 'limit=50';
    const result = await api(`/api/matches/${match.id}/events?${qs}`);
    const events = result.events || [];
    const latestNonGps = events.find(ev => ev?.event_type !== 'player_movement' && ev?.created_at);
    if (latestNonGps && (!baseShutdownLastEventTs || latestNonGps.created_at > baseShutdownLastEventTs)) {
      baseShutdownLastEventTs = latestNonGps.created_at;
    }
    if (!baseShutdownEventsInitialized) {
      events.forEach(event => { if (event.id) seenBaseShutdownEventIds.add(event.id); });
      baseShutdownEventsInitialized = true;
      return;
    }
    const ownTeam = String(window.currentPlayerTeam || '').toUpperCase();
    events.slice().reverse().forEach(event => {
      if (!event.id || seenBaseShutdownEventIds.has(event.id)) return;
      seenBaseShutdownEventIds.add(event.id);
      const eventData = event.event_data || {};
      if (event.event_type === 'base_damage' || event.event_type === 'base_destroyed') {
        appendGameplayEvent(event.event_type === 'base_destroyed' ? `BASE ${eventData.defender_team_code || ''} HANCUR` : `BASE ${eventData.defender_team_code || ''} DISERANG oleh ${eventData.attacker_team_code || 'LAWAN'} (-${eventData.damage || 0} HP)`, event.event_type === 'base_destroyed' ? 'danger' : 'warning', event.created_at);
      } else if (event.event_type === 'ghost_mode_activated' || event.event_type === 'rover_activated') {
        appendGameplayEvent(`${event.event_type === 'rover_activated' ? 'ROVER' : 'GHOST MODE'} diaktifkan · ${event.description || 'Pemain memperoleh perlindungan sementara'}`, 'special', event.created_at);
        showGameplayToast(event.event_type === 'rover_activated' ? 'ROVER AKTIF' : 'GHOST MODE AKTIF', event.description || 'Pemain memperoleh perlindungan sementara.', 'special');
      } else if (event.event_type === 'player_damage') {
        if (isOwnHitEvent(eventData) && (Number(eventData.damage_applied) > 0 || eventData.target_eliminated)) onOwnPlayerHitEvent(eventData);
        if (eventData.target_eliminated) appendGameplayEvent(`KILL · ${event.description || 'Pemain tereliminasi'}`, 'danger', event.created_at);
        else if (eventData.damage_applied > 0) appendGameplayEvent(`HIT · ${event.description || 'Target terkena tembakan'}`, 'combat', event.created_at);
        else if (eventData.damage_applied === 0) appendGameplayEvent(`BLOCKED · ${event.description || 'Serangan diblokir'}`, 'special', event.created_at);
      }
      if (event.event_type === 'base_damage' || event.event_type === 'base_destroyed') {
        const data = event.event_data || {};
        const defender = String(data.defender_team_code || '').toUpperCase();
        const attacker = String(data.attacker_team_code || 'LAWAN').toUpperCase();
        if (defender === ownTeam) {
          const isDestroyed = event.event_type === 'base_destroyed';
          triggerBaseAlarm({
            attacker,
            damage: data.damage || null,
            hp: isDestroyed ? 0 : data.base_health,
            max: data.base_max_health || 300,
            destroyed: isDestroyed
          });
          // perbarui bar Base HP langsung dari event (tanpa menunggu polling /health berikutnya)
          const newHp = event.event_type === 'base_destroyed' ? 0 : data.base_health;
          if (newHp !== undefined && newHp !== null) {
            const row = latestMatchBases.find((item) => String(item.team_code || '').toUpperCase() === ownTeam);
            if (row) {
              row.base_health = newHp;
              row.destroyed = newHp <= 0;
            } else {
              latestMatchBases.push({ team_code: ownTeam, base_health: newHp, base_max_health: data.base_max_health || 300, destroyed: newHp <= 0 });
            }
            renderBaseHud();
          }
        }
        if (event.event_type === 'base_destroyed' && data.winner_team_code) {
          if ($('gameplayStatus')) $('gameplayStatus').textContent = `${data.winner_team_code} WIN`;
          if (match) match.status = 'completed';
          stopGunDetectionLoop();
          persistPortalContext('gameplay');
        }
        return;
      }
      if (event.event_type === 'base_shutdown_success') {
        const winTeam = event.event_data?.attacker_team_code || '';
        if ($('gameplayStatus')) $('gameplayStatus').textContent = `${winTeam} WIN`;
        if (match) match.status = 'completed';
        stopGunDetectionLoop();
        stopGameplayGpsTracking(); // <-- TAMBAHAN
        persistPortalContext('gameplay');
        return;
      }
      if (event.event_type !== 'base_shutdown_started') return;
      const data = event.event_data || {};
      if (String(data.defender_team_code || '').toUpperCase() === ownTeam) {
        showBaseDefenseNotification(String(data.attacker_team_code || 'LAWAN').toUpperCase());
      }
    });
    if (seenBaseShutdownEventIds.size > 300) seenBaseShutdownEventIds = new Set([...seenBaseShutdownEventIds].slice(-150));
  } catch (error) {
    console.warn('Gagal memeriksa notifikasi Base Shutdown:', error);
  }
}

function startBaseShutdownNotificationPolling() {
  stopBaseShutdownNotificationPolling();
  seenBaseShutdownEventIds = new Set();
  baseShutdownEventsInitialized = false;
  baseShutdownLastEventTs = null;
  pollBaseShutdownNotifications();
  baseShutdownEventPollHandle = setInterval(pollBaseShutdownNotifications, 3000);
}

function stopBaseShutdownNotificationPolling() {
  if (baseShutdownEventPollHandle) clearInterval(baseShutdownEventPollHandle);
  baseShutdownEventPollHandle = null;
  if (baseDefenseNotificationTimer) clearTimeout(baseDefenseNotificationTimer);
  baseDefenseNotificationTimer = null;
  hideBaseAlarm();
}

function setBaseShutdownStatus(message, isError = false) {
  const el = $('baseShutdownStatus');
  if (el) { el.textContent = message; el.style.color = isError ? '#ff858a' : ''; }
}
async function stopBaseShutdownScanner(restartGameplay = true) {
  if (baseShutdownTimer) { clearInterval(baseShutdownTimer); baseShutdownTimer = null; }
  const scanner = baseShutdownScanner; baseShutdownScanner = null;
  if (scanner) { try { const state = scanner.getState?.(); if (state === 2 || state === 1) await scanner.stop(); } catch (e) { console.warn(e); } try { scanner.clear(); } catch (_) {} }
  $('baseShutdownModal')?.classList.add('hidden');
  $('baseShutdownCountdown')?.classList.add('hidden');
  const button = $('scanBaseShutdownBtn');
  if (button) { button.disabled = false; button.innerHTML = '<span>04</span> SHUTDOWN BASE'; }
  if (restartGameplay && baseShutdownRestartGameplayCamera && gameplayOpened && !playerEliminated) {
    baseShutdownRestartGameplayCamera = false;
    try { await startGameplayCamera(); } catch (e) { console.warn(e); }
  } else baseShutdownRestartGameplayCamera = false;
}
async function finishBaseShutdown(payload) {
  if (!player || !match || baseShutdownBusy) return;
  baseShutdownBusy = true;
  try {
    await api(`/api/matches/${match.id}/base-shutdown/start`, {
      method: 'POST',
      body: JSON.stringify({ player_id: player.id, qr_payload: payload })
    });
  } catch (error) {
    baseShutdownBusy = false;
    setBaseShutdownStatus(error.message || 'Tidak dapat memulai Base Shutdown.', true);
    return;
  }
  baseShutdownInProgress = true;
  const countdown = $('baseShutdownCountdown');
  let remaining = 10;
  countdown?.classList.remove('hidden');
  if (countdown) countdown.textContent = String(remaining);
  setBaseShutdownStatus('QR valid. Pertahankan posisi sampai proses shutdown selesai.');
  const button = $('cancelBaseShutdownBtn');
  if (button) button.textContent = 'BATALKAN PROSES';
  baseShutdownTimer = setInterval(async () => {
    remaining--;
    if (countdown) countdown.textContent = String(remaining);
    if (remaining <= 0) {
      clearInterval(baseShutdownTimer);
      baseShutdownTimer = null;
      try {
        const result = await api(`/api/matches/${match.id}/base-shutdown/complete`, {
          method: 'POST',
          body: JSON.stringify({ player_id: player.id, qr_payload: payload })
        });
        setBaseShutdownStatus(result.message || 'Base lawan berhasil dinonaktifkan.');
        if (countdown) countdown.textContent = 'SUCCESS';
        const status = $('gameplayStatus');
        if (status) status.textContent = `${result.winner_team_code} WIN`;
        if (match) match.status = 'completed';
        stopGunDetectionLoop();
        stopGameplayGpsTracking(); // <-- TAMBAHAN
        persistPortalContext('gameplay');
        setTimeout(() => stopBaseShutdownScanner(false), 2500);
        showMatchResult();
      } catch (error) {
        setBaseShutdownStatus(error.message || 'Shutdown gagal.', true);
        baseShutdownInProgress = false;
        setTimeout(() => stopBaseShutdownScanner(true), 1800);
      } finally {
        baseShutdownBusy = false;
      }
    }
  }, 1000);
}
async function processBaseShutdownPayload(payload) {
  if (!player || !match || baseShutdownBusy) return;
  const clean = String(payload || '').trim();
  if (!clean.startsWith('OPS-BASE-SHUTDOWN:')) { setBaseShutdownStatus('QR bukan QR Base Shutdown.', true); return; }
  const code = clean.slice('OPS-BASE-SHUTDOWN:'.length).trim();
  if (!/^BASE-(RED|BLUE|GREEN|BLACK)$/.test(code)) { setBaseShutdownStatus('Kode base tidak valid.', true); return; }
  if (baseShutdownScanner) { const sc = baseShutdownScanner; baseShutdownScanner = null; try { await sc.stop(); } catch (_) {} try { sc.clear(); } catch (_) {} }
  await finishBaseShutdown(clean);
}
async function startBaseShutdownScanner() {
  if (!gameplayOpened || !player || !match || playerEliminated || baseShutdownBusy) return;
  if (typeof Html5Qrcode === 'undefined') { setBaseShutdownStatus('Library QR scanner gagal dimuat.', true); return; }
  $('baseShutdownModal')?.classList.remove('hidden');
  setBaseShutdownStatus('Meminta izin kamera...');
  baseShutdownRestartGameplayCamera = !!cameraStream;
  if (cameraStream) stopGameplayCamera();
  try {
    baseShutdownScanner = new Html5Qrcode('baseShutdownReader', qrScannerOptions());
    await baseShutdownScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: (w, h) => { const n = Math.max(160, Math.min(260, Math.floor(Math.min(w, h) * 0.72))); return { width: n, height: n }; }, aspectRatio: 1 },
      async text => { if (!baseShutdownBusy) await processBaseShutdownPayload(text); },
      () => {}
    );
    setBaseShutdownStatus('Kamera aktif. Scan QR Base milik tim lawan.');
  } catch (e) {
    setBaseShutdownStatus('Kamera tidak dapat dibuka. Gunakan gambar QR dari galeri.', true);
  }
}
async function scanBaseShutdownImage(file) {
  if (!file || typeof Html5Qrcode === 'undefined') return;
  const scanner = new Html5Qrcode('baseShutdownReader', { verbose: false });
  try { const decoded = await scanner.scanFile(file, true); await processBaseShutdownPayload(decoded); }
  catch (e) { setBaseShutdownStatus('QR tidak terbaca. Coba gambar yang lebih jelas.', true); }
  finally { try { scanner.clear(); } catch (_) {} $('baseShutdownFile').value = ''; }
}

// ==========================================
// GAMEPLAY CONTROLS & EVENT LISTENERS
// ==========================================

$('enableCameraBtn').addEventListener('click', startGameplayCamera);
$('shootBtn').addEventListener('click', sendShootEvent);
$('targetSelect')?.addEventListener('change', updateShootButtonReadiness);

$('fullscreenBtn')?.addEventListener('click', () => {
  // Fullscreen harus di seluruh halaman (bukan hanya gameplayPanel), kalau tidak
  // jendela scan QR (upgrade, ghost/rover, base) yang ada di luar panel tidak akan tampil.
  const target = document.documentElement;
  if (!document.fullscreenElement) {
    target.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

const gameActionsDropdown = $('gameplayActionDropdown');
const gameActionsToggle = $('gameActionsToggle');
const gameActionsMenu = $('gameplayActionMenu');
function setGameActionsDropdown(open) {
  if (!gameActionsDropdown || !gameActionsToggle || !gameActionsMenu) return;
  gameActionsDropdown.classList.toggle('is-open', open);
  $('gameplayPanel')?.classList.toggle('menu-open', open);
  gameActionsMenu.classList.toggle('hidden', !open);
  gameActionsToggle.setAttribute('aria-expanded', String(open));
}
gameActionsToggle?.addEventListener('click', (event) => {
  event.stopPropagation();
  setGameActionsDropdown(gameActionsMenu?.classList.contains('hidden'));
});
gameActionsMenu?.addEventListener('click', (event) => {
  if (event.target.closest('button')) setGameActionsDropdown(false);
});
document.addEventListener('click', (event) => {
  if (gameActionsDropdown && !gameActionsDropdown.contains(event.target)) setGameActionsDropdown(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setGameActionsDropdown(false);
});

// Indikator status GPS / kamera berupa titik berwarna (teks lengkap tersimpan di atribut title)
function classifyHudStatus(text) {
  const value = String(text || '').toUpperCase();
  if (/ERROR|BLOCKED|DENIED|UNSUPPORTED|UNAVAILABLE|FAILED|OFF/.test(value)) return 'err';
  if (/CONFIRMED|CONNECTED|ACTIVE/.test(value)) return 'ok';
  return 'warn';
}
['gpsStatus', 'cameraStatus'].forEach((id) => {
  const el = $(id);
  if (!el) return;
  const sync = () => {
    el.dataset.state = classifyHudStatus(el.textContent);
    el.title = el.textContent;
  };
  new MutationObserver(sync).observe(el, { childList: true, characterData: true, subtree: true });
  sync();
});


$('scanWeaponQrBtn').addEventListener('click', startWeaponQrScanner);
$('scanBaseShutdownBtn')?.addEventListener('click', startBaseShutdownScanner);   // tombol sudah dihapus (Base HP)
$('closeBaseDefenseNotification').addEventListener('click', () => $('baseDefenseNotification')?.classList.remove('visible'));
$('closeBaseShutdownBtn').addEventListener('click', () => stopBaseShutdownScanner(true));
$('cancelBaseShutdownBtn').addEventListener('click', () => {
  if (baseShutdownTimer) { clearInterval(baseShutdownTimer); baseShutdownTimer = null; }
  baseShutdownBusy = false;
  baseShutdownInProgress = false;
  setBaseShutdownStatus('Proses shutdown dibatalkan.', true);
  stopBaseShutdownScanner(true);
});
$('baseShutdownFile').addEventListener('change', event => scanBaseShutdownImage(event.target.files?.[0]));
$('closeWeaponQrBtn').addEventListener('click', () => stopWeaponQrScanner(true));
$('cancelWeaponQrBtn').addEventListener('click', () => stopWeaponQrScanner(true));
$('weaponQrFile').addEventListener('change', (event) => scanWeaponQrImage(event.target.files?.[0]));
$('scanGhostQrBtn').addEventListener('click', startGhostQrScanner);
$('openHealingBtn').addEventListener('click', startHealingQrScanner);
$('closeHealingQrBtn').addEventListener('click', () => stopHealingQrScanner(true));
$('cancelHealingQrBtn').addEventListener('click', () => stopHealingQrScanner(true));
$('healingQrFile').addEventListener('change', event => scanHealingQrImage(event.target.files?.[0]));
$('closeGhostQrBtn').addEventListener('click', () => stopGhostQrScanner(true));
$('cancelGhostQrBtn').addEventListener('click', () => stopGhostQrScanner(true));
$('ghostQrFile').addEventListener('change', (event) => scanGhostQrImage(event.target.files?.[0]));

$('gameplayLogoutBtn').addEventListener('click', async () => {
  if (!window.confirm('Keluar dari permainan?')) return;
  await stopGhostQrScanner(false);
  if (ghostModeTickHandle) clearInterval(ghostModeTickHandle);
  ghostModeTickHandle = null;
  try {
    if (accessToken) {
      await api('/api/players/logout', { method: 'POST', body: JSON.stringify({ access_token: accessToken }) });
    }
    stopGameplayCamera();
    stopGameplayGpsTracking();
    gameplayOpened = false;
    stopBaseShutdownNotificationPolling();
    resetPortal('Logout berhasil. Silakan login kembali.');
  } catch (error) {
    $('cameraMessage').textContent = error.message;
  }
});

$('leaveBtn').addEventListener('click', async () => {
  const button = $('leaveBtn');
  button.disabled = true;
  button.textContent = 'LOGGING OUT...';
  try {
    if (accessToken) {
      await api('/api/players/logout', { method: 'POST', body: JSON.stringify({ access_token: accessToken }) });
    }
    resetPortal('Logout berhasil. Silakan login kembali.');
  } catch (error) {
    setHint('lobbyHint', error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'LOG OUT';
  }
});

$('leaveTeamBtn').addEventListener('click', async () => {
  if (!player || !match) return;
  const button = $('leaveTeamBtn');
  button.disabled = true;
  button.textContent = 'LEAVING TEAM...';
  try {
    if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
    await api(`/api/matches/${match.id}/leave`, {
      method: 'POST',
      body: JSON.stringify({ player_id: player.id })
    });

    $('lobbyPanel').classList.add('hidden');
    $('teamPanel').classList.add('hidden');
    $('roomPanel').classList.remove('hidden');
    document.body.classList.remove('in-gameplay');

    match = null;
    if (player) player.player_number = null;
    window.currentPlayerTeam = null;
    latestMatchPlayers = [];
    persistPortalContext('rooms');

    $('operationStatus').textContent = 'ROOM BROWSER';
    $('roomWelcome').textContent = `Logged in as ${player.full_name} (@${player.username})`;
    $('roomPlayerName').textContent = `${player.player_number ? `#${player.player_number} · ` : ''}${player.username || player.full_name}`;
    showRoomHint('roomListHint', 'Berhasil keluar dari tim. Pilih room lain atau buat room baru.');
    await loadRooms();
  } catch (error) {
    setHint('lobbyHint', error.message, true);
    pollHandle = setInterval(refreshLobby, 3000);
  } finally {
    button.disabled = false;
    button.textContent = 'LEAVE TEAM';
  }
});

function resetPortal(message) {
  if (pollHandle) clearInterval(pollHandle);
  stopGameplayCamera();
  stopGameplayGpsTracking();
  stopGameplayHealthPolling();
  stopWeaponQrScanner();
  stopBaseShutdownNotificationPolling();

  gameplayOpened = false;
  shootCooldown = false;
  playerEliminated = false;
  document.body.classList.remove('player-down', 'low-hp');
  document.body.classList.remove('in-gameplay');

  // Layar penuh + landscape sengaja dipertahankan sampai pemain keluar sendiri.

  const overlay = $('eliminatedOverlay');
  if (overlay) overlay.classList.add('hidden');

  const shootButton = $('shootBtn');
  if (shootButton) {
    shootButton.disabled = false;
    shootButton.classList.remove('ready-to-fire', 'no-target');
    const shootLabel = shootButton.querySelector('.shoot-label');
    if (shootLabel) shootLabel.textContent = 'FIRE';
  }

  $('gameplayPanel').classList.add('hidden');
  pollHandle = null;
  player = null;
  match = null;
  window.currentPlayerTeam = null;
  latestMatchPlayers = [];

  saveToken(null);

  $('lobbyPanel').classList.add('hidden');
  $('roomPanel').classList.add('hidden');
  $('teamPanel').classList.add('hidden');
  $('loginPanel').classList.remove('hidden');

  if ($('loginEmail')) $('loginEmail').value = '';
  if ($('loginPassword')) $('loginPassword').value = '';
  if ($('playerName')) $('playerName').value = '';
  if ($('fullName')) $('fullName').value = '';
  if ($('playerNumber')) $('playerNumber').value = '';
  if ($('playerEmail')) $('playerEmail').value = '';
  if ($('registerPassword')) $('registerPassword').value = '';

  $('operationStatus').textContent = 'STANDBY';
  showAuth('login');
  setHint('loginHint', message);
}

// ==========================================
// FACE RECOGNITION BIOMETRIC SYSTEM
// ==========================================

let authStream = null;
let isWebcamReady = false;
let faceTrackerHandle = null;
let faceDetectionInFlight = false;
let isFaceApiLoaded = false;

// Lepaskan kamera yang dipakai face login supaya kamera gameplay bisa dibuka.
// Di Android, getUserMedia kedua akan gagal (NotReadableError) bila stream pertama masih aktif.
function stopAuthCamera() {
  if (faceTrackerHandle) { clearInterval(faceTrackerHandle); faceTrackerHandle = null; }
  faceDetectionInFlight = false;
  if (authStream) {
    authStream.getTracks().forEach(track => track.stop());
    authStream = null;
  }
  isWebcamReady = false;
  const webcam = document.getElementById('authWebcam');
  if (webcam) webcam.srcObject = null;
}

async function loadFaceTrackerModels() {
  if (typeof faceapi === 'undefined' || isFaceApiLoaded) return;
  try {
    await faceapi.nets.ssdMobilenetv1.loadFromUri('models');
    isFaceApiLoaded = true;
  } catch (e) {
    console.warn('[FACE-API] Tidak dapat memuat model lokal:', e);
  }
}

function startFaceTracking() {
  const video = $('authWebcam');
  const overlay = $('authOverlay');
  const badge = $('faceBadge');
  if (!video || !overlay) return;
  if (faceTrackerHandle) { clearInterval(faceTrackerHandle); faceTrackerHandle = null; }
  faceDetectionInFlight = false;
  const ctx = overlay.getContext('2d');

  faceTrackerHandle = setInterval(async () => {
    if (!authStream || video.paused || video.ended || video.videoWidth === 0 || faceDetectionInFlight) return;
    if (overlay.width !== video.videoWidth || overlay.height !== video.videoHeight) {
      overlay.width = video.videoWidth;
      overlay.height = video.videoHeight;
    }
    ctx.clearRect(0, 0, overlay.width, overlay.height);

    if (typeof faceapi !== 'undefined' && isFaceApiLoaded) {
      faceDetectionInFlight = true;
      try {
        const detection = await faceapi.detectSingleFace(video);
        if (detection && detection.box) {
          const { x, y, width, height } = detection.box;
          const mirX = overlay.width - x - width;
          ctx.save();
          ctx.strokeStyle = '#00ff88';
          ctx.lineWidth = 3;
          ctx.shadowColor = '#00ff88';
          ctx.shadowBlur = 10;
          const len = Math.min(width, height) * 0.25;
          ctx.beginPath(); ctx.moveTo(mirX, y + len); ctx.lineTo(mirX, y); ctx.lineTo(mirX + len, y); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(mirX + width - len, y); ctx.lineTo(mirX + width, y); ctx.lineTo(mirX + width, y + len); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(mirX + width, y + height - len); ctx.lineTo(mirX + width, y + height); ctx.lineTo(mirX + width - len, y + height); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(mirX + len, y + height); ctx.lineTo(mirX, y + height); ctx.lineTo(mirX, y + height - len); ctx.stroke();
          ctx.fillStyle = '#00ff88';
          ctx.font = 'bold 14px "DM Mono", monospace';
          ctx.textAlign = 'left';
          ctx.fillText('WAJAH TERDETEKSI', mirX, y > 25 ? y - 8 : y + 20);
          ctx.restore();

          if (badge) {
            badge.textContent = 'WAJAH TERDETEKSI · SIAP PINDAI';
            badge.className = 'face-status-badge success';
          }
          const bioStatus = $('faceSampleStatus');
          if (bioStatus) bioStatus.textContent = '✓ Wajah terdeteksi dan berada dalam fokus';
        } else if (badge) {
          badge.textContent = 'MENCARI WAJAH...';
          badge.className = 'face-status-badge scanning';
        }
      } catch (_) {
        // Kegagalan satu frame tidak menghentikan pelacakan berikutnya.
      } finally {
        faceDetectionInFlight = false;
      }
    }
  }, 300);
}

function captureWebcamFrameBase64() {
  const video = $('authWebcam');
  const canvas = $('snapshotCanvas') || document.createElement('canvas');
  if (!video || !authStream || video.videoWidth === 0) return null;
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

async function requestCameraAccess() {
  const webcam = $('authWebcam');
  const badge = $('faceBadge');
  const instruction = $('faceInstruction');
  const promptBox = $('cameraPermPrompt');
  if (!webcam) return;

  if (badge) badge.textContent = 'MEMINTA IZIN KAMERA...';
  if (instruction) instruction.textContent = 'Izinkan akses kamera pada pop-up browser (Allow).';

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (badge) { badge.textContent = 'KAMERA TIDAK DIDUKUNG'; badge.className = 'face-status-badge scanning'; }
    if (instruction) instruction.textContent = 'Browser tidak mendukung getUserMedia atau halaman dibuka tanpa localhost/HTTPS.';
    return;
  }

  try {
    authStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    webcam.srcObject = authStream;
    isWebcamReady = true;
    if (promptBox) promptBox.classList.add('hidden');
    try { await webcam.play(); } catch (_) {}
    if (badge) { badge.textContent = 'KAMERA AKTIF · SIAP PINDAI'; badge.className = 'face-status-badge success'; }
    if (instruction) instruction.textContent = 'Arahkan wajah Anda ke kamera lalu tekan tombol Scan Wajah / Daftar.';
    const bioStatus = $('faceSampleStatus');
    if (bioStatus) bioStatus.textContent = '✓ Sensor kamera siap menangkap wajah';
    const bioInd = $('bioIndicator');
    if (bioInd) bioInd.classList.add('ready');
    loadFaceTrackerModels().then(() => startFaceTracking());
  } catch (err) {
    isWebcamReady = false;
    if (promptBox) promptBox.classList.remove('hidden');
    if (badge) { badge.textContent = 'IZIN KAMERA DITOLAK / GAGAL'; badge.className = 'face-status-badge scanning'; }
    if (instruction) instruction.textContent = err.name + ': ' + err.message;
  }
}

function setupFaceAuthEvents() {
  requestCameraAccess();
  $('requestCameraBtn')?.addEventListener('click', (e) => { e.preventDefault(); requestCameraAccess(); });

  const faceLoginBtn = $('faceLoginBtn');
  if (faceLoginBtn) {
    faceLoginBtn.addEventListener('click', async () => {
      if (!authStream) await requestCameraAccess();
      const snapshot = captureWebcamFrameBase64();
      if (!snapshot) {
        setHint('loginHint', 'Kamera belum siap atau belum aktif.', true);
        return;
      }
      faceLoginBtn.disabled = true;
      setHint('loginHint', 'Memindai & mencocokkan wajah dengan model OpenCV backend...');
      try {
        const result = await api('/api/players/face-login', {
          method: 'POST',
          body: JSON.stringify({ image_base64: snapshot })
        });
        if (result.session && result.session.access_token) {
          saveToken(result.session.access_token);
        }
        setHint('loginHint', result.message || 'Login wajah berhasil!');
        await continueToTeam(getPlayer(result));
      } catch (error) {
        setHint('loginHint', error.message, true);
      } finally {
        faceLoginBtn.disabled = false;
      }
    });
  }

  const regBtn = $('registerBtn');
  if (regBtn) {
    regBtn.onclick = async () => {
      if (!authStream) await requestCameraAccess();
      const username = $('playerName') ? $('playerName').value.trim() : '';
      const full_name = $('fullName') ? $('fullName').value.trim() : '';
      const email = $('playerEmail') ? $('playerEmail').value.trim() : '';

      if (!username || !full_name) {
        setHint('registerHint', 'Username dan Nama Lengkap wajib diisi.', true);
        return;
      }

      regBtn.disabled = true;
      setHint('registerHint', 'Memindai 3 frame wajah untuk akurasi biometrik...');
      try {
        const frames = [];
        for (let i = 0; i < 3; i += 1) {
          const frame = captureWebcamFrameBase64();
          if (frame) frames.push(frame);
          if (i < 2) await new Promise(resolve => setTimeout(resolve, 120));
        }
        if (!frames.length) {
          setHint('registerHint', 'Kamera belum siap!', true);
          return;
        }

        setHint('registerHint', 'Mengekstrak biometrik wajah & mendaftarkan akun...');
        await api('/api/players/register', {
          method: 'POST',
          body: JSON.stringify({
            username,
            full_name,
            email: email || undefined,
            image_base64: frames[0],
            images_base64: frames
          })
        });
        setHint('loginHint', 'Registrasi wajah berhasil! Silakan langsung login dengan wajah.');
        showAuth('login');
      } catch (error) {
        setHint('registerHint', error.message, true);
      } finally {
        regBtn.disabled = false;
      }
    };
  }
}

// ==========================================
// INITIALIZATION
// ==========================================

showAuth('login');
(async () => {
  try {
    await restorePortalSession();
  } catch (error) {
    console.error('Gagal memulihkan sesi Player Portal:', error);
    if (player) {
      match = null;
      window.currentPlayerTeam = null;
      await continueToTeam(player);
      setHint('roomListHint', 'Sesi login dipulihkan, tetapi room sebelumnya tidak dapat dimuat.', true);
    }
  }
})();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', setupFaceAuthEvents);
} else {
  setupFaceAuthEvents();
}
