-- seed_data_awal.sql
-- Mengisi data master yang dibutuhkan game pada database yang masih kosong:
-- warna tim, station QR Base (heal/tembak), Weapon Upgrade, Ghost Mode, Rover.
-- Jalankan di Supabase > SQL Editor. Aman dijalankan ulang (where not exists).

begin;

-- 1. Warna tim (wajib untuk membuat room)
insert into public.teams (team_code, team_name, team_color)
select v.code, v.code, v.color
from (values ('RED', '#EF4444'), ('BLUE', '#3B82F6'),
             ('GREEN', '#22C55E'), ('BLACK', '#000000')) as v(code, color)
where not exists (select 1 from public.teams t where t.team_code = v.code);

-- 2. Station QR Base (heal tim sendiri / tembak base lawan)
insert into public.healing_stations (station_code, station_name, team_code, heal_amount, is_active)
select 'BASE-' || v.code, 'Base ' || v.code, v.code, 10, true
from (values ('RED'), ('BLUE'), ('GREEN'), ('BLACK')) as v(code)
where not exists (select 1 from public.healing_stations h where h.station_code = 'BASE-' || v.code);

-- 3. Station Weapon Upgrade (WS-001 s.d. WS-003)
insert into public.weapon_upgrade_stations (station_code, station_name, is_active)
select v.code, 'Weapon Upgrade Station ' || right(v.code, 2), true
from (values ('WS-001'), ('WS-002'), ('WS-003')) as v(code)
where not exists (select 1 from public.weapon_upgrade_stations w where w.station_code = v.code);

-- 4. Ghost Mode (6 QR) dan Rover, kebal 180 detik
insert into public.ghost_mode_stations (station_code, station_name, duration_seconds, is_active)
select v.code, v.name, 180, true
from (values ('GM-001', 'Ghost Mode GM-001'), ('GM-002', 'Ghost Mode GM-002'),
             ('GM-003', 'Ghost Mode GM-003'), ('GM-004', 'Ghost Mode GM-004'),
             ('GM-005', 'Ghost Mode GM-005'), ('GM-006', 'Ghost Mode GM-006'),
             ('RV-001', 'Rover RV-001')) as v(code, name)
where not exists (select 1 from public.ghost_mode_stations g where g.station_code = v.code);

commit;

-- Cek hasil
select 'teams' as tabel, count(*) from public.teams
union all select 'healing_stations', count(*) from public.healing_stations
union all select 'weapon_upgrade_stations', count(*) from public.weapon_upgrade_stations
union all select 'ghost_mode_stations', count(*) from public.ghost_mode_stations;
