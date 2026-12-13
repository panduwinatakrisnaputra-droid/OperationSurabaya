# Load Test — OPERATION: SURABAYA

Harness untuk menguji kapasitas server dengan pemain virtual (default 25, bisa sampai 50+).
Trafik yang ditiru mengikuti pola `player-app`:

| Aksi | Endpoint | Interval (default) |
| --- | --- | --- |
| Poll HP & base | `GET /api/matches/{id}/health` | 4 s |
| Poll timer | `GET /api/matches/{id}/timer` | 10 s |
| Poll event | `GET /api/matches/{id}/events` | 3 s |
| Poll lobby | `GET /api/matches/{id}/lobby` | 6 s |
| Room browser | `GET /api/rooms` | 6 s |
| Level senjata | `GET /api/matches/{id}/weapon/{player_id}` | 15 s |
| Kirim GPS | `POST /api/matches/{id}/movement` | 3 s |
| Tembak musuh | `POST /api/matches/{id}/shoot` | 15 s (cooldown server 1 s) |
| Comms | Socket.IO `player_join_room`, `send_text` | 15 s |

Dengan 25 pemain, beban baca dasarnya sekitar **25 req/s**; tembakan dan GPS menambah beban tulis
ke Supabase. Semua angka bisa diubah lewat flag (isi `0` untuk mematikan aksi tertentu).

## Instalasi

```powershell
cd OperationSurabaya
python -m venv .venv
.venv\Scripts\pip install -r scripts/loadtest/requirements.txt
```

## Skenario Lokal (aman, data uji boleh menumpuk)

Cara tercepat: `run_local.py` menyalakan server, menunggu `/health`, menjalankan harness, lalu
mematikan server lagi.

```powershell
# 1. Daftarkan 25 akun uji -> scripts/loadtest/loadtest_players.json
.venv\Scripts\python scripts\loadtest\run_local.py --mode setup --players 25

# 2. Uji lokal 5 menit (server dinyalakan & dimatikan otomatis)
.venv\Scripts\python scripts\loadtest\run_local.py --mode run --players 25 --duration 300

# Ramp-up lebih landai + aksi QR ikut diuji
.venv\Scripts\python scripts\loadtest\run_local.py --mode run --players 25 --duration 300 --ramp-up 60 --qr-actions
```

Kalau ingin server dikelola sendiri, jalankan `python run.py` di terminal lain lalu pakai
`loadtest.py` langsung dengan `--base-url http://localhost:8000`.

Jumlah akun otomatis ditambah bila `--players` lebih besar dari isi `loadtest_players.json`.

## Skenario Produksi

Mode tulis akan membuat **akun, room, match, dan event** di database produksi. Kalau itu tidak
diinginkan, pakai `--read-only` (hanya GET + Socket.IO, tanpa menulis apa pun).

```powershell
# Uji baca murni terhadap match yang sedang/akan berjalan
python scripts/loadtest/loadtest.py --mode run --read-only --players 50 `
  --base-url https://operationsurabaya.pipip.my.id --match-id <MATCH_ID> --duration 180

# Uji tulis penuh (membuat room "LOADTEST ..." di produksi)
python scripts/loadtest/loadtest.py --mode run --players 25 --duration 180 `
  --base-url https://operationsurabaya.pipip.my.id
```

Room uji selalu diberi nama `LOADTEST <timestamp>` agar mudah dikenali. Tidak ada endpoint
penghapus akun; akun uji memakai username `lt_<tanggal>_<nn>` dan email `@loadtest.local`.
Bersihkan manual lewat Supabase bila perlu.

## Yang Diukur

- Jumlah request, error rate, dan rps per endpoint.
- Latensi p50 / p95 / p99 (ms) per endpoint dan keseluruhan.
- Status koneksi Socket.IO, jumlah event diterima, jumlah `player_error`.

Contoh kriteria lulus yang disarankan:

| Metrik | Target |
| --- | --- |
| p95 polling (`health`, `timer`, `events`) | < 500 ms |
| p95 `shoot` / `movement` | < 800 ms |
| Error rate (di luar 4xx gameplay) | < 1 % |
| Socket connect sukses | 100 % |

Tambahkan `--json-out hasil.json` untuk menyimpan ringkasan mentah.

## Membersihkan Data Uji

```powershell
# Lihat apa yang akan dihapus (default dry-run, aman)
.venv\Scripts\python scripts\loadtest\cleanup_test_data.py

# Hapus match LOADTEST beserta event/scan/match_players/match_teams
.venv\Scripts\python scripts\loadtest\cleanup_test_data.py --execute

# Sekalian hapus akun uji (email @loadtest.local)
.venv\Scripts\python scripts\loadtest\cleanup_test_data.py --execute --include-players
```

Skrip ini tidak menyentuh match atau akun asli. Entri wajah di
`app/storage/data/faces.json` (milik server) dibersihkan manual bila perlu.

## Catatan

- **Database bersama:** server lokal memakai `.env` yang sama dengan produksi, jadi uji tulis dari
  laptop tetap menulis ke Supabase produksi. Room uji selalu bernama `LOADTEST <timestamp>`.
- Tembakan memakai `target_player_id` tanpa gambar, jadi `require_gun` otomatis dimatikan
  (`POST /api/matches/{id}/require-gun`) saat match dimulai.
- Pemain bisa tereliminasi saat test berjalan. Setelah itu endpoint `shoot` mengembalikan 400
  "Pemain sudah tereliminasi" — ini wajar dan muncul di rincian error. Perbesar
  `--shoot-interval` bila ingin match bertahan lebih lama.
- Aksi base attack sengaja tidak dijalankan otomatis karena bisa menghabiskan Base HP dan
  mengakhiri match lebih cepat.
- Login memakai `/api/players/login` (bukan face login) agar tidak butuh kamera.
- Uji beban ini berbagi kuota Supabase dengan trafik asli; pantau dashboard Supabase saat uji
  produksi.
- Comms Socket.IO membatasi 10 pemain per tim (`MAX_PLAYERS_PER_TEAM` di
  `app/Http/Controllers/comms_controller.py`). Room dengan lebih dari 20 pemain akan menerima
  `player_error` untuk sisanya — terlihat sebagai `socket error` di laporan.
