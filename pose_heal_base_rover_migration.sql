-- =====================================================================
-- OPERATION: SURABAYA — Migrasi fitur Base HP, Pose Detection for Heal, Rover
-- (digabung dari proyek "simulasi ai")
--
-- Jalankan SATU KALI di Supabase SQL Editor, lalu restart backend FastAPI.
-- Aman dijalankan ulang (memakai IF NOT EXISTS / NOT EXISTS).
-- =====================================================================

-- 1. HP BASE per tim per pertandingan -------------------------------------
--    Base ditembak tim lawan (damage = level senjata). HP 0 → tim kalah.
alter table public.match_teams
  add column if not exists base_health integer not null default 300
  check (base_health >= 0);

-- 2. GERAKAN POSE HEAL yang sudah dipakai ---------------------------------
--    Tiap pemain hanya bisa memakai tiap gerakan SEKALI per pertandingan.
--    match_id / player_id disimpan sebagai text agar cocok dengan tipe kolom apa pun
--    yang dipakai matches.id dan players.id (uuid atau angka).
create table if not exists public.pose_heal_moves (
  id            bigint generated always as identity primary key,
  match_id      text        not null,
  player_id     text        not null,
  move_code     text        not null check (move_code in (
                  'jumping_jack', 'squat_to_punch', 'torso_twist', 'chest_expansions',
                  'dance_brazil', 'high_knees', 'knee_to_elbow_jump', 'skater_jump',
                  'squat_jump', 'side_jump')),
  healed_amount integer     not null default 0,
  created_at    timestamptz not null default now(),
  unique (match_id, player_id, move_code)
);
create index if not exists pose_heal_moves_match_player_idx
  on public.pose_heal_moves (match_id, player_id);

-- Backend memakai service role key (melewati RLS). RLS diaktifkan agar tabel
-- tidak bisa dibaca/ditulis langsung dari browser dengan anon key.
alter table public.pose_heal_moves enable row level security;

-- 3. HEALING STATION: +10 HP per gerakan, base untuk 4 tim ----------------
update public.healing_stations set heal_amount = 10;

insert into public.healing_stations (station_code, station_name, team_code, heal_amount, is_active)
select v.station_code, v.station_name, v.team_code, 10, true
from (values
  ('BASE-RED',    'Base RED',    'RED'),
  ('BASE-BLUE',   'Base BLUE',   'BLUE'),
  ('BASE-GREEN',  'Base GREEN',  'GREEN'),
  ('BASE-YELLOW', 'Base YELLOW', 'YELLOW')
) as v(station_code, station_name, team_code)
where not exists (
  select 1 from public.healing_stations h where h.station_code = v.station_code
);

-- 4. ROVER: treasure kebal 3 menit (180 dtk), sekali per pertandingan ------
--    Memakai mekanisme Ghost Mode (QR: OPS-ROVER:RV-001).
insert into public.ghost_mode_stations (station_code, station_name, duration_seconds, is_active)
select 'RV-001', 'Rover RV-001', 180, true
where not exists (
  select 1 from public.ghost_mode_stations g where g.station_code = 'RV-001'
);

-- 5. GHOST MODE: kebal 3 menit (sama dengan Rover) ------------------------
update public.ghost_mode_stations set duration_seconds = 180 where station_code = 'GM-001';

-- Selesai. Cek hasil:
--   select team_id, base_health from public.match_teams limit 5;
--   select * from public.healing_stations order by station_code;
--   select * from public.ghost_mode_stations order by station_code;
