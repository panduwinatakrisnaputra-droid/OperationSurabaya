// ==========================================
// OPERATION: SURABAYA — PLAYER MAP (Leaflet)
// MINIMAP selalu tampil di HUD selama gameplay (ketuk untuk memperbesar jadi peta layar penuh).
// Menampilkan: posisi saya (GPS live), rekan satu tim, dan base tim sendiri.
// + stasiun QR upgrade senjata (GPS dari HP penjaga, halaman /gps-qrcode/) — terlihat oleh semua tim.
// Posisi & base MUSUH sengaja TIDAK ditampilkan agar permainan tetap adil.
// Lokasi base ditentukan SEKALI oleh pemain nomor 1 tiap tim (tombol SET BASE),
// disimpan di server (match_teams.base_latitude/longitude) dan dibaca dari /health.
// Bergantung pada global dari app.js: match, player, gameplayOpened,
// latestMatchPlayers, latestMatchBases, latestGpsCoords, api, teamColor.
// ==========================================
(function () {
  'use strict';

  const FALLBACK_CENTER = [-7.2758, 112.7949]; // Arena PENS Surabaya (sama dengan admin)
  const POLL_MS = 3000;
  const STALE_MS = 30000;   // > 30 dtk: marker rekan dipudarkan
  const LOST_MS = 120000;   // > 2 menit: marker rekan disembunyikan
  const STATION_COLOR = '#ffb020';
  const MINI_ZOOM = 18;     // zoom minimap (~80 m lebar pandang)

  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let map = null;
  let tileLayer = null;
  let pollTimer = null;
  let renderTimer = null;
  let open = false;        // true = peta diperbesar (layar penuh)
  let running = false;     // true = minimap aktif selama gameplay
  let mode = 'mini';       // 'mini' | 'full'
  let zoomCtl = null;
  let follow = true;
  let didInitialFit = false;
  let busy = false;
  const mateGps = new Map();      // player_id -> { lat, lng, at }
  const mateMarkers = new Map();  // player_id -> L.Marker
  const stationGps = new Map();      // station_id -> { lat, lng, at, name, active }
  const stationMarkers = new Map();  // station_id -> L.Marker
  let stationBusy = false;
  let baseMarker = null;          // marker base tim sendiri
  let selfMarker = null;
  let selfAccuracyCircle = null;

  const ownBase = () => {
    const list = (typeof latestMatchBases !== 'undefined' && latestMatchBases) || [];
    return list.find((b) => String(b.team_code || '').toUpperCase() === ownTeam()) || null;
  };
  const hasBasePos = (b) => b && b.base_latitude != null && b.base_longitude != null &&
    Number.isFinite(Number(b.base_latitude)) && Number.isFinite(Number(b.base_longitude));
  const gameplayOn = () => typeof gameplayOpened !== 'undefined' && !!gameplayOpened;
  const ownTeam = () => String(window.currentPlayerTeam || '').toUpperCase();
  const colorOf = (code) => (typeof teamColor === 'function' ? teamColor(code) : '#64748B');

  function haversine(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b[0] - a[0]) * rad, dLng = (b[1] - a[1]) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const fmtDist = (m) => (m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m');

  function selfLatLng() {
    if (typeof latestGpsCoords !== 'undefined' && latestGpsCoords) {
      return [latestGpsCoords.latitude, latestGpsCoords.longitude];
    }
    return null;
  }

  // ---------- INIT ----------
  function ensureMap() {
    if (map) return true;
    if (typeof L === 'undefined') {
      setStatus('Leaflet gagal dimuat. Periksa koneksi internet.', true);
      return false;
    }
    // Mulai dalam mode mini: semua interaksi dimatikan (ketukan membuka peta penuh)
    map = L.map('playerTacticalMap', {
      center: FALLBACK_CENTER, zoom: MINI_ZOOM, zoomControl: false, attributionControl: true,
      dragging: false, touchZoom: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false
    });
    map.attributionControl.setPrefix(false);
    tileLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 20, maxNativeZoom: 19, attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    // Jika pemain menggeser peta manual (mode penuh), hentikan mode ikuti
    map.on('dragstart', () => setFollow(false));
    return true;
  }

  function setInteractive(on) {
    if (!map) return;
    ['dragging', 'touchZoom', 'scrollWheelZoom', 'doubleClickZoom', 'boxZoom', 'keyboard'].forEach((k) => {
      if (map[k]) (on ? map[k].enable() : map[k].disable());
    });
    if (on && !zoomCtl) zoomCtl = L.control.zoom({ position: 'bottomright' }).addTo(map);
    if (!on && zoomCtl) { map.removeControl(zoomCtl); zoomCtl = null; }
  }

  function setStatus(text, isErr) {
    const s = el('mapStatus');
    if (s) { s.textContent = text; s.classList.toggle('err', !!isErr); }
    const t = el('miniMapTag');
    if (t) { t.textContent = isErr ? 'NO GPS' : 'MAP'; t.classList.toggle('err', !!isErr); }
  }

  function setFollow(on) {
    follow = on;
    el('mapFollowBtn')?.classList.toggle('active', on);
  }

  // ---------- ICONS ----------
  function selfIcon(color) {
    return L.divIcon({
      className: '',
      html: `<div class="pmap-self" style="--c:${color}"><i></i></div>`,
      iconSize: [26, 26], iconAnchor: [13, 13]
    });
  }
  function mateIcon(color, cls) {
    return L.divIcon({
      className: '',
      html: `<div class="pmap-mate ${cls}" style="--c:${color}"></div>`,
      iconSize: [16, 16], iconAnchor: [8, 8]
    });
  }
  function stationIcon(stale) {
    return L.divIcon({
      className: '',
      html: `<div class="pmap-station ${stale ? 'stale' : ''}" style="--c:${STATION_COLOR}">⬆</div>`,
      iconSize: [26, 26], iconAnchor: [13, 13]
    });
  }
  function baseIcon(code, color, own, destroyed) {
    return L.divIcon({
      className: '',
      html: `<div class="pmap-base ${own ? 'own' : 'enemy'} ${destroyed ? 'down' : ''}" style="--c:${color}">${esc(code.slice(0, 1))}</div>`,
      iconSize: [28, 28], iconAnchor: [14, 14]
    });
  }

  // ---------- DATA ----------
  async function fetchMateGps() {
    if (busy || typeof match === 'undefined' || !match) return;
    busy = true;
    try {
      // limit=1: payload event non-GPS dikecilkan; server tetap menyertakan GPS terbaru per pemain
      const res = await api(`/api/matches/${match.id}/events?limit=1`);
      for (const ev of res.events || []) {
        if (ev.event_type !== 'player_movement' || !ev.actor_player_id) continue;
        const d = ev.event_data || {};
        const lat = Number(d.lat ?? d.latitude), lng = Number(d.lng ?? d.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
        const at = ev.created_at ? new Date(ev.created_at).getTime() : Date.now();
        const prev = mateGps.get(ev.actor_player_id);
        if (!prev || at >= prev.at) mateGps.set(ev.actor_player_id, { lat, lng, at });
      }
    } catch (e) {
      setStatus('Gagal sinkron posisi tim', true);
    } finally {
      busy = false;
    }
  }

  // Stasiun QR upgrade: dikirim server dari GPS HP penjaga. Gagal/belum ada endpoint = diabaikan diam-diam.
  async function fetchStations() {
    if (stationBusy || typeof match === 'undefined' || !match) return;
    stationBusy = true;
    try {
      const res = await api(`/api/matches/${match.id}/gps-qrcode`);
      const list = Array.isArray(res) ? res : (res.stations || []);
      const ids = new Set();
      for (const st of list) {
        const id = String(st.station_id ?? st.id ?? '');
        const lat = Number(st.latitude ?? st.lat), lng = Number(st.longitude ?? st.lng);
        if (!id || !Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
        const at = st.updated_at ? new Date(st.updated_at).getTime() : Date.now();
        stationGps.set(id, {
          lat, lng, at: Number.isFinite(at) ? at : Date.now(),
          name: String(st.station_name || st.name || 'QR UPGRADE'),
          active: st.active !== false
        });
        ids.add(id);
      }
      for (const id of [...stationGps.keys()]) if (!ids.has(id)) stationGps.delete(id);
    } catch (e) {
      /* abaikan: jangan ganggu peta bila endpoint belum tersedia */
    } finally {
      stationBusy = false;
    }
  }

  // ---------- RENDER ----------
  function render() {
    if (!running || !map) return;
    const team = ownTeam();
    const color = colorOf(team);
    const me = selfLatLng();
    const players = (typeof latestMatchPlayers !== 'undefined' && latestMatchPlayers) || [];
    const bases = (typeof latestMatchBases !== 'undefined' && latestMatchBases) || [];
    const myId = typeof player !== 'undefined' && player ? player.id : null;
    const bounds = [];

    // Saya
    if (me) {
      if (!selfMarker) {
        selfMarker = L.marker(me, { icon: selfIcon(color), zIndexOffset: 1000 }).addTo(map)
          .bindTooltip('KAMU', { permanent: true, direction: 'top', offset: [0, -12], className: 'pmap-label self' });
      } else {
        selfMarker.setLatLng(me);
      }
      bounds.push(me);
      setStatus('GPS AKTIF', false);
    } else {
      setStatus('Menunggu sinyal GPS...', true);
    }

    // Rekan tim (hanya tim sendiri)
    const seen = new Set();
    const now = Date.now();
    players.forEach((p) => {
      if (p.player_id === myId || String(p.team_code || '').toUpperCase() !== team) return;
      const g = mateGps.get(p.player_id);
      if (!g) return;
      const age = now - g.at;
      if (age > LOST_MS) return;
      seen.add(p.player_id);
      const cls = [p.is_eliminated ? 'dead' : '', p.ghost_mode_active ? 'ghost' : '', age > STALE_MS ? 'stale' : ''].join(' ');
      const label = `${p.ghost_mode_active ? '👻 ' : ''}#${esc(p.player_number ?? '-')} ${esc(p.full_name || p.username || 'Rekan')}`;
      const popup = `<strong style="color:${color}">${esc(p.full_name || p.username || 'Rekan')}</strong><br>` +
        `HP ${esc(p.current_health ?? '-')}/${esc(p.max_health ?? '-')}${p.is_eliminated ? ' · ELIMINATED' : ''}<br>` +
        `<small>${me ? fmtDist(haversine(me, [g.lat, g.lng])) + ' dari kamu · ' : ''}update ${Math.round(age / 1000)} dtk lalu</small>`;
      let m = mateMarkers.get(p.player_id);
      if (!m) {
        m = L.marker([g.lat, g.lng], { icon: mateIcon(color, cls) }).addTo(map)
          .bindTooltip(label, { permanent: true, direction: 'top', offset: [0, -8], className: 'pmap-label' })
          .bindPopup(popup);
        mateMarkers.set(p.player_id, m);
      } else {
        m.setLatLng([g.lat, g.lng]).setIcon(mateIcon(color, cls));
        m.setTooltipContent(label);
        m.setPopupContent(popup);
      }
      bounds.push([g.lat, g.lng]);
    });
    for (const [id, m] of mateMarkers) {
      if (!seen.has(id)) { map.removeLayer(m); mateMarkers.delete(id); }
    }

    // Base tim sendiri (koordinat dari server; hanya ada setelah pemain #1 menentukannya)
    const rows = [];
    const ob = ownBase();
    if (ob) {
      const code = team;
      const hasPos = hasBasePos(ob);
      const destroyed = !!(ob.destroyed || (ob.base_health != null && ob.base_health <= 0));
      const hpTxt = ob.base_health != null ? `${Math.max(0, ob.base_health)}/${ob.base_max_health || 300}` : '-';
      const bc = colorOf(code);
      if (hasPos) {
        const pos = [Number(ob.base_latitude), Number(ob.base_longitude)];
        const popup = `<strong style="color:${bc}">BASE ${esc(code)} (BASE KAMU)</strong><br>HP: ${destroyed ? 'HANCUR' : hpTxt}`;
        if (!baseMarker) {
          baseMarker = L.marker(pos, { icon: baseIcon(code, bc, true, destroyed), zIndexOffset: 500 }).addTo(map).bindPopup(popup);
        } else {
          baseMarker.setLatLng(pos).setIcon(baseIcon(code, bc, true, destroyed));
          baseMarker.setPopupContent(popup);
        }
        bounds.push(pos);
        rows.push({ code, unset: false, destroyed, hpTxt, dist: me ? haversine(me, pos) : null, color: bc });
      } else {
        if (baseMarker) { map.removeLayer(baseMarker); baseMarker = null; }
        rows.push({ code, unset: true, color: bc });
      }
    }

    // Stasiun QR upgrade senjata (semua tim bisa melihat)
    const seenSt = new Set();
    const stDists = [];
    stationGps.forEach((st, id) => {
      const age = now - st.at;
      if (!st.active || age > LOST_MS) return;
      seenSt.add(id);
      const pos = [st.lat, st.lng];
      const stale = age > STALE_MS;
      const label = `⬆ ${esc(st.name)}`;
      const popup = `<strong style="color:${STATION_COLOR}">${esc(st.name)}</strong><br>QR UPGRADE SENJATA<br>` +
        `<small>${me ? fmtDist(haversine(me, pos)) + ' dari kamu · ' : ''}update ${Math.round(age / 1000)} dtk lalu</small>`;
      let m = stationMarkers.get(id);
      if (!m) {
        m = L.marker(pos, { icon: stationIcon(stale), zIndexOffset: 300 }).addTo(map)
          .bindTooltip(label, { permanent: true, direction: 'top', offset: [0, -12], className: 'pmap-label' })
          .bindPopup(popup);
        m._stale = stale;
        stationMarkers.set(id, m);
      } else {
        m.setLatLng(pos);
        // Ganti ikon hanya saat status berubah, agar animasi kedip tidak ter-reset tiap render.
        if (m._stale !== stale) { m.setIcon(stationIcon(stale)); m._stale = stale; }
        m.setTooltipContent(label);
        m.setPopupContent(popup);
      }
      bounds.push(pos);
      if (me) stDists.push(haversine(me, pos));
    });
    for (const [id, m] of stationMarkers) {
      if (!seenSt.has(id)) { map.removeLayer(m); stationMarkers.delete(id); }
    }

    renderInfoBar(rows, seen.size, { count: seenSt.size, nearest: stDists.length ? Math.min(...stDists) : null });

    if (mode === 'mini') {
      // Minimap: selalu menempel di posisi pemain
      if (me) map.setView(me, MINI_ZOOM, { animate: false });
      else if (!didInitialFit && bounds.length) { didInitialFit = true; fitAll(bounds); }
    } else if (follow && me) {
      map.panTo(me, { animate: true, duration: 0.5 });
    } else if (!didInitialFit && bounds.length) {
      didInitialFit = true;
      fitAll(bounds);
    }
  }

  function renderInfoBar(rows, mateCount, st) {
    const bar = el('mapInfoBar');
    if (!bar) return;
    bar.innerHTML = rows.map((r) => r.unset
      ? `<div class="pmap-chip" style="--c:${r.color}"><b>BASE KAMU</b><span>BELUM DITENTUKAN</span></div>`
      : `<div class="pmap-chip" style="--c:${r.color}"><b>BASE KAMU</b>` +
        `<span>${r.destroyed ? 'HANCUR' : 'HP ' + esc(r.hpTxt)}${r.dist != null ? ' · ' + fmtDist(r.dist) : ''}</span></div>`
    ).join('') + `<div class="pmap-chip"><b>REKAN</b><span>${mateCount} terlacak</span></div>` +
      `<div class="pmap-chip" style="--c:${STATION_COLOR}"><b>QR UPGRADE</b><span>${st && st.count ? st.count + ' aktif' + (st.nearest != null ? ' · terdekat ' + fmtDist(st.nearest) : '') : 'BELUM AKTIF'}</span></div>`;
  }

  function fitAll(pts) {
    const list = pts || [];
    if (!list.length) return;
    if (list.length === 1) map.setView(list[0], MINI_ZOOM);
    else map.fitBounds(L.latLngBounds(list), { padding: mode === 'mini' ? [14, 14] : [50, 50], maxZoom: 19 });
  }

  function currentPoints() {
    const pts = [];
    const me = selfLatLng();
    if (me) pts.push(me);
    mateMarkers.forEach((m) => pts.push([m.getLatLng().lat, m.getLatLng().lng]));
    stationMarkers.forEach((m) => pts.push([m.getLatLng().lat, m.getLatLng().lng]));
    if (baseMarker) pts.push([baseMarker.getLatLng().lat, baseMarker.getLatLng().lng]);
    return pts;
  }

  // ---------- MINIMAP (selalu aktif selama gameplay) ----------
  function resetMarkers() {
    mateGps.clear();
    for (const m of mateMarkers.values()) map?.removeLayer(m);
    mateMarkers.clear();
    stationGps.clear();
    for (const m of stationMarkers.values()) map?.removeLayer(m);
    stationMarkers.clear();
    if (baseMarker) { map?.removeLayer(baseMarker); baseMarker = null; }
    if (selfMarker) { map?.removeLayer(selfMarker); selfMarker = null; }
    if (selfAccuracyCircle) { map?.removeLayer(selfAccuracyCircle); selfAccuracyCircle = null; }
  }

  function startMini() {
    if (running) return;
    const wrap = el('playerMiniMap');
    if (!wrap) return;
    wrap.classList.remove('hidden');
    if (!ensureMap()) { wrap.classList.add('hidden'); return; }
    running = true;
    mode = 'mini';
    didInitialFit = false;
    setInteractive(false);
    setTimeout(() => map && map.invalidateSize(), 80);
    Promise.all([fetchMateGps(), fetchStations()]).then(render);
    render();
    pollTimer = setInterval(async () => { await Promise.all([fetchMateGps(), fetchStations()]); render(); }, POLL_MS);
    // render ringan tiap detik agar titik GPS sendiri terasa live tanpa menambah request
    renderTimer = setInterval(render, 1000);
  }

  function stopMini() {
    if (open) closeMap();
    running = false;
    clearInterval(pollTimer); pollTimer = null;
    clearInterval(renderTimer); renderTimer = null;
    resetMarkers();
    el('playerMiniMap')?.classList.add('hidden');
  }

  function syncMini() {
    const on = gameplayOn();
    if (on && !running) startMini();
    else if (!on && running) stopMini();
  }

  // ---------- OPEN / CLOSE (peta diperbesar) ----------
  function openMap() {
    if (!gameplayOn()) return;
    const modal = el('playerMapModal'), mapEl = el('playerTacticalMap'), host = el('playerMapHost');
    if (!modal || !mapEl || !host) return;
    if (!running) startMini();
    if (!map) return;
    open = true;
    mode = 'full';
    modal.classList.remove('hidden');
    host.appendChild(mapEl);               // pindahkan peta yang sama ke layar penuh
    setInteractive(true);
    setFollow(!!selfLatLng());
    didInitialFit = false;
    map.invalidateSize();
    setTimeout(() => map && map.invalidateSize(), 80);
    render();
  }

  function closeMap() {
    el('playerMapModal')?.classList.add('hidden');
    if (!open) return;
    open = false;
    mode = 'mini';
    setInteractive(false);
    const mapEl = el('playerTacticalMap'), mini = el('playerMiniMapHost');
    if (mapEl && mini) mini.appendChild(mapEl);   // kembalikan ke minimap
    didInitialFit = false;
    if (map) { map.invalidateSize(); render(); }
  }

  // ---------- SET BASE (hanya pemain #1 tiap tim, sekali per match) ----------
  let settingBase = false;
  let toastTimer = null;

  function toast(text, isErr) {
    let t = el('pmapToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'pmapToast';
      t.className = 'pmap-toast';
      document.body.appendChild(t);
    }
    t.textContent = text;
    t.classList.toggle('err', !!isErr);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 4500);
    setStatus(text, !!isErr);
  }

  function canSetBase() {
    if (typeof gameplayOpened === 'undefined' || !gameplayOpened) return false;
    if (typeof match === 'undefined' || !match || typeof player === 'undefined' || !player) return false;
    const players = (typeof latestMatchPlayers !== 'undefined' && latestMatchPlayers) || [];
    const meRow = players.find((p) => p.player_id === player.id);
    if (!meRow || Number(meRow.player_number) !== 1 || meRow.is_eliminated) return false;
    const ob = ownBase();
    return !!ob && !hasBasePos(ob);   // base tim ada, koordinat belum ditentukan
  }

  function syncSetBaseButtons() {
    const show = canSetBase();
    document.querySelectorAll('[data-setbase]').forEach((b) => {
      b.classList.toggle('hidden', !show);
      b.disabled = settingBase;
    });
  }

  // Dialog konfirmasi dalam-aplikasi (window.confirm tidak tampil/ditekan saat layar penuh)
  function askConfirm(title, msg, okLabel) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'pmap-confirm';
      wrap.setAttribute('role', 'alertdialog');
      wrap.innerHTML = '<div class="pmap-confirm-card"><strong></strong><p></p><div class="pmap-confirm-actions">' +
        '<button type="button" class="pmap-btn" data-r="0">BATAL</button>' +
        '<button type="button" class="pmap-btn active" data-r="1"></button></div></div>';
      wrap.querySelector('strong').textContent = title;
      wrap.querySelector('p').textContent = msg;
      wrap.querySelector('[data-r="1"]').textContent = okLabel || 'YA';
      const done = (v) => { wrap.remove(); resolve(v); };
      wrap.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-r]');
        if (b) done(b.dataset.r === '1');
      });
      document.body.appendChild(wrap);
    });
  }

  async function setBaseHere() {
    if (settingBase || !canSetBase()) return;
    const me = selfLatLng();
    if (!me) { toast('GPS belum siap. Tunggu sinyal GPS lalu coba lagi.', true); return; }
    const ok = await askConfirm(
      'TENTUKAN LOKASI BASE?',
      'Posisi kamu SEKARANG akan menjadi lokasi base tim. Ini hanya bisa dilakukan SEKALI dan tidak dapat diubah.',
      'YA, TENTUKAN'
    );
    if (!ok) return;
    settingBase = true;
    syncSetBaseButtons();
    try {
      await api(`/api/matches/${match.id}/base/location`, {
        method: 'POST',
        body: JSON.stringify({ player_id: player.id, latitude: me[0], longitude: me[1] })
      });
      const ob = ownBase();
      if (ob) { ob.base_latitude = me[0]; ob.base_longitude = me[1]; }
      toast('Lokasi base tim berhasil ditentukan.', false);
      render();
    } catch (e) {
      toast(e?.message || 'Gagal menentukan lokasi base', true);
    } finally {
      settingBase = false;
      syncSetBaseButtons();
    }
  }

  // ---------- EVENTS ----------
  el('openMapBtn')?.addEventListener('click', openMap);
  el('miniMapExpand')?.addEventListener('click', openMap);
  document.querySelectorAll('[data-setbase]').forEach((b) => b.addEventListener('click', setBaseHere));
  setInterval(syncMini, 1000);             // nyalakan/matikan minimap mengikuti status gameplay
  syncMini();
  setInterval(syncSetBaseButtons, 1500);   // tanpa request: hanya membaca state hasil polling /health
  el('closeMapBtn')?.addEventListener('click', closeMap);
  el('mapFollowBtn')?.addEventListener('click', () => {
    const me = selfLatLng();
    if (!me) { setStatus('Menunggu sinyal GPS...', true); return; }
    setFollow(true);
    map?.setView(me, Math.max(map.getZoom(), 18));
  });
  el('mapFitBtn')?.addEventListener('click', () => { setFollow(false); fitAll(currentPoints()); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) closeMap(); });
  window.addEventListener('resize', () => map && running && map.invalidateSize());

  window.PlayerMap = { open: openMap, close: closeMap, setBase: setBaseHere };
})();
