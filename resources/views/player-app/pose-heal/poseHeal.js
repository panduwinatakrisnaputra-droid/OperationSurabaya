// poseHeal.js
// Panel "Pose Detection for Heal": kamera depan → MediaPipe Pose → KNN (proyek_militer_pose).
// Tidak ada aturan game di sini. Semua keputusan (boleh mulai? HP bertambah? gerakan terpakai?)
// diminta lewat opsi.aksi(event): di simulasi → gameLogic (langsung), di Operasi_Surabaya →
// backend FastAPI (Promise). File ini SAMA PERSIS di kedua proyek; yang berbeda hanya config.js.
//
// Alur satu gerakan:
//   MENU → (klik gerakan) TUTORIAL → BERSIAP 5 dtk → DETEKSI (lakukan gerakan sampai
//   terdeteksi HIJAU, maks 15 dtk) → GERAK: kumpulkan 6 dtk gerakan BENAR dalam jendela
//   10 dtk (POSE_BENAR_MS / POSE_GERAK_MS; lulus begitu 6 dtk tercapai) → HASIL → MENU
//
// Logika deteksi dipakai LANGSUNG dari proyek_militer_pose/web agar sama dengan proyek kelompok:
//   • pose.js     : gambar kerangka & teks. Model (MediaPipe + KNN, file yang sama) dimuat
//                   di sini (muatModelPose) agar tidak direbut IDM; kamera juga dibuka di
//                   sini agar bisa dibalik depan ⇄ belakang.
//   • engine.js   : KlasifikasiPose, StabilisatorDeteksi (hijau = gerakan terkunci), badanLengkap
//   • aturan.js   : LabelHalus + PenilaiGerakan (rasio cocok & salah baca terlama, sama dgn bab8.js)
//
// Selama fase GERAK, modul ini juga mengirim event window `ops-healing-pose-valid`
// (detail.valid) dan menyetel window.OPERATION_SURABAYA_POSE_DETECTOR_READY = true.

import {
  badanLengkap, StabilisatorDeteksi, formatNama, KlasifikasiPose, float16ke32
} from './proyek_militer_pose/web/engine.js';
import { PenilaiGerakan, LabelHalus } from './proyek_militer_pose/web/aturan.js';
import {
  POSE_GERAKAN, POSE_INFO, POSE_HEAL_HP, POSE_GERAK_MS, POSE_BENAR_MS, POSE_TUTORIAL_MS, POSE_BERSIAP_MS,
  POSE_TUNGGU_DETEKSI_MS, POSE_HASIL_MS, POSE_TUTORIAL_SRC, HP_PLAYER_AWAL
} from './config.js';

const FASE_AKTIF = ['TUTORIAL', 'BERSIAP', 'DETEKSI', 'GERAK'];

/** Jeda antar-frame terlama yang masih dihitung (kamera tersendat tidak boleh "menambah" waktu benar). */
const MAKS_JEDA_FRAME = 0.5;

/**
 * Total detik gerakan BENAR (kumulatif, tidak harus berturut-turut) dari catatan PenilaiGerakan
 * [detik sejak fase GERAK mulai, cocok]. Tiap bacaan cocok dihitung sampai bacaan berikutnya.
 */
export function detikBenar(penilai) {
  const c = penilai ? penilai.catatan : [];
  let total = 0;
  for (let i = 0; i + 1 < c.length; i++) {
    if (c[i][1]) total += Math.min(MAKS_JEDA_FRAME, Math.max(0, c[i + 1][0] - c[i][0]));
  }
  return total;
}

/** Syarat lulus: ≥ POSE_BENAR_MS (6 dtk) gerakan benar dalam jendela POSE_GERAK_MS (10 dtk). */
export function lulusGerakan(penilai, targetDetik = POSE_BENAR_MS / 1000) {
  return detikBenar(penilai) >= targetDetik - 1e-9;
}

// ── Muat model pose ─────────────────────────────────────────────────
// Sama dengan muatPose() di proyek_militer_pose/web/pose.js (MediaPipe versi sama, file model
// sama), dengan dua perbaikan:
//   1. URL file model diberi query "?v=sim". Download manager (IDM) merebut file .bin dan
//      browser hanya menerima respons KOSONG (HTTP 204, 0 byte) → KNN tanpa data → keyakinan
//      selalu 0 → gerakan tidak pernah terdeteksi. Dengan query string, IDM tidak merebutnya.
//   2. Ukuran file dicek terhadap meta.json; bila tidak cocok, muncul pesan error yang jelas.
const MP_VERSI = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const FOLDER_POSE = new URL('./proyek_militer_pose/web/', import.meta.url);
const urlPose = p => new URL(`${p}?v=sim`, FOLDER_POSE).href;
let _muatModel = null;

function muatModelPose() {
  if (_muatModel) return _muatModel;
  _muatModel = (async () => {
    const ambil = async (p, jenis) => {
      const r = await fetch(urlPose(p), { cache: 'no-store' });
      if (!r.ok) throw new Error(`${p} gagal dimuat (HTTP ${r.status})`);
      return jenis === 'json' ? r.json() : r.arrayBuffer();
    };
    const [meta, bufAcuan, bufLabel] = await Promise.all([
      ambil('model/meta.json', 'json'), ambil('model/acuan.bin'), ambil('model/label.bin'),
    ]);
    if (bufAcuan.byteLength !== meta.n * meta.d * 2 || bufLabel.byteLength !== meta.n) {
      throw new Error(
        `File model pose tidak utuh (acuan ${bufAcuan.byteLength} B, label ${bufLabel.byteLength} B). ` +
        'Kemungkinan direbut download manager (IDM). Kecualikan localhost di IDM lalu muat ulang.');
    }
    const klasifikator = new KlasifikasiPose(
      meta, float16ke32(new Uint16Array(bufAcuan)), new Uint8Array(bufLabel));
    const { PoseLandmarker, FilesetResolver } = await import(`${MP_VERSI}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${MP_VERSI}/wasm`);
    const buat = delegate => PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: urlPose('models/pose_landmarker_lite.task'), delegate },
      runningMode: 'VIDEO', numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    let pendeteksi;
    try { pendeteksi = await buat('GPU'); } catch { pendeteksi = await buat('CPU'); }
    return { pendeteksi, klasifikator };
  })();
  _muatModel.catch(() => { _muatModel = null; });   // boleh dicoba lagi bila gagal
  return _muatModel;
}
const nama = g => (POSE_INFO[g] && POSE_INFO[g].nama) || formatNama(g);

// Animasi pengganti (sementara) — orang lidi bergerak
const ANIMASI_SEMENTARA = `
<svg class="ph-stick" viewBox="0 0 120 160" aria-hidden="true">
  <g class="ph-body">
    <circle cx="60" cy="28" r="14"/>
    <line x1="60" y1="42" x2="60" y2="95"/>
    <g class="ph-arm-l"><line x1="60" y1="55" x2="32" y2="80"/></g>
    <g class="ph-arm-r"><line x1="60" y1="55" x2="88" y2="80"/></g>
    <g class="ph-leg-l"><line x1="60" y1="95" x2="42" y2="145"/></g>
    <g class="ph-leg-r"><line x1="60" y1="95" x2="78" y2="145"/></g>
  </g>
</svg>`;

const TEMPLATE = `
<div class="ph-box">
  <div class="ph-head">
    <div>
      <small class="ph-kicker">BASE HEALING</small>
      <h2 id="phTitle">Pose Detection for Heal</h2>
      <span class="ph-who"></span>
    </div>
    <button type="button" class="ph-close" aria-label="Tutup Pose Heal">×</button>
  </div>
  <div class="ph-hp"><div class="m"><i></i></div><b class="ph-hp-txt"></b></div>
  <div class="ph-main">
  <div class="ph-stage">
    <canvas class="ph-canvas" width="640" height="480"></canvas>
    <button type="button" class="ph-flip" title="Ganti kamera depan / belakang">🔄 Kamera depan</button>
    <div class="ph-tut" hidden>
      <div class="ph-tut-media"></div>
      <b class="ph-tut-nama"></b>
      <p class="ph-tut-cara"></p>
      <small class="ph-tut-note"></small>
      <div class="ph-tut-bar"><i></i></div>
      <button type="button" class="ph-tut-skip">Saya siap →</button>
    </div>
  </div>
  <div class="ph-side">
    <div class="ph-status" aria-live="polite"></div>
    <div class="ph-moves"></div>
  </div>
  </div>
</div>`;

/**
 * @param {object} opsi
 * @param {HTMLElement} opsi.root           wadah panel (disembunyikan saat tertutup)
 * @param {(id:string)=>object|null} opsi.getPlayer
 * @param {(id:string)=>string|null} opsi.cekAktif  alasan sesi harus berhenti (gugur, match selesai), atau null
 * @param {(event:object)=>({ok:boolean, alasan:string, healed?:number}|Promise<…>)} opsi.aksi
 *        poseHealMulai / poseHealSelesai / poseHealBatal; boleh mengembalikan Promise (backend).
 *        getPlayer(id) mengembalikan { id, label?, team, hp, poseHealUsed: [] }.
 * @param {()=>void} [opsi.onTutup]
 */
export function buatPoseHeal(opsi) {
  const { root, getPlayer, cekAktif, aksi, onTutup = () => {} } = opsi;
  root.innerHTML = TEMPLATE;
  const q = s => root.querySelector(s);
  const kanvas = q('.ph-canvas');
  const ctx = kanvas.getContext('2d');
  const stage = q('.ph-stage');
  const video = document.createElement('video');
  video.playsInline = true; video.muted = true;

  const stab  = new StabilisatorDeteksi();
  const halus = new LabelHalus();

  let lib = null, pose = null, stream = null, rafId = 0, token = 0;
  let terbuka = false, pid = null;
  let fase = 'TUTUP', tFase = 0, gerakan = null, penilai = null, hasil = null;
  let pesanErr = '', statusPesan = '', statusError = false, sigMenu = '';
  let terlihat = false, labelKini = '-', teksDeteksi = '-', kodeDeteksi = 'abu', hijauTarget = false;
  let cocokKini = false, videoTerakhir = -1;
  let durTutorial = POSE_TUTORIAL_MS;   // durasi tutorial aktif (video = panjang video)

  // Arah kamera pose: 'user' (depan, default) | 'environment' (belakang). Diingat di browser ini.
  const KUNCI_FACING = 'sim_pose_facing';
  let facing = 'user';
  try {
    const f = localStorage.getItem(KUNCI_FACING);
    if (f === 'user' || f === 'environment') facing = f;
  } catch (_e) {}
  let gantiKamera = false;
  const cermin = () => facing === 'user';   // kamera depan ditampilkan seperti cermin

  /** Buka kamera sesuai `facing` (exact dulu, lalu ideal bila perangkat hanya punya satu kamera). */
  async function bukaKameraPose() {
    const minta = facingMode => navigator.mediaDevices.getUserMedia({
      // 30 fps = fps video latih model (meta.json fps_acuan); frame rapat → klasifikasi lebih stabil
      video: { facingMode, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    let s;
    try { s = await minta({ exact: facing }); }
    catch (e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
      s = await minta({ ideal: facing });
    }
    video.srcObject = s;
    await video.play();
    return s;
  }

  async function balikKamera() {
    if (gantiKamera || !(fase === 'MENU' || fase === 'ERROR')) return;
    gantiKamera = true;
    const sesi = token;
    const tombol = q('.ph-flip');
    tombol.disabled = true;
    facing = facing === 'user' ? 'environment' : 'user';
    try { localStorage.setItem(KUNCI_FACING, facing); } catch (_e) {}
    if (lib && stream) lib.tutupKamera(stream);
    stream = null;
    try {
      const s = await bukaKameraPose();
      if (sesi !== token) { lib.tutupKamera(s); return; }
      stream = s;
      videoTerakhir = -1;
      resetDeteksi();
      if (fase === 'ERROR' && pose) ubah('MENU');
    } catch (e) {
      if (sesi !== token) return;
      pesanErr = `Kamera ${facing === 'user' ? 'depan' : 'belakang'} gagal dibuka: ${e && e.name ? e.name : e}`;
      ubah('ERROR');
    } finally {
      gantiKamera = false;
      tombol.disabled = false;
      labelFlip();
    }
  }
  function labelFlip() {
    q('.ph-flip').textContent = `🔄 Kamera ${facing === 'user' ? 'depan' : 'belakang'}`;
  }

  const now = () => performance.now();
  const ubah = f => { fase = f; tFase = now(); perbarui(); };
  const setStatus = (teks, err = false) => { statusPesan = teks; statusError = err; perbarui(); };
  const kirimSinyal = valid => window.dispatchEvent(
    new CustomEvent('ops-healing-pose-valid', { detail: { valid, gerakan, playerId: pid } }));

  function resetDeteksi() {
    stab.reset(); halus.reset();
    if (pose) pose.klasifikator.reset();
    hijauTarget = false; teksDeteksi = '-'; kodeDeteksi = 'abu';
  }

  // ── Tampilan DOM (header, HP, tombol gerakan) ───────────────────
  function perbarui() {
    if (!terbuka) return;
    const p = getPlayer(pid);
    const hp = p ? p.hp : 0;
    const used = p ? p.poseHealUsed : [];
    const alasanStop = cekAktif(pid);
    const sig = JSON.stringify([fase, hp, used, gerakan, alasanStop, statusPesan, statusError, p && p.team]);
    if (sig === sigMenu) return;
    sigMenu = sig;

    q('.ph-who').textContent = p ? `Pemain ${p.label || '#' + p.id} · Tim ${p.team}` : '';
    q('.ph-hp i').style.width = `${(hp / HP_PLAYER_AWAL) * 100}%`;
    q('.ph-hp-txt').textContent = `HP ${hp}/${HP_PLAYER_AWAL} · ${used.length}/${POSE_GERAKAN.length} gerakan dipakai`;

    const penuh = hp >= HP_PLAYER_AWAL;
    q('.ph-moves').innerHTML = POSE_GERAKAN.map((g, i) => {
      const dipakai = used.includes(g);
      const mati = dipakai || fase !== 'MENU' || !!alasanStop || penuh;
      const cls = ['ph-move', dipakai ? 'used' : '', g === gerakan ? 'active' : ''].join(' ');
      const ket = dipakai ? '✓ sudah dipakai'
                : penuh   ? 'HP penuh'
                : `+${POSE_HEAL_HP} HP`;
      return `<button type="button" class="${cls}" data-g="${g}"${mati ? ' disabled' : ''}>` +
             `<span class="no">${i + 1}</span><b>${nama(g)}</b>` +
             `<small>${ket}</small></button>`;
    }).join('');
    q('.ph-flip').disabled = gantiKamera || !(fase === 'MENU' || fase === 'ERROR');

    let teks = statusPesan, err = statusError;
    if (!teks) {
      if (fase === 'MUAT') teks = 'Memuat model pose & membuka kamera depan…';
      else if (fase === 'ERROR') { teks = pesanErr; err = true; }
      else if (alasanStop) { teks = alasanStop; err = true; }
      else if (used.length >= POSE_GERAKAN.length) teks = 'Semua gerakan sudah dipakai.';
      else if (penuh) teks = `HP sudah penuh (${HP_PLAYER_AWAL}). Gerakan bisa dipilih setelah HP berkurang (terkena tembakan).`;
      else if (fase === 'MENU') teks = `Pilih satu gerakan. Berhasil = +${POSE_HEAL_HP} HP, tiap gerakan hanya bisa berhasil sekali.`;
      else if (gerakan) teks = `Sedang: ${nama(gerakan)}`;
    }
    const st = q('.ph-status');
    st.textContent = teks;
    st.classList.toggle('err', !!err);
  }

  // ── Tutorial (animasi sementara) ────────────────────────────────
  /** Mulai ulang bilah progres tutorial dengan durasi tertentu. */
  function aturBilahTutorial(ms) {
    durTutorial = ms;
    tFase = now();
    const bar = q('.ph-tut-bar i');
    bar.style.animation = 'none';
    void bar.offsetWidth;   // restart animasi
    bar.style.animation = `ph-isi ${ms}ms linear forwards`;
  }

  /** Animasi pengganti (orang lidi) bila belum ada animasi asli / video gagal dimuat. */
  function pakaiAnimasiPengganti() {
    const media = q('.ph-tut-media');
    media.classList.remove('vid');
    media.innerHTML = ANIMASI_SEMENTARA;
    q('.ph-tut-note').textContent = 'Animasi tutorial sementara (akan diganti animasi asli)';
    aturBilahTutorial(POSE_TUTORIAL_MS);
  }

  function tampilTutorial(g) {
    const tut = q('.ph-tut');
    const src = POSE_TUTORIAL_SRC[g];
    const media = q('.ph-tut-media');
    q('.ph-tut-nama').textContent = nama(g);
    q('.ph-tut-cara').textContent = (POSE_INFO[g] && POSE_INFO[g].cara) || '';
    q('.ph-tut-note').textContent = '';
    tut.hidden = false;
    q('.ph-flip').hidden = true;   // jangan menutupi video tutorial

    if (src && /\.(mp4|webm)$/i.test(src)) {
      // Video animasi asli: diputar sekali sampai selesai, lalu lanjut ke persiapan.
      media.classList.add('vid');
      media.innerHTML = '';
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.autoplay = true; v.preload = 'auto';
      v.setAttribute('aria-label', `Animasi tutorial ${nama(g)}`);
      // Batas sementara sampai durasi video diketahui (jaga-jaga video lambat dimuat)
      aturBilahTutorial(POSE_TUTORIAL_MS * 3);
      v.addEventListener('loadedmetadata', () => {
        if (fase === 'TUTORIAL' && Number.isFinite(v.duration)) aturBilahTutorial(v.duration * 1000 + 300);
      });
      v.addEventListener('ended', () => { if (fase === 'TUTORIAL') keBersiap(); });
      v.addEventListener('error', () => { if (fase === 'TUTORIAL') pakaiAnimasiPengganti(); });
      v.src = src;
      media.append(v);
      v.play().catch(() => {});
    } else if (src) {
      media.classList.remove('vid');
      media.innerHTML = `<img src="${src}" alt="Tutorial ${nama(g)}">`;
      aturBilahTutorial(POSE_TUTORIAL_MS);
    } else {
      pakaiAnimasiPengganti();
    }
  }
  function sembunyikanTutorial() {
    const tut = q('.ph-tut');
    tut.hidden = true;
    q('.ph-tut-media').innerHTML = '';
    q('.ph-tut-media').classList.remove('vid');
    q('.ph-flip').hidden = false;
  }

  // ── Aksi ────────────────────────────────────────────────────────
  let memilih = false;
  async function pilih(g) {
    if (fase !== 'MENU' || memilih) return;
    memilih = true;
    const sesi = token;
    let r;
    try { r = await aksi({ type: 'poseHealMulai', playerId: pid, gerakan: g }); }
    catch (e) { r = { ok: false, alasan: (e && e.message) || 'Gagal memulai gerakan' }; }
    finally { memilih = false; }
    if (sesi !== token || fase !== 'MENU') return;
    if (!r.ok) { setStatus(r.alasan, true); return; }
    gerakan = g; hasil = null; statusPesan = '';
    tampilTutorial(g);
    ubah('TUTORIAL');
  }

  function keBersiap() {
    sembunyikanTutorial();
    ubah('BERSIAP');
  }

  function batalkan(alasan) {
    if (!FASE_AKTIF.includes(fase)) return;
    sembunyikanTutorial();
    if (fase === 'GERAK') kirimSinyal(false);
    Promise.resolve(aksi({ type: 'poseHealBatal', playerId: pid, alasan })).catch(() => {});
    gerakan = null; penilai = null;
    statusPesan = alasan; statusError = true;
    ubah('MENU');
  }

  async function selesaiGerak(gagalDeteksi = false) {
    const berhasil = !gagalDeteksi && penilai && lulusGerakan(penilai);
    kirimSinyal(false);
    const sesi = token;
    ubah('SIMPAN');   // menunggu hasil disimpan (backend); loop tidak memicu selesai lagi
    let r;
    try { r = await aksi({ type: 'poseHealSelesai', playerId: pid, gerakan, berhasil }); }
    catch (e) { r = { ok: false, alasan: (e && e.message) || 'Hasil heal gagal disimpan' }; }
    if (sesi !== token) return;
    hasil = {
      berhasil: r.ok,
      healed: r.healed || 0,
      benar: Math.min(detikBenar(penilai), POSE_BENAR_MS / 1000),
      gagalDeteksi
    };
    statusPesan = r.alasan; statusError = !r.ok;
    ubah('HASIL');
  }

  // ── Loop kamera + deteksi ───────────────────────────────────────
  function loop() {
    if (!terbuka) return;
    rafId = requestAnimationFrame(loop);
    const t = now();
    const lewat = t - tFase;

    // Pemain gugur / match selesai → hentikan sesi gerakan
    const alasanStop = cekAktif(pid);
    if (alasanStop && FASE_AKTIF.includes(fase)) batalkan(`${alasanStop}. Heal dibatalkan.`);

    // Transisi berbasis waktu (tetap jalan walau frame kamera tersendat)
    if (fase === 'TUTORIAL' && lewat >= durTutorial) keBersiap();
    else if (fase === 'BERSIAP' && lewat >= POSE_BERSIAP_MS) {
      stab.reset(); hijauTarget = false; teksDeteksi = '-'; kodeDeteksi = 'abu';
      ubah('DETEKSI');
    }
    else if (fase === 'DETEKSI' && lewat >= POSE_TUNGGU_DETEKSI_MS) selesaiGerak(true);
    else if (fase === 'GERAK' && lewat >= POSE_GERAK_MS) selesaiGerak(false);
    else if (fase === 'HASIL' && lewat >= POSE_HASIL_MS) { gerakan = null; penilai = null; ubah('MENU'); }
    perbarui();

    const W0 = kanvas.width, H0 = kanvas.height;
    if (fase === 'MUAT' || fase === 'ERROR' || !pose || !stream) {
      ctx.fillStyle = '#111'; ctx.fillRect(0, 0, W0, H0);
      if (lib) lib.tulis(ctx, fase === 'ERROR' ? 'Kamera / model gagal dimuat' : 'Memuat model pose…',
        W0 / 2, H0 / 2, '#fff', Math.max(16, Math.round(W0 / 26)), 'center');
      return;
    }
    if (video.readyState < 2 || video.currentTime === videoTerakhir) return;
    videoTerakhir = video.currentTime;

    if (kanvas.width !== video.videoWidth || kanvas.height !== video.videoHeight) {
      kanvas.width = video.videoWidth; kanvas.height = video.videoHeight;
      stage.style.aspectRatio = `${video.videoWidth}/${video.videoHeight}`;
    }
    const W = kanvas.width, H = kanvas.height, U = Math.max(14, Math.round(W / 26));
    const { tulis, bilah, gambarKerangka, WARNA } = lib;

    // Gambar kamera (dicermin bila kamera depan) lalu deteksi pose.
    // Cermin hanya tampilan; landmark untuk klasifikasi tetap dari frame asli.
    ctx.save();
    if (cermin()) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, W, H);
    ctx.restore();
    const det = pose.pendeteksi.detectForVideo(video, t);
    const detik = t / 1000;
    pose.klasifikator.aturBingkai(video.videoWidth, video.videoHeight);

    terlihat = false; labelKini = '-';
    let lab = null, conf = 0;
    if (det.landmarks && det.landmarks.length) {
      const lm = det.landmarks[0];
      gambarKerangka(ctx, lm, W, H, cermin());
      if (badanLengkap(lm)) {
        terlihat = true;
        [lab, conf] = pose.klasifikator.prediksiFrame(lm, detik);
        labelKini = halus.perbarui(lab, conf, detik);
      }
    }
    if (!terlihat) resetDeteksi();

    // Stabilisator (sama dengan mode tes deteksi proyek pose): hijau = gerakan terkunci
    if (terlihat && (fase === 'DETEKSI' || fase === 'MENU')) {
      [teksDeteksi, kodeDeteksi] = stab.perbarui(lab, conf, detik);
    }
    hijauTarget = fase === 'DETEKSI' && terlihat && kodeDeteksi === 'hijau' && teksDeteksi === formatNama(gerakan);

    cocokKini = false;
    if (fase === 'DETEKSI' && hijauTarget) {
      penilai = new PenilaiGerakan(gerakan);
      ubah('GERAK');
      kirimSinyal(true);
    } else if (fase === 'GERAK') {
      cocokKini = terlihat && labelKini === gerakan;
      penilai.tambah(Math.min((now() - tFase) / 1000, POSE_GERAK_MS / 1000), cocokKini);
      kirimSinyal(cocokKini);
      if (lulusGerakan(penilai)) selesaiGerak(false);   // 6 dtk benar tercapai → langsung lulus
    }

    stage.classList.toggle('ok', hijauTarget || (fase === 'GERAK' && cocokKini));
    stage.classList.toggle('no', fase === 'GERAK' && !cocokKini);

    // ── Overlay teks per fase ──
    const sisa = ms => Math.max(0, (ms - (now() - tFase)) / 1000);
    const peringatanBadan = () => {
      if (!terlihat) tulis(ctx, 'MUNDUR: seluruh badan harus terlihat', W / 2, H - U, WARNA.oranye, U * 0.8, 'center');
    };

    if (fase === 'MENU') {
      tulis(ctx, 'Pilih gerakan di bawah', W / 2, U * 1.6, WARNA.kuning, U * 1.1, 'center');
      if (terlihat) {
        const warna = WARNA[kodeDeteksi] || WARNA.abu;
        tulis(ctx, `Terbaca: ${teksDeteksi}`, 12, H - U, warna, U * 0.85);
      } else peringatanBadan();

    } else if (fase === 'BERSIAP') {
      tulis(ctx, 'BERSIAP', W / 2, H * 0.22, WARNA.putih, U, 'center');
      tulis(ctx, nama(gerakan).toUpperCase(), W / 2, H * 0.22 + U * 1.7, WARNA.kuning, U * 1.4, 'center');
      tulis(ctx, String(Math.max(1, Math.ceil(sisa(POSE_BERSIAP_MS)))), W / 2, H * 0.62, WARNA.hijau, U * 5, 'center');
      peringatanBadan();

    } else if (fase === 'DETEKSI') {
      tulis(ctx, 'LAKUKAN GERAKAN!', W / 2, H * 0.14, WARNA.kuning, U * 1.4, 'center');
      tulis(ctx, nama(gerakan).toUpperCase(), W / 2, H * 0.14 + U * 1.6, WARNA.putih, U * 1.1, 'center');
      tulis(ctx, 'Tunggu sampai terdeteksi HIJAU', W / 2, H * 0.14 + U * 2.9, WARNA.biru, U * 0.8, 'center');
      if (terlihat) {
        const benar = teksDeteksi === formatNama(gerakan);
        const warna = benar ? (WARNA[kodeDeteksi] || WARNA.abu) : kodeDeteksi === 'hijau' ? WARNA.merah : (WARNA[kodeDeteksi] || WARNA.abu);
        tulis(ctx, `Terdeteksi: ${teksDeteksi}`, 12, H - U * 2.2, warna, U * 0.9);
        // Meter kecocokan: porsi bacaan ~1,25 dtk terakhir yang sama dengan target.
        // Hijau terkunci bila ≥55% konsisten ±0,5 dtk (StabilisatorDeteksi proyek pose).
        const riw = stab.riwayat || [];
        const cocok = riw.length ? riw.filter(e => e.label === gerakan).length / riw.length : 0;
        bilah(ctx, 12, H * 0.14 + U * 3.5, W - 24, Math.round(U * 0.55), cocok,
          cocok >= 0.55 ? WARNA.hijau : cocok >= 0.3 ? WARNA.kuning : WARNA.merah);
        tulis(ctx, `Kecocokan ${Math.round(cocok * 100)}%`, W / 2, H * 0.14 + U * 4.9, WARNA.putih, U * 0.75, 'center');
        // Tips muncul setelah 40% batas waktu (10 dtk → setelah 4 dtk) bila kecocokan masih rendah
        if (sisa(POSE_TUNGGU_DETEKSI_MS) < (POSE_TUNGGU_DETEKSI_MS / 1000) * 0.6 && cocok < 0.3) {
          tulis(ctx, 'Tips: gerakan lebih besar & berulang, badan menghadap kamera',
            W / 2, H * 0.14 + U * 6, WARNA.oranye, U * 0.7, 'center');
        }
      }
      tulis(ctx, `batas ${Math.ceil(sisa(POSE_TUNGGU_DETEKSI_MS))} dtk`, W - 12, H - U * 2.2, WARNA.putih, U * 0.75, 'right');
      peringatanBadan();

    } else if (fase === 'GERAK') {
      const target = POSE_BENAR_MS / 1000;
      const benar = Math.min(detikBenar(penilai), target);
      tulis(ctx, nama(gerakan).toUpperCase(), W / 2, H * 0.12, WARNA.kuning, U * 1.3, 'center');
      // Bilah utama: kemajuan waktu gerakan BENAR menuju 6 dtk
      bilah(ctx, 12, H * 0.15, W - 24, Math.round(U * 0.7), benar / target, WARNA.hijau);
      tulis(ctx, `Benar ${benar.toFixed(1)} / ${target.toFixed(1)} dtk`, W / 2, H * 0.15 + U * 1.9,
        WARNA.putih, U * 0.85, 'center');
      // Bilah tipis: sisa jendela waktu 10 dtk
      bilah(ctx, 12, H * 0.15 + U * 2.5, W - 24, Math.max(4, Math.round(U * 0.25)),
        1 - (now() - tFase) / POSE_GERAK_MS, WARNA.kuning);
      tulis(ctx, `Terbaca: ${labelKini === '-' ? '-' : formatNama(labelKini)}`, 12, H - U * 2.3,
        cocokKini ? WARNA.hijau : WARNA.merah, U * 0.9);
      tulis(ctx, `Butuh ${Math.max(0, target - benar).toFixed(1)} dtk lagi`, 12, H - U, WARNA.putih, U * 0.8);
      tulis(ctx, `sisa ${sisa(POSE_GERAK_MS).toFixed(1)} dtk`, W - 12, H - U, WARNA.putih, U * 0.9, 'right');

    } else if (fase === 'SIMPAN') {
      tulis(ctx, 'Menyimpan hasil…', W / 2, H * 0.5, WARNA.putih, U * 1.2, 'center');

    } else if (fase === 'HASIL' && hasil) {
      const ok = hasil.berhasil;
      tulis(ctx, ok ? `BERHASIL! +${hasil.healed} HP` : 'GAGAL +0 HP', W / 2, H * 0.45,
        ok ? WARNA.hijau : WARNA.merah, U * 1.6, 'center');
      const rinci = hasil.gagalDeteksi
        ? 'Gerakan tidak terdeteksi dalam batas waktu'
        : `Gerakan benar ${hasil.benar.toFixed(1)} / ${(POSE_BENAR_MS / 1000).toFixed(1)} dtk (jendela ${POSE_GERAK_MS / 1000} dtk)`;
      tulis(ctx, rinci, W / 2, H * 0.45 + U * 1.6, WARNA.putih, U * 0.7, 'center');
      if (!ok) tulis(ctx, 'Gerakan masih bisa dicoba lagi', W / 2, H * 0.45 + U * 2.8, WARNA.kuning, U * 0.75, 'center');
    }
  }

  // ── Buka / tutup panel ──────────────────────────────────────────
  async function buka(playerId) {
    if (terbuka) tutup();
    const sesi = ++token;
    pid = String(playerId);
    terbuka = true;
    fase = 'MUAT'; tFase = now(); gerakan = null; hasil = null;
    statusPesan = ''; statusError = false; sigMenu = ''; pesanErr = '';
    root.hidden = false;
    document.body.classList.add('ph-open');
    perbarui();
    rafId = requestAnimationFrame(loop);

    try {
      lib = lib || await import('./proyek_militer_pose/web/pose.js');
      pose = await muatModelPose();
      if (sesi !== token) return;
      const s = await bukaKameraPose();
      if (sesi !== token) { lib.tutupKamera(s); return; }
      stream = s;
      kanvas.width = video.videoWidth || 640; kanvas.height = video.videoHeight || 480;
      stage.style.aspectRatio = `${kanvas.width}/${kanvas.height}`;
      videoTerakhir = -1;
      resetDeteksi();
      window.OPERATION_SURABAYA_POSE_DETECTOR_READY = true;
      ubah('MENU');
    } catch (e) {
      if (sesi !== token) return;
      console.error(e);
      const izin = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      pesanErr = izin
        ? 'Akses kamera ditolak. Izinkan kamera di browser lalu buka lagi.'
        : `Gagal memuat Pose Detection: ${e && e.message ? e.message : e}. ` +
          'Pastikan online (MediaPipe dari CDN) dan dibuka lewat localhost/HTTPS.';
      ubah('ERROR');
    }
  }

  function tutup() {
    if (!terbuka) return;
    batalkan('Pose Heal ditutup, gerakan dibatalkan (tidak terpakai)');
    token++;
    terbuka = false;
    cancelAnimationFrame(rafId);
    sembunyikanTutorial();
    if (lib && stream) lib.tutupKamera(stream);
    stream = null; video.srcObject = null;
    stage.classList.remove('ok', 'no');
    fase = 'TUTUP'; gerakan = null; pid = null;
    root.hidden = true;
    document.body.classList.remove('ph-open');
    onTutup();
  }

  // ── Event ───────────────────────────────────────────────────────
  q('.ph-close').addEventListener('click', tutup);
  q('.ph-flip').addEventListener('click', balikKamera);
  labelFlip();
  q('.ph-tut-skip').addEventListener('click', () => { if (fase === 'TUTORIAL') keBersiap(); });
  q('.ph-moves').addEventListener('click', e => {
    const b = e.target.closest('button[data-g]');
    if (b && !b.disabled) pilih(b.dataset.g);
  });
  document.addEventListener('keydown', e => { if (terbuka && e.key === 'Escape') tutup(); });
  window.addEventListener('pagehide', tutup);

  return {
    buka,
    tutup,
    perbarui,
    get terbuka() { return terbuka; },
    get playerId() { return pid; },
  };
}
