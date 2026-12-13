const API_BASE = window.OPS_API_BASE || (window.location.protocol === 'file:' ? 'https://operationsurabaya.pipip.my.id' : window.location.origin);
const WS_BASE = API_BASE.replace(/^http/, "ws");
const RTC_CONFIG = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  iceCandidatePoolSize: 2,
};

const VIDEO_IDEAL_WIDTH = 640;
const VIDEO_IDEAL_HEIGHT = 480;
const VIDEO_MAX_FPS = 20;
const VIDEO_MAX_BITRATE = 550000; // 550 kbps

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

let offerRetryTimer = null;
let localStream = null;
let ws = null;
let pc = null;
let wakeLock = null;
let isStreamingIntent = false;
let pendingCandidates = [];
let wsReconnectTimer = null;
let rtcReconnectTimer = null;
let lastOrientation = "";

function writeLog(message) {
  const now = new Date().toLocaleTimeString("id-ID");
  logBox.innerHTML += `<br>[${now}] ${message}`;
  logBox.scrollTop = logBox.scrollHeight;
  console.log(`[REF-CAM] ${message}`);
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

  // Urutan constraint fleksibel agar lolos di iOS Safari (portrait maupun landscape)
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

async function sendOffer() {
  if (!localStream || !ws || ws.readyState !== WebSocket.OPEN) return;
  clearTimeout(rtcReconnectTimer);

  if (pc) {
    pc.close();
  }
  pendingCandidates = [];

  pc = new RTCPeerConnection(RTC_CONFIG);

  localStream.getTracks().forEach((track) => {
    const sender = pc.addTrack(track, localStream);
    // Dibungkus try/catch karena iOS Safari bisa melempar error sinkron sebelum negosiasi SDP
    try {
      if (track.kind === "video" && typeof sender.getParameters === "function") {
        const params = sender.getParameters();
        if (params && Array.isArray(params.encodings) && params.encodings.length > 0) {
          params.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
          params.encodings[0].maxFramerate = VIDEO_MAX_FPS;
          sender.setParameters(params).catch(() => {});
        }
      }
    } catch (_) {}
  });

  pc.onicecandidate = (event) => {
    if (event.candidate && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ice-candidate", candidate: event.candidate }));
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (!pc) return;
    const iceState = pc.iceConnectionState;
    if (iceState === "connected" || iceState === "completed") {
      clearTimeout(rtcReconnectTimer);
      setStatus(true, "LIVE di Admin Dashboard (480p)");
      syncOrientation(true);
    } else if (iceState === "disconnected" || iceState === "failed") {
      setStatus(false, "Sinyal goyang · menyambung ulang...");
      clearTimeout(rtcReconnectTimer);
      rtcReconnectTimer = setTimeout(() => {
        if (isStreamingIntent && ws && ws.readyState === WebSocket.OPEN) {
          writeLog("Mencoba mengirim ulang stream setelah sinyal turun...");
          sendOffer();
        }
      }, 2500);
    }
  };

  pc.onconnectionstatechange = () => {
    if (!pc) return;
    const state = pc.connectionState;
    writeLog(`WebRTC state: ${state}`);
    if (state === "connected") {
      setStatus(true, "LIVE di Admin Dashboard (480p)");
      syncOrientation(true);
    } else if (state === "disconnected" || state === "failed") {
      setStatus(false, "Koneksi video terputus");
    }
  };

  const offer = await pc.createOffer({ offerToReceiveVideo: false, offerToReceiveAudio: false });
  await pc.setLocalDescription(offer);
  ws.send(JSON.stringify({ type: "offer", sdp: pc.localDescription }));
  writeLog("Offer video 480p dikirim ke Command Center.");
}

function startOfferRetryLoop(matchId, slot) {
  clearInterval(offerRetryTimer);
  offerRetryTimer = setInterval(async () => {
    if (!isStreamingIntent) {
      clearInterval(offerRetryTimer);
      return;
    }
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connectWebSocket(matchId, slot);
      return;
    }
    if (ws.readyState === WebSocket.OPEN && (!pc || !pc.remoteDescription)) {
      await sendOffer();
    }
  }, 4000);
}

function connectWebSocket(matchId, slot) {
  clearTimeout(wsReconnectTimer);
  clearInterval(offerRetryTimer);
  if (ws) {
    try { ws.close(); } catch (_) {}
  }

  const wsUrl = `${WS_BASE}/ws/referee-cam/${encodeURIComponent(matchId)}/${encodeURIComponent(slot.id)}?role=referee`;
  ws = new WebSocket(wsUrl);

  ws.onopen = async () => {
    setStatus(true, "Menunggu Admin menekan CONFIRM...");
    writeLog(`Terhubung ke channel ${matchId}/${slot.id}`);
    syncOrientation(true);
    await sendOffer();
    startOfferRetryLoop(matchId, slot);
  };

  ws.onmessage = async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === "answer" && pc) {
      await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      for (const cand of pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
      }
      pendingCandidates = [];
      clearInterval(offerRetryTimer);
      setStatus(true, "LIVE di Admin Dashboard (480p)");
      syncOrientation(true);
      writeLog("Admin Dashboard menerima stream 480p.");
    } else if (msg.type === "ice-candidate" && msg.candidate && pc) {
      if (!pc.remoteDescription) {
        pendingCandidates.push(msg.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } catch (err) {
        console.warn("ICE error:", err);
      }
    } else if (msg.type === "admin-ready") {
      writeLog("Admin memilih slot ini, mengirim ulang stream...");
      syncOrientation(true);
      await sendOffer();
    }
  };

  ws.onclose = () => {
    clearInterval(offerRetryTimer);
    if (!isStreamingIntent) {
      setStatus(false, "Koneksi server ditutup");
      writeLog("WebSocket ditutup.");
      return;
    }
    setStatus(false, "Koneksi terputus · reconnect...");
    writeLog("WebSocket terputus, menyambung ulang dalam 2.5 detik...");
    wsReconnectTimer = setTimeout(() => {
      if (isStreamingIntent) {
        connectWebSocket(matchId, slot);
      }
    }, 2500);
  };
}

async function startLive() {
  stopLive(false);
  isStreamingIntent = true;
  const matchId = (matchIdInput.value || "default").trim();
  const slot = getSelectedSlot();
  updateSlotLabels();

  try {
    await requestWakeLock();
    await openCamera(facingSelect.value);
    enterFullscreenLive();
    writeLog(`Kamera aktif (fullscreen) untuk ${slot.label}`);
    connectWebSocket(matchId, slot);
  } catch (err) {
    isStreamingIntent = false;
    exitFullscreenLive();
    await releaseWakeLock();
    setStatus(false, "Gagal membuka kamera");
    writeLog(`Error: ${err.message}`);
  }
}

async function flipCamera() {
  facingSelect.value = facingSelect.value === "environment" ? "user" : "environment";
  if (localStream) {
    await openCamera(facingSelect.value);
    await sendOffer();
    writeLog(`Kamera diganti ke mode: ${facingSelect.value}`);
  }
}

function stopLive(shouldLog = true) {
  isStreamingIntent = false;
  clearTimeout(wsReconnectTimer);
  clearTimeout(rtcReconnectTimer);
  clearInterval(offerRetryTimer);
  pendingCandidates = [];
  lastOrientation = "";

  if (pc) {
    pc.close();
    pc = null;
  }
  if (ws) {
    ws.close();
    ws = null;
  }
  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }
  releaseWakeLock();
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
    }
    await sendOffer();
  }
});

slotSelect.addEventListener("change", updateSlotLabels);
btnStart.addEventListener("click", startLive);
btnFlip.addEventListener("click", flipCamera);
btnFlipFs.addEventListener("click", flipCamera);
btnExitLive.addEventListener("click", () => stopLive(true));