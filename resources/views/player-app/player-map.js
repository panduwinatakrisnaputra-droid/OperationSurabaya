// ==========================================
// OPERATION: SURABAYA — PLAYER MAP (Leaflet)
// Menampilkan: posisi saya (GPS live), rekan satu tim, dan base kedua tim.
// Posisi MUSUH sengaja TIDAK ditampilkan agar permainan tetap adil.
// Bergantung pada global dari app.js: match, player, gameplayOpened,
// latestMatchPlayers, latestMatchBases, latestGpsCoords, api, teamColor.
// ==========================================
(function () {
  'use strict';

  const FALLBACK_CENTER = [-7.2758, 112.7949]; // Arena PENS Surabaya (sama dengan admin)
  // Koordinat base. Ganti lewat window.OPS_BASE_COORDS = { RED: [lat,lng], BLUE: [lat,lng], ... }
  const BASE_COORDS = Object.assign(
    { RED: [-7.2758, 112.7940], BLUE: [-7.2758, 112.7958] },
    window.OPS_BASE_COORDS || {}
  );
  const POLL_MS = 3000;
  const STALE_MS = 30000;   // > 30 dtk: marker rekan dipudarkan
  const LOST_MS = 120000;   // > 2 menit: marker rekan disembunyikan

  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let map = null;
  let tileLayer = null;
  let pollTimer = null;
  let renderTimer = null;
  let open = false;
  let follow = true;
  let didInitialFit = false;
  let busy = false;
  const mateGps = new Map();      // player_id -> { lat, lng, at }
  const mateMarkers = new Map();  // player_id -> L.Marker
  const baseMarkers = new Map();  // team_code -> L.Marker
  let selfMarker = null;
  let selfAccuracyCircle = null;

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
    map = L.map('playerTacticalMap', { center: FALLBACK_CENTER, zoom: 17, zoomControl: false, attributionControl: true });
    tileLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 20, maxNativeZoom: 19, attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    // Jika pemain menggeser peta manual, hentikan mode ikuti
    map.on('dragstart', () => setFollow(false));
    return true;
  }

  function setStatus(text, isErr) {
    const s = el('mapStatus');
    if (!s) return;
    s.textContent = text;
    s.classList.toggle('err', !!isErr);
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

  // ---------- RENDER ----------
  function render() {
    if (!open || !map) return;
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

    // Base
    const rows = [];
    const codes = new Set([...Object.keys(BASE_COORDS), ...bases.map((b) => String(b.team_code || '').toUpperCase())]);
    codes.forEach((code) => {
      const pos = BASE_COORDS[code];
      if (!pos) return;
      const info = bases.find((b) => String(b.team_code || '').toUpperCase() === code);
      const own = code === team;
      const destroyed = !!(info && (info.destroyed || (info.base_health != null && info.base_health <= 0)));
      const hpTxt = info && info.base_health != null ? `${Math.max(0, info.base_health)}/${info.base_max_health || 300}` : '-';
      const bc = colorOf(code);
      const popup = `<strong style="color:${bc}">BASE ${esc(code)}${own ? ' (BASE KAMU)' : ''}</strong><br>HP: ${destroyed ? 'HANCUR' : hpTxt}`;
      let m = baseMarkers.get(code);
      if (!m) {
        m = L.marker(pos, { icon: baseIcon(code, bc, own, destroyed), zIndexOffset: 500 }).addTo(map).bindPopup(popup);
        baseMarkers.set(code, m);
      } else {
        m.setIcon(baseIcon(code, bc, own, destroyed));
        m.setPopupContent(popup);
      }
      bounds.push(pos);
      rows.push({ code, own, destroyed, hpTxt, dist: me ? haversine(me, pos) : null, color: bc });
    });

    renderInfoBar(rows, seen.size);

    if (follow && me) {
      map.panTo(me, { animate: true, duration: 0.5 });
    } else if (!didInitialFit && bounds.length) {
      didInitialFit = true;
      fitAll(bounds);
    }
  }

  function renderInfoBar(rows, mateCount) {
    const bar = el('mapInfoBar');
    if (!bar) return;
    rows.sort((a, b) => (b.own ? 1 : 0) - (a.own ? 1 : 0));
    bar.innerHTML = rows.map((r) =>
      `<div class="pmap-chip" style="--c:${r.color}"><b>${r.own ? 'BASE KAMU' : 'BASE ' + esc(r.code)}</b>` +
      `<span>${r.destroyed ? 'HANCUR' : 'HP ' + esc(r.hpTxt)}${r.dist != null ? ' · ' + fmtDist(r.dist) : ''}</span></div>`
    ).join('') + `<div class="pmap-chip"><b>REKAN</b><span>${mateCount} terlacak</span></div>`;
  }

  function fitAll(pts) {
    const list = pts || [];
    if (!list.length) return;
    if (list.length === 1) map.setView(list[0], 18);
    else map.fitBounds(L.latLngBounds(list), { padding: [50, 50], maxZoom: 19 });
  }

  function currentPoints() {
    const pts = [];
    const me = selfLatLng();
    if (me) pts.push(me);
    mateMarkers.forEach((m) => pts.push([m.getLatLng().lat, m.getLatLng().lng]));
    baseMarkers.forEach((m) => pts.push([m.getLatLng().lat, m.getLatLng().lng]));
    return pts;
  }

  // ---------- OPEN / CLOSE ----------
  async function openMap() {
    if (typeof gameplayOpened === 'undefined' || !gameplayOpened) return;
    const modal = el('playerMapModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    open = true;
    if (!ensureMap()) return;
    setTimeout(() => map.invalidateSize(), 80);
    setFollow(!!selfLatLng());
    didInitialFit = false;
    await fetchMateGps();
    render();
    pollTimer = setInterval(async () => {
      if (typeof gameplayOpened === 'undefined' || !gameplayOpened) { closeMap(); return; }
      await fetchMateGps();
      render();
    }, POLL_MS);
    // render ringan tiap detik agar titik GPS sendiri terasa live tanpa menambah request
    renderTimer = setInterval(render, 1000);
  }

  function closeMap() {
    open = false;
    clearInterval(pollTimer); pollTimer = null;
    clearInterval(renderTimer); renderTimer = null;
    el('playerMapModal')?.classList.add('hidden');
  }

  // ---------- EVENTS ----------
  el('openMapBtn')?.addEventListener('click', openMap);
  el('closeMapBtn')?.addEventListener('click', closeMap);
  el('mapFollowBtn')?.addEventListener('click', () => {
    const me = selfLatLng();
    if (!me) { setStatus('Menunggu sinyal GPS...', true); return; }
    setFollow(true);
    map?.setView(me, Math.max(map.getZoom(), 18));
  });
  el('mapFitBtn')?.addEventListener('click', () => { setFollow(false); fitAll(currentPoints()); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) closeMap(); });
  window.addEventListener('resize', () => map && open && map.invalidateSize());

  window.PlayerMap = { open: openMap, close: closeMap };
})();
