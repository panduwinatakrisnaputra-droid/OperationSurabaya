-- OPERATION:SURABAYA — Player ID 1-10 unik per tim per pertandingan.
-- Jalankan sekali di Supabase SQL Editor sebelum menjalankan versi aplikasi revisi.

-- 1) Player ID tidak lagi unik secara global pada tabel players.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE t.relname = 'players'
      AND n.nspname = 'public'
      AND c.contype = 'u'
      AND pg_get_constraintdef(c.oid) ILIKE '%player_number%'
  LOOP
    EXECUTE format('ALTER TABLE public.players DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

-- Hapus juga unique index non-constraint yang hanya mengunci player_number.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT i.indexname
    FROM pg_indexes i
    WHERE i.schemaname = 'public'
      AND i.tablename = 'players'
      AND i.indexdef ILIKE '%UNIQUE%'
      AND i.indexdef ILIKE '%player_number%'
      AND i.indexdef NOT ILIKE '%(id%'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS public.%I', r.indexname);
  END LOOP;
END $$;

-- 2) Simpan salinan nomor plat pada keanggotaan match.
ALTER TABLE public.match_players
  ADD COLUMN IF NOT EXISTS player_number integer;

UPDATE public.match_players mp
SET player_number = p.player_number
FROM public.players p
WHERE p.id = mp.player_id
  AND mp.player_number IS DISTINCT FROM p.player_number;

-- 3) Trigger mengisi nomor dari profil pemain saat join melalui RPC.
CREATE OR REPLACE FUNCTION public.set_match_player_number()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  SELECT player_number INTO NEW.player_number
  FROM public.players
  WHERE id = NEW.player_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_match_player_number ON public.match_players;
CREATE TRIGGER trg_set_match_player_number
BEFORE INSERT OR UPDATE OF player_id ON public.match_players
FOR EACH ROW EXECUTE FUNCTION public.set_match_player_number();

-- 4) Slot nomor 1-10 hanya boleh sekali di tim yang sama pada match yang sama.
CREATE UNIQUE INDEX IF NOT EXISTS uq_match_team_player_number
ON public.match_players (match_id, team_id, player_number)
WHERE player_number IS NOT NULL;

-- 5) Batasi nomor plat pada rentang yang disediakan.
ALTER TABLE public.players DROP CONSTRAINT IF EXISTS players_player_number_range;
ALTER TABLE public.players
  ADD CONSTRAINT players_player_number_range
  CHECK (player_number BETWEEN 1 AND 10) NOT VALID;

ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_player_number_range;
ALTER TABLE public.match_players
  ADD CONSTRAINT match_players_player_number_range
  CHECK (player_number IS NULL OR player_number BETWEEN 1 AND 10) NOT VALID;
