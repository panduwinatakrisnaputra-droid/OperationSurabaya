# OPERATION: SURABAYA

Tactical Real-World AI Game System yang menggabungkan web client taktis (Player Portal & Admin Dashboard) dengan FastAPI backend modular, Face Recognition Biometric Auth (OpenCV + dlib/face_recognition), serta QR-code physical tactical gameplay (Weapon Upgrade, Ghost Mode, Base Shutdown, dan Healing Base) yang terhubung ke database Supabase PostgreSQL menggunakan arsitektur **Laravel-style MVC**.

---

## 📁 Struktur Folder (Laravel-Style MVC)

```
OperationSurabaya/
│
├── .gitignore                      # Mengabaikan .env, .venv, log, dan build artifacts
├── .env                            # Kredensial lokal (Supabase URL, API Keys)
├── .env.example                    # Template environment variables
├── requirements.txt                # Dependensi Python
├── main.py                         # Application Bootstrap & Entry Point FastAPI
├── run.ps1                         # Runner script PowerShell untuk Backend
├── run.sh                          # Runner script Bash untuk Backend
├── README.md                       # Dokumentasi resmi project
│
├── app/                            # Core Application Logic (MVC)
│   ├── Http/
│   │   └── Controllers/            # [CONTROLLER] Business Logic, Game Rules, DB Queries
│   │       ├── health_controller.py
│   │       ├── team_controller.py
│   │       ├── player_controller.py    # Face Recognition (128D embedding matching)
│   │       ├── match_controller.py     # Match lifecycle & team assignment
│   │       ├── room_controller.py      # Room browser, custom room creation & join by code
│   │       └── gameplay_controller.py  # Health, Shoot, QR Gameplay (Weapon, Ghost, Base)
│   │
│   └── Models/                     # [MODEL] DTOs & Validation Schema (Pydantic)
│       ├── player.py               # PlayerRegister, PlayerLogin, PlayerFaceLogin
│       ├── match.py                # Room, Team, Shoot, Heal, QR Scans, Timer Models
│       └── __init__.py
│
├── routes/                         # [ROUTES] Endpoints Definition
│   ├── api.py                      # Master Router (aggregates all sub-routers)
│   ├── health_routes.py            # /, /health, /health/db
│   ├── team_routes.py              # /api/teams
│   ├── player_routes.py            # /api/players (Auth, Face Login, Register)
│   ├── room_routes.py              # /api/rooms (Browse, Create, Join Room)
│   ├── match_routes.py             # /api/matches (Lobby, Health, Shoot, QR Objectives, Timer)
│   └── admin_routes.py             # /api/admin (Match Start, Match End, Reset, Weapon Config)
│
├── QR/                             # [PHYSICAL ASSETS] QR Code Targets untuk Arena Fisik
│   ├── base-shutdown-qr/           # Target sabotase Base Shutdown lawan
│   │   ├── BASE-RED.png            # Dipasang di Base RED
│   │   ├── BASE-BLUE.png           # Dipasang di Base BLUE
│   │   └── README.txt              # Aturan main Base Shutdown
│   │
│   ├── ghost-mode-qr/              # Target Ghost Mode (Kekebalan sementara)
│   │   ├── GM-001.png … GM-006.png   # 6 QR Ghost Mode
│   │   └── PRINT_GHOST_MODE_QR.pdf # Lembar cetak siap print
│   │
│   ├── healing-qr/                 # Target Healing Station di Base masing-masing tim
│   │   ├── BASE-RED.png            # Healing Base RED
│   │   ├── BASE-BLUE.png           # Healing Base BLUE
│   │   ├── BASE-GREEN.png          # Healing Base GREEN
│   │   ├── BASE-BLACK.png          # Healing Base BLACK
│   │   └── PRINT_HEALING_BASE_QR.pdf # Lembar cetak siap print
│   │
│   └── weapon-upgrade-qr/          # Target Stasiun Upgrade Senjata
│       ├── WS-001.png              # Station 1 (Upgrade Level 2)
│       ├── WS-002.png              # Station 2 (Upgrade Level 3)
│       ├── WS-003.png              # Station 3 (Upgrade Level 4)
│       └── PRINT_WEAPON_UPGRADE_QR.pdf # Lembar cetak siap print
│
├── resources/                      # [VIEW] Client-side Presentation Layer
│   └── views/
│       ├── player-app/             # Web Client untuk Player
│       │   ├── index.html          # UI: Face Auth, Room Browser, Lobby, HUD Gameplay
│       │   ├── style.css           # Styling HUD Neon Cyberpunk & Camera Scanner
│       │   ├── app.js              # State Management, Face Tracking, QR Scanner, Health Poll
│       │   ├── models/             # Bobot neural network face-api.js offline
│       │   └── vendor/             # face-api.min.js & QR libraries
│       │
│       └── admin-dashboard/        # Web Client untuk Admin Arena
│           ├── index.html          # UI: Match Orchestration & Realtime Analytics
│           ├── style.css           # Styling Dashboard Admin
│           └── app.js              # Admin Actions & Event Log Monitor
│
├── storage/                        # Storage Data Lokal
│   └── data/
│       └── faces.json              # Local fallback descriptor biometrik wajah 128D
│
└── config/                         # [CONFIG] Settings & Service Connection
    ├── config.py                   # Environment loader & CORS Configurations
    └── database.py                 # Supabase PostgreSQL Client & Auth Client
```

---

## 🎯 Fitur Utama & Gameplay Mekanik

### 1. Face Recognition Biometric Authentication
- **Tanpa Input Player ID Manual saat Registrasi:** Registrasi akun hanya memerlukan `username`, `full_name`, (opsional `email`), dan pemindaian wajah. Nomor pemain in-game (`1, 2, 3, ...`) diberikan otomatis oleh server per tim saat bergabung ke room/match.
- **Multi-Frame Registration:** Saat mendaftar, browser mengambil 3 frame webcam secara berurutan dan backend merata-ratakan vektor **128D** (`images_base64`) agar profil wajah lebih stabil.
- **Real-time Face Tracking:** Menggunakan `face-api.js` di browser untuk mendeteksi wajah langsung dengan bounding box neon dinamis di webcam preview.
- **Backend Recognition & Anti-Misidentification:** Snapshot frame diekstrak menjadi **128-dimensional embedding vector** menggunakan OpenCV & `face_recognition` (dlib), memilih wajah terbesar di frame, lalu dicocokkan dengan Euclidean distance threshold $\le 0.48$ dan **ambiguity margin check** (selisih jarak top-1 vs top-2 harus $\ge 0.05$; jika lebih kecil, login ditolak dan diminta scan ulang).

### 2. Room Browser & Dynamic Matchmaking
- Pemain dapat melihat daftar room aktif/waiting di `/api/rooms`.
- **Create Room:** Host dapat menentukan nama room, durasi pertandingan, kapasitas per tim (RED & BLUE), dan nama arena.
- **Join by Code:** Bergabung ke room secara instan menggunakan 8 karakter kode room (misal: `A1B2C3D4`).

### 3. QR-Code Tactical Battlefield System
Pemain dapat berinteraksi dengan pos fisik di arena pertandingan menggunakan kamera smartphone/laptop via built-in QR Scanner:

| Sistem QR | Lokasi Pemasangan | Format Payload | Efek Gameplay |
| :--- | :--- | :--- | :--- |
| **Weapon Upgrade** | Pos tersembunyi di arena | `OPS-WEAPON-UPGRADE:WS-001` | Upgrade level senjata dari Mk-1 (10 DMG) s/d Mk-4 (25 DMG). Tiap station hanya bisa discan 1x per pemain per match. |
| **Ghost Mode** | Pos rahasia di arena | `OPS-GHOST-MODE:GM-001` … `GM-006` (6 QR) | Pemain mendapatkan efek kebal (Immunity) dari semua tembakan selama 3 menit. **Tiap QR hanya berlaku sekali per match untuk semua pemain**: setelah diambil satu pemain, QR itu hangus sampai match berikutnya. |
| **Rover** | Pos netral di arena | `OPS-ROVER:RV-001` | Kebal 3 menit (mekanisme Ghost Mode). Tiap station Rover hanya bisa dipakai **satu pemain** per match. Discan lewat tombol **02 GHOST / ROVER**. |
| **Base (Heal / Tembak)** | Base masing-masing tim | `OPS-HEALING:BASE-RED` / `BLUE` / `GREEN` / `BLACK` | Tombol **03 SCAN BASE**. Base tim sendiri → **Pose Detection for Heal** (10 gerakan, +10 HP per gerakan yang lulus, tiap gerakan 1x per match). Base lawan → **mode tembak base**: HP base 300, damage = level senjata (10/15/20/25). Base HP 0 → tim tersebut kalah; tim terakhir yang base-nya berdiri menang. |
| ~~Base Shutdown~~ | — | `OPS-BASE-SHUTDOWN:BASE-RED` / `BASE-BLUE` | **Diganti sistem Base HP.** Tombol SHUTDOWN BASE dihapus; QR lama ini tetap bisa dipindai lewat **03 SCAN BASE** dan berfungsi sama seperti QR Base (base lawan = tembak, base sendiri = heal). Tidak ada lagi menang instan lewat countdown. |

---

## 🖨️ Panduan Cetak QR Code (Arena Setup)

Seluruh aset QR code sudah disiapkan di folder `QR/`:

1. **Weapon Upgrade Stations:**
   - Buka `QR/weapon-upgrade-qr/PRINT_WEAPON_UPGRADE_QR.pdf` dan cetak pada kertas A4.
   - Pasang stasiun `WS-001`, `WS-002`, dan `WS-003` di lokasi terpisah di arena permainan.
2. **Ghost Mode Treasure:**
   - Buka `QR/ghost-mode-qr/PRINT_GHOST_MODE_QR.pdf` (6 halaman, GM-001 s.d. GM-006) dan cetak.
   - Sembunyikan di area netral yang menantang untuk diperebutkan kedua tim.
3. **Healing Base Stations:**
   - Buka `QR/healing-qr/PRINT_HEALING_BASE_QR.pdf` dan cetak.
   - Pasang `BASE-RED.png`, `BASE-BLUE.png`, `BASE-GREEN.png`, dan `BASE-BLACK.png` di markas tim masing-masing (PDF cetak: 2 halaman, 4 base).
4. **Base Shutdown (tidak wajib lagi):**
   - Base kini berbasis HP; cukup pasang QR Base di poin 3. QR `QR/base-shutdown-qr/` yang sudah terlanjur dicetak boleh tetap dipasang — isinya diperlakukan sama dengan QR Base.

---

## 🚀 Panduan Menjalankan Sistem (How to Run)

### 1. Persiapan Environment & Virtual Environment (Sekali Saja)

1. **Salin file environment:**
   ```powershell
   copy .env.example .env
   ```
   Isi `SUPABASE_URL`, `SUPABASE_KEY` (Service Role), dan `SUPABASE_ANON_KEY` di `.env`.

2. **Buat & isi `.venv` (jika belum ada):**
   ```powershell
   python -m venv .venv
   .venv\Scripts\pip install -r requirements.txt
   ```

3. **Jalankan Migrasi Database di Supabase SQL Editor:**
   Pastikan migrasi terbaru sudah dijalankan (lihat bagian [Skema Database Supabase](#%EF%B8%8F-skema-database-supabase)), termasuk **`match_players_in_game_number_migration.sql`**.

---

### 2. Menjalankan Server (Backend API + Frontend Views)

FastAPI sudah melayani seluruh halaman frontend (`/player-app/`, `/admin-dashboard/`, `/referee-cam/`) sekaligus API dan Socket.IO comms pada satu server. Gunakan script runner di root project:

**PowerShell (Windows):**
```powershell
cd C:\programming\artificial_intelligence_programming\OperationSurabaya
.\run.ps1
```

**Git Bash (Windows):**
```bash
cd /c/programming/artificial_intelligence_programming/OperationSurabaya
bash run.sh
```

**Manual via Uvicorn:**
```powershell
.\.venv\Scripts\python.exe -m uvicorn main:app --reload
```

#### URL Lokal (Development)
- **Player App:** [http://127.0.0.1:8000/player-app/](http://127.0.0.1:8000/player-app/)
- **Admin Dashboard:** [http://127.0.0.1:8000/admin-dashboard/](http://127.0.0.1:8000/admin-dashboard/)
- **Referee Cam:** [http://127.0.0.1:8000/referee-cam/](http://127.0.0.1:8000/referee-cam/)
- **Interactive Swagger Docs:** [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs)
- **Health Check:** [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health)

#### URL Produksi
- **API Base:** [https://operationsurabaya.pipip.my.id](https://operationsurabaya.pipip.my.id)
- **Player App:** [https://operationsurabaya.pipip.my.id/player-app/](https://operationsurabaya.pipip.my.id/player-app/)
- **Admin Dashboard:** [https://operationsurabaya.pipip.my.id/admin-dashboard/](https://operationsurabaya.pipip.my.id/admin-dashboard/)
- **Interactive Swagger Docs:** [https://operationsurabaya.pipip.my.id/docs](https://operationsurabaya.pipip.my.id/docs)
- **Health Check Endpoint:** [https://operationsurabaya.pipip.my.id/health](https://operationsurabaya.pipip.my.id/health)

---

### 3. (Opsional) Menjalankan Frontend di Port Terpisah

Jika ingin menjalankan static server terpisah untuk pengembangan UI saja:

#### A. Player Portal (Port 5500)
```powershell
cd C:\programming\artificial_intelligence_programming\OperationSurabaya\resources\views\player-app
python -m http.server 5500
```
Akses di browser: [http://localhost:5500](http://localhost:5500)

#### B. Admin Dashboard (Port 5501)
```powershell
cd C:\programming\artificial_intelligence_programming\OperationSurabaya\resources\views\admin-dashboard
python -m http.server 5501
```
Akses di browser: [http://localhost:5501](http://localhost:5501)

---

## ⚙️ Skema Database Supabase

Jika ingin setup ulang database dari scratch, jalankan file SQL migration berikut pada SQL Editor di Supabase:
1. `weapon_upgrade_qr_migration.sql` — Tabel `weapon_upgrade_stations` dan `weapon_upgrade_scans`
2. `ghost_mode_migration.sql` — Tabel `ghost_mode_stations` dan `ghost_mode_scans`
3. `base_shutdown_migration.sql` — Tabel `base_shutdown_stations` dan `base_shutdowns`
4. `healing_system_migration.sql` — Tabel `healing_stations`
5. `pose_heal_base_rover_migration.sql` — Kolom `match_teams.base_health`, tabel `pose_heal_moves`, `heal_amount` = 10, base GREEN/BLACK, station Rover `RV-001` (**wajib** untuk fitur Base HP, Pose Heal, dan Rover)
6. `team_yellow_to_black_migration.sql` — Mengganti tim YELLOW menjadi BLACK (constraint `team_code`, data tim, base station).
7. `match_players_in_game_number_migration.sql` — Memisahkan Auth ID (`players.id`) dari nomor plat in-game (`match_players.in_game_number`), serta auto-assign nomor urut `1, 2, 3, ...` per `(match_id, team_id)` (**wajib** dijalankan terbaru).
8. `ghost_mode_6_qr_migration.sql` — Menambah station Ghost Mode `GM-002` s.d. `GM-006` (total 6 QR, kebal 180 dtk). **Wajib** agar QR GM-002…GM-006 bisa dipakai.

### Fitur Base HP, Pose Detection for Heal, dan Rover
Digabung dari proyek simulasi (simulasi ai).
- **Backend:** `gameplay_controller.py` (`attack_base`, `get_pose_heal_status`, `heal_player` dengan `pose_move`, Rover di `activate_ghost_mode_qr`); route baru `POST /api/matches/{id}/base/attack`, `POST /api/matches/{id}/pose-heal/session` dan `GET /api/matches/{id}/pose-heal/{player_id}`; `/health` kini juga mengirim `bases`.
- **Player Portal:** folder `resources/views/player-app/pose-heal/` berisi modul pose (`poseHeal.js`, model KNN `proyek_militer_pose/web/model`, `pose_landmarker_lite.task`, video tutorial `Gerakan/`). Deteksi pose berjalan di browser pemain; video kamera tidak dikirim ke server. Butuh internet (MediaPipe dari CDN) dan HTTPS/localhost.
- **Base Shutdown diganti Base HP:** tombol 04 SHUTDOWN BASE dihapus, endpoint `/base-shutdown/start|complete` mengembalikan HTTP 410 (`BASE_SHUTDOWN_ENABLED = False` di `gameplay_controller.py`), dan QR `OPS-BASE-SHUTDOWN:` diterima sebagai QR Base. Layar hasil match menampilkan alasan "Base X hancur (HP 0)".
- **Zoom kamera scanner QR:** semua scanner (Weapon, Ghost/Rover, Scan Base, Base Shutdown) otomatis mendapat slider zoom + tombol −/+ + cubit (pinch) bila kamera HP mendukung zoom hardware (Chrome/Edge Android, sebagian Safari iOS 17+). Kode: `attachQrZoom` di `player-app/app.js`. Mode tembak base memakai penguncian QR 1,8 dtk (QR yang terlihat sekejap tetap bisa ditembak).
- **Kunci QR 1,8 detik (semua scanner):** QR yang terbaca walau hanya sepersekian detik langsung diproses dan ditampilkan "✓ QR TERKUNCI" (bingkai hijau + hitung mundur) selama 1,8 dtk sejak terakhir terlihat. Scanner membaca 15 fps dan memakai pembaca QR bawaan HP (BarcodeDetector) bila tersedia. Kode: `markQrLock` / `qrScannerOptions` di `player-app/app.js`.
- **Zoom kamera tembak (layar gameplay):** panel ZOOM di kiri bawah (slider, −/+, cubit dua jari). Kamera dengan zoom hardware → zoom asli; tanpa zoom hardware (webcam laptop) → zoom digital 1–4×: tampilan diperbesar dan frame yang dikirim ke detektor pistol/plat ikut dipotong, jadi musuh jauh lebih mudah terdeteksi. Kode: `attachGameplayZoom` & `captureGameplayFrameBase64` di `player-app/app.js`.
- **Balik kamera depan / belakang:** tombol ⇄ di layar tembak (di atas panel ZOOM) dan di bawah kamera setiap scanner QR; hanya muncul bila perangkat punya ≥ 2 kamera. Pilihan diingat per bagian (`ops_game_facing`, `ops_qr_facing`). Panel Pose Heal punya tombol balik sendiri (default kamera depan).
- **Pose Heal — gerakan acak:** scan QR base sendiri → server (`POST /api/matches/{id}/pose-heal/session`) mengacak **2 gerakan** dari 10 (tidak mengulang gerakan sesi sebelumnya). Tiap gerakan: animasi contoh → bersiap **5 dtk** → dinilai: **6 dtk gerakan benar (kumulatif) dalam jendela 10 dtk**. Gerakan lulus = **+5 HP** (`POST /heal` dengan `pose_session_id` + `pose_move`), jadi satu sesi maksimal **+10 HP**. Server menolak klaim di luar sesi, klaim ganda, dan klaim yang lebih cepat dari 10 dtk. Atur di `gameplay_controller.py` (`POSE_HEAL_*`) dan `pose-heal/config.js`. Tabel `pose_heal_moves` tidak dipakai lagi (tidak perlu migrasi baru).
- **Alarm base diserang:** saat base tim sendiri ditembak, Player Portal menampilkan alarm layar penuh (kedip merah + kartu info HP base, tampil juga di atas panel Pose Heal), sirene Web Audio, dan getar. Tombol 🔊/🔇 di kartu alarm membisukan suara (diingat di browser).
- **Info target Ghost Mode:** di layar tembak, bila plat yang terbidik milik pemain yang sedang Ghost Mode/Rover, muncul banner "PLAYER INI SEDANG GHOST MODE … kamu tidak bisa menembaknya" + sisa waktu; tombol tembak berubah menjadi GHOST dan tidak mengirim tembakan.
- **Admin — Ghost Mode Aktif:** panel "GHOST MODE AKTIF" di atas panel tim menampilkan pemain yang sedang kebal (sumber Ghost QR/Rover, hitung mundur langsung); kartu pemain dan peta juga menandai 👻. `/health` kini mengirim `ghost_mode_active`, `ghost_mode_remaining_seconds` (dihitung server) dan `is_pose_healing`.
- Model pose dilatih ulang oleh kelompok pose? Jalankan `python ekspor_web.py` di proyek pose, lalu salin ulang folder `web/model/` ke `pose-heal/proyek_militer_pose/web/model/`.

## Auto-Assigned Player Number per Tim (`match_players.in_game_number`)

Jalankan `match_players_in_game_number_migration.sql` di Supabase SQL Editor sebelum menjalankan backend terbaru.
- Registrasi hanya membuat profil akun (`players.id` UUID, `username`, `full_name`, dan biometrik wajah) tanpa input nomor pemain manual.
- Saat pemain membuat/bergabung ke room dan memilih tim (`RED`, `BLUE`, `GREEN`, `BLACK`), backend/trigger SQL otomatis memberikan `in_game_number` berurutan (`1, 2, 3, ...`) yang unik per `(match_id, team_id)`.
- Seluruh response API (`/health`, `/lobby`, `/analytics`, `/detect-plate`) tetap memetakan `in_game_number` ke key JSON `player_number` agar kompatibel dengan deteksi plat dada YOLO (`1–10`) dan UI.
- Keluar atau berpindah room hanya memperbarui/menghapus baris di `match_players` tanpa memengaruhi data akun di `players`.

## Revisi Deteksi dan Gameplay

- Sistem tembakan menggunakan deteksi plat tim + nomor pemain sebagai identitas target. Deteksi pistol/gun tidak menjadi syarat hit.
- Frontend menggunakan endpoint `/detect-plate`. Endpoint lama `/detect-gun` tetap tersedia sebagai alias kompatibilitas, tetapi hasilnya sekarang berasal dari deteksi plat.
- Event Ghost Mode/Rover, hit/kill, dan serangan base ditampilkan pada Event Log gameplay.
- Panel komunikasi gameplay memakai chat di kiri dan Event Log di kanan; tombol mikrofon dibuat ringkas.
