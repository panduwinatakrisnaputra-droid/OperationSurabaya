-- Ganti tim YELLOW menjadi BLACK (tim hitam).
-- Jalankan sekali di Supabase SQL Editor. Aman dijalankan ulang.

begin;

-- 1. Hapus semua CHECK constraint di schema public yang menyebut 'YELLOW'
--    (teams, matches, healing_stations, base_shutdown_stations, base_shutdowns).
do $$
declare r record;
begin
  for r in
    select conrelid::regclass as tbl, conname
    from pg_constraint
    where contype = 'c'
      and connamespace = 'public'::regnamespace
      and pg_get_constraintdef(oid) like '%YELLOW%'
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end $$;

-- 2. Ubah data yang sudah ada -------------------------------------------------
update public.teams
   set team_code  = 'BLACK',
       team_name  = case when team_name = 'YELLOW' then 'BLACK' else team_name end,
       team_color = '#000000'
 where team_code = 'YELLOW';

update public.matches
   set winner_team_code = 'BLACK'
 where winner_team_code = 'YELLOW';

update public.base_shutdowns set attacker_team_code = 'BLACK' where attacker_team_code = 'YELLOW';
update public.base_shutdowns set defender_team_code = 'BLACK' where defender_team_code = 'YELLOW';

-- base_shutdown_stations dirujuk FK oleh base_shutdowns.station_code:
-- buat BASE-BLACK dulu, pindahkan referensi, baru hapus BASE-YELLOW.
insert into public.base_shutdown_stations (station_code, station_name, team_code, is_active)
select 'BASE-BLACK', replace(station_name, 'YELLOW', 'BLACK'), 'BLACK', is_active
  from public.base_shutdown_stations
 where station_code = 'BASE-YELLOW'
on conflict (station_code) do nothing;

update public.base_shutdowns
   set station_code = 'BASE-BLACK'
 where station_code = 'BASE-YELLOW';

delete from public.base_shutdown_stations where station_code = 'BASE-YELLOW';
update public.base_shutdown_stations set team_code = 'BLACK' where team_code = 'YELLOW';

-- healing_stations (tidak ada FK yang merujuknya)
delete from public.healing_stations
 where station_code = 'BASE-YELLOW'
   and exists (select 1 from public.healing_stations where station_code = 'BASE-BLACK');
update public.healing_stations
   set station_code = 'BASE-BLACK',
       station_name = replace(station_name, 'YELLOW', 'BLACK')
 where station_code = 'BASE-YELLOW';
update public.healing_stations set team_code = 'BLACK' where team_code = 'YELLOW';

-- 3. Pasang kembali CHECK constraint dengan BLACK menggantikan YELLOW ------------
alter table public.teams
  add constraint teams_team_code_check
  check (team_code = any (array['RED','BLUE','GREEN','BLACK','PURPLE','ORANGE']));

alter table public.matches
  add constraint matches_winner_team_code_check
  check (winner_team_code is null or winner_team_code = any (array['RED','BLUE','GREEN','BLACK','PURPLE','ORANGE']));

alter table public.healing_stations
  add constraint healing_stations_team_code_check
  check (team_code = any (array['RED','BLUE','GREEN','BLACK','PURPLE','ORANGE']));

alter table public.base_shutdown_stations
  add constraint base_shutdown_stations_team_code_check
  check (team_code = any (array['RED','BLUE','GREEN','BLACK','PURPLE','ORANGE']));

alter table public.base_shutdowns
  add constraint base_shutdowns_attacker_team_code_check
  check (attacker_team_code = any (array['RED','BLUE','GREEN','BLACK','PURPLE','ORANGE']));

alter table public.base_shutdowns
  add constraint base_shutdowns_defender_team_code_check
  check (defender_team_code = any (array['RED','BLUE','GREEN','BLACK','PURPLE','ORANGE']));

commit;

-- Cek hasil:
--   select team_code, team_name, team_color from public.teams order by team_code;
--   select station_code, team_code from public.healing_stations order by station_code;
--   select station_code, team_code from public.base_shutdown_stations order by station_code;
