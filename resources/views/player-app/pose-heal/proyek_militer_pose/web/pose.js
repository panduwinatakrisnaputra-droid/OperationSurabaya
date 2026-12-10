// Bagian bersama: memuat MediaPipe + model KNN, membuka kamera depan, menggambar kerangka.
// Semua path dihitung relatif terhadap FILE INI (import.meta.url), sehingga folder ini bisa
// dipindah ke dalam web gabungan (mis. /bab8_pose/) tanpa mengubah kode.
import { PoseLandmarker, FilesetResolver }
  from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";
import { KlasifikasiPose, float16ke32 } from "./engine.js";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const lokasi = (p) => new URL(p, import.meta.url).href;

export const WARNA = {
  hijau: "#00ff00", kuning: "#000000", abu: "#c8c8c8", oranye: "#ff8c00", merah: "#ff3030",
  putih: "#ffffff", biru: "#00e5ff",
};
const AMBANG_VIS = 0.5;
const SAMBUNGAN = [
  [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21], [17, 19],
  [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20],
  [11, 23], [12, 24], [23, 24], [23, 25], [24, 26], [25, 27], [26, 28],
  [27, 29], [28, 30], [29, 31], [30, 32], [27, 31], [28, 32],
];

let _muat = null;
/** Memuat pendeteksi pose + klasifikator sekali saja. Mengembalikan {pendeteksi, klasifikator, delegasi}. */
export function muatPose() {
  if (_muat) return _muat;
  _muat = (async () => {
    const [meta, bufAcuan, bufLabel] = await Promise.all([
      fetch(lokasi("model/meta.json")).then((r) => r.json()),
      fetch(lokasi("model/acuan.bin")).then((r) => r.arrayBuffer()),
      fetch(lokasi("model/label.bin")).then((r) => r.arrayBuffer()),
    ]);
    const klasifikator = new KlasifikasiPose(
      meta, float16ke32(new Uint16Array(bufAcuan)), new Uint8Array(bufLabel));
    const fileset = await FilesetResolver.forVisionTasks(WASM);
    const buat = (delegate) => PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: lokasi("models/pose_landmarker_lite.task"), delegate },
      runningMode: "VIDEO", numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    let pendeteksi, delegasi;
    try { pendeteksi = await buat("GPU"); delegasi = "GPU"; }
    catch { pendeteksi = await buat("CPU"); delegasi = "CPU"; }
    return { pendeteksi, klasifikator, delegasi };
  })();
  _muat.catch(() => { _muat = null; });   // boleh dicoba lagi bila gagal
  return _muat;
}

/** Membuka kamera DEPAN ke elemen video. Mengembalikan stream (hentikan dengan tutupKamera). */
export async function bukaKamera(video) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } }, audio: false,
  });
  video.playsInline = true; video.muted = true;
  video.srcObject = stream;
  await video.play();
  return stream;
}

export function tutupKamera(stream) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
}

// ---------- Gambar ----------
function px(p, w, h, cermin) { return [(cermin ? 1 - p.x : p.x) * w, p.y * h]; }

function gambarKepala(ctx, lm, w, h, cermin) {
  const ok = (i) => (lm[i].visibility ?? 1) >= AMBANG_VIS;
  const P = (i) => px(lm[i], w, h, cermin);
  let lebarBahu = null;
  if (ok(11) && ok(12)) { const a = P(11), b = P(12); lebarBahu = Math.hypot(a[0] - b[0], a[1] - b[1]); }
  let cx, cy, r;
  if (ok(7) && ok(8)) {
    const a = P(7), b = P(8);
    cx = (a[0] + b[0]) / 2; cy = (a[1] + b[1]) / 2;
    r = 0.75 * Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (lebarBahu) r = Math.max(r, 0.28 * lebarBahu);
  } else if (ok(0) && lebarBahu) {
    [cx, cy] = P(0); r = 0.30 * lebarBahu;
  } else return;
  ctx.strokeStyle = WARNA.hijau; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(cx, cy - 0.15 * r, r, 0, Math.PI * 2); ctx.stroke();
}

/** Kerangka hijau, titik merah, kepala lingkaran (sama dengan tes_pose.py). */
export function gambarKerangka(ctx, lm, w, h, cermin = true) {
  ctx.strokeStyle = WARNA.hijau; ctx.lineWidth = 3;
  for (const [a, b] of SAMBUNGAN) {
    if ((lm[a].visibility ?? 1) >= AMBANG_VIS && (lm[b].visibility ?? 1) >= AMBANG_VIS) {
      const [xa, ya] = px(lm[a], w, h, cermin), [xb, yb] = px(lm[b], w, h, cermin);
      ctx.beginPath(); ctx.moveTo(xa, ya); ctx.lineTo(xb, yb); ctx.stroke();
    }
  }
  gambarKepala(ctx, lm, w, h, cermin);
  ctx.fillStyle = "#ff0000";
  for (let i = 11; i < lm.length; i++) {
    if ((lm[i].visibility ?? 1) >= AMBANG_VIS) {
      const [x, y] = px(lm[i], w, h, cermin);
      ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
    }
  }
}

/** Teks bergaris tepi hitam. rata: "left" | "center" | "right". */
export function tulis(ctx, teks, x, y, warna, ukuran, rata = "left") {
  ctx.font = `700 ${ukuran}px system-ui, sans-serif`;
  ctx.textAlign = rata;
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(3, ukuran / 6); ctx.strokeStyle = "#000"; ctx.strokeText(teks, x, y);
  ctx.fillStyle = warna; ctx.fillText(teks, x, y);
  ctx.textAlign = "left";
}

/** Bilah isian (0..1) dengan bingkai putih. */
export function bilah(ctx, x, y, lebar, tinggi, isi, warna) {
  ctx.fillStyle = "rgba(40,40,40,0.85)"; ctx.fillRect(x, y, lebar, tinggi);
  ctx.fillStyle = warna; ctx.fillRect(x, y, lebar * Math.max(0, Math.min(1, isi)), tinggi);
  ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.strokeRect(x, y, lebar, tinggi);
}
