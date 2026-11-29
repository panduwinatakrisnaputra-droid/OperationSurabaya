// Aturan game Bab 8 "Pos Penyembuhan". Murni logika (tanpa kamera/DOM) agar mudah diuji dan diubah.
// Semua angka yang mungkin ingin disetel ada di bagian PENGATURAN.

// ---------------- PENGATURAN ----------------
// Urutan 10 gerakan (dance_brazil wajib nomor 5).
export const URUTAN = [
  "jumping_jack", "squat_to_punch", "torso_twist", "chest_expansions",
  "dance_brazil",
  "high_knees", "knee_to_elbow_jump", "skater_jump", "squat_jump", "side_jump",
];
export const DURASI_BERSIAP = 3.0;   // detik (tidak dihitung dalam 50 detik permainan)
export const DURASI_GERAK = 5.0;     // detik dinilai per gerakan
export const DURASI_HASIL = 1.8;     // detik menampilkan hasil tiap gerakan
export const TAMBAH_DARAH = 10;      // darah per gerakan yang berhasil
export const DARAH_MAKS = 100;

export const AMBANG_RASIO = 0.70;    // minimal porsi frame yang cocok dengan gerakan target
export const MAKS_CELAH = 1.0;       // detik salah baca berturut-turut yang masih ditoleransi
// Gerakan yang lemah di evaluasi diberi ambang lebih longgar.
export const AMBANG_KHUSUS = {
  side_jump: 0.45, dance_brazil: 0.50, high_knees: 0.55, squat_jump: 0.55,
};
export const JENDELA_HALUS = 0.30;   // detik; label = suara terbanyak dalam jendela ini
export const KEYAKINAN_MIN = 0.50;   // prediksi di bawah ini dianggap tidak cocok

export function namaTampil(label) { return String(label).replaceAll("_", " ").toUpperCase(); }

/** Darah setelah satu gerakan; tidak pernah melebihi DARAH_MAKS. */
export function darahBaru(darah, berhasil) {
  return Math.min(DARAH_MAKS, Math.max(0, darah) + (berhasil ? TAMBAH_DARAH : 0));
}

/** Menilai satu tahap (5 detik) dari rangkaian (waktu, cocok/tidak). */
export class PenilaiGerakan {
  constructor(target) {
    this.target = target;
    this.ambang = AMBANG_KHUSUS[target] ?? AMBANG_RASIO;
    this.catatan = [];   // [detik sejak mulai tahap, cocok]
  }
  tambah(t, cocok) { this.catatan.push([t, !!cocok]); }
  rasio() {
    if (!this.catatan.length) return 0;
    return this.catatan.filter(([, c]) => c).length / this.catatan.length;
  }
  /** Durasi (detik) salah baca berturut-turut yang paling lama, termasuk sampai akhir tahap. */
  celahTerpanjang(durasi = DURASI_GERAK) {
    let terpanjang = 0, mulai = null;
    for (const [t, c] of this.catatan) {
      if (c) { if (mulai !== null) terpanjang = Math.max(terpanjang, t - mulai); mulai = null; }
      else if (mulai === null) mulai = t;
    }
    if (mulai !== null) terpanjang = Math.max(terpanjang, durasi - mulai);
    return terpanjang;
  }
  lulus() { return this.rasio() >= this.ambang && this.celahTerpanjang() <= MAKS_CELAH; }
}

/** Meredam salah baca sesaat: label = suara terbanyak dalam JENDELA_HALUS detik terakhir. */
export class LabelHalus {
  constructor() { this.riwayat = []; }
  reset() { this.riwayat.length = 0; }
  perbarui(label, conf, t) {
    this.riwayat.push({ t, label: conf >= KEYAKINAN_MIN ? label : "tidak_yakin" });
    while (this.riwayat.length > 1 && this.riwayat[0].t < t - JENDELA_HALUS) this.riwayat.shift();
    const m = new Map();
    for (const e of this.riwayat) m.set(e.label, (m.get(e.label) || 0) + 1);
    let best = label, bc = 0;
    for (const [l, c] of m) if (c > bc) { best = l; bc = c; }
    return best;
  }
}
