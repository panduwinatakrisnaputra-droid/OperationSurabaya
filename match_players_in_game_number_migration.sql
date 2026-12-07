-- OPERATION:SURABAYA — Decouple Auth ID from In-Game Player Number
-- Jalankan sekali di Supabase SQL Editor sebelum menjalankan backend versi terbaru.
-- Aman dijalankan ulang (idempotent).

BEGIN;

-- 1) Hapus trigger & constraint lama yang menyalin players.player_number ke match_players
DROP TRIGGER IF EXISTS trg_set_match_player_number ON public.match_players;
DROP FUNCTION IF EXISTS public.set_match_player_number();
DROP INDEX IF EXISTS public.uq_match_team_player_number;
ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_player_number_range;

-- 2) Bersihkan kewajiban player_number pada tabel players (auth profil hanya butuh id, username, full_name, email, status)
ALTER TABLE public.players DROP CONSTRAINT IF EXISTS players_player_number_range;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'players'
      AND column_name = 'player_number'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.players ALTER COLUMN player_number DROP NOT NULL;
  END IF;
END $$;

-- 3) Tambahkan kolom in_game_number pada match_players (integer 1, 2, 3, ... per match_id + team_id)
ALTER TABLE public.match_players
  ADD COLUMN IF NOT EXISTS in_game_number integer;

-- Backfill dari kolom lama player_number jika ada
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'match_players'
      AND column_name = 'player_number'
  ) THEN
    UPDATE public.match_players
    SET in_game_number = player_number
    WHERE in_game_number IS NULL
      AND player_number IS NOT NULL;
  END IF;
END $$;

-- Backfill baris match_players yang masih NULL dengan nomor urut per (match_id, team_id)
WITH numbered AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY match_id, team_id
      ORDER BY joined_at ASC NULLS LAST, id ASC
    ) AS seq_num
  FROM public.match_players
  WHERE in_game_number IS NULL
)
UPDATE public.match_players mp
SET in_game_number = numbered.seq_num
FROM numbered
WHERE mp.id = numbered.id;

-- 4) Constraint & Unique Index per (match_id, team_id, in_game_number)
ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_in_game_number_range;
ALTER TABLE public.match_players
  ADD CONSTRAINT match_players_in_game_number_range
  CHECK (in_game_number IS NULL OR in_game_number >= 1);

CREATE UNIQUE INDEX IF NOT EXISTS uq_match_team_in_game_number
  ON public.match_players (match_id, team_id, in_game_number)
  WHERE in_game_number IS NOT NULL;

-- 5) Auto-assign sequential in_game_number (1, 2, 3, ...) per (match_id, team_id)
--    saat pemain bergabung atau berpindah tim (berfungsi baik untuk direct insert maupun RPC join_match_team).
CREATE OR REPLACE FUNCTION public.assign_match_player_in_game_number()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  next_num integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.in_game_number IS NOT NULL THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.team_id IS NOT DISTINCT FROM NEW.team_id AND NEW.in_game_number IS NOT NULL THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.match_id IS NULL OR NEW.team_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Advisory lock per (match_id, team_id) agar tidak terjadi race condition saat dua pemain join bersamaan
  PERFORM pg_advisory_xact_lock(hashtext(NEW.match_id::text || ':' || NEW.team_id::text));

  SELECT s.n INTO next_num
  FROM generate_series(1, 100) AS s(n)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.match_players mp
    WHERE mp.match_id = NEW.match_id
      AND mp.team_id = NEW.team_id
      AND mp.in_game_number = s.n
      AND (TG_OP = 'INSERT' OR mp.id <> NEW.id)
  )
  ORDER BY s.n
  LIMIT 1;

  NEW.in_game_number := next_num;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_match_player_in_game_number ON public.match_players;
CREATE TRIGGER trg_assign_match_player_in_game_number
  BEFORE INSERT OR UPDATE OF team_id ON public.match_players
  FOR EACH ROW
  EXECUTE FUNCTION public.assign_match_player_in_game_number();

COMMIT;
