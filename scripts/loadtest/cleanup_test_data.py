#!/usr/bin/env python3
"""
Membersihkan data uji yang dibuat oleh harness load test.

Default = dry-run (hanya menghitung, tidak menghapus apa pun).
Tambahkan --execute untuk benar-benar menghapus.

Yang dibersihkan:
  - matches dengan match_name berawalan "LOADTEST"
  - baris anak terkait match tersebut (event, scan QR, base, match_players, match_teams)
  - opsional akun uji (email @loadtest.local) bila memakai --include-players

Jalankan dari root OperationSurabaya:
  .venv\\Scripts\\python scripts\\loadtest\\cleanup_test_data.py
  .venv\\Scripts\\python scripts\\loadtest\\cleanup_test_data.py --execute
  .venv\\Scripts\\python scripts\\loadtest\\cleanup_test_data.py --execute --include-players
"""

import argparse
import sys
from pathlib import Path

# Skrip dijalankan dari scripts/loadtest; tambahkan root projek agar `config` bisa di-import.
ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from config.database import supabase  # noqa: E402

MATCH_NAME_PREFIX = "LOADTEST"
TEST_EMAIL_SUFFIX = "@loadtest.local"

# Urutan penting: anak dulu, induk terakhir (menghindari pelanggaran foreign key).
MATCH_CHILD_TABLES = [
    "game_events",
    "weapon_upgrade_scans",
    "ghost_mode_scans",
    "base_shutdowns",
    "base_shutdown_stations",
    "ghost_mode_stations",
    "healing_stations",
    "match_players",
    "match_teams",
]


def count_rows(table, match_id):
    try:
        response = (
            supabase.table(table)
            .select("id", count="exact")
            .eq("match_id", match_id)
            .execute()
        )
        return response.count or 0
    except Exception as error:
        return f"n/a ({type(error).__name__})"


def delete_rows(table, match_id):
    try:
        supabase.table(table).delete().eq("match_id", match_id).execute()
        return True
    except Exception as error:
        print(f"    ! gagal hapus {table}: {type(error).__name__}: {error}")
        return False


def main(argv=None):
    parser = argparse.ArgumentParser(description="Bersihkan data LOADTEST di Supabase")
    parser.add_argument("--execute", action="store_true", help="Benar-benar hapus data.")
    parser.add_argument(
        "--include-players",
        action="store_true",
        help="Ikut hapus akun uji (email @loadtest.local).",
    )
    args = parser.parse_args(argv)

    matches = (
        supabase.table("matches")
        .select("id,match_name,room_code,status")
        .ilike("match_name", f"{MATCH_NAME_PREFIX}%")
        .execute()
        .data
        or []
    )
    test_players = (
        supabase.table("players")
        .select("id,username,email")
        .ilike("email", f"%{TEST_EMAIL_SUFFIX}")
        .execute()
        .data
        or []
    )

    print(f"Match uji ditemukan : {len(matches)}")
    for match in matches:
        print(f"  - {match.get('match_name')} ({match.get('room_code')}, {match.get('status')})")
    print(f"Akun uji ditemukan  : {len(test_players)}")

    if not args.execute:
        print("\nDRY-RUN: tidak ada yang dihapus.")
        print("Jalankan ulang dengan --execute untuk menghapus.")
        return 0

    for match in matches:
        match_id = match["id"]
        print(f"\nMenghapus match {match.get('room_code')} ...")
        for table in MATCH_CHILD_TABLES:
            if delete_rows(table, match_id):
                print(f"    ok {table}")
        if delete_rows("matches", match_id):
            print("    ok matches")

    if args.include_players:
        print(f"\nMenghapus {len(test_players)} akun uji ...")
        failed = 0
        for player in test_players:
            try:
                supabase.table("players").delete().eq("id", player["id"]).execute()
            except Exception as error:
                failed += 1
                print(f"    ! {player.get('username')}: {type(error).__name__}: {error}")
        print(f"    selesai ({len(test_players) - failed} dihapus, {failed} gagal)")

    print("\nSelesai. Catatan: entri wajah di app/storage/data/faces.json (server) tidak ikut")
    print("dibersihkan oleh skrip ini; hapus manual bila perlu.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
