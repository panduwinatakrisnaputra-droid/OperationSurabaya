const API_BASE = window.OPS_API_BASE || (window.location.protocol === 'file:' ? 'https://operationsurabaya.pipip.my.id' : window.location.origin);
const WS_BASE = API_BASE.replace(/^http/, "ws");
const RTC_CONFIG = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
};

// Target kualitas 480p jernih namun ringan untuk multi-kamera
const VIDEO_MAX_WIDTH = 854;
const VIDEO_MAX_HEIGHT = 480;
const VIDEO_MAX_FPS = 20;
const VIDEO_MAX_BITRATE = 550000; // 550 kbps

const matchIdInput = document.getElementById("matchIdInput");
const slotSelect = document.getElementById("slotSelect");
const facingSelect = document.getElementById("facingSelect");
const btnStart = document.getElementById("btnStart");
const btnFlip = document.getElementById("btnFlip");
const btnStop = document.getElementById("btnStop");
const liveBadge = document.getElementById("liveBadge");
const activeSlotLabel = document.getElementById("activeSlotLabel");
const connText = document.getElementById("connText");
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

function setStatus(isLive, text) {
  liveBadge.textContent = isLive ? "LIVE" : "OFFLINE";
  liveBadge.classList.toggle("live", isLive);
  connText.textContent = text;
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
  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: VIDEO_MAX_WIDTH, max: VIDEO_MAX_WIDTH },
        height: { ideal: VIDEO_MAX_HEIGHT, max: VIDEO_MAX_HEIGHT },
        frameRate: { ideal: VIDEO_MAX_FPS, max: VIDEO_MAX_FPS },
      },
      audio: false,
    });
  } catch (_) {
    // Fallback otomatis bila sensor kamera HP hanya mendukung rasio 4:3 (640x480)
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: VIDEO_MAX_FPS },
      },
      audio: false,
    });
  }

  localStream = stream;
  refereeVideo.srcObject = stream;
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
    if (track.kind === "video" && sender.getParameters) {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
      params.encodings[0].maxFramerate = VIDEO_MAX_FPS;
      sender.setParameters(params).catch(() => {});
    }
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
    } else if (state === "disconnected" || state === "failed") {
      setStatus(false, "Koneksi video terputus");
    }
  };

  const offer = await pc.createOffer();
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
    // Jika koneksi WS terputus diam-diam oleh jaringan 5G, sambungkan ulang
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connectWebSocket(matchId, slot);
      return;
    }
    // Selama Admin belum membalas answer (remoteDescription masih kosong), kirim ulang offer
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
  activeSlotLabel.textContent = slot.label;

  try {
    await requestWakeLock();
    await openCamera(facingSelect.value);
    writeLog(`Kamera 480p aktif untuk ${slot.label}`);
    connectWebSocket(matchId, slot);
  } catch (err) {
    isStreamingIntent = false;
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
  clearInterval(offerRetryTimer); // <-- tambahkan ini
  pendingCandidates = [];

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
  refereeVideo.srcObject = null;
  setStatus(false, "Stream dihentikan");
  if (shouldLog) writeLog("Stream kamera wasit dihentikan.");
}

// Aktifkan kembali WakeLock & kirim ulang stream jika wasit sempat keluar tab lalu kembali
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

slotSelect.addEventListener("change", () => {
  activeSlotLabel.textContent = getSelectedSlot().label;
});
btnStart.addEventListener("click", startLive);
btnFlip.addEventListener("click", flipCamera);
btnStop.addEventListener("click", () => stopLive(true));