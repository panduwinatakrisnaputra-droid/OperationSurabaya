const API_BASE = window.OPS_API_BASE || (window.location.protocol === 'file:' ? 'https://operationsurabaya.pipip.my.id' : window.location.origin);
const WS_BASE = API_BASE.replace(/^http/, "ws");

const VIDEO_IDEAL_WIDTH = 854;
const VIDEO_IDEAL_HEIGHT = 480;
const VIDEO_MAX_FPS = 24;
const VIDEO_MAX_BITRATE = 700000; // 700 kbps (stabil di 4G/5G)

const matchIdInput = document.getElementById("matchIdInput");
const slotSelect = document.getElementById("slotSelect");
const facingSelect = document.getElementById("facingSelect");
const btnStart = document.getElementById("btnStart");
const btnFlip = document.getElementById("btnFlip");
const btnFlipFs = document.getElementById("btnFlipFs");
const btnExitLive = document.getElementById("btnExitLive");
const liveBadge = document.getElementById("liveBadge");
const fsLiveBadge = document.getElementById("fsLiveBadge");
const activeSlotLabel = document.getElementById("activeSlotLabel");
const fsSlotLabel = document.getElementById("fsSlotLabel");
const fsOrientBadge = document.getElementById("fsOrientBadge");
const connText = document.getElementById("connText");
const fsConnText = document.getElementById("fsConnText");
const refereeVideo = document.getElementById("refereeVideo");
const logBox = document.getElementById("logBox");

let localStream = null;
let ws = null;
let lkRoom = null;
let lkVideoTrack = null;
let wakeLock = null;
let isStreamingIntent = false;
let wsReconnectTimer = null;
let lastOrientation = "";
let loadedMatches = [];
let matchSelectEl = null;

function writeLog(message) {
  const now = new Date().toLocaleTimeString("id-ID");
  logBox.innerHTML += `<br>[${now}] ${message}`;
  logBox.scrollTop = logBox.scrollHeight;
  console.log(`[REF-CAM] ${message}`);
}

function resolveTargetMatchId() {
  let raw = "";
  if (matchSelectEl && matchSelectEl.value !== "__manual__") {
    raw = (matchSelectEl.value || "").trim();
  } else {
    raw = (matchIdInput?.value || "").trim();
  }

  if (!raw) return "default";

  // Jika wasit mengetik room_code (misal 6 karakter) atau match.id, samakan ke match.id resmi
  const lower = raw.toLowerCase();
  const matched = loadedMatches.find(
    (m) =>
      String(m.id || "").toLowerCase() === lower ||
      String(m.room_code || "").toLowerCase() === lower
  );
  return matched ? String(matched.id) : raw;
}

async function initMatchSelector() {
  if (!matchIdInput || !matchIdInput.parentElement) return;

  matchSelectEl = document.createElement("select");
  matchSelectEl.id = "matchSelect";
  matchSelectEl.className = matchIdInput.className || "";
  matchSelectEl.style.cssText =
    "width:100%;padding:10px 12px;border-radius:8px;background:#0f172a;color:#f8fafc;border:1px solid #334155;font-size:14px;margin-bottom:6px;";

  matchIdInput.parentElement.insertBefore(matchSelectEl, matchIdInput);
  matchIdInput.style.display = "none";

  matchSelectEl.addEventListener("change", () => {
    if (matchSelectEl.value === "__manual__") {
      matchIdInput.style.display = "";
      if (matchIdInput.value === "default") matchIdInput.value = "";
      matchIdInput.focus();
    } else {
      matchIdInput.style.display = "none";
      matchIdInput.value = matchSelectEl.value;
    }
  });

  try {
    const [curRes, histRes] = await Promise.allSettled([
      fetch(`${API_BASE}/api/matches/current`).then((r) => r.json()),
      fetch(`${API_BASE}/api/matches/history`).then((r) => r.json()),
    ]);

    const map = new Map();
    if (curRes.status === "fulfilled" && curRes.value?.data?.id) {
      map.set(curRes.value.data.id, curRes.value.data);
    }
    if (histRes.status === "fulfilled") {
      const list = histRes.value?.history || histRes.value?.data || histRes.value?.matches || [];
      if (Array.isArray(list)) {
        list.forEach((m) => {
          if (m?.id) map.set(m.id, { ...(map.get(m.id) || {}), ...m });
        });
      }
    }

    loadedMatches = [...map.values()].filter((m) =>
      ["active", "waiting"].includes(String(m.status || "waiting").toLowerCase())
    );
  } catch (err) {
    console.warn("Gagal memuat daftar match:", err);
    loadedMatches = [];
  }

  matchSelectEl.innerHTML = "";

  if (loadedMatches.length > 0) {
    loadedMatches.forEach((m) => {
      const opt = document.createElement("option");
      opt.value = m.id;
      const status = String(m.status || "waiting").toUpperCase();
      const roomTag = m.room_code ? ` [Room: ${m.room_code}]` : "";
      opt.textContent = `${m.match_name || "Unnamed Match"}${roomTag} · ${status}`;
      matchSelectEl.appendChild(opt);
    });
  }

  const defaultOpt = document.createElement("option");
  defaultOpt.value = "default";
  defaultOpt.textContent = "Default Testing Room (default)";
  matchSelectEl.appendChild(defaultOpt);

  const manualOpt = document.createElement("option");
  manualOpt.value = "__manual__";
  manualOpt.textContent = "✎ Input Room Code / Match ID Manual...";
  matchSelectEl.appendChild(manualOpt);

  // Otomatis pilih match yang ACTIVE, lalu WAITING, lalu default
  const activeMatch =
    loadedMatches.find((m) => String(m.status).toLowerCase() === "active") ||
    loadedMatches[0];
  if (activeMatch) {
    matchSelectEl.value = activeMatch.id;
    matchIdInput.value = activeMatch.id;
  } else {
    matchSelectEl.value = "default";
    matchIdInput.value = "default";
  }
}

function getSelectedSlot() {
  const option = slotSelect.options[slotSelect.selectedIndex];
  return {
    id: option.value,
    label: option.dataset.label || option.textContent.toUpperCase(),
  };
}

function updateSlotLabels() {
  const label = getSelectedSlot().label;
  activeSlotLabel.textContent = label;
  fsSlotLabel.textContent = label;
}

function setStatus(isLive, text) {
  const badgeLabel = isLive ? "LIVE" : "OFFLINE";
  liveBadge.textContent = badgeLabel;
  liveBadge.classList.toggle("live", isLive);
  fsLiveBadge.textContent = badgeLabel;
  fsLiveBadge.classList.toggle("live", isLive);
  connText.textContent = text;
  fsConnText.textContent = text;
}

function enterFullscreenLive() {
  document.body.classList.add("is-fullscreen");
  if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
  }
}

function exitFullscreenLive() {
  document.body.classList.remove("is-fullscreen");
  if (document.exitFullscreen && document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}

function getCurrentOrientation() {
  const vw = refereeVideo.videoWidth || 0;
  const vh = refereeVideo.videoHeight || 0;
  if (vw > 0 && vh > 0) {
    return vw >= vh ? "landscape" : "portrait";
  }
  return window.innerWidth >= window.innerHeight ? "landscape" : "portrait";
}

function syncOrientation(forceSend = false) {
  const orientation = getCurrentOrientation();
  fsOrientBadge.textContent = orientation.toUpperCase();

  if (orientation !== lastOrientation || forceSend) {
    lastOrientation = orientation;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: "orientation",
        orientation,
        width: refereeVideo.videoWidth || 0,
        height: refereeVideo.videoHeight || 0,
      }));
    }
  }
}

async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    if (wakeLock) return;
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch (err) {
    console.warn("WakeLock tidak tersedia:", err);
  }
}

async function releaseWakeLock() {
  if (!wakeLock) return;
  try {
    await wakeLock.release();
  } catch (_) {}
  wakeLock = null;
}

async function openCamera(facingMode) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("Browser tidak mendukung akses kamera (pastikan memakai HTTPS / Safari).");
  }

  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
  }

  const constraintAttempts = [
    {
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: VIDEO_IDEAL_WIDTH },
        height: { ideal: VIDEO_IDEAL_HEIGHT },
        frameRate: { ideal: VIDEO_MAX_FPS },
      },
      audio: false,
    },
    {
      video: { facingMode: { ideal: facingMode } },
      audio: false,
    },
    {
      video: true,
      audio: false,
    },
  ];

  let stream = null;
  let lastErr = null;
  for (const constraints of constraintAttempts) {
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!stream) {
    throw lastErr || new Error("Tidak dapat mengakses kamera perangkat.");
  }

  localStream = stream;
  refereeVideo.setAttribute("playsinline", "");
  refereeVideo.setAttribute("webkit-playsinline", "");
  refereeVideo.muted = true;
  refereeVideo.srcObject = stream;
  await refereeVideo.play().catch(() => {});
  syncOrientation(true);
  return stream;
}

function connectStatusWebSocket(matchId, slot) {
  clearTimeout(wsReconnectTimer);
  if (ws) {
    try { ws.close(); } catch (_) {}
  }

  const wsUrl = `${WS_BASE}/ws/referee-cam/${encodeURIComponent(matchId)}/${encodeURIComponent(slot.id)}?role=referee`;
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    syncOrientation(true);
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "admin-ready") {
        syncOrientation(true);
      }
    } catch (_) {}
  };

  ws.onclose = () => {
    if (!isStreamingIntent) return;
    wsReconnectTimer = setTimeout(() => {
      if (isStreamingIntent) {
        connectStatusWebSocket(matchId, slot);
      }
    }, 3000);
  };
}

async function publishVideoToLiveKit(slot) {
  if (!lkRoom || !localStream || typeof LivekitClient === "undefined") return;

  if (lkVideoTrack) {
    try {
      await lkRoom.localParticipant.unpublishTrack(lkVideoTrack, true);
    } catch (_) {}
    try {
      lkVideoTrack.stop();
    } catch (_) {}
    lkVideoTrack = null;
  }

  const rawTrack = localStream.getVideoTracks()[0];
  if (!rawTrack) throw new Error("Track kamera tidak ditemukan.");

  lkVideoTrack = new LivekitClient.LocalVideoTrack(rawTrack);
  await lkRoom.localParticipant.publishTrack(lkVideoTrack, {
    name: `refcam-${slot.id}`,
    simulcast: false,
    videoEncoding: {
      maxBitrate: VIDEO_MAX_BITRATE,
      maxFramerate: VIDEO_MAX_FPS,
    },
  });
}

async function connectLiveKitStreamer(matchId, slot) {
  if (typeof LivekitClient === "undefined") {
    throw new Error("SDK LiveKit gagal dimuat. Periksa koneksi internet.");
  }

  if (lkRoom) {
    try { await lkRoom.disconnect(); } catch (_) {}
    lkRoom = null;
  }

  setStatus(false, "Meminta akses server LiveKit...");
  const resp = await fetch(`${API_BASE}/api/referee-cam/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      match_id: matchId,
      slot_id: slot.id,
      role: "referee",
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.token || !data.url) {
    throw new Error(data.detail || "Gagal mendapatkan token LiveKit.");
  }

  const { Room, RoomEvent } = LivekitClient;
  const room = new Room({
    adaptiveStream: true,
    dynacast: true,
    stopLocalTrackOnUnpublish: true,
  });
  lkRoom = room;

  room.on(RoomEvent.Reconnecting, () => {
    setStatus(false, "Sinyal seluler goyang · menyambung ulang...");
  });

  room.on(RoomEvent.Reconnected, () => {
    setStatus(true, "LIVE via LiveKit (4G/5G Ready)");
    syncOrientation(true);
  });

  room.on(RoomEvent.Disconnected, () => {
    if (isStreamingIntent) {
      setStatus(false, "Koneksi LiveKit terputus");
    }
  });

  await room.connect(data.url, data.token);
  await publishVideoToLiveKit(slot);

  setStatus(true, "LIVE via LiveKit (4G/5G Ready)");
  syncOrientation(true);
  writeLog(`LiveKit stream aktif pada room ${data.room_name}`);
}

async function startLive() {
  await stopLive(false);
  isStreamingIntent = true;
  const matchId = resolveTargetMatchId();
  const slot = getSelectedSlot();
  updateSlotLabels();

  try {
    await requestWakeLock();
    await openCamera(facingSelect.value);
    enterFullscreenLive();
    writeLog(`Kamera aktif (${slot.label}) · Match ID: ${matchId}`);
    connectStatusWebSocket(matchId, slot);
    await connectLiveKitStreamer(matchId, slot);
  } catch (err) {
    await stopLive(false);
    setStatus(false, "Gagal memulai live");
    writeLog(`Error: ${err.message}`);
  }
}

async function flipCamera() {
  facingSelect.value = facingSelect.value === "environment" ? "user" : "environment";
  if (localStream) {
    await openCamera(facingSelect.value);
    if (lkRoom && isStreamingIntent) {
      await publishVideoToLiveKit(getSelectedSlot());
    }
    writeLog(`Kamera diganti ke mode: ${facingSelect.value}`);
  }
}

async function stopLive(shouldLog = true) {
  isStreamingIntent = false;
  clearTimeout(wsReconnectTimer);
  lastOrientation = "";

  if (lkVideoTrack) {
    try { lkVideoTrack.stop(); } catch (_) {}
    lkVideoTrack = null;
  }
  if (lkRoom) {
    try { await lkRoom.disconnect(); } catch (_) {}
    lkRoom = null;
  }
  if (ws) {
    try { ws.close(); } catch (_) {}
    ws = null;
  }
  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }
  await releaseWakeLock();
  exitFullscreenLive();
  refereeVideo.srcObject = null;
  setStatus(false, "Stream dihentikan");
  if (shouldLog) writeLog("Keluar dari mode live, kembali ke tampilan awal.");
}

refereeVideo.addEventListener("loadedmetadata", () => syncOrientation(true));
refereeVideo.addEventListener("resize", () => syncOrientation(true));
window.addEventListener("orientationchange", () => setTimeout(() => syncOrientation(true), 250));
window.addEventListener("resize", () => syncOrientation(false));

document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && isStreamingIntent) {
    await requestWakeLock();
    const videoTrack = localStream?.getVideoTracks?.()[0];
    if (!videoTrack || videoTrack.readyState === "ended") {
      await openCamera(facingSelect.value);
      if (lkRoom) {
        await publishVideoToLiveKit(getSelectedSlot());
      }
    }
    syncOrientation(true);
  }
});

initMatchSelector();
slotSelect.addEventListener("change", updateSlotLabels);
btnStart.addEventListener("click", startLive);
btnFlip.addEventListener("click", flipCamera);
btnFlipFs.addEventListener("click", flipCamera);
btnExitLive.addEventListener("click", () => stopLive(true));