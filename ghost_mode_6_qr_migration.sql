-- ghost_mode_6_qr_migration.sql
-- Menambah QR Treasure Ghost Mode menjadi 6 buah: GM-001 (sudah ada) + GM-002 s.d. GM-006.
-- Konsep sama dengan GM-001: kebal 3 menit (180 dtk). Tiap QR hanya berlaku SEKALI per
-- pertandingan untuk SEMUA pemain (aturan ini ditegakkan di backend:
-- activate_ghost_mode_qr di app/Http/Controllers/gameplay_controller.py).
--
-- Jalankan SEKALI di Supabase > SQL Editor. Aman dijalankan ulang (where not exists).
-- Payload QR: OPS-GHOST-MODE:GM-00X  (gambar: QR/ghost-mode-qr/GM-00X.png)

insert into public.ghost_mode_stations (station_code, station_name, duration_seconds, is_active)
select v.code, 'Ghost Mode ' || v.code, 180, true
from (values ('GM-001'), ('GM-002'), ('GM-003'), ('GM-004'), ('GM-005'), ('GM-006')) as v(code)
where not exists (
  select 1 from public.ghost_mode_stations g where g.station_code = v.code
);

-- Samakan durasi & pastikan aktif untuk ke-6 QR Ghost Mode
update public.ghost_mode_stations
set duration_seconds = 180, is_active = true
where station_code in ('GM-001', 'GM-002', 'GM-003', 'GM-004', 'GM-005', 'GM-006');

-- Cek hasil:
--   select station_code, station_name, duration_seconds, is_active
--   from public.ghost_mode_stations order by station_code;
