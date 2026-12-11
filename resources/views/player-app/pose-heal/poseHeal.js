// poseHeal.js
// Panel "Pose Detection for Heal": kamera → MediaPipe Pose → KNN (proyek_militer_pose).
// Aturan game (gerakan acak, +HP, validasi) TIDAK ditentukan di sini: semuanya diminta lewat
// opsi.aksi(event), yang di Player Portal diteruskan ke backend FastAPI (Promise).
//
// Alur satu sesi (dimulai otomatis setelah scan QR base sendiri):
//   MUAT (model + kamera) → ACAK (server mengacak 2 gerakan, animasi roda acak)
//   → untuk tiap gerakan:
//       TUTORIAL (animasi/video gerakan) → BERSIAP 5 dtk → GERAK: kumpulkan 6 dtk gerakan
//       BENAR dalam jendela 10 dtk (lulus begitu 6 dtk tercapai) → SIMPAN → HASIL (+5 HP / 0)
//   → RINGKASAN (total HP sesi; bisa acak sesi baru bila HP belum penuh)
//
// Logika deteksi dipakai LANGSUNG dari proyek_militer_pose/web agar sama dengan proyek kelompok:
//   • pose.js     : gambar kerangka & teks
//   • engine.js   : KlasifikasiPose, badanLengkap, formatNama
//   • aturan.js   : LabelHalus + PenilaiGerakan (catatan [detik, cocok])
//
// Selama fase GERAK, modul ini mengirim event window `ops-healing-pose-valid`
// (detail.valid) dan menyetel window.OPERATION_SURABAYA_POSE_DETECTOR_READY = true.

import { badanLengkap, formatNama, KlasifikasiPose, float16ke32 } from './proyek_militer_pose/web/engine.js';
import { PenilaiGerakan, LabelHalus } from './proyek_militer_pose/web/aturan.js';
import {
  POSE_GERAKAN, POSE_GERAKAN_SESI, POSE_INFO, POSE_HEAL_HP, POSE_GERAK_MS, POSE_BENAR_MS,
  POSE_TUTORIAL_MS, POSE_TUTORIAL_ULANG, POSE_BERSIAP_MS, POSE_HASIL_MS, POSE_ACAK_MIN_MS, POSE_RENCANA_MS,
  POSE_TUTORIAL_SRC, HP_PLAYER_AWAL
} from './config.js';

/** Fase yang berarti sesi sedang berjalan (menutup panel = membatalkan sisa sesi). */
const FASE_AKTIF = ['ACAK', 'RENCANA', 'TUTORIAL', 'BERSIAP', 'GERAK', 'SIMPAN', 'HASIL'];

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
//   1. URL file model diberi query "?v=sim" agar tidak direbut download manager (IDM).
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
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ── Efek suara kecil (Web Audio, tanpa file) ─────────────────────────
let _audio = null;
function bunyi(jenis) {
  try {
    _audio = _audio || new (window.AudioContext || window.webkitAudioContext)();
    if (_audio.state === 'suspended') _audio.resume();
    const nada = {
      tik:    [[660, 0, 0.09]],
      mulai:  [[880, 0, 0.12], [1320, 0.12, 0.22]],
      acak:   [[520, 0, 0.04]],
      pilih:  [[740, 0, 0.1], [990, 0.1, 0.16]],
      lulus:  [[660, 0, 0.12], [880, 0.12, 0.12], [1175, 0.24, 0.28]],
      gagal:  [[300, 0, 0.18], [220, 0.18, 0.3]],
      selesai:[[523, 0, 0.14], [659, 0.14, 0.14], [784, 0.28, 0.14], [1047, 0.42, 0.34]],
    }[jenis] || [];
    const t0 = _audio.currentTime;
    for (const [f, mulai, lama] of nada) {
      const osc = _audio.createOscillator(), g = _audio.createGain();
      osc.type = jenis === 'gagal' ? 'sawtooth' : 'square';
      osc.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + mulai);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + mulai + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + mulai + lama);
      osc.connect(g).connect(_audio.destination);
      osc.start(t0 + mulai); osc.stop(t0 + mulai + lama + 0.02);
    }
  } catch (_e) { /* audio tidak tersedia: abaikan */ }
}
const getar = pola => { try { navigator.vibrate?.(pola); } catch (_e) {} };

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
  <header class="ph-top">
    <button type="button" class="ph-close" aria-label="Keluar dari mode heal">✕ <span>Keluar</span></button>
    <div class="ph-head">
      <small class="ph-kicker">BASE HEALING · GERAKAN ACAK</small>
      <h2 id="phTitle">Pose Heal</h2>
      <span class="ph-who"></span>
    </div>
    <div class="ph-hp"><div class="m"><i></i><s></s></div><b class="ph-hp-txt"></b></div>
    <button type="button" class="ph-fs" title="Layar penuh" aria-label="Layar penuh"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button>
  </header>
  <div class="ph-stage">
    <canvas class="ph-canvas" width="640" height="480"></canvas>
    <button type="button" class="ph-flip" title="Ganti kamera depan / belakang">🔄 Kamera depan</button>
    <div class="ph-roll" hidden>
      <small class="ph-roll-kicker">MENGACAK GERAKAN</small>
      <div class="ph-roll-slots"></div>
      <p class="ph-roll-note"></p>
      <button type="button" class="ph-roll-go" hidden>Mulai sekarang ▶</button>
      <ol class="ph-rules"></ol>
    </div>
    <div class="ph-tut" hidden>
      <small class="ph-tut-step"></small>
      <div class="ph-tut-media"></div>
      <b class="ph-tut-nama"></b>
      <p class="ph-tut-cara"></p>
      <small class="ph-tut-rep"></small>
      <small class="ph-tut-note"></small>
      <div class="ph-tut-bar"><i></i></div>
      <button type="button" class="ph-tut-skip">Saya siap →</button>
    </div>
    <div class="ph-sum" hidden>
      <small class="ph-sum-kicker">SESI SELESAI</small>
      <b class="ph-sum-hp"></b>
      <p class="ph-sum-txt"></p>
      <div class="ph-sum-list"></div>
      <div class="ph-sum-actions">
        <button type="button" class="ph-again">🎲 Acak gerakan baru</button>
        <button type="button" class="ph-done">Kembali ke arena</button>
      </div>
    </div>
  </div>
  <footer class="ph-bottom">
    <div class="ph-status" aria-live="polite"></div>
    <div class="ph-plan">
      <span class="ph-plan-total"></span>
      <div class="ph-moves"></div>
    </div>
  </footer>
</div>`;

/**
 * @param {object} opsi
 * @param {HTMLElement} opsi.root           wadah panel (disembunyikan saat tertutup)
 * @param {(id:string)=>object|null} opsi.getPlayer  { id, label?, team, hp, maxHp? }
 * @param {(id:string)=>string|null} opsi.cekAktif  alasan sesi harus berhenti (gugur, match selesai), atau null
 * @param {(event:object)=>Promise<object>|object} opsi.aksi
 *        poseHealSesi    → { ok, alasan, moves:[..], sessionId, healPerMove? }
 *        poseHealSelesai → { ok, alasan, healed? }   (event: gerakan, berhasil, sessionId)
 *        poseHealBatal   → (diabaikan)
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

  const halus = new LabelHalus();

  let lib = null, pose = null, stream = null, rafId = 0, token = 0;
  let terbuka = false, pid = null;
  let fase = 'TUTUP', tFase = 0, gerakan = null, penilai = null, hasil = null;
  let pesanErr = '', statusPesan = '', statusError = false, sigMenu = '';
  let terlihat = false, labelKini = '-', cocokKini = false, videoTerakhir = -1;
  // Inferensi AI dibatasi 15 FPS; rendering overlay tetap mengikuti frame kamera.
  const INTERVAL_INFERENSI_POSE_MS = 1000 / 15;
  let inferensiPoseTerakhir = 0;
  let landmarkPoseTerakhir = null;
  let durTutorial = POSE_TUTORIAL_MS;
  let detikBersiapLalu = -1;
  let hpSebelumSesi = 0;

  /** Sesi acak aktif: { id, moves:[g1,g2], hasil:[{ok, healed, benar, alasan}|null], idx, healPerMove } */
  let sesi = null;
  let acakTimer = 0;

  // Arah kamera pose: 'user' (depan, default) | 'environment' (belakang). Diingat di browser ini.
  const KUNCI_FACING = 'sim_pose_facing';
  let facing = 'user';
  try {
    const f = localStorage.getItem(KUNCI_FACING);
    if (f === 'user' || f === 'environment') facing = f;
  } catch (_e) {}
  let gantiKamera = false;
  const cermin = () => facing === 'user';   // kamera depan ditampilkan seperti cermin

  const now = () => performance.now();
  const ubah = f => { fase = f; tFase = now(); perbarui(); };
  const setStatus = (teks, err = false) => { statusPesan = teks; statusError = err; perbarui(); };
  const kirimSinyal = valid => window.dispatchEvent(
    new CustomEvent('ops-healing-pose-valid', { detail: { valid, gerakan, playerId: pid } }));
  const healPerMove = () => (sesi && sesi.healPerMove) || POSE_HEAL_HP;
  const jumlahGerakan = () => (sesi ? sesi.moves.length : POSE_GERAKAN_SESI);
  const totalHealSesi = () => (sesi ? sesi.hasil.reduce((s, h) => s + (h && h.ok ? h.healed : 0), 0) : 0);
  const dataPemain = () => {
    const p = getPlayer(pid);
    return { p, hp: p ? Number(p.hp) || 0 : 0, max: (p && Number(p.maxHp)) || HP_PLAYER_AWAL };
  };

  /** Buka kamera sesuai `facing` (exact dulu, lalu ideal bila perangkat hanya punya satu kamera). */
  async function bukaKameraPose() {
    const minta = facingMode => navigator.mediaDevices.getUserMedia({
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

  const bolehBalik = () => !gantiKamera && ['RENCANA', 'TUTORIAL', 'RINGKASAN', 'ERROR'].includes(fase);

  async function balikKamera() {
    if (!bolehBalik()) return;
    gantiKamera = true;
    const sesiToken = token;
    const tombol = q('.ph-flip');
    tombol.disabled = true;
    facing = facing === 'user' ? 'environment' : 'user';
    try { localStorage.setItem(KUNCI_FACING, facing); } catch (_e) {}
    if (lib && stream) lib.tutupKamera(stream);
    stream = null;
    try {
      const s = await bukaKameraPose();
      if (sesiToken !== token) { lib.tutupKamera(s); return; }
      stream = s;
      videoTerakhir = -1;
      inferensiPoseTerakhir = 0;
      landmarkPoseTerakhir = null;
      resetDeteksi();
      if (fase === 'ERROR' && pose) mulaiSesi();
    } catch (e) {
      if (sesiToken !== token) return;
      pesanErr = `Kamera ${facing === 'user' ? 'depan' : 'belakang'} gagal dibuka: ${e && e.name ? e.name : e}`;
      ubah('ERROR');
    } finally {
      gantiKamera = false;
      tombol.disabled = false;
      labelFlip();
      perbarui();
    }
  }
  function labelFlip() {
    q('.ph-flip').textContent = `🔄 Kamera ${facing === 'user' ? 'depan' : 'belakang'}`;
  }

  function resetDeteksi() {
    halus.reset();
    if (pose) pose.klasifikator.reset();
    labelKini = '-';
  }

  // ── Tampilan DOM (header, HP, daftar gerakan sesi) ──────────────
  function perbarui() {
    if (!terbuka) return;
    const { p, hp, max } = dataPemain();
    const alasanStop = cekAktif(pid);
    const sig = JSON.stringify([fase, hp, max, gerakan, alasanStop, statusPesan, statusError, p && p.team,
      sesi && sesi.moves, sesi && sesi.hasil, sesi && sesi.idx, gantiKamera]);
    if (sig === sigMenu) return;
    sigMenu = sig;

    q('.ph-who').textContent = p ? `Pemain ${p.label || '#' + p.id} · Tim ${p.team}` : '';
    q('.ph-hp i').style.width = `${Math.max(0, Math.min(100, (hp / max) * 100))}%`;
    // Bayangan "potensi heal" sesi ini di bilah HP
    const sisaPotensi = sesi ? sesi.hasil.filter(h => h === null).length * healPerMove() : 0;
    q('.ph-hp s').style.left = `${Math.min(100, (hp / max) * 100)}%`;
    q('.ph-hp s').style.width = `${Math.max(0, Math.min(100 - (hp / max) * 100, (sisaPotensi / max) * 100))}%`;
    q('.ph-hp-txt').textContent = `HP ${hp}/${max}`;

    // Kartu gerakan sesi
    const total = jumlahGerakan();
    const kartu = [];
    for (let i = 0; i < total; i++) {
      const g = sesi && sesi.moves[i];
      const h = sesi && sesi.hasil[i];
      const aktif = sesi && i === sesi.idx && ['TUTORIAL', 'BERSIAP', 'GERAK', 'SIMPAN'].includes(fase);
      const status = !g ? 'acak' : h ? (h.ok ? 'ok' : h.lewati ? 'skip' : 'fail') : aktif ? 'active' : 'wait';
      const ket = {
        acak: 'Menunggu acakan…',
        wait: `Menunggu · +${healPerMove()} HP`,
        active: fase === 'TUTORIAL' ? 'Lihat contoh gerakan'
              : fase === 'BERSIAP' ? 'Bersiap…'
              : fase === 'SIMPAN' ? 'Menyimpan…' : 'Sedang dinilai',
        ok: `✓ Berhasil · +${h ? h.healed : 0} HP`,
        fail: '✗ Gagal · +0 HP',
        skip: 'Dilewati',
      }[status];
      kartu.push(`<div class="ph-move ${status}"><span class="no">${i + 1}</span>` +
        `<b>${g ? esc(nama(g)) : '???'}</b><small>${esc(ket)}</small></div>`);
    }
    q('.ph-moves').innerHTML = kartu.join('');
    q('.ph-plan-total').textContent = `+${totalHealSesi()} / +${total * healPerMove()} HP`;

    q('.ph-flip').disabled = !bolehBalik();

    let teks = statusPesan, err = statusError;
    if (!teks) {
      if (fase === 'MUAT') teks = 'Memuat model pose & membuka kamera…';
      else if (fase === 'ERROR') { teks = pesanErr; err = true; }
      else if (alasanStop) { teks = alasanStop; err = true; }
      else if (fase === 'ACAK') teks = 'Server sedang mengacak gerakan untukmu…';
      else if (fase === 'RENCANA') teks = `Lakukan ${total} gerakan ini. Tiap gerakan yang berhasil = +${healPerMove()} HP.`;
      else if (fase === 'TUTORIAL') teks = `Gerakan ${sesi.idx + 1}/${total}: perhatikan contoh ${nama(gerakan)}.`;
      else if (fase === 'BERSIAP') teks = 'Ambil posisi: seluruh badan harus terlihat kamera.';
      else if (fase === 'GERAK') teks = `Lakukan ${nama(gerakan)}! Kumpulkan ${POSE_BENAR_MS / 1000} dtk gerakan benar.`;
      else if (fase === 'RINGKASAN') teks = hp >= max ? 'HP sudah penuh. Kembali bertempur!' : 'Sesi selesai. Kamu bisa mengacak gerakan baru.';
    }
    const st = q('.ph-status');
    st.textContent = teks || '';
    st.classList.toggle('err', !!err);
  }

  function isiAturan() {
    q('.ph-rules').innerHTML = [
      `Server mengacak <b>${POSE_GERAKAN_SESI} gerakan</b> setiap scan base.`,
      `Tonton animasi contoh gerakan (diputar <b>${POSE_TUTORIAL_ULANG}×</b>, bisa dilewati dengan <b>Saya siap</b>).`,
      `Bersiap <b>${POSE_BERSIAP_MS / 1000} detik</b>, seluruh badan masuk kamera.`,
      `Lakukan gerakan: butuh <b>${POSE_BENAR_MS / 1000} detik benar</b> dalam <b>${POSE_GERAK_MS / 1000} detik</b>.`,
      `Lulus = <b>+${POSE_HEAL_HP} HP</b> per gerakan (maks +${POSE_HEAL_HP * POSE_GERAKAN_SESI} HP per sesi).`,
    ].map(t => `<li>${t}</li>`).join('');
  }

  // ── Pengacakan (animasi roda acak) ──────────────────────────────
  function tampilAcak(total) {
    const roll = q('.ph-roll');
    roll.hidden = false;
    q('.ph-roll-kicker').textContent = 'MENGACAK GERAKAN';
    q('.ph-roll-note').textContent = 'Gerakan dipilih acak oleh server…';
    q('.ph-roll-go').hidden = true;
    q('.ph-roll-slots').innerHTML = Array.from({ length: total },
      (_, i) => `<div class="ph-slot spin"><span class="no">${i + 1}</span><b>…</b></div>`).join('');
    const slots = [...root.querySelectorAll('.ph-slot b')];
    let n = 0;
    clearInterval(acakTimer);
    acakTimer = setInterval(() => {
      slots.forEach((el, i) => {
        if (el.parentElement.classList.contains('spin')) {
          el.textContent = nama(POSE_GERAKAN[(n + i * 3) % POSE_GERAKAN.length]);
        }
      });
      n++;
      if (n % 2 === 0) bunyi('acak');
    }, 85);
  }

  /** Hentikan slot satu per satu pada gerakan hasil acakan server. */
  function mendaratAcak(moves) {
    return new Promise(selesai => {
      const slotEls = [...root.querySelectorAll('.ph-slot')];
      moves.forEach((g, i) => {
        setTimeout(() => {
          const el = slotEls[i];
          if (!el) return;
          el.classList.remove('spin');
          el.classList.add('landed');
          el.querySelector('b').textContent = nama(g);
          bunyi('pilih'); getar(40);
          if (i === moves.length - 1) {
            clearInterval(acakTimer);
            selesai();
          }
        }, 450 + i * 650);
      });
    });
  }

  function sembunyikanAcak() {
    clearInterval(acakTimer);
    q('.ph-roll').hidden = true;
  }

  async function mulaiSesi() {
    const sesiToken = token;
    sembunyikanRingkasan();
    sesi = null; gerakan = null; penilai = null; hasil = null;
    statusPesan = ''; statusError = false;
    hpSebelumSesi = dataPemain().hp;
    ubah('ACAK');
    tampilAcak(POSE_GERAKAN_SESI);
    const t0 = now();
    let r;
    try { r = await aksi({ type: 'poseHealSesi', playerId: pid }); }
    catch (e) { r = { ok: false, alasan: (e && e.message) || 'Gagal mengacak gerakan' }; }
    if (sesiToken !== token || fase !== 'ACAK') return;
    if (!r || !r.ok || !Array.isArray(r.moves) || !r.moves.length) {
      sembunyikanAcak();
      tampilRingkasan(r && r.alasan ? r.alasan : 'Gerakan tidak dapat diacak.', true);
      return;
    }
    const tunggu = Math.max(0, POSE_ACAK_MIN_MS - (now() - t0));
    await new Promise(ok => setTimeout(ok, tunggu));
    if (sesiToken !== token || fase !== 'ACAK') return;

    sesi = {
      id: r.sessionId,
      moves: r.moves.slice(),
      hasil: r.moves.map(() => null),
      idx: 0,
      healPerMove: Number(r.healPerMove) || POSE_HEAL_HP,
    };
    perbarui();
    await mendaratAcak(sesi.moves);
    if (sesiToken !== token || fase !== 'ACAK') return;
    q('.ph-roll-kicker').textContent = 'GERAKAN KAMU';
    q('.ph-roll-note').textContent =
      `Lakukan ${sesi.moves.length} gerakan berurutan. Tiap gerakan berhasil = +${sesi.healPerMove} HP.`;
    q('.ph-roll-go').hidden = false;
    ubah('RENCANA');
  }

  // ── Tutorial (animasi gerakan) ──────────────────────────────────
  function aturBilahTutorial(ms) {
    durTutorial = ms;
    tFase = now();
    const bar = q('.ph-tut-bar i');
    bar.style.animation = 'none';
    void bar.offsetWidth;   // restart animasi
    bar.style.animation = `ph-isi ${ms}ms linear forwards`;
  }

  function pakaiAnimasiPengganti() {
    const media = q('.ph-tut-media');
    media.classList.remove('vid');
    media.innerHTML = ANIMASI_SEMENTARA;
    q('.ph-tut-note').textContent = 'Animasi tutorial sementara (video gagal dimuat)';
    q('.ph-tut-rep').textContent = `Contoh gerakan diputar ${POSE_TUTORIAL_ULANG}×`;
    aturBilahTutorial(POSE_TUTORIAL_MS * POSE_TUTORIAL_ULANG);
  }

  function tampilTutorial(g) {
    const tut = q('.ph-tut');
    const src = POSE_TUTORIAL_SRC[g];
    const media = q('.ph-tut-media');
    q('.ph-tut-step').textContent = `GERAKAN ${sesi.idx + 1} / ${sesi.moves.length} · +${healPerMove()} HP`;
    q('.ph-tut-nama').textContent = nama(g);
    q('.ph-tut-cara').textContent = (POSE_INFO[g] && POSE_INFO[g].cara) || '';
    q('.ph-tut-note').textContent = '';
    q('.ph-tut-rep').textContent = '';
    tut.hidden = false;
    q('.ph-flip').hidden = true;   // jangan menutupi video tutorial

    if (src && /\.(mp4|webm)$/i.test(src)) {
      // Video animasi asli: diputar POSE_TUTORIAL_ULANG kali (2×), lalu lanjut ke persiapan.
      // Tombol "Saya siap →" melewati sisa putaran.
      media.classList.add('vid');
      media.innerHTML = '';
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.autoplay = true; v.preload = 'auto';
      v.setAttribute('playsinline', '');
      v.setAttribute('aria-label', `Animasi tutorial ${nama(g)}`);
      let putaran = 1;
      const tulisPutaran = () => {
        q('.ph-tut-rep').textContent = `Contoh gerakan · putaran ${putaran} / ${POSE_TUTORIAL_ULANG}`;
      };
      tulisPutaran();
      // batas sementara sampai durasi video diketahui (jaga-jaga video lambat dimuat)
      aturBilahTutorial(POSE_TUTORIAL_MS * 3 * POSE_TUTORIAL_ULANG);
      v.addEventListener('loadedmetadata', () => {
        if (fase === 'TUTORIAL' && Number.isFinite(v.duration)) {
          // cadangan waktu 1,5 dtk: putaran kedua bisa tertunda sesaat saat diulang
          aturBilahTutorial(v.duration * 1000 * POSE_TUTORIAL_ULANG + 1500);
        }
      });
      v.addEventListener('ended', () => {
        if (fase !== 'TUTORIAL') return;
        if (putaran < POSE_TUTORIAL_ULANG) {
          putaran++;
          tulisPutaran();
          v.currentTime = 0;
          v.play().catch(() => {});
        } else keBersiap();
      });
      v.addEventListener('error', () => { if (fase === 'TUTORIAL') pakaiAnimasiPengganti(); });
      v.src = src;
      media.append(v);
      v.play().catch(() => {});
    } else if (src) {
      media.classList.remove('vid');
      media.innerHTML = `<img src="${esc(src)}" alt="Tutorial ${esc(nama(g))}">`;
      q('.ph-tut-rep').textContent = '';
      aturBilahTutorial(POSE_TUTORIAL_MS * POSE_TUTORIAL_ULANG);
    } else {
      pakaiAnimasiPengganti();
    }
  }
  function sembunyikanTutorial() {
    q('.ph-tut').hidden = true;
    q('.ph-tut-media').innerHTML = '';
    q('.ph-tut-media').classList.remove('vid');
    q('.ph-flip').hidden = false;
  }

  // ── Ringkasan sesi ──────────────────────────────────────────────
  function tampilRingkasan(alasanGagal = '', gagalTotal = false, diam = false) {
    sembunyikanTutorial();
    sembunyikanAcak();
    gerakan = null; penilai = null;
    const { hp, max } = dataPemain();
    const total = totalHealSesi();
    const el = q('.ph-sum');
    el.hidden = false;
    el.classList.toggle('bad', gagalTotal || total === 0);
    q('.ph-sum-kicker').textContent = gagalTotal ? 'POSE HEAL TIDAK TERSEDIA' : 'SESI SELESAI';
    q('.ph-sum-hp').textContent = gagalTotal ? '—' : `+${total} HP`;
    q('.ph-sum-txt').textContent = gagalTotal
      ? alasanGagal
      : `HP ${hpSebelumSesi} → ${hp} / ${max}` + (alasanGagal ? ` · ${alasanGagal}` : '');
    q('.ph-sum-list').innerHTML = sesi && !gagalTotal ? sesi.moves.map((g, i) => {
      const h = sesi.hasil[i];
      const cls = h && h.ok ? 'ok' : h && h.lewati ? 'skip' : 'fail';
      const ket = h && h.ok ? `+${h.healed} HP` : h && h.lewati ? 'dilewati' : `${(h ? h.benar : 0).toFixed(1)}/${POSE_BENAR_MS / 1000} dtk`;
      return `<span class="${cls}">${i + 1}. ${esc(nama(g))} · ${esc(ket)}</span>`;
    }).join('') : '';
    const stop = cekAktif(pid);
    const bisaLagi = !stop && hp < max;
    q('.ph-again').hidden = !bisaLagi;
    q('.ph-again').disabled = !bisaLagi;
    if (!gagalTotal && !diam) { bunyi(total > 0 ? 'selesai' : 'gagal'); getar(total > 0 ? [60, 40, 120] : 200); }
    statusPesan = gagalTotal ? alasanGagal : ''; statusError = gagalTotal;
    ubah('RINGKASAN');
  }
  function sembunyikanRingkasan() { q('.ph-sum').hidden = true; }

  // ── Aksi ────────────────────────────────────────────────────────
  function mulaiGerakan() {
    sembunyikanAcak();
    gerakan = sesi.moves[sesi.idx];
    hasil = null; penilai = null;
    statusPesan = '';
    tampilTutorial(gerakan);
    ubah('TUTORIAL');
  }

  function keBersiap() {
    sembunyikanTutorial();
    detikBersiapLalu = -1;
    ubah('BERSIAP');
  }

  function keGerak() {
    penilai = new PenilaiGerakan(gerakan);
    halus.reset();
    bunyi('mulai'); getar(80);
    ubah('GERAK');
    kirimSinyal(false);
  }

  function batalkan(alasan, diam = false) {
    if (!FASE_AKTIF.includes(fase)) return;
    sembunyikanTutorial();
    sembunyikanAcak();
    if (fase === 'GERAK') kirimSinyal(false);
    Promise.resolve(aksi({ type: 'poseHealBatal', playerId: pid, sessionId: sesi && sesi.id, alasan })).catch(() => {});
    if (sesi) sesi.hasil = sesi.hasil.map(h => h || { ok: false, lewati: true, healed: 0, benar: 0 });
    tampilRingkasan(alasan, !sesi, diam);
  }

  async function selesaiGerak() {
    const benar = Math.min(detikBenar(penilai), POSE_BENAR_MS / 1000);
    const berhasil = !!penilai && lulusGerakan(penilai);
    kirimSinyal(false);
    const sesiToken = token;
    ubah('SIMPAN');   // menunggu hasil disimpan (backend); loop tidak memicu selesai lagi
    let r = { ok: false, alasan: '' };
    if (berhasil) {
      try { r = await aksi({ type: 'poseHealSelesai', playerId: pid, sessionId: sesi.id, gerakan, berhasil: true }); }
      catch (e) { r = { ok: false, alasan: (e && e.message) || 'Hasil heal gagal disimpan' }; }
    }
    if (sesiToken !== token || fase !== 'SIMPAN') return;
    hasil = {
      ok: !!(berhasil && r.ok),
      lulus: berhasil,
      healed: (berhasil && r.ok && Number(r.healed)) || 0,
      benar,
      alasan: berhasil ? (r.ok ? '' : r.alasan) : `Gerakan benar hanya ${benar.toFixed(1)} dtk`,
    };
    sesi.hasil[sesi.idx] = hasil;
    statusPesan = hasil.ok ? `Berhasil! +${hasil.healed} HP` : hasil.alasan;
    statusError = !hasil.ok;
    bunyi(hasil.ok ? 'lulus' : 'gagal');
    getar(hasil.ok ? [50, 30, 50] : 250);
    ubah('HASIL');
  }

  function lanjut() {
    statusPesan = ''; statusError = false;
    const { hp, max } = dataPemain();
    const stop = cekAktif(pid);
    const berikut = sesi.idx + 1;
    if (berikut < sesi.moves.length && !stop && hp < max) {
      sesi.idx = berikut;
      mulaiGerakan();
      return;
    }
    // Sisa gerakan (HP penuh / gugur) ditandai dilewati
    for (let i = berikut; i < sesi.moves.length; i++) {
      if (!sesi.hasil[i]) sesi.hasil[i] = { ok: false, lewati: true, healed: 0, benar: 0 };
    }
    tampilRingkasan(stop || (berikut < sesi.moves.length && hp >= max ? 'HP penuh, sisa gerakan dilewati' : ''));
  }

  // ── Loop kamera + deteksi ───────────────────────────────────────
  function loop() {
    if (!terbuka) return;
    rafId = requestAnimationFrame(loop);
    const t = now();
    const lewat = t - tFase;

    // Pemain gugur / match selesai → hentikan sesi
    const alasanStop = cekAktif(pid);
    if (alasanStop && FASE_AKTIF.includes(fase) && fase !== 'SIMPAN') batalkan(`${alasanStop}. Heal dibatalkan.`);

    // Transisi berbasis waktu (tetap jalan walau frame kamera tersendat)
    if (fase === 'RENCANA' && lewat >= POSE_RENCANA_MS) mulaiGerakan();
    else if (fase === 'TUTORIAL' && lewat >= durTutorial) keBersiap();
    else if (fase === 'BERSIAP') {
      const sisaDetik = Math.ceil((POSE_BERSIAP_MS - lewat) / 1000);
      if (sisaDetik !== detikBersiapLalu && sisaDetik > 0) { detikBersiapLalu = sisaDetik; bunyi('tik'); }
      if (lewat >= POSE_BERSIAP_MS) keGerak();
    }
    else if (fase === 'GERAK' && lewat >= POSE_GERAK_MS) selesaiGerak();
    else if (fase === 'HASIL' && lewat >= POSE_HASIL_MS) lanjut();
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
    ctx.save();
    if (cermin()) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, W, H);
    ctx.restore();
    // Video tetap digambar setiap frame baru, tetapi inferensi MediaPipe cukup 15 FPS.
    // Landmark terakhir dipakai untuk overlay di antara dua inferensi agar UI tetap halus.
    const perluInferensi = !inferensiPoseTerakhir ||
      (t - inferensiPoseTerakhir) >= INTERVAL_INFERENSI_POSE_MS;
    if (perluInferensi) {
      const det = pose.pendeteksi.detectForVideo(video, t);
      inferensiPoseTerakhir = t;
      landmarkPoseTerakhir = det.landmarks && det.landmarks.length ? det.landmarks[0] : null;
      terlihat = false;
      labelKini = '-';
      pose.klasifikator.aturBingkai(video.videoWidth, video.videoHeight);
      if (landmarkPoseTerakhir && badanLengkap(landmarkPoseTerakhir)) {
        terlihat = true;
        const [lab, conf] = pose.klasifikator.prediksiFrame(landmarkPoseTerakhir, t / 1000);
        labelKini = halus.perbarui(lab, conf, t / 1000);
      }
      if (!terlihat) resetDeteksi();
    }
    if (terlihat && landmarkPoseTerakhir) {
      gambarKerangka(ctx, landmarkPoseTerakhir, W, H, cermin());
    }

    cocokKini = false;
    if (fase === 'GERAK' && penilai) {
      cocokKini = terlihat && labelKini === gerakan;
      penilai.tambah(Math.min((now() - tFase) / 1000, POSE_GERAK_MS / 1000), cocokKini);
      kirimSinyal(cocokKini);
      if (lulusGerakan(penilai)) selesaiGerak();   // 6 dtk benar tercapai → langsung lulus
    }

    stage.classList.toggle('ok', fase === 'GERAK' && cocokKini);
    stage.classList.toggle('no', fase === 'GERAK' && !cocokKini);

    // ── Overlay teks per fase ──
    const sisa = ms => Math.max(0, (ms - (now() - tFase)) / 1000);
    const peringatanBadan = () => {
      if (!terlihat) tulis(ctx, 'MUNDUR: seluruh badan harus terlihat', W / 2, H - U, WARNA.oranye, U * 0.8, 'center');
    };
    const langkah = sesi ? `GERAKAN ${sesi.idx + 1}/${sesi.moves.length}` : '';

    if (fase === 'BERSIAP') {
      ctx.fillStyle = 'rgba(0,0,0,.35)'; ctx.fillRect(0, 0, W, H);
      tulis(ctx, `${langkah} · BERSIAP`, W / 2, H * 0.2, WARNA.putih, U * 0.9, 'center');
      tulis(ctx, nama(gerakan).toUpperCase(), W / 2, H * 0.2 + U * 1.7, WARNA.kuning, U * 1.4, 'center');
      tulis(ctx, String(Math.max(1, Math.ceil(sisa(POSE_BERSIAP_MS)))), W / 2, H * 0.64, WARNA.hijau, U * 5, 'center');
      peringatanBadan();

    } else if (fase === 'GERAK') {
      const target = POSE_BENAR_MS / 1000;
      const benar = Math.min(detikBenar(penilai), target);
      tulis(ctx, `${langkah} · ${nama(gerakan).toUpperCase()}`, W / 2, H * 0.1, WARNA.kuning, U * 1.1, 'center');
      // Bilah utama: kemajuan waktu gerakan BENAR menuju 6 dtk
      bilah(ctx, 12, H * 0.13, W - 24, Math.round(U * 0.75), benar / target, WARNA.hijau);
      tulis(ctx, `Benar ${benar.toFixed(1)} / ${target.toFixed(1)} dtk`, W / 2, H * 0.13 + U * 1.95,
        WARNA.putih, U * 0.85, 'center');
      // Bilah tipis: sisa jendela waktu 10 dtk
      const sisaJendela = 1 - (now() - tFase) / POSE_GERAK_MS;
      bilah(ctx, 12, H * 0.13 + U * 2.55, W - 24, Math.max(4, Math.round(U * 0.25)), sisaJendela,
        sisaJendela < 0.3 ? WARNA.merah : WARNA.kuning);
      tulis(ctx, cocokKini ? '✓ GERAKAN BENAR' : `Terbaca: ${labelKini === '-' ? '-' : formatNama(labelKini)}`,
        12, H - U * 2.3, cocokKini ? WARNA.hijau : WARNA.merah, U * 0.9);
      tulis(ctx, `Butuh ${Math.max(0, target - benar).toFixed(1)} dtk lagi`, 12, H - U, WARNA.putih, U * 0.8);
      tulis(ctx, `sisa ${sisa(POSE_GERAK_MS).toFixed(1)} dtk`, W - 12, H - U, WARNA.putih, U * 0.9, 'right');
      if (!terlihat) tulis(ctx, 'MUNDUR: seluruh badan harus terlihat', W / 2, H * 0.55, WARNA.oranye, U * 0.8, 'center');

    } else if (fase === 'SIMPAN') {
      tulis(ctx, 'Menyimpan hasil…', W / 2, H * 0.5, WARNA.putih, U * 1.2, 'center');

    } else if (fase === 'HASIL' && hasil) {
      ctx.fillStyle = hasil.ok ? 'rgba(0,60,20,.45)' : 'rgba(70,0,0,.45)'; ctx.fillRect(0, 0, W, H);
      tulis(ctx, hasil.ok ? `BERHASIL! +${hasil.healed} HP` : 'GAGAL · +0 HP', W / 2, H * 0.42,
        hasil.ok ? WARNA.hijau : WARNA.merah, U * 1.7, 'center');
      const rinci = hasil.lulus && !hasil.ok
        ? (hasil.alasan || 'HP gagal disimpan')
        : `Gerakan benar ${hasil.benar.toFixed(1)} / ${(POSE_BENAR_MS / 1000).toFixed(1)} dtk (jendela ${POSE_GERAK_MS / 1000} dtk)`;
      tulis(ctx, rinci, W / 2, H * 0.42 + U * 1.7, WARNA.putih, U * 0.7, 'center');
      const adaLagi = sesi && sesi.idx + 1 < sesi.moves.length;
      if (adaLagi) tulis(ctx, `Berikutnya: ${nama(sesi.moves[sesi.idx + 1])}`, W / 2, H * 0.42 + U * 3,
        WARNA.kuning, U * 0.8, 'center');

    } else if (fase === 'RENCANA' || fase === 'TUTORIAL' || fase === 'ACAK') {
      peringatanBadan();
    }
  }

  // ── Buka / tutup panel ──────────────────────────────────────────
  async function buka(playerId) {
    if (terbuka) tutup();
    const sesiToken = ++token;
    pid = String(playerId);
    terbuka = true;
    fase = 'MUAT'; tFase = now(); gerakan = null; hasil = null; sesi = null;
    statusPesan = ''; statusError = false; sigMenu = ''; pesanErr = '';
    root.hidden = false;
    document.body.classList.add('ph-open');
    sembunyikanRingkasan(); sembunyikanAcak(); sembunyikanTutorial();
    isiAturan();
    perbarui();
    rafId = requestAnimationFrame(loop);

    try {
      lib = lib || await import('./proyek_militer_pose/web/pose.js');
      pose = await muatModelPose();
      if (sesiToken !== token) return;
      const s = await bukaKameraPose();
      if (sesiToken !== token) { lib.tutupKamera(s); return; }
      stream = s;
      kanvas.width = video.videoWidth || 640; kanvas.height = video.videoHeight || 480;
      stage.style.aspectRatio = `${kanvas.width}/${kanvas.height}`;
      videoTerakhir = -1;
      inferensiPoseTerakhir = 0;
      landmarkPoseTerakhir = null;
      resetDeteksi();
      window.OPERATION_SURABAYA_POSE_DETECTOR_READY = true;
      mulaiSesi();
    } catch (e) {
      if (sesiToken !== token) return;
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
    batalkan('Pose Heal ditutup, sisa gerakan dibatalkan', true);
    token++;
    terbuka = false;
    cancelAnimationFrame(rafId);
    clearInterval(acakTimer);
    sembunyikanTutorial();
    sembunyikanRingkasan();
    sembunyikanAcak();
    if (lib && stream) lib.tutupKamera(stream);
    stream = null; video.srcObject = null;
    stage.classList.remove('ok', 'no');
    fase = 'TUTUP'; gerakan = null; pid = null; sesi = null;
    root.hidden = true;
    document.body.classList.remove('ph-open');
    aturLayarPenuh(false);
    onTutup();
  }

  // ── Layar penuh & keluar ────────────────────────────────────────
  // Panel selalu memenuhi layar lewat CSS. Tombol ⛶ memakai Fullscreen API (menyembunyikan
  // bilah alamat browser); tidak tersedia di iPhone, jadi tombolnya disembunyikan di sana.
  const bisaFullscreen = !!(root.requestFullscreen || root.webkitRequestFullscreen);
  const sedangFullscreen = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  function aturLayarPenuh(nyala) {
    try {
      if (nyala && !sedangFullscreen()) {
        const minta = root.requestFullscreen || root.webkitRequestFullscreen;
        const r = minta && minta.call(root, { navigationUI: 'hide' });
        if (r && r.catch) r.catch(() => {});
      } else if (!nyala && sedangFullscreen()) {
        const keluar = document.exitFullscreen || document.webkitExitFullscreen;
        const r = keluar && keluar.call(document);
        if (r && r.catch) r.catch(() => {});
      }
    } catch (_e) {}
  }
  q('.ph-fs').hidden = !bisaFullscreen;
  q('.ph-fs').addEventListener('click', () => aturLayarPenuh(!sedangFullscreen()));
  const syncTombolFs = () => {
    q('.ph-fs').innerHTML = sedangFullscreen() ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>' : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
    q('.ph-fs').title = sedangFullscreen() ? 'Keluar dari layar penuh' : 'Layar penuh';
  };
  document.addEventListener('fullscreenchange', syncTombolFs);
  document.addEventListener('webkitfullscreenchange', syncTombolFs);

  /** Tombol Keluar: minta konfirmasi bila sesi masih berjalan (sisa gerakan akan batal). */
  function keluar() {
    if (FASE_AKTIF.includes(fase) && fase !== 'ACAK') {
      const ok = window.confirm('Keluar dari mode heal? Gerakan yang belum selesai akan dibatalkan (HP yang sudah didapat tetap tersimpan).');
      if (!ok) return;
    }
    tutup();
  }

  // ── Event ───────────────────────────────────────────────────────
  q('.ph-close').addEventListener('click', keluar);
  q('.ph-flip').addEventListener('click', balikKamera);
  labelFlip();
  q('.ph-tut-skip').addEventListener('click', () => { if (fase === 'TUTORIAL') keBersiap(); });
  q('.ph-roll-go').addEventListener('click', () => {
    if (fase !== 'RENCANA') return;
    if (window.matchMedia('(pointer: coarse)').matches) aturLayarPenuh(true);
    mulaiGerakan();
  });
  q('.ph-again').addEventListener('click', () => { if (fase === 'RINGKASAN' && pose && stream) mulaiSesi(); });
  q('.ph-done').addEventListener('click', tutup);
  // Esc: bila sedang layar penuh, browser keluar dari layar penuh dulu; Esc berikutnya = Keluar
  document.addEventListener('keydown', e => { if (terbuka && e.key === 'Escape' && !sedangFullscreen()) keluar(); });
  window.addEventListener('pagehide', tutup);

  return {
    buka,
    tutup,
    perbarui,
    get terbuka() { return terbuka; },
    get playerId() { return pid; },
  };
}
