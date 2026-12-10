// pose-heal/config.js — konstanta Pose Detection for Heal untuk Player Portal Operasi_Surabaya.
//
// Konsep (acak): scan QR base sendiri → server mengacak 2 gerakan → tiap gerakan:
//   animasi tutorial → bersiap 5 dtk → dinilai: butuh 6 dtk gerakan BENAR dalam jendela 10 dtk.
//   Tiap gerakan lulus = +5 HP, jadi satu sesi (2 gerakan) maksimal +10 HP.
// Angka HP & jumlah gerakan ditegakkan backend (gameplay_controller.py: POSE_HEAL_*); nilai dari
// server (respons /pose-heal/session) dipakai untuk tampilan bila tersedia.

import { URUTAN } from './proyek_militer_pose/web/aturan.js';

export const HP_PLAYER_AWAL = 100;                 // = match_players.max_health (cadangan)

export const POSE_GERAKAN       = URUTAN;          // 10 gerakan yang bisa diacak (= POSE_HEAL_MOVES)
export const POSE_GERAKAN_SESI  = 2;               // gerakan acak per sesi (= POSE_HEAL_MOVES_PER_SESSION)
export const POSE_HEAL_HP       = 5;               // +5 HP per gerakan lulus (= POSE_HEAL_AMOUNT)
export const POSE_GERAK_MS      = 10000;           // jendela penilaian 10 detik per gerakan
export const POSE_BENAR_MS      = 6000;            // lulus bila total gerakan BENAR ≥ 6 dtk dalam jendela itu

export const POSE_TUTORIAL_MS   = 5000;            // animasi pengganti per putaran (video: panjang video)
export const POSE_TUTORIAL_ULANG = 2;              // animasi contoh gerakan diputar 2 kali (bisa dilewati "Saya siap")
export const POSE_BERSIAP_MS    = 5000;            // hitung mundur persiapan
export const POSE_HASIL_MS      = 2600;            // lama menampilkan hasil tiap gerakan
export const POSE_ACAK_MIN_MS   = 2200;            // durasi minimal animasi pengacakan
export const POSE_RENCANA_MS    = 3500;            // jeda menampilkan 2 gerakan terpilih sebelum mulai

// Video tutorial per gerakan (folder Gerakan/ di sebelah file ini)
const video = f => new URL(`./Gerakan/${f}`, import.meta.url).href;
export const POSE_TUTORIAL_SRC = {
  jumping_jack:       video('Jumping_Jacks.mp4'),
  squat_to_punch:     video('Squad_to_Punch.mp4'),
  torso_twist:        video('Torso_Twist.mp4'),
  chest_expansions:   video('Chest_Expansion.mp4'),
  dance_brazil:       video('Dance_Brazil.mp4'),
  high_knees:         video('High_Knees.mp4'),
  knee_to_elbow_jump: video('Knee_to_elbow.mp4'),
  skater_jump:        video('Skater_Jump.mp4'),
  squat_jump:         video('Squad_Jump.mp4'),
  side_jump:          video('Side_Jump.mp4'),
};

export const POSE_INFO = {
  jumping_jack:       { nama: 'Jumping Jack',       cara: 'Lompat sambil membuka kaki dan mengangkat kedua tangan ke atas kepala, lalu kembali rapat.' },
  squat_to_punch:     { nama: 'Squat to Punch',     cara: 'Turun squat, lalu berdiri sambil meninju ke depan bergantian kiri dan kanan.' },
  torso_twist:        { nama: 'Torso Twist',        cara: 'Berdiri tegak, putar badan atas ke kiri dan ke kanan bergantian. Kaki tetap di tempat.' },
  chest_expansions:   { nama: 'Chest Expansions',   cara: 'Rentangkan kedua tangan ke samping (buka dada), lalu rapatkan lagi di depan dada.' },
  dance_brazil:       { nama: 'Dance Brazil',       cara: 'Langkah samba kecil ke kiri dan kanan sambil mengayunkan kedua tangan.' },
  high_knees:         { nama: 'High Knees',         cara: 'Lari di tempat dengan mengangkat lutut setinggi pinggang.' },
  knee_to_elbow_jump: { nama: 'Knee to Elbow Jump', cara: 'Lompat kecil sambil mempertemukan lutut dengan siku yang berlawanan.' },
  skater_jump:        { nama: 'Skater Jump',        cara: 'Lompat ke samping kiri dan kanan bergantian seperti pemain ice skating.' },
  squat_jump:         { nama: 'Squat Jump',         cara: 'Turun squat lalu lompat ke atas, mendarat kembali ke posisi squat.' },
  side_jump:          { nama: 'Side Jump',          cara: 'Lompat ke kiri dan ke kanan bergantian dengan kedua kaki rapat.' },
};
