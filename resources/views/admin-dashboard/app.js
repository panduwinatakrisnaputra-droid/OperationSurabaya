const API_BASE = window.OPS_API_BASE || (window.location.protocol === 'file:' ? 'https://operationsurabaya.pipip.my.id' : window.location.origin);
window.OPS_API_BASE = API_BASE;
const WS_BASE = API_BASE.replace(/^http/, 'ws');
window.OPS_API_BASE = API_BASE;

const start = document.getElementById('startBtn');
const stop = document.getElementById('stopBtn');
const state = document.getElementById('matchState');
const deleteAllBtn = document.getElementById('deleteAllBtn');
const recenterMapBtn = document.getElementById('recenterMapBtn');
const toggleRequireGunBtn = document.getElementById('toggleRequireGunBtn');
let currentRequireGun = true;

let currentMatch = null;
let selectedMatchId = null;
let activeViewMode = 'browse';
let browsedMatches = [];
let refreshTimer = null;

// Koordinat Arena Surabaya (PENS)
const ARENA_CENTER = [-7.2758, 112.7949];
// Lokasi base ditentukan pemain #1 tiap tim lewat player-app; dibaca dari server (bukan koordinat tetap).
let adminBasesMatchId = null;
let adminBases = new Map();      // team_code -> { lat, lng, hp, maxHp, destroyed }
let adminBasesSig = '';
let lastMapTeams = [];
let baseSyncBusy = false;


let tacticalMap = null;
let playerMarkersLayer = null;
let baseMarkersLayer = null;
let qrStationsLayer = null;
let hasAutoZoomedFirstGps = false;
let firstGpsCoords = null;

// ==============================
// INITIALIZE TACTICAL MAP
// ==============================

function initTacticalMap() {
    const mapEl = document.getElementById('tacticalMap');
    if (!mapEl || typeof L === 'undefined') return;

    tacticalMap = L.map('tacticalMap', {
        center: ARENA_CENTER,
        zoom: 17,
        zoomControl: true
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 20,
        attribution: '&copy; OpenStreetMap'
    }).addTo(tacticalMap);

    baseMarkersLayer = L.layerGroup().addTo(tacticalMap);
    qrStationsLayer = L.layerGroup().addTo(tacticalMap);
    playerMarkersLayer = L.layerGroup().addTo(tacticalMap);

    setTimeout(() => {
        tacticalMap.invalidateSize();
    }, 250);
}

if (recenterMapBtn) {
    recenterMapBtn.addEventListener('click', () => {
        if (!tacticalMap) return;
        if (firstGpsCoords) {
            tacticalMap.setView(firstGpsCoords, 18);
        } else {
            tacticalMap.setView(ARENA_CENTER, 17);
        }
        tacticalMap.invalidateSize();
    });
}

// ==============================
// API
// ==============================

async function api(path, options = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...(options.headers || {})
        }
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(body.detail || `HTTP ${response.status}`);
    }

    return body;
}

// ==============================
// SYSTEM STATUS
// ==============================

function setSystemDatabase(connected, message) {
    const item = [...document.querySelectorAll('.system-row > div')]
        .find(el => el.textContent.includes('DATABASE'));

    if (!item) return;

    const small = item.querySelector('small');
    const status = item.querySelector('em');

    if (small) small.textContent = message;

    if (status) {
        status.textContent = connected ? 'CONNECTED' : 'OFFLINE';
        status.style.color = connected ? 'var(--lime)' : 'var(--red)';
    }
}

function setSystemCamera(onlineCount, message) {
    const item = [...document.querySelectorAll('.system-row > div')]
        .find(el => el.textContent.includes('CAMERA MONITOR'));

    if (!item) return;

    const small = item.querySelector('small');
    const status = item.querySelector('em');

    if (small) small.textContent = message;

    if (status) {
        status.textContent = `${onlineCount} / 8 SOURCES`;
        status.style.color = onlineCount > 0 ? 'var(--lime)' : '';
    }
}

// ==============================
// MATCH BROWSE & POST-MATCH SUMMARY NAVIGATION
// ==============================

function setSubMenuLocked(locked) {
    ['navOverview', 'navCamera'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.classList.toggle('disabled-nav', locked);
        }
    });
}

function escapeMatchHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

function getMatchTeams(match) {
    if (Array.isArray(match?.team_stats) && match.team_stats.length) {
        return match.team_stats;
    }
    if (Array.isArray(match?.teams) && match.teams.length) {
        return match.teams;
    }

    // Fallback untuk match lama yang belum memiliki konfigurasi match_teams.
    return [
        { team_code: 'RED', team_name: 'RED TEAM', team_color: '#EF4444', total_players: match?.red_players_count ?? match?.red_players ?? match?.red_count ?? 0 },
        { team_code: 'BLUE', team_name: 'BLUE TEAM', team_color: '#3B82F6', total_players: match?.blue_players_count ?? match?.blue_players ?? match?.blue_count ?? 0 }
    ].filter(team => Number(team.total_players) > 0 || ['RED', 'BLUE'].includes(team.team_code));
}

function renderMatchBrowseCards(matches = []) {
    // Match Browse khusus room yang belum selesai: WAITING dan ACTIVE.
    matches = (Array.isArray(matches) ? matches : []).filter(match =>
        ['waiting', 'active'].includes(String(match?.status || 'waiting').toLowerCase())
    );

    const container = document.getElementById('matchBrowseList');
    const countTag = document.getElementById('browseCountTag');

    if (countTag) {
        countTag.textContent = `${matches.length} ${matches.length === 1 ? 'MATCH' : 'MATCHES'}`;
    }

    if (!container) return;

    if (!matches.length) {
        container.innerHTML = `
            <div class="browse-empty-box">
                Belum ada room WAITING atau ACTIVE saat ini.<br>
                Match yang sudah COMPLETED dapat dilihat di menu <strong>MATCH HISTORY</strong>.
            </div>
        `;
        return;
    }

    container.innerHTML = '';

    matches.forEach(match => {
        const statusRaw = (match.status || 'waiting').toLowerCase();
        const isCompleted = statusRaw === 'completed';
        const statusClass = statusRaw === 'active' ? 'active' : statusRaw === 'waiting' ? 'waiting' : 'completed';
        const statusLabel = statusRaw === 'active' ? 'ACTIVE' : statusRaw === 'waiting' ? 'WAITING LOBBY' : 'COMPLETED';
        const teams = getMatchTeams(match);

        const teamsMarkup = teams.map((team, index) => {
            const name = team.team_name || team.name || `${team.team_code || `TEAM ${index + 1}`} TEAM`;
            const count = Number(team.total_players ?? team.players_count ?? team.player_count ?? team.players?.length ?? 0);
            const capacity = team.capacity == null ? '' : ` / ${Number(team.capacity)}`;
            const colorCandidate = String(team.team_color || team.color || '#A3E635');
            const color = /^#[0-9a-fA-F]{3,8}$/.test(colorCandidate) ? colorCandidate : '#A3E635';
            return `
                <div class="match-card-team" title="${escapeMatchHtml(name)}">
                    <span>FACTION ${String(index + 1).padStart(2, '0')}</span>
                    <strong style="color:${color};">${escapeMatchHtml(name)} (${count}${capacity})</strong>
                </div>
            `;
        }).join('');

        const card = document.createElement('div');
        card.className = 'match-browse-card';
        card.innerHTML = `
            <div>
                <div class="match-card-top">
                    <div>
                        <small style="font:9px 'DM Mono',monospace;color:var(--muted);">OPERATION MATCH</small>
                        <div class="match-card-title">${escapeMatchHtml(match.match_name || match.name || 'Unnamed Match')}</div>
                        <div class="match-card-id">ID: ${escapeMatchHtml(match.id)}</div>
                    </div>
                    <span class="match-status-pill ${statusClass}">${statusLabel}</span>
                </div>

                <div class="match-card-teams" style="margin-top:12px;">
                    ${teamsMarkup || '<div class="match-card-team"><span>TEAMS</span><strong>Belum ada konfigurasi tim</strong></div>'}
                </div>
            </div>

            <button type="button" class="btn-enter-match ${isCompleted ? 'summary-mode' : ''}">
                ▶ ENTER MATCH
            </button>
        `;

        const enterBtn = card.querySelector('.btn-enter-match');
        enterBtn.addEventListener('click', () => {
            if (isCompleted) openPostMatchSummary(match);
            else enterMatchWorkspace(match);
        });

        container.appendChild(card);
    });
}

async function enterMatchWorkspace(match, targetSubView = 'overview') {
    if (!match) return;
    if ((match.status || '').toLowerCase() === 'completed') {
        await openPostMatchSummary(match);
        return;
    }
    if (selectedMatchId !== match.id) {
        hasAutoZoomedFirstGps = false;
        firstGpsCoords = null;
    }
    selectedMatchId = match.id;
    currentMatch = match;
    setSubMenuLocked(false);
    syncCameraFeedsFromStorage();
    switchAdminMenu(targetSubView);
    await refreshDashboard();
}

function syncMatchCommsContext(match, teams = []) {
    const ctx = match && match.id
        ? {
            room_code: match.room_code || match.id,
            match_id: match.id,
            match_name: match.match_name || match.id,
            teams: (teams || []).map(t => ({
                team_code: t.team_code,
                team_name: t.team_name,
                capacity: t.capacity || 10
            }))
        }
        : null;

    window.activeMatchCommsContext = ctx;
    window.dispatchEvent(new CustomEvent('ops-match-comms-sync', { detail: ctx }));
}

function exitToMatchBrowse() {
    selectedMatchId = null;
    hasAutoZoomedFirstGps = false;
    firstGpsCoords = null;
    syncMatchCommsContext(null);
    setSubMenuLocked(true);
    switchAdminMenu('browse');
}

function renderPostMatchSummaryData(match, healthPlayers = [], analyticsPlayers = [], lobbyData = null) {
    const titleEl = document.getElementById('summaryMatchTitle');
    const winnerBadge = document.getElementById('summaryWinnerBadge');
    const teamsGrid = document.getElementById('summaryTeamsGrid');
    const playersGrid = document.getElementById('summaryPlayersGrid');
    const playerCountTag = document.getElementById('summaryPlayerCountTag');

    if (titleEl) {
        titleEl.textContent = `${match?.match_name || 'OPERATION MATCH'} · FINAL STATISTICS`;
    }

    const healthMap = new Map(healthPlayers.map(p => [p.player_id, p]));
    const analyticsMap = new Map(analyticsPlayers.map(p => [p.player_id, p]));

    // Gabungkan semua data pemain dari analytics, health, dan lobby agar semua tim & pemain tercakup
    const unifiedPlayers = new Map();

    const addPlayerEntry = (raw, fallbackTeam = '') => {
        const pid = raw.player_id || raw.id;
        if (!pid) return;
        const existing = unifiedPlayers.get(pid) || {};
        const h = healthMap.get(pid) || {};
        const a = analyticsMap.get(pid) || {};

        unifiedPlayers.set(pid, {
            player_id: pid,
            full_name: a.full_name || h.full_name || raw.full_name || existing.full_name || raw.username || 'Unknown Player',
            username: a.username || h.username || raw.username || existing.username || '-',
            player_number: a.player_number ?? h.player_number ?? raw.player_number ?? existing.player_number ?? '-',
            team_code: (a.team_code || h.team_code || raw.team_code || fallbackTeam || existing.team_code || 'UNKNOWN').toUpperCase(),
            current_health: h.current_health ?? existing.current_health ?? 100,
            max_health: h.max_health ?? existing.max_health ?? 100,
            is_eliminated: h.is_eliminated ?? existing.is_eliminated ?? false,
            total_shots: Number(a.total_shots ?? existing.total_shots ?? 0),
            total_hit_given: Number(a.total_hit_given ?? existing.total_hit_given ?? 0),
            total_hit_received: Number(a.total_hit_received ?? existing.total_hit_received ?? 0),
            accuracy_percent: Number(a.accuracy_percent ?? existing.accuracy_percent ?? 0),
            total_heal: Number(a.total_heal ?? existing.total_heal ?? 0),
            distance_meters: Number(a.distance_meters ?? existing.distance_meters ?? 0)
        });
    };

    (lobbyData?.red_team?.players || []).forEach(item => {
        if (item.player) addPlayerEntry(item.player, 'RED');
    });
    (lobbyData?.blue_team?.players || []).forEach(item => {
        if (item.player) addPlayerEntry(item.player, 'BLUE');
    });
    healthPlayers.forEach(p => addPlayerEntry(p));
    analyticsPlayers.forEach(p => addPlayerEntry(p));

    const allPlayers = [...unifiedPlayers.values()];

    // Kelompokkan statistik berdasarkan semua tim yang ada (minimal RED & BLUE selalu ditampilkan)
    const teamCodes = new Set(['RED', 'BLUE']);
    allPlayers.forEach(p => {
        if (p.team_code && p.team_code !== 'UNKNOWN') {
            teamCodes.add(p.team_code);
        }
    });

    const teamSummaries = [...teamCodes].map(code => {
        const members = allPlayers.filter(p => p.team_code === code);
        const aliveCount = members.filter(p => !p.is_eliminated).length;
        const totalShots = members.reduce((sum, p) => sum + p.total_shots, 0);
        const totalHitGiven = members.reduce((sum, p) => sum + p.total_hit_given, 0);
        const totalHitReceived = members.reduce((sum, p) => sum + p.total_hit_received, 0);
        const totalHeal = members.reduce((sum, p) => sum + p.total_heal, 0);
        const totalDistance = members.reduce((sum, p) => sum + p.distance_meters, 0);
        const accuracy = totalShots > 0
            ? ((totalHitGiven / totalShots) * 100).toFixed(1)
            : '0.0';

        return {
            code,
            members,
            aliveCount,
            totalShots,
            totalHitGiven,
            totalHitReceived,
            totalHeal,
            totalDistance,
            accuracy
        };
    });

    // Tentukan pemenang dari winner_team_code atau perbandingan surviving/hits
    let winnerCode = (match?.winner_team_code || '').toUpperCase();
    if (!winnerCode && teamSummaries.length >= 2) {
        const sorted = [...teamSummaries].sort((a, b) => {
            if (b.aliveCount !== a.aliveCount) return b.aliveCount - a.aliveCount;
            if (b.totalHitGiven !== a.totalHitGiven) return b.totalHitGiven - a.totalHitGiven;
            return b.totalDistance - a.totalDistance;
        });
        if (sorted[0].aliveCount > sorted[1].aliveCount || sorted[0].totalHitGiven > sorted[1].totalHitGiven) {
            winnerCode = sorted[0].code;
        }
    }

    if (winnerBadge) {
        winnerBadge.className = 'summary-winner-badge';
        if (winnerCode) {
            winnerBadge.textContent = `VICTORY · ${winnerCode} TEAM`;
            if (winnerCode === 'RED') winnerBadge.classList.add('red');
            if (winnerCode === 'BLUE') winnerBadge.classList.add('blue');
        } else {
            winnerBadge.textContent = 'MATCH COMPLETED · FINAL STANDINGS';
        }
    }

    if (teamsGrid) {
        teamsGrid.innerHTML = '';
        teamSummaries.forEach(team => {
            const teamLower = team.code.toLowerCase();
            const isWinner = winnerCode && winnerCode === team.code;
            const titleColor = team.code === 'RED'
                ? 'var(--red)'
                : team.code === 'BLUE'
                    ? 'var(--blue)'
                    : team.code === 'GREEN'
                        ? '#22c55e'
                        : '#000000';

            const card = document.createElement('div');
            card.className = `summary-team-card team-${teamLower}`;
            card.innerHTML = `
                <div class="summary-team-header">
                    <div>
                        <small style="font:9px 'DM Mono',monospace;color:var(--muted);">TEAM STATISTICS</small>
                        <h3 style="color:${titleColor};">${team.code} TEAM</h3>
                    </div>
                    <span class="match-status-pill ${isWinner ? 'active' : 'completed'}">
                        ${isWinner ? '★ WINNER' : `${team.aliveCount} / ${team.members.length} ALIVE`}
                    </span>
                </div>

                <div class="summary-kpi-grid">
                    <div class="summary-kpi-box">
                        <small>PEMAIN BERTAHAN</small>
                        <strong>${team.aliveCount} / ${team.members.length}</strong>
                    </div>
                    <div class="summary-kpi-box">
                        <small>TOTAL TEMBAKAN</small>
                        <strong>${team.totalShots}</strong>
                    </div>
                    <div class="summary-kpi-box">
                        <small>HIT GIVEN</small>
                        <strong>${team.totalHitGiven}</strong>
                    </div>
                    <div class="summary-kpi-box">
                        <small>HIT RECEIVED</small>
                        <strong>${team.totalHitReceived}</strong>
                    </div>
                    <div class="summary-kpi-box">
                        <small>AKURASI TIM</small>
                        <strong>${team.accuracy}%</strong>
                    </div>
                    <div class="summary-kpi-box">
                        <small>TOTAL HEAL</small>
                        <strong>${team.totalHeal}</strong>
                    </div>
                    <div class="summary-kpi-box" style="grid-column: 1 / -1;">
                        <small>TOTAL JARAK TEMPUH TIM</small>
                        <strong>${team.totalDistance.toFixed(2)} m</strong>
                    </div>
                </div>
            `;
            teamsGrid.appendChild(card);
        });
    }

    if (playerCountTag) {
        playerCountTag.textContent = `${allPlayers.length} PLAYERS`;
    }

    if (playersGrid) {
        playersGrid.innerHTML = '';
        if (!allPlayers.length) {
            playersGrid.innerHTML = `
                <div class="chart-empty" style="grid-column:1/-1;">
                    Tidak ada data statistik pemain tercatat pada pertandingan ini.
                </div>
            `;
            return;
        }

        allPlayers.forEach(player => {
            const teamClass = player.team_code === 'RED' ? 'red-text' : 'blue-text';
            const card = document.createElement('div');
            card.className = 'player-analytics-card';
            card.innerHTML = `
                <div class="player-analytics-heading">
                    <div>
                        <strong>${player.full_name}</strong>
                        <small>ID #${player.player_number} · @${player.username} · ${player.is_eliminated ? 'ELIMINATED' : 'SURVIVED'} (${player.current_health}/${player.max_health} HP)</small>
                    </div>
                    <span class="player-team-tag ${teamClass}">${player.team_code}</span>
                </div>
                <div class="player-metrics-grid">
                    <div class="player-metric">
                        <small>TOTAL TEMBAKAN</small>
                        <strong>${player.total_shots}</strong>
                    </div>
                    <div class="player-metric">
                        <small>HIT GIVEN</small>
                        <strong>${player.total_hit_given}</strong>
                    </div>
                    <div class="player-metric">
                        <small>HIT RECEIVED</small>
                        <strong>${player.total_hit_received}</strong>
                    </div>
                    <div class="player-metric">
                        <small>AKURASI</small>
                        <strong>${player.accuracy_percent}%</strong>
                    </div>
                    <div class="player-metric">
                        <small>TOTAL HEAL</small>
                        <strong>${player.total_heal}</strong>
                    </div>
                    <div class="player-metric">
                        <small>JARAK TEMPUH</small>
                        <strong>${player.distance_meters.toFixed(2)} m</strong>
                    </div>
                </div>
            `;
            playersGrid.appendChild(card);
        });
    }
}

async function openPostMatchSummary(match) {
    if (!match || !match.id) return;

    // Kunci Overview dan Camera, serta hentikan stream kamera aktif
    selectedMatchId = null;
    syncMatchCommsContext(null);
    currentMatch = { ...match, status: 'completed' };
    setSubMenuLocked(true);

    if (activeCameraFeeds.size > 0) {
        [...activeCameraFeeds.keys()].forEach(slotId => removeCameraSlot(slotId, false));
        saveConfirmedSlotsToStorage();
        syncCameraDropdownState();
    }

    switchAdminMenu('summary');

    try {
        const [lobbyRes, healthRes, analyticsRes] = await Promise.allSettled([
            api(`/api/matches/${match.id}/lobby`),
            api(`/api/matches/${match.id}/health`),
            api(`/api/matches/${match.id}/analytics`)
        ]);

        const lobbyData = lobbyRes.status === 'fulfilled' ? lobbyRes.value.lobby : null;
        const healthPlayers = healthRes.status === 'fulfilled' ? (healthRes.value.players || []) : [];
        const analyticsPlayers = analyticsRes.status === 'fulfilled' ? (analyticsRes.value.players || []) : [];

        renderPostMatchSummaryData(currentMatch, healthPlayers, analyticsPlayers, lobbyData);
    } catch (err) {
        console.error('SUMMARY LOAD ERROR:', err);
        renderPostMatchSummaryData(currentMatch, [], [], null);
    }
}

// ==============================
// GHOST MODE WATCH (pemain yang sedang kebal)
// ==============================

let lastHealthFetchedAt = 0;          // Date.now() saat /health terakhir diterima
let knownGhostPlayerIds = new Set();  // untuk menyorot pemain yang BARU masuk Ghost Mode
let ghostWatchMatchId = null;

/** Sisa detik Ghost Mode (hitungan server bila ada, dikurangi waktu sejak /health diterima). */
function ghostRemainingSeconds(p) {
    if (!p || p.is_eliminated) return 0;
    if (p.ghost_mode_remaining_seconds !== undefined && p.ghost_mode_remaining_seconds !== null) {
        const elapsed = lastHealthFetchedAt ? (Date.now() - lastHealthFetchedAt) / 1000 : 0;
        return Math.max(0, Math.ceil(Number(p.ghost_mode_remaining_seconds) - elapsed));
    }
    if (!p.ghost_mode_until) return 0;
    const until = new Date(p.ghost_mode_until).getTime();
    return Number.isNaN(until) ? 0 : Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

const formatMmSs = sec => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

/** Waktu lokal (ms) saat Ghost Mode berakhir: dipakai ticker hitung mundur. */
const ghostExpiryMs = p => Date.now() + ghostRemainingSeconds(p) * 1000;

function renderGhostWatch(healthPlayers = [], events = [], teams = [], matchId = null) {
    const section = document.getElementById('ghostWatch');
    const list = document.getElementById('ghostWatchList');
    const count = document.getElementById('ghostWatchCount');
    if (!section || !list) return;

    if (matchId !== ghostWatchMatchId) {
        knownGhostPlayerIds = new Set();
        ghostWatchMatchId = matchId;
    }

    // Sumber kekebalan terakhir per pemain (Ghost Mode QR atau Rover) dari event log
    const sourceMap = new Map();
    for (const ev of events || []) {
        if ((ev.event_type === 'ghost_mode_activated' || ev.event_type === 'rover_activated')
            && ev.actor_player_id && !sourceMap.has(ev.actor_player_id)) {
            sourceMap.set(ev.actor_player_id, ev.event_type === 'rover_activated' ? 'ROVER' : 'GHOST QR');
        }
    }
    const colorMap = new Map((teams || []).map(t => [String(t.team_code || '').toUpperCase(), t.team_color || '#94A3B8']));

    const ghosts = (healthPlayers || [])
        .filter(p => ghostRemainingSeconds(p) > 0)
        .sort((a, b) => ghostRemainingSeconds(a) - ghostRemainingSeconds(b));

    section.classList.toggle('hidden', !ghosts.length);
    if (count) count.textContent = `${ghosts.length} PEMAIN`;
    list.innerHTML = '';

    const currentIds = new Set();
    ghosts.forEach(p => {
        currentIds.add(p.player_id);
        const remaining = ghostRemainingSeconds(p);
        const color = colorMap.get(String(p.team_code || '').toUpperCase()) || '#94A3B8';

        const item = document.createElement('div');
        item.className = 'ghost-watch-item' + (knownGhostPlayerIds.has(p.player_id) ? '' : ' is-new');
        item.style.setProperty('--team-color', color);

        const who = document.createElement('div');
        who.className = 'ghost-watch-who';
        const name = document.createElement('strong');
        name.textContent = `#${p.player_number ?? '-'} ${p.full_name || p.username || 'Player'}`;
        const meta = document.createElement('small');
        meta.textContent = `TIM ${p.team_code || '-'} · ${sourceMap.get(p.player_id) || 'GHOST MODE'} · HP ${p.current_health ?? '-'}`;
        who.append(name, meta);

        const timer = document.createElement('b');
        timer.className = 'ghost-watch-timer';
        timer.dataset.ghostExpiry = String(ghostExpiryMs(p));
        timer.textContent = formatMmSs(remaining);

        const bar = document.createElement('div');
        bar.className = 'ghost-watch-bar';
        const fill = document.createElement('i');
        // durasi standar 180 dtk (Ghost Mode & Rover); dibatasi 100%
        fill.style.width = `${Math.min(100, (remaining / 180) * 100)}%`;
        fill.dataset.ghostExpiry = timer.dataset.ghostExpiry;
        bar.appendChild(fill);

        item.append(who, timer, bar);
        list.appendChild(item);
    });
    knownGhostPlayerIds = currentIds;
}

/** Perbarui semua hitung mundur Ghost Mode tiap detik tanpa menunggu refresh 4 dtk. */
function tickGhostCountdowns() {
    const now = Date.now();
    document.querySelectorAll('[data-ghost-expiry]').forEach(el => {
        const remaining = Math.max(0, Math.ceil((Number(el.dataset.ghostExpiry) - now) / 1000));
        if (el.tagName === 'I') {
            el.style.width = `${Math.min(100, (remaining / 180) * 100)}%`;
        } else if (el.classList.contains('ghost-status')) {
            el.textContent = remaining > 0 ? `👻 GHOST MODE · ${formatMmSs(remaining)}` : 'ALIVE';
        } else {
            el.textContent = remaining > 0 ? formatMmSs(remaining) : 'BERAKHIR';
        }
    });
}
setInterval(tickGhostCountdowns, 1000);

// ==============================
// TEAM RENDER
// ==============================

function renderTeam(containerId, countId, team, color, healthMap = new Map()) {
    const container = document.getElementById(containerId);
    const count = document.getElementById(countId);

    if (!container) return;

    const list = team?.players || [];

    if (count) count.textContent = `${list.length} PLAYERS`;
    container.innerHTML = '';

    const empty = container.parentElement?.querySelector('.empty');

    if (empty) {
        empty.style.display = list.length ? 'none' : 'block';
    }

    list.forEach(item => {
        const player = item.player;
        if (!player) return;

        const health = healthMap.get(player.id);

        const hp = health?.current_health ?? 100;
        const maxHp = health?.max_health ?? 100;

        const percentage = maxHp > 0
            ? Math.max(0, Math.min(100, (hp / maxHp) * 100))
            : 0;

        const eliminated = health?.is_eliminated ?? false;
        const healing = (health?.is_healing || health?.is_pose_healing) ?? false;
        const ghostSeconds = ghostRemainingSeconds(health);
        const ghost = !eliminated && ghostSeconds > 0;

        const hpColor = eliminated
            ? 'var(--red)'
            : percentage > 50
                ? 'var(--lime)'
                : percentage > 20
                    ? '#000000'
                    : 'var(--red)';

        const card = document.createElement('div');

        card.style.cssText = `
            border:1px solid var(--line);
            padding:12px;
            margin-top:9px;
            border-left:3px solid ${color};
            background:#0d151e;
        `;
        if (ghost) card.classList.add('player-card-ghost');

        const name = document.createElement('strong');
        name.textContent = player.full_name || player.username;
        name.style.cssText = 'display:block;font-size:12px';

        const meta = document.createElement('small');
        meta.textContent = `ID #${player.player_number ?? '-'} · @${player.username} · ${item.player_status || 'joined'}`;
        meta.style.cssText = `
            display:block;
            color:var(--muted);
            font:9px DM Mono,monospace;
            margin-top:5px;
        `;

        const hpInfo = document.createElement('div');
        hpInfo.style.cssText = `
            display:flex;
            justify-content:space-between;
            margin-top:12px;
            font:10px DM Mono,monospace;
        `;

        const hpLabel = document.createElement('span');
        hpLabel.textContent = 'HEALTH POINT';

        const hpValue = document.createElement('strong');
        hpValue.textContent = `${hp} / ${maxHp} HP`;
        hpValue.style.color = hpColor;

        hpInfo.append(hpLabel, hpValue);

        const hpBackground = document.createElement('div');
        hpBackground.style.cssText = `
            height:8px;
            background:#26313d;
            border-radius:10px;
            overflow:hidden;
            margin-top:7px;
        `;

        const hpBar = document.createElement('div');
        hpBar.style.cssText = `
            width:${percentage}%;
            height:100%;
            background:${hpColor};
            border-radius:10px;
            transition:width .3s ease;
        `;

        hpBackground.appendChild(hpBar);

        const status = document.createElement('small');

        status.textContent = eliminated
            ? 'ELIMINATED'
            : ghost
                ? `👻 GHOST MODE · ${formatMmSs(ghostSeconds)}`
                : healing
                    ? (health?.is_pose_healing ? 'POSE HEALING DI BASE' : 'HEALING')
                    : 'ALIVE';
        if (ghost) {
            status.classList.add('ghost-status');
            status.dataset.ghostExpiry = String(ghostExpiryMs(health));
        }

        status.style.cssText = `
            display:block;
            margin-top:8px;
            font:10px DM Mono,monospace;
            font-weight:bold;
            color:${eliminated ? 'var(--red)' : ghost ? '#55cdff' : healing ? '#000000' : 'var(--lime)'};
        `;

        card.append(name, meta, hpInfo, hpBackground, status);
        container.appendChild(card);
    });
}

// Bar HP base per tim (data dari /api/matches/{id}/health -> bases)
function buildTeamBaseHp(base) {
    if (!base || base.base_health === null || base.base_health === undefined) return null;

    const max = Number(base.base_max_health) || 300;
    const hp = Math.max(0, Number(base.base_health) || 0);
    const percent = Math.max(0, Math.min(100, (hp / max) * 100));
    const destroyed = Boolean(base.destroyed) || hp <= 0;

    const wrap = document.createElement('div');
    wrap.className = 'team-base-hp' + (destroyed ? ' is-destroyed' : percent <= 30 ? ' is-low' : '');

    const info = document.createElement('div');
    info.className = 'team-base-info';
    const label = document.createElement('span');
    label.textContent = 'BASE HP';
    const value = document.createElement('strong');
    value.textContent = destroyed ? 'HANCUR' : `${hp} / ${max}`;
    info.append(label, value);

    const track = document.createElement('div');
    track.className = 'team-base-track';
    const fill = document.createElement('div');
    fill.className = 'team-base-fill';
    fill.style.width = `${percent}%`;
    track.appendChild(fill);

    wrap.append(info, track);
    return wrap;
}

function renderDynamicTeams(teams = [], healthMap = new Map(), bases = []) {
    const baseMap = new Map((bases || []).map(base => [String(base.team_code || '').toUpperCase(), base]));
    const grid = document.getElementById('teamPanels');
    if (!grid) return;
    grid.innerHTML = '';

    if (!teams.length) {
        grid.innerHTML = '<div class="chart-empty">Belum ada konfigurasi tim untuk pertandingan ini.</div>';
        return;
    }

    teams.forEach((team, index) => {
        const color = team.team_color || '#94A3B8';
        const code = team.team_code || `TEAM-${index + 1}`;
        const name = team.team_name || `${code} TEAM`;
        const panel = document.createElement('article');
        panel.className = 'team-panel';
        panel.style.setProperty('--team-color', color);

        const heading = document.createElement('div');
        heading.className = 'team-title';
        const emblem = document.createElement('span');
        emblem.textContent = code.slice(0, 1);
        const identity = document.createElement('div');
        const faction = document.createElement('small');
        faction.textContent = `FACTION ${String(index + 1).padStart(2, '0')}`;
        const title = document.createElement('h2');
        title.textContent = name.toUpperCase();
        identity.append(faction, title);
        const count = document.createElement('b');
        const current = Number(team.total ?? team.players?.length ?? 0);
        const capacity = Number(team.capacity ?? 0);
        count.textContent = `${current}/${capacity || '—'} PLAYERS`;
        heading.append(emblem, identity, count);

        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'Belum ada pemain terhubung';
        const players = document.createElement('div');
        players.id = `teamPlayers-${code.replace(/[^a-z0-9_-]/gi, '-')}`;
        const baseHp = buildTeamBaseHp(baseMap.get(String(code).toUpperCase()));
        panel.append(heading);
        if (baseHp) panel.append(baseHp);
        panel.append(empty, players);
        grid.appendChild(panel);
        renderTeam(players.id, null, team, color, healthMap);
    });
}

function renderTeamMobility(analyticsPlayers = [], teams = []) {
    const stats = document.getElementById('teamMobilityStats');
    const bars = document.getElementById('teamMobilityBars');
    if (!stats || !bars) return;

    const distanceByTeam = new Map(teams.map(team => [team.team_code, 0]));
    analyticsPlayers.forEach(player => {
        const code = player.team_code || '-';
        distanceByTeam.set(code, (distanceByTeam.get(code) || 0) + Number(player.distance_meters || 0));
    });
    const total = [...distanceByTeam.values()].reduce((sum, value) => sum + value, 0);
    const totalEl = document.getElementById('totalArenaDistance');
    if (totalEl) totalEl.textContent = `TOTAL: ${total.toFixed(2)} m`;
    stats.innerHTML = '';
    bars.innerHTML = '';

    teams.forEach(team => {
        const distance = distanceByTeam.get(team.team_code) || 0;
        const color = team.team_color || '#94A3B8';
        const line = document.createElement('div');
        line.className = 'mobility-team-stat';
        const label = document.createElement('span');
        label.textContent = team.team_name || team.team_code;
        label.style.color = color;
        const value = document.createElement('strong');
        value.textContent = `${distance.toFixed(2)} m`;
        line.append(label, value);
        stats.appendChild(line);

        const segment = document.createElement('div');
        segment.className = 'dynamic-mobility-segment';
        segment.style.background = color;
        segment.style.width = `${total > 0 ? (distance / total) * 100 : 100 / Math.max(teams.length, 1)}%`;
        segment.title = `${team.team_name || team.team_code}: ${distance.toFixed(2)} m`;
        bars.appendChild(segment);
    });
}

// ==============================
// MAP PLAYER DOTS & OVERALL DISTANCE
// ==============================

// ==============================
// BASE MARKERS (koordinat dari server)
// ==============================

function applyAdminBases(matchId, bases = []) {
    if (adminBasesMatchId !== matchId) {
        adminBasesMatchId = matchId;
        adminBases = new Map();
        adminBasesSig = '';
    }
    const next = new Map();
    (bases || []).forEach(b => {
        const lat = Number(b.base_latitude);
        const lng = Number(b.base_longitude);
        if (b.base_latitude == null || b.base_longitude == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
        next.set(String(b.team_code || '').toUpperCase(), {
            lat, lng,
            hp: b.base_health,
            maxHp: b.base_max_health || 300,
            destroyed: Boolean(b.destroyed) || (b.base_health != null && b.base_health <= 0)
        });
    });
    const sig = JSON.stringify([...next.entries()]);
    const changed = sig !== adminBasesSig;
    adminBases = next;
    adminBasesSig = sig;
    return changed;
}

function renderBaseMarkers(teams = lastMapTeams) {
    if (!tacticalMap || !baseMarkersLayer) return;
    baseMarkersLayer.clearLayers();
    (teams || []).forEach(team => {
        const code = String(team.team_code || '').toUpperCase();
        const base = adminBases.get(code);
        if (!base) return;   // tim ini belum menentukan lokasi base
        const color = team.team_color || '#94A3B8';
        const icon = L.divIcon({
            className: '',
            html: `<div class="base-square-marker" style="border-color:${color};color:${color};${base.destroyed ? 'opacity:.45;' : ''}">${code.slice(0, 1)}</div>`,
            iconSize: [18, 18],
            iconAnchor: [9, 9]
        });
        const hpTxt = base.destroyed ? 'HANCUR' : (base.hp != null ? `${Math.max(0, base.hp)} / ${base.maxHp}` : '-');
        L.marker([base.lat, base.lng], { icon }).addTo(baseMarkersLayer)
            .bindPopup(`<strong style="color:${color};">${team.team_name || code} BASE</strong><br><span>HP: ${hpTxt}</span><br><small style="color:#8b949e;">${base.lat.toFixed(5)}, ${base.lng.toFixed(5)}</small>`);
    });
}

/** Sinkron cepat (2 dtk) khusus base, agar peta langsung berubah begitu pemain #1 menentukan lokasi base. */
async function syncBaseLocations() {
    if (baseSyncBusy || !selectedMatchId || activeViewMode === 'summary' || !tacticalMap) return;
    const matchId = selectedMatchId;
    baseSyncBusy = true;
    try {
        const res = await api(`/api/matches/${matchId}/bases`);
        if (matchId !== selectedMatchId) return;
        const hadAny = adminBases.size;
        if (applyAdminBases(matchId, res.bases || [])) {
            renderBaseMarkers();
            // Base pertama muncul: arahkan peta ke sana bila belum ada GPS pemain untuk auto-zoom
            if (!hadAny && adminBases.size && !hasAutoZoomedFirstGps) {
                const first = [...adminBases.values()][0];
                tacticalMap.setView([first.lat, first.lng], 18);
            }
        }
    } catch (e) {
        /* diam: refreshDashboard tetap menjadi sumber utama */
    } finally {
        baseSyncBusy = false;
    }
}

// ==============================
// QR UPGRADE STATIONS (GPS dari HP penjaga, halaman /gps-qrcode/)
// ==============================

let qrStationsBusy = false;
let qrStationsMatchId = null;
const qrStationMarkers = new Map();   // station_id -> L.Marker (dipertahankan agar kedipan tidak ter-reset)

function qrStationIcon(stale) {
    return L.divIcon({
        className: '',
        html: `<div class="qr-station-marker${stale ? ' stale' : ''}">⬆</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13]
    });
}

function escapeQrHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function clearQrStations() {
    if (qrStationsLayer) qrStationsLayer.clearLayers();
    qrStationMarkers.clear();
}

/** Sinkron cepat (3 dtk) posisi stasiun QR upgrade senjata ke peta taktis. */
async function syncQrStations() {
    if (qrStationsBusy || !tacticalMap || !qrStationsLayer) return;
    if (!selectedMatchId || activeViewMode === 'summary') {
        clearQrStations();
        return;
    }
    const matchId = selectedMatchId;
    qrStationsBusy = true;
    try {
        const res = await api(`/api/matches/${matchId}/gps-qrcode`);
        if (matchId !== selectedMatchId) return;
        if (qrStationsMatchId !== matchId) {
            qrStationsMatchId = matchId;
            clearQrStations();
        }
        const seen = new Set();
        const now = Date.now();
        (res.stations || []).forEach(st => {
            const lat = Number(st.latitude), lng = Number(st.longitude);
            if (st.active === false || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
            const age = now - new Date(st.updated_at).getTime();
            if (Number.isFinite(age) && age > 120000) return;
            const ageSec = Number.isFinite(age) ? Math.max(0, Math.round(age / 1000)) : 0;
            const stale = Number.isFinite(age) && age > 30000;
            const id = String(st.station_id);
            const popup =
                `<strong style="color:#ffb020;">${escapeQrHtml(st.station_name || 'QR UPGRADE')}</strong><br>` +
                `<span>QR UPGRADE SENJATA</span><br>` +
                `<small style="color:#8b949e;">±${Math.round(st.accuracy || 0)} m · ${ageSec} dtk lalu<br>${lat.toFixed(5)}, ${lng.toFixed(5)}</small>`;
            seen.add(id);
            let m = qrStationMarkers.get(id);
            if (!m) {
                m = L.marker([lat, lng], { icon: qrStationIcon(stale), zIndexOffset: 300 })
                    .addTo(qrStationsLayer)
                    .bindPopup(popup);
                m._stale = stale;
                qrStationMarkers.set(id, m);
            } else {
                m.setLatLng([lat, lng]);
                if (m._stale !== stale) { m.setIcon(qrStationIcon(stale)); m._stale = stale; }
                m.setPopupContent(popup);
            }
        });
        for (const [id, m] of qrStationMarkers) {
            if (!seen.has(id)) { qrStationsLayer.removeLayer(m); qrStationMarkers.delete(id); }
        }
    } catch (e) {
        /* diam: jangan ganggu dashboard bila endpoint belum tersedia */
    } finally {
        qrStationsBusy = false;
    }
}

function renderFieldMapAndTelemetry(match, healthPlayers = [], analyticsPlayers = [], events = [], teams = []) {
    const activeUnitsEl = document.getElementById('activeUnitsVal');
    const overallBaseEl = document.getElementById('overallBaseVal');

    const analyticsMap = new Map(analyticsPlayers.map(p => [p.player_id, p]));

    const gpsMap = new Map();
    let earliestGpsEvent = null;

    for (const ev of events) {
        if (ev.event_type === 'player_movement' && ev.actor_player_id) {
            const ed = ev.event_data || {};
            const lat = Number(ed.lat ?? ed.latitude);
            const lng = Number(ed.lng ?? ed.longitude);
            if (!Number.isNaN(lat) && !Number.isNaN(lng) && lat !== 0 && lng !== 0) {
                if (!gpsMap.has(ev.actor_player_id)) {
                    gpsMap.set(ev.actor_player_id, { lat, lng });
                }
                if (
                    !earliestGpsEvent ||
                    new Date(ev.created_at || 0).getTime() < new Date(earliestGpsEvent.created_at || 0).getTime()
                ) {
                    earliestGpsEvent = { lat, lng, created_at: ev.created_at };
                }
            }
        }
    }

    if (tacticalMap && playerMarkersLayer) {
        tacticalMap.invalidateSize();

        if (!hasAutoZoomedFirstGps && earliestGpsEvent) {
            hasAutoZoomedFirstGps = true;
            firstGpsCoords = [earliestGpsEvent.lat, earliestGpsEvent.lng];
            tacticalMap.setView(firstGpsCoords, 18);
        }

        playerMarkersLayer.clearLayers();
        lastMapTeams = teams;
        renderBaseMarkers(teams);

        healthPlayers.forEach((p, idx) => {
            const stats = analyticsMap.get(p.player_id) || {};
            const dist = Number(stats.distance_meters ?? 0);
            const teamIndex = Math.max(0, teams.findIndex(team => team.team_code === p.team_code));
            const teamInfo = teams[teamIndex] || {};
            const teamColor = teamInfo.team_color || '#94A3B8';
            const angle = (Math.PI * 2 * teamIndex) / Math.max(teams.length, 1);

            let coords;
            let posLabel;

            if (gpsMap.has(p.player_id)) {
                const g = gpsMap.get(p.player_id);
                coords = [g.lat, g.lng];
                posLabel = `GPS LIVE (${g.lat.toFixed(5)}, ${g.lng.toFixed(5)})`;
            } else {
                const radius = 0.00035 + Math.min(0.00035, dist / 100000);
                const spread = ((idx % 4) - 1.5) * 0.00012;
                coords = [ARENA_CENTER[0] + Math.sin(angle) * radius + spread, ARENA_CENTER[1] + Math.cos(angle) * radius];
                posLabel = `${teamInfo.team_name || p.team_code || 'TEAM'} · ESTIMATED POSITION`;
            }

            const isGhost = ghostRemainingSeconds(p) > 0;

            const dotClasses = [
                'player-dot-marker',
                p.is_eliminated ? 'eliminated' : '',
                isGhost ? 'ghost' : ''
            ].filter(Boolean).join(' ');

            const dotIcon = L.divIcon({
                className: '',
                html: `<div class="${dotClasses}" style="background:${p.is_eliminated ? '#5c6773' : teamColor};color:${teamColor};"></div>`,
                iconSize: [16, 16],
                iconAnchor: [8, 8]
            });

            const playerName = p.full_name || p.username || 'Player';
            const popupHtml = `
                <div style="min-width:150px;">
                    <strong style="color:${teamColor};">${playerName}</strong><br>
                    <span>TIM: ${p.team_code} · HP: ${p.current_health ?? 100}/${p.max_health ?? 100}</span><br>
                    <span>JARAK TEMPUH: <b>${dist.toFixed(2)} m</b></span><br>
                    ${isGhost ? `<span style="color:#55cdff;font-weight:bold;">👻 GHOST MODE · ${formatMmSs(ghostRemainingSeconds(p))}</span><br>` : ''}
                    <small style="color:#8b949e;">${posLabel}</small>
                </div>
            `;

            L.marker(coords, { icon: dotIcon })
                .bindTooltip(`${isGhost ? '👻 ' : ''}#${p.player_number ?? '-'} ${playerName}`, {
                    permanent: true,
                    direction: 'top',
                    offset: [0, -8],
                    className: 'player-map-label'
                })
                .bindPopup(popupHtml)
                .addTo(playerMarkersLayer);
        });
    }

    const aliveUnits = healthPlayers.filter(p => !p.is_eliminated).length;
    if (activeUnitsEl) {
        activeUnitsEl.textContent = `${aliveUnits} / ${healthPlayers.length} ACTIVE`;
    }

    if (overallBaseEl) {
        if (match?.winner_team_code) {
            overallBaseEl.textContent = `${match.winner_team_code} VICTORY`;
            overallBaseEl.style.color = 'var(--lime)';
        } else if (match?.status === 'active') {
            overallBaseEl.textContent = 'ARENA ACTIVE';
            overallBaseEl.style.color = 'var(--lime)';
        } else {
            overallBaseEl.textContent = 'STANDBY';
            overallBaseEl.style.color = '';
        }
    }

    renderTeamMobility(analyticsPlayers, teams);
}

// ==============================
// MATCH STATUS
// ==============================

function renderRequireGunButton(requireGun, disabled = false) {
    currentRequireGun = requireGun !== false;
    if (!toggleRequireGunBtn) return;
    toggleRequireGunBtn.disabled = disabled;
    if (currentRequireGun) {
        toggleRequireGunBtn.textContent = 'PROP SENJATA: ON';
        toggleRequireGunBtn.style.borderColor = 'var(--lime)';
        toggleRequireGunBtn.style.color = 'var(--lime)';
        toggleRequireGunBtn.style.background = 'rgba(163, 230, 53, 0.12)';
    } else {
        toggleRequireGunBtn.textContent = 'PROP SENJATA: OFF';
        toggleRequireGunBtn.style.borderColor = '#000000';
        toggleRequireGunBtn.style.color = '#000000';
        toggleRequireGunBtn.style.background = 'rgba(0, 0, 0, 0.12)';
    }
}

function renderMatch(match) {
    currentMatch = match;

    const mapStatus = document.querySelector('#map .map-status');

    if (!match) {
        if (state) state.textContent = 'NO MATCH DATA';
        if (start) start.disabled = true;
        if (stop) stop.disabled = true;
        renderRequireGunButton(true, true);
        if (mapStatus) mapStatus.textContent = 'AWAITING DATA';
        return;
    }

    if (match.require_gun !== undefined) {
        renderRequireGunButton(Boolean(match.require_gun), match.status === 'completed');
    } else {
        renderRequireGunButton(currentRequireGun, match.status === 'completed');
    }

    if (state) {
        state.textContent = `${match.match_name} · ${match.status.toUpperCase()}`;
    }

    if (start) {
        start.disabled = match.status !== 'waiting';
    }

    if (stop) {
        stop.disabled = match.status !== 'active';
    }

    if (mapStatus) {
        mapStatus.textContent = match.status === 'active'
            ? 'LIVE TRACKING'
            : match.status === 'completed'
                ? 'MATCH COMPLETED'
                : 'WAITING LOBBY';
    }
}

// ==============================
// EVENT LOG
// ==============================
function formatEventLogMessage(event, playerNameMap = new Map()) {
    const actorName = (playerNameMap.get(event.actor_player_id) || '').trim();
    const targetName = (playerNameMap.get(event.target_player_id) || '').trim();
    let text = String(event.description || event.event_type || 'Aktivitas pertandingan').trim();

    if (actorName) {
        if (/^pemain\b/i.test(text)) {
            text = text.replace(/^pemain\b\s*/i, `${actorName} `);
        } else if (/\bpemain\b/i.test(text)) {
            text = text.replace(/\bpemain\b/gi, actorName);
        }

        // Pastikan setelah nama player di awal kalimat selalu ada tepat 1 spasi
        if (text.startsWith(actorName) && text.length > actorName.length) {
            const afterName = text.slice(actorName.length);
            text = `${actorName} ${afterName.trimStart()}`;
        }
    }

    if (targetName && /\btarget\b/i.test(text)) {
        text = text.replace(/\btarget\b/gi, targetName);
    }

    return text;
}

function renderEventLog(events = [], playerNameMap = new Map()) {
    const container = document.getElementById('logList');
    const emptyEl = document.getElementById('logEmpty');
    const countTag = document.getElementById('eventCountTag');

    // Semua aktivitas masuk kecuali GPS (player_movement)
    const filteredEvents = (events || []).filter(
        event => event.event_type !== 'player_movement'
    );

    if (countTag) {
        countTag.textContent = `${filteredEvents.length} EVENTS`;
    }

    if (!container) return;

    container.innerHTML = '';

    if (emptyEl) {
        emptyEl.style.display = filteredEvents.length ? 'none' : 'block';
    }

    if (!filteredEvents.length) return;

    filteredEvents.forEach(event => {
        const item = document.createElement('div');
        item.className = 'log-item';

        const time = event.created_at
            ? new Date(event.created_at).toLocaleTimeString('id-ID', {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit'
            })
            : '--:--:--';

            const timestamp = document.createElement('small');
            timestamp.textContent = time;
    
            const message = document.createElement('span');
            message.style.marginLeft = '8px';
            message.textContent = formatEventLogMessage(event, playerNameMap);

        item.append(timestamp, message);
        container.appendChild(item);
    });
}

// ==============================
// PLAYER ANALYTICS
// ==============================

function renderPlayerAnalytics(players = [], teams = []) {
    const container = document.getElementById('playerAnalyticsList');
    const status = document.getElementById('analyticsStatus');

    if (!container) return;

    container.innerHTML = '';

    if (!players.length) {
        container.innerHTML = `
            <div class="chart-empty">
                Belum ada data statistik pemain.
            </div>
        `;

        if (status) status.textContent = 'NO DATA';
        return;
    }

    if (status) {
        status.textContent = `${players.length} PLAYERS`;
    }

    players.forEach(player => {
        const card = document.createElement('div');
        card.className = 'player-analytics-card';

        const teamInfo = teams.find(team => team.team_code === player.team_code) || {};
        const teamColor = teamInfo.team_color || '#94A3B8';

        const heading = document.createElement('div');
        heading.className = 'player-analytics-heading';

        const identity = document.createElement('div');

        const name = document.createElement('strong');
        name.textContent = player.full_name || player.username || 'Unknown Player';

        const username = document.createElement('small');
        username.textContent = `ID #${player.player_number ?? '-'} · @${player.username || '-'}`;

        identity.append(name, username);

        const team = document.createElement('span');
        team.className = 'player-team-tag';
        team.style.color = teamColor;
        team.textContent = teamInfo.team_name || player.team_code || player.team || '-';

        heading.append(identity, team);

        const metrics = [
            ['TOTAL TEMBAKAN', player.total_shots ?? 0],
            ['HIT GIVEN', player.total_hit_given ?? 0],
            ['HIT RECEIVED', player.total_hit_received ?? 0],
            ['AKURASI', `${player.accuracy_percent ?? 0}%`],
            ['TOTAL HEAL', player.total_heal ?? 0],
            [
                'JARAK TEMPUH',
                `${Number(player.distance_meters ?? 0).toFixed(2)} m`
            ]
        ];

        const grid = document.createElement('div');
        grid.className = 'player-metrics-grid';

        metrics.forEach(([label, value]) => {
            const metric = document.createElement('div');
            metric.className = 'player-metric';

            const metricLabel = document.createElement('small');
            metricLabel.textContent = label;

            const metricValue = document.createElement('strong');
            metricValue.textContent = String(value);

            metric.append(metricLabel, metricValue);
            grid.appendChild(metric);
        });

        card.append(heading, grid);
        container.appendChild(card);
    });
}

// ==============================
// CLEAR DASHBOARD
// ==============================

function clearDashboard() {
    renderGhostWatch([], [], [], null);
    renderDynamicTeams([]);
    renderTeamMobility([], []);
    renderFieldMapAndTelemetry(null, [], [], [], []);
    renderPlayerAnalytics([]);
    renderEventLog([]);
}

// ==============================
// REFRESH DASHBOARD & BROWSE LIST
// ==============================

let adminRefreshTick = 0;
let cachedHistoryMatches = [];
const cachedAdminEventsByMatch = new Map();

function mergeAdminMatchEvents(matchId, incomingEvents) {
    let cache = cachedAdminEventsByMatch.get(matchId);
    if (!cache) {
        cache = { nonGpsById: new Map(), gpsByPlayer: new Map(), lastTs: null };
        cachedAdminEventsByMatch.set(matchId, cache);
    }
    for (const ev of (incomingEvents || [])) {
        if (!ev) continue;
        if (ev.event_type === 'player_movement') {
            if (ev.actor_player_id) {
                const prev = cache.gpsByPlayer.get(ev.actor_player_id);
                if (!prev || (ev.created_at && (!prev.created_at || ev.created_at > prev.created_at))) {
                    cache.gpsByPlayer.set(ev.actor_player_id, ev);
                }
            }
            continue;
        }
        if (ev.id) cache.nonGpsById.set(ev.id, ev);
        if (ev.created_at && (!cache.lastTs || ev.created_at > cache.lastTs)) {
            cache.lastTs = ev.created_at;
        }
    }
    const nonGps = [...cache.nonGpsById.values()].sort((a, b) =>
        String(b.created_at || '').localeCompare(String(a.created_at || ''))
    );
    return nonGps.concat([...cache.gpsByPlayer.values()]);
}

async function refreshDashboard() {
    try {
        const tick = adminRefreshTick++;
        const runSlowPoll = (tick % 2 === 0);

        if (runSlowPoll) {
            api(`/api/referee-cam/status/${encodeURIComponent(getActiveCameraMatchId())}`)
                .then(camStatus => {
                    const slots = Object.values(camStatus.slots || {});
                    const onlineCount = slots.filter(s => s.online).length;
                    setSystemCamera(
                        onlineCount,
                        onlineCount > 0 ? `${onlineCount} kamera wasit aktif` : 'Belum ada stream kamera'
                    );
                })
                .catch(() => {});
        }

        const [currentRes, allMatchesRes] = await Promise.allSettled([
            api('/api/matches/current'),
            runSlowPoll ? api('/api/matches/history') : Promise.resolve(null)
        ]);

        if (currentRes.status === 'rejected') {
            throw currentRes.reason;
        }

        setSystemDatabase(true, 'Supabase PostgreSQL terhubung');

        const matchMap = new Map();
        const currentData = currentRes.value?.data;
        if (currentData && currentData.id) {
            matchMap.set(currentData.id, currentData);
        }

        if (allMatchesRes.status === 'fulfilled' && allMatchesRes.value) {
            // Endpoint /history mengembalikan { success, history: [...] }.
            cachedHistoryMatches = Array.isArray(allMatchesRes.value?.history)
                ? allMatchesRes.value.history
                : Array.isArray(allMatchesRes.value?.data)
                    ? allMatchesRes.value.data
                    : Array.isArray(allMatchesRes.value?.matches)
                        ? allMatchesRes.value.matches
                        : Array.isArray(allMatchesRes.value)
                            ? allMatchesRes.value
                            : [];
        }

        cachedHistoryMatches.forEach(m => {
                if (!m || !m.id) return;
                // Gabungkan data /history ke record /current agar team_stats dari
                // history tidak hilang ketika keduanya merujuk match yang sama.
                matchMap.set(m.id, { ...(matchMap.get(m.id) || {}), ...m });
            });

        browsedMatches = [...matchMap.values()];

        const activeMatch = (selectedMatchId && matchMap.get(selectedMatchId))
            || currentData
            || null;

            if (activeMatch && activeMatch.id) {
                const needWorkspaceData = Boolean(selectedMatchId && activeViewMode !== 'summary');
                const eventCache = cachedAdminEventsByMatch.get(activeMatch.id);
                const eventQs = eventCache?.lastTs
                    ? `limit=200&since=${encodeURIComponent(eventCache.lastTs)}`
                    : 'limit=500';
                const [lobbyResult, healthResult, eventResult] = await Promise.all([
                    api(`/api/matches/${activeMatch.id}/lobby`),
                    needWorkspaceData ? api(`/api/matches/${activeMatch.id}/health`) : Promise.resolve({ players: [], bases: [] }),
                    needWorkspaceData ? api(`/api/matches/${activeMatch.id}/events?${eventQs}`) : Promise.resolve({ events: [] })
                ]);

            // Lobby merupakan sumber kondisi anggota tim terkini untuk match yang sedang dibuka.
            const liveTeams = Array.isArray(lobbyResult.lobby?.teams) ? lobbyResult.lobby.teams : [];
            activeMatch.team_stats = liveTeams.map(team => ({
                team_id: team.id,
                team_code: team.team_code,
                team_name: team.team_name,
                team_color: team.team_color,
                total_players: Number(team.total ?? team.total_players ?? team.players?.length ?? 0),
                capacity: team.capacity
            }));
            activeMatch.total_players = Number(lobbyResult.lobby?.total_players ?? activeMatch.total_players ?? 0);
            activeMatch.red_players_count = activeMatch.team_stats.find(team => team.team_code === 'RED')?.total_players ?? 0;
            activeMatch.blue_players_count = activeMatch.team_stats.find(team => team.team_code === 'BLUE')?.total_players ?? 0;

            // Match Browse hanya menampilkan WAITING dan ACTIVE.
            // COMPLETED ditampilkan terpisah pada halaman Match History.
            renderMatchBrowseCards(browsedMatches);

            // Jika admin berada di halaman Match Browse atau Post-Match Summary, jangan masuk ke workspace aktif
            if (!selectedMatchId || activeViewMode === 'summary') {
                return;
            }

            // Jika match tiba-tiba berstatus completed, kunci workspace dan arahkan ke Post-Match Summary
            if ((activeMatch.status || '').toLowerCase() === 'completed') {
                await openPostMatchSummary(activeMatch);
                return;
            }

            renderMatch(activeMatch);
            api(`/api/matches/${activeMatch.id}/require-gun`)
                .then(res => renderRequireGunButton(res.require_gun, activeMatch.status === 'completed'))
                .catch(() => {});

            const healthPlayers = healthResult.players || [];
            const events = mergeAdminMatchEvents(activeMatch.id, eventResult.events || []);
            lastHealthFetchedAt = Date.now();
            applyAdminBases(activeMatch.id, healthResult.bases || []);

            const playerNameMap = new Map();
            (lobbyResult.lobby?.teams || []).forEach(team => {
                (team.players || []).forEach(entry => {
                    const p = entry.player;
                    if (p?.id) {
                        playerNameMap.set(
                            p.id,
                            (p.full_name || p.username || `Player #${p.player_number ?? '-'}`).trim()
                        );
                    }
                });
            });
            healthPlayers.forEach(p => {
                if (p?.player_id) {
                    playerNameMap.set(
                        p.player_id,
                        (p.full_name || p.username || `Player #${p.player_number ?? '-'}`).trim()
                    );
                }
            });

            renderEventLog(events, playerNameMap);

            const healthMap = new Map(
                healthPlayers.map(player => [
                    player.player_id,
                    player
                ])
            );

        const configuredTeams = lobbyResult.lobby?.teams || [];
        syncMatchCommsContext(activeMatch, configuredTeams);
        renderDynamicTeams(configuredTeams, healthMap, healthResult.bases || []);

            try {
                const analyticsResult = await api(
                    `/api/matches/${activeMatch.id}/analytics`
                );

                const analyticsPlayers = analyticsResult.players || [];
                renderPlayerAnalytics(analyticsPlayers, configuredTeams);
                renderFieldMapAndTelemetry(activeMatch, healthPlayers, analyticsPlayers, eventResult.events || [], configuredTeams);

            } catch (analyticsError) {
                console.error('PLAYER ANALYTICS ERROR:', analyticsError);
                renderFieldMapAndTelemetry(activeMatch, healthPlayers, [], eventResult.events || [], configuredTeams);

                const status = document.getElementById('analyticsStatus');
                const container = document.getElementById('playerAnalyticsList');

                if (status) status.textContent = 'ANALYTICS ERROR';

                if (container) {
                    container.innerHTML = `
                        <div class="chart-empty">
                            Gagal memuat Player Analytics.
                        </div>
                    `;
                }
            }
        } else {
            renderMatchBrowseCards(browsedMatches);
            if (activeViewMode !== 'summary') {
                renderMatch(null);
                clearDashboard();
            }
        }

    } catch (error) {
        console.error('DASHBOARD ERROR:', error);

        setSystemDatabase(false, `API tidak dapat diakses: ${error.message}`);
        renderMatchBrowseCards([]);

        if (state) {
            state.textContent = 'BACKEND CONNECTION ERROR';
        }
    }
}

// ==============================
// START MATCH
// ==============================

if (start) {
    start.addEventListener('click', async () => {
        if (!currentMatch) return;

        start.disabled = true;

        try {
            await api(
                `/api/admin/matches/${currentMatch.id}/start`,
                { method: 'POST' }
            );

            await refreshDashboard();

        } catch (error) {
            alert(`Gagal memulai pertandingan: ${error.message}`);
            await refreshDashboard();
        }
    });
}

// ==============================
// END MATCH -> FULL PAGE POST-MATCH SUMMARY & LOCK OVERVIEW / CAMERA
// ==============================

if (stop) {
    stop.addEventListener('click', async () => {
        if (!currentMatch) return;

        const confirmed = confirm(
            'Akhiri pertandingan sekarang?\n\n' +
            'Setelah diakhiri, kamu akan diarahkan ke halaman Statistik Akhir Tim dan tidak bisa kembali ke Overview maupun Camera.'
        );

        if (!confirmed) return;

        const endedMatchSnapshot = { ...currentMatch, status: 'completed' };
        stop.disabled = true;

        try {
            const endResult = await api(
                `/api/admin/matches/${endedMatchSnapshot.id}/end`,
                { method: 'POST' }
            );

            const finalizedMatch = {
                ...endedMatchSnapshot,
                ...(endResult?.data || endResult?.match || {}),
                status: 'completed'
            };

            await openPostMatchSummary(finalizedMatch);
            refreshDashboard();

        } catch (error) {
            alert(`Gagal mengakhiri pertandingan: ${error.message}`);
            await refreshDashboard();
        }
    });
}

if (toggleRequireGunBtn) {
    toggleRequireGunBtn.addEventListener('click', async () => {
        if (!currentMatch) return;
        const nextValue = !currentRequireGun;
        toggleRequireGunBtn.disabled = true;
        try {
            const res = await api(`/api/matches/${currentMatch.id}/require-gun`, {
                method: 'POST',
                body: JSON.stringify({ require_gun: nextValue })
            });
            const updated = res.require_gun !== undefined ? Boolean(res.require_gun) : nextValue;
            currentMatch.require_gun = updated;
            renderRequireGunButton(updated, currentMatch.status === 'completed');
        } catch (error) {
            alert(`Gagal mengubah aturan prop senjata: ${error.message}`);
            renderRequireGunButton(currentRequireGun, currentMatch.status === 'completed');
        }
    });
}

// ==============================
// DELETE ALL MATCH DATA
// ==============================

if (deleteAllBtn) {
    deleteAllBtn.addEventListener('click', async () => {
        const confirmed = confirm(
            'PERINGATAN!\n\n' +
            'Apakah kamu yakin ingin menghapus SELURUH DATA PERTANDINGAN?\n\n' +
            'Data yang akan dihapus:\n' +
            '- Riwayat pertandingan\n' +
            '- Data pemain dalam pertandingan\n' +
            '- Event log\n' +
            '- Statistik pertandingan\n\n' +
            'Akun pemain dan data tim TIDAK akan dihapus.\n\n' +
            'Tindakan ini tidak dapat dibatalkan.'
        );

        if (!confirmed) return;

        deleteAllBtn.disabled = true;
        deleteAllBtn.textContent = 'DELETING...';

        try {
            const result = await api('/api/admin/matches/all', {
                method: 'DELETE'
            });

            currentMatch = null;
            selectedMatchId = null;

            clearDashboard();
            renderMatch(null);
            exitToMatchBrowse();

            await refreshDashboard();

            alert(
                result.message ||
                'Seluruh data pertandingan berhasil dihapus.'
            );

        } catch (error) {
            console.error('DELETE ALL ERROR:', error);
            alert(`Gagal menghapus data pertandingan: ${error.message}`);

        } finally {
            deleteAllBtn.disabled = false;
            deleteAllBtn.textContent = '⌫ HAPUS ALL';
        }
    });
}

// ==============================
// MULTI-SCREEN REFEREE CAMERA MENU & LIVEKIT MONITOR
// ==============================

const CONFIRMED_CAMS_STORAGE_KEY = 'op_sby_confirmed_camera_slots';

const CAMERA_SLOT_META = {
    'red-1': { label: 'CAMERA 1 · RED TEAM', team: 'red' },
    'red-2': { label: 'CAMERA 2 · RED TEAM', team: 'red' },
    'blue-1': { label: 'CAMERA 1 · BLUE TEAM', team: 'blue' },
    'blue-2': { label: 'CAMERA 2 · BLUE TEAM', team: 'blue' },
    'green-1': { label: 'CAMERA 1 · GREEN TEAM', team: 'green' },
    'green-2': { label: 'CAMERA 2 · GREEN TEAM', team: 'green' },
    'black-1': { label: 'CAMERA 1 · BLACK TEAM', team: 'black' },
    'black-2': { label: 'CAMERA 2 · BLACK TEAM', team: 'black' }
};

// Map<slotId, { ws, lkRoom, tileEl, videoEl, statusEl, orientEl, overlayEl }>
const activeCameraFeeds = new Map();

function saveConfirmedSlotsToStorage() {
    try {
        localStorage.setItem(
            CONFIRMED_CAMS_STORAGE_KEY,
            JSON.stringify([...activeCameraFeeds.keys()])
        );
    } catch (err) {
        console.warn('Storage save error:', err);
    }
}

function getConfirmedSlotsFromStorage() {
    try {
        const raw = localStorage.getItem(CONFIRMED_CAMS_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(id => CAMERA_SLOT_META[id]) : [];
    } catch {
        return [];
    }
}

function syncCameraDropdownState() {
    const slotSelect = document.getElementById('cameraSlotSelect');
    const selectedText = document.getElementById('selectedCameraText');
    const confirmBtn = document.getElementById('confirmCameraBtn');
    if (!slotSelect) return;

    [...slotSelect.options].forEach(opt => {
        if (!opt.dataset.baseText) {
            opt.dataset.baseText = opt.textContent.trim();
        }
        const isAlreadySelected = activeCameraFeeds.has(opt.value);
        opt.disabled = isAlreadySelected;
        opt.textContent = isAlreadySelected
            ? `${opt.dataset.baseText} [SUDAH DIPILIH]`
            : opt.dataset.baseText;
    });

    let currentOpt = slotSelect.options[slotSelect.selectedIndex];
    if (!currentOpt || currentOpt.disabled) {
        const nextAvailableIdx = [...slotSelect.options].findIndex(o => !o.disabled);
        if (nextAvailableIdx !== -1) {
            slotSelect.selectedIndex = nextAvailableIdx;
            currentOpt = slotSelect.options[nextAvailableIdx];
        } else {
            currentOpt = null;
        }
    }

    if (currentOpt && !currentOpt.disabled) {
        if (selectedText) {
            selectedText.textContent = `Pilihan: ${currentOpt.dataset.baseText}`;
        }
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = '✓ CONFIRM CAMERA';
        }
    } else {
        if (selectedText) {
            selectedText.textContent = 'Semua 8 kamera sudah dipilih';
        }
        if (confirmBtn) {
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'SEMUA KAMERA AKTIF';
        }
    }
}

function switchAdminMenu(mode) {
    activeViewMode = mode;
    document.body.classList.remove('view-browse', 'view-summary', 'view-overview', 'view-camera');

    const navBrowse = document.getElementById('navBrowse');
    const navOverview = document.getElementById('navOverview');
    const navCamera = document.getElementById('navCamera');

    const browseViewEl = document.getElementById('browseView');
    const summaryViewEl = document.getElementById('matchSummaryView');
    const matchWorkspaceEl = document.getElementById('matchWorkspace');
    const overviewEl = document.getElementById('overview');
    const lowerGridEl = document.querySelector('.lower-grid');
    const cameraViewEl = document.getElementById('cameraView');
    const commsHostEl = document.getElementById('commsHostSection');

    [navBrowse, navOverview, navCamera].forEach(el => {
        if (el) el.classList.remove('active');
    });

    if (mode === 'summary') {
        document.body.classList.add('view-summary');
        if (browseViewEl) browseViewEl.style.display = 'none';
        if (matchWorkspaceEl) matchWorkspaceEl.style.display = 'none';
        if (commsHostEl) commsHostEl.style.display = 'none';
        if (summaryViewEl) summaryViewEl.style.display = 'block';
        return;
    }

    if (summaryViewEl) summaryViewEl.style.display = 'none';

    if (mode === 'browse' || !selectedMatchId) {
        activeViewMode = 'browse';
        document.body.classList.add('view-browse');
        if (navBrowse) navBrowse.classList.add('active');
        if (browseViewEl) browseViewEl.style.display = 'block';
        if (matchWorkspaceEl) matchWorkspaceEl.style.display = 'none';
        if (commsHostEl) commsHostEl.style.display = 'none';
        return;
    }

    if (browseViewEl) browseViewEl.style.display = 'none';
    if (matchWorkspaceEl) matchWorkspaceEl.style.display = 'block';

    if (mode === 'camera') {
        document.body.classList.add('view-camera');
        if (navCamera) navCamera.classList.add('active');
        if (overviewEl) overviewEl.style.display = 'none';
        if (lowerGridEl) lowerGridEl.style.display = 'none';
        if (commsHostEl) commsHostEl.style.display = 'none';
        if (cameraViewEl) cameraViewEl.style.display = 'flex';
    } else {
        document.body.classList.add('view-overview');
        if (navOverview) navOverview.classList.add('active');

        if (overviewEl) overviewEl.style.display = '';
        if (lowerGridEl) lowerGridEl.style.display = '';
        if (commsHostEl) commsHostEl.style.display = '';
        if (cameraViewEl) cameraViewEl.style.display = 'none';

        if (tacticalMap) {
            setTimeout(() => tacticalMap.invalidateSize(), 150);
        }
    }
}

function updateCameraGridLayout() {
    const gridEl = document.getElementById('cameraFeedsGrid');
    const emptyEl = document.getElementById('cameraGridEmpty');
    const countBadge = document.getElementById('activeScreenCountBadge');
    const count = activeCameraFeeds.size;

    if (countBadge) {
        countBadge.textContent = `${count} / 8 LAYAR AKTIF`;
    }

    if (emptyEl) {
        emptyEl.style.display = count === 0 ? 'block' : 'none';
    }

    if (gridEl) {
        gridEl.style.display = count === 0 ? 'none' : 'grid';
        gridEl.classList.toggle('multi-cam', count >= 2);

        if (count === 1) {
            gridEl.style.gridTemplateColumns = '1fr';
            gridEl.style.gridTemplateRows = '1fr';
        } else if (count === 2) {
            gridEl.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
            gridEl.style.gridTemplateRows = '1fr';
        } else if (count <= 4) {
            gridEl.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
            gridEl.style.gridTemplateRows = 'repeat(2, minmax(0, 1fr))';
        } else {
            gridEl.style.gridTemplateColumns = 'repeat(4, minmax(0, 1fr))';
            gridEl.style.gridTemplateRows = 'repeat(2, minmax(0, 1fr))';
        }
    }
}

function applyFeedOrientation(feed, forcedOrientation = null) {
    if (!feed || !feed.videoEl) return;
    let orientation = forcedOrientation;

    if (!orientation) {
        const vw = feed.videoEl.videoWidth || 0;
        const vh = feed.videoEl.videoHeight || 0;
        if (!vw || !vh) return;
        orientation = vw >= vh ? 'landscape' : 'portrait';
    }

    const isLandscape = orientation === 'landscape';
    feed.videoEl.classList.toggle('is-landscape', isLandscape);
    feed.videoEl.classList.toggle('is-portrait', !isLandscape);

    if (feed.orientEl) {
        feed.orientEl.textContent = isLandscape ? 'LANDSCAPE' : 'PORTRAIT';
    }
}

function setTileState(feed, statusText, isLive) {
    if (!feed) return;
    if (feed.statusEl) {
        feed.statusEl.textContent = statusText;
        feed.statusEl.classList.toggle('live', Boolean(isLive));
    }
    if (feed.overlayEl) {
        feed.overlayEl.style.display = isLive ? 'none' : 'flex';
    }
}

function removeCameraSlot(slotId, persist = true) {
    const feed = activeCameraFeeds.get(slotId);
    if (!feed) return;

    if (feed.lkRoom) {
        try { feed.lkRoom.disconnect(); } catch (_) {}
    }
    if (feed.ws) {
        try { feed.ws.close(); } catch (_) {}
    }
    if (feed.videoEl) {
        feed.videoEl.srcObject = null;
    }
    if (feed.tileEl) {
        feed.tileEl.remove();
    }

    activeCameraFeeds.delete(slotId);
    updateCameraGridLayout();
    syncCameraDropdownState();

    if (persist) {
        saveConfirmedSlotsToStorage();
    }
}

function getActiveCameraMatchId() {
    return String(selectedMatchId || currentMatch?.id || 'default').trim() || 'default';
}

async function connectAdminCameraLiveKit(slotId, feed) {
    if (typeof LivekitClient === 'undefined') {
        setTileState(feed, 'LIVEKIT SDK ERROR', false);
        return;
    }

    const camMatchId = feed.matchId || getActiveCameraMatchId();

    try {
        const tokenData = await api('/api/referee-cam/token', {
            method: 'POST',
            body: JSON.stringify({
                match_id: camMatchId,
                slot_id: slotId,
                role: 'admin'
            })
        });

        if (!activeCameraFeeds.has(slotId)) return;

        const { Room, RoomEvent, Track } = LivekitClient;
        const room = new Room({
            adaptiveStream: true,
            dynacast: true
        });
        feed.lkRoom = room;

        room.on(RoomEvent.TrackSubscribed, (track) => {
            if (track.kind === Track.Kind.Video && feed.videoEl) {
                track.attach(feed.videoEl);
                feed.videoEl.muted = true;
                feed.videoEl.playsInline = true;
                feed.videoEl.play().catch(() => {});
                setTileState(feed, 'LIVE', true);
                applyFeedOrientation(feed);
            }
        });

        room.on(RoomEvent.TrackUnsubscribed, (track) => {
            if (track.kind === Track.Kind.Video && feed.videoEl) {
                track.detach(feed.videoEl);
                feed.videoEl.srcObject = null;
                setTileState(feed, 'OFFLINE', false);
            }
        });

        room.on(RoomEvent.ParticipantDisconnected, (participant) => {
            if (String(participant?.identity || '').startsWith('referee-')) {
                if (feed.videoEl) feed.videoEl.srcObject = null;
                setTileState(feed, 'OFFLINE', false);
            }
        });

        room.on(RoomEvent.Disconnected, () => {
            if (activeCameraFeeds.has(slotId)) {
                setTileState(feed, 'DISCONNECTED', false);
            }
        });

        await room.connect(tokenData.url, tokenData.token);
        setTileState(feed, 'STANDBY · LIVEKIT', false);
    } catch (err) {
        console.error(`LiveKit Admin Camera error (${slotId}):`, err);
        setTileState(feed, 'LIVEKIT ERROR', false);
    }
}

function addOrReconnectCameraSlot(slotId, labelText, teamKey, persist = true) {
    const camMatchId = getActiveCameraMatchId();
    const existing = activeCameraFeeds.get(slotId);
    if (existing) {
        if (existing.matchId === camMatchId) {
            syncCameraDropdownState();
            return;
        }
        removeCameraSlot(slotId, false);
    }

    const gridEl = document.getElementById('cameraFeedsGrid');
    if (!gridEl) return;

    const tileEl = document.createElement('div');
    tileEl.className = 'cam-feed-tile';
    tileEl.dataset.slotId = slotId;

    tileEl.innerHTML = `
        <div class="cam-tile-header">
            <span class="camera-badge-pill team-${teamKey}">${labelText}</span>
            <div class="cam-tile-actions">
                <span class="cam-orient-tag">AUTO</span>
                <span class="cam-tile-status">CONNECTING...</span>
                <button type="button" class="btn-remove-cam" title="Tutup layar ini">✕</button>
            </div>
        </div>
        <div class="camera-screen-wrapper">
            <div class="camera-empty-overlay">
                <strong>${labelText}</strong>
                <span style="margin-top:4px;font-size:11px;">Menyambungkan ke server LiveKit kamera wasit...</span>
            </div>
            <video autoplay playsinline webkit-playsinline muted></video>
        </div>
    `;

    const videoEl = tileEl.querySelector('video');
    const statusEl = tileEl.querySelector('.cam-tile-status');
    const orientEl = tileEl.querySelector('.cam-orient-tag');
    const overlayEl = tileEl.querySelector('.camera-empty-overlay');
    const removeBtn = tileEl.querySelector('.btn-remove-cam');

    const feed = {
        ws: null,
        lkRoom: null,
        matchId: camMatchId,
        tileEl,
        videoEl,
        statusEl,
        orientEl,
        overlayEl
    };

    videoEl.addEventListener('loadedmetadata', () => applyFeedOrientation(feed));
    videoEl.addEventListener('resize', () => applyFeedOrientation(feed));

    removeBtn.addEventListener('click', () => {
        removeCameraSlot(slotId, true);
    });

    gridEl.appendChild(tileEl);
    activeCameraFeeds.set(slotId, feed);
    updateCameraGridLayout();
    syncCameraDropdownState();

    if (persist) {
        saveConfirmedSlotsToStorage();
    }

    const wsUrl = `${WS_BASE}/ws/referee-cam/${encodeURIComponent(camMatchId)}/${encodeURIComponent(slotId)}?role=admin`;
    const ws = new WebSocket(wsUrl);
    feed.ws = ws;

    ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'admin-ready', slot_id: slotId }));
    };

    ws.onmessage = (event) => {
        try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'orientation' && msg.orientation) {
                applyFeedOrientation(feed, msg.orientation);
            } else if (msg.type === 'referee-status' && !msg.online) {
                if (feed.videoEl) feed.videoEl.srcObject = null;
                setTileState(feed, 'OFFLINE', false);
            }
        } catch (_) {}
    };

    connectAdminCameraLiveKit(slotId, feed);
}

function syncCameraFeedsFromStorage() {
    if (!selectedMatchId) {
        for (const existingId of [...activeCameraFeeds.keys()]) {
            removeCameraSlot(existingId, false);
        }
        syncCameraDropdownState();
        return;
    }

    const targetMatchId = getActiveCameraMatchId();
    const storedSlots = getConfirmedSlotsFromStorage();
    const storedSet = new Set(storedSlots);

    for (const [existingId, feed] of [...activeCameraFeeds.entries()]) {
        if (!storedSet.has(existingId) || feed.matchId !== targetMatchId) {
            removeCameraSlot(existingId, false);
        }
    }

    for (const slotId of storedSlots) {
        if (!activeCameraFeeds.has(slotId)) {
            const meta = CAMERA_SLOT_META[slotId];
            addOrReconnectCameraSlot(slotId, meta.label, meta.team, false);
        }
    }

    syncCameraDropdownState();
}

function initNavigationAndCameraMenu() {
    const navBrowse = document.getElementById('navBrowse');
    const navOverview = document.getElementById('navOverview');
    const navCamera = document.getElementById('navCamera');
    const backToBrowseBtn = document.getElementById('backToBrowseBtn');
    const summaryToBrowseBtn = document.getElementById('summaryToBrowseBtn');
    const refreshBrowseBtn = document.getElementById('refreshBrowseBtn');

    const slotSelect = document.getElementById('cameraSlotSelect');
    const selectedText = document.getElementById('selectedCameraText');
    const confirmBtn = document.getElementById('confirmCameraBtn');
    const clearAllCamBtn = document.getElementById('clearAllCamerasBtn');
    const togglePickerBtn = document.getElementById('toggleCamPickerBtn');
    const closePickerBtn = document.getElementById('closeCamPickerBtn');
    const pickerPopover = document.getElementById('camPickerPopover');

    if (togglePickerBtn && pickerPopover) {
        togglePickerBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            pickerPopover.classList.toggle('open');
        });
    }

    if (closePickerBtn && pickerPopover) {
        closePickerBtn.addEventListener('click', () => {
            pickerPopover.classList.remove('open');
        });
    }

    document.addEventListener('click', (e) => {
        if (pickerPopover && pickerPopover.classList.contains('open')) {
            if (!pickerPopover.contains(e.target) && e.target !== togglePickerBtn) {
                pickerPopover.classList.remove('open');
            }
        }
    });

    syncCameraFeedsFromStorage();

    window.addEventListener('storage', (e) => {
        if (e.key === CONFIRMED_CAMS_STORAGE_KEY) {
            syncCameraFeedsFromStorage();
        }
    });

    if (navBrowse) {
        navBrowse.addEventListener('click', (e) => {
            e.preventDefault();
            exitToMatchBrowse();
            refreshDashboard();
        });
    }

    if (backToBrowseBtn) {
        backToBrowseBtn.addEventListener('click', () => {
            exitToMatchBrowse();
            refreshDashboard();
        });
    }

    if (summaryToBrowseBtn) {
        summaryToBrowseBtn.addEventListener('click', () => {
            exitToMatchBrowse();
            refreshDashboard();
        });
    }

    if (refreshBrowseBtn) {
        refreshBrowseBtn.addEventListener('click', () => {
            refreshDashboard();
        });
    }

    if (navOverview) {
        navOverview.addEventListener('click', (e) => {
            e.preventDefault();
            if (activeViewMode === 'summary') {
                alert('Pertandingan sudah selesai. Menu Overview sudah dikunci.');
                return;
            }
            if (!selectedMatchId) {
                alert('Pilih match aktif terlebih dahulu di halaman Match Browse.');
                return;
            }
            switchAdminMenu('overview');
        });
    }

    if (navCamera) {
        navCamera.addEventListener('click', (e) => {
            e.preventDefault();
            if (activeViewMode === 'summary') {
                alert('Pertandingan sudah selesai. Menu Camera sudah dikunci.');
                return;
            }
            if (!selectedMatchId) {
                alert('Pilih match aktif terlebih dahulu di halaman Match Browse.');
                return;
            }
            switchAdminMenu('camera');
            syncCameraFeedsFromStorage();
        });
    }

    if (slotSelect && selectedText) {
        slotSelect.addEventListener('change', () => {
            const opt = slotSelect.options[slotSelect.selectedIndex];
            if (!opt || opt.disabled) {
                syncCameraDropdownState();
                return;
            }
            selectedText.textContent = `Pilihan: ${opt.dataset.baseText || opt.textContent}`;
        });
    }

    if (confirmBtn && slotSelect) {
        confirmBtn.addEventListener('click', () => {
            const opt = slotSelect.options[slotSelect.selectedIndex];
            if (!opt || opt.disabled || activeCameraFeeds.has(opt.value)) {
                syncCameraDropdownState();
                return;
            }
            addOrReconnectCameraSlot(
                opt.value,
                opt.dataset.label || (opt.dataset.baseText || opt.textContent).toUpperCase(),
                opt.dataset.team || 'red',
                true
            );
            if (pickerPopover) pickerPopover.classList.remove('open');
        });
    }

    if (clearAllCamBtn) {
        clearAllCamBtn.addEventListener('click', () => {
            [...activeCameraFeeds.keys()].forEach(slotId => removeCameraSlot(slotId, false));
            saveConfirmedSlotsToStorage();
            syncCameraDropdownState();
        });
    }
}

// ==============================
// OVERVIEW CAROUSEL & SCROLL MODE SWITCHER
// ==============================

const OVERVIEW_MODE_STORAGE_KEY = 'op_sby_overview_view_mode';
let overviewLayoutMode = 'carousel'; // 'carousel' | 'scroll'
let currentOverviewSlide = 0;
const TOTAL_OVERVIEW_SLIDES = 4;

function updateOverviewCarouselUI() {
    const deckEl = document.getElementById('overview');
    const trackEl = document.getElementById('overviewTrack');
    const stepEl = document.getElementById('overviewStepIndicator');
    const prevBtn = document.getElementById('overviewPrevBtn');
    const nextBtn = document.getElementById('overviewNextBtn');
    const btnCarousel = document.getElementById('btnModeCarousel');
    const btnScroll = document.getElementById('btnModeScroll');
    const tabBtns = document.querySelectorAll('.overview-tab-btn');

    if (!deckEl || !trackEl) return;

    deckEl.classList.toggle('mode-carousel', overviewLayoutMode === 'carousel');
    deckEl.classList.toggle('mode-scroll', overviewLayoutMode === 'scroll');

    if (btnCarousel) btnCarousel.classList.toggle('active', overviewLayoutMode === 'carousel');
    if (btnScroll) btnScroll.classList.toggle('active', overviewLayoutMode === 'scroll');

    tabBtns.forEach((btn, idx) => {
        btn.classList.toggle('active', overviewLayoutMode === 'carousel' && idx === currentOverviewSlide);
    });

    if (overviewLayoutMode === 'carousel') {
        trackEl.style.transform = `translateX(-${currentOverviewSlide * 100}%)`;
        if (stepEl) stepEl.textContent = `${currentOverviewSlide + 1} / ${TOTAL_OVERVIEW_SLIDES}`;
        if (prevBtn) prevBtn.disabled = currentOverviewSlide === 0;
        if (nextBtn) nextBtn.disabled = currentOverviewSlide === TOTAL_OVERVIEW_SLIDES - 1;
    } else {
        trackEl.style.transform = 'none';
    }

    if ((currentOverviewSlide === 1 || overviewLayoutMode === 'scroll') && tacticalMap) {
        setTimeout(() => tacticalMap.invalidateSize(), 360);
    }
}

function goToOverviewSlide(index) {
    const clamped = Math.max(0, Math.min(TOTAL_OVERVIEW_SLIDES - 1, index));
    currentOverviewSlide = clamped;
    updateOverviewCarouselUI();

    const activePanel = document.querySelector(`.overview-slide[data-slide-panel="${clamped}"]`);
    if (activePanel && overviewLayoutMode === 'carousel') {
        activePanel.scrollTop = 0;
    }
}

function setOverviewLayoutMode(mode) {
    overviewLayoutMode = mode === 'scroll' ? 'scroll' : 'carousel';
    try {
        localStorage.setItem(OVERVIEW_MODE_STORAGE_KEY, overviewLayoutMode);
    } catch (_) {}
    updateOverviewCarouselUI();
}

function initOverviewCarouselAndMode() {
    try {
        const saved = localStorage.getItem(OVERVIEW_MODE_STORAGE_KEY);
        if (saved === 'carousel' || saved === 'scroll') {
            overviewLayoutMode = saved;
        }
    } catch (_) {}

    const prevBtn = document.getElementById('overviewPrevBtn');
    const nextBtn = document.getElementById('overviewNextBtn');
    const btnCarousel = document.getElementById('btnModeCarousel');
    const btnScroll = document.getElementById('btnModeScroll');
    const viewportEl = document.getElementById('overviewViewport');

    if (prevBtn) {
        prevBtn.addEventListener('click', () => goToOverviewSlide(currentOverviewSlide - 1));
    }
    if (nextBtn) {
        nextBtn.addEventListener('click', () => goToOverviewSlide(currentOverviewSlide + 1));
    }
    if (btnCarousel) {
        btnCarousel.addEventListener('click', () => setOverviewLayoutMode('carousel'));
    }
    if (btnScroll) {
        btnScroll.addEventListener('click', () => setOverviewLayoutMode('scroll'));
    }

    document.querySelectorAll('.overview-tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = Number(btn.getAttribute('data-slide-idx') || 0);
            if (overviewLayoutMode === 'carousel') {
                goToOverviewSlide(idx);
            } else {
                const targetSlide = document.querySelector(`.overview-slide[data-slide-panel="${idx}"]`);
                if (targetSlide) {
                    targetSlide.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }
        });
    });

    // Navigasi tombol panah keyboard (Kiri / Kanan) saat mode Carousel aktif
    document.addEventListener('keydown', (e) => {
        if (activeViewMode !== 'overview' || overviewLayoutMode !== 'carousel') return;
        const tag = (e.target?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

        if (e.key === 'ArrowLeft') {
            goToOverviewSlide(currentOverviewSlide - 1);
        } else if (e.key === 'ArrowRight') {
            goToOverviewSlide(currentOverviewSlide + 1);
        }
    });

    // Gestur swipe sentuh / trackpad (diabaikan jika menggeser di atas area peta Leaflet)
    if (viewportEl) {
        let touchStartX = 0;
        let touchStartY = 0;
        let ignoreSwipe = false;

        viewportEl.addEventListener('touchstart', (e) => {
            if (overviewLayoutMode !== 'carousel') return;
            ignoreSwipe = Boolean(e.target.closest('#tacticalMap'));
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
        }, { passive: true });

        viewportEl.addEventListener('touchend', (e) => {
            if (overviewLayoutMode !== 'carousel' || ignoreSwipe) return;
            const dx = e.changedTouches[0].clientX - touchStartX;
            const dy = e.changedTouches[0].clientY - touchStartY;
            if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.3) {
                if (dx < 0) goToOverviewSlide(currentOverviewSlide + 1);
                else goToOverviewSlide(currentOverviewSlide - 1);
            }
        }, { passive: true });
    }

    updateOverviewCarouselUI();
}

// ==============================
// INITIALIZE
// ==============================

initTacticalMap();
initNavigationAndCameraMenu();
initOverviewCarouselAndMode();
switchAdminMenu('browse');
refreshDashboard();

refreshTimer = setInterval(() => {
    refreshDashboard();
}, 8000);

setInterval(syncBaseLocations, 2000);
setInterval(syncQrStations, 3000);
syncQrStations();