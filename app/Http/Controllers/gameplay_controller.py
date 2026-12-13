import threading
import asyncio
import time
import math
import random
import uuid
from fastapi import HTTPException
from app.Models.match import PlayerMovementRequest, SetBaseLocationRequest
from datetime import datetime, timezone, timedelta
from fastapi import HTTPException
from config.database import supabase
from app.Models.match import (
    HealthUpdate,
    PlayerHealRequest,
    PlayerShootRequest,
    GunDetectRequest,
    BaseShutdownRequest,
    GhostModeScanRequest,
    WeaponLevelUpdate,
    WeaponUpgradeScanRequest,
    BaseAttackRequest,
    PoseHealSessionRequest,
)

WEAPON_DAMAGE_BY_LEVEL = {1: 10, 2: 15, 3: 20, 4: 25}
def _get_player_display_name(player_id: str) -> str:
    if not player_id:
        return "Unknown Player"
    try:
        res = (
            supabase.table("players")
            .select("full_name, username")
            .eq("id", player_id)
            .limit(1)
            .execute()
        )
        if res.data:
            row = res.data[0]
            name = (row.get("full_name") or row.get("username") or "").strip()
            if name:
                return name
    except Exception:
        pass
    return "Unknown Player"
SHOOT_COOLDOWN_SECONDS = 1.0
_last_shot_at = {}  # (match_id, player_id) -> monotonic time tembakan terakhir

# ==========================================
# BASE HP + POSE HEAL + ROVER (digabung dari "simulasi ai")
# ==========================================
# Satu QR per base (OPS-HEALING:BASE-<TIM>, juga menerima OPS-BASE-ATTACK:BASE-<TIM> dan
# QR Base Shutdown lama OPS-BASE-SHUTDOWN:BASE-<TIM>, agar QR yang sudah dicetak tetap terpakai):
#   • dipindai pemilik base → Pose Detection for Heal (2 gerakan acak per sesi, +5 HP per gerakan)
#   • dipindai tim lawan    → tembak base, damage = level senjata (WEAPON_DAMAGE_BY_LEVEL)
# Base HP 0 → tim pemilik kalah (semua pemainnya tereliminasi); tim terakhir yang base-nya
# masih berdiri memenangkan pertandingan.
# Tabel/kolom yang dibutuhkan: lihat pose_heal_base_rover_migration.sql
BASE_MAX_HEALTH = 300
BASE_QR_PREFIXES = ("OPS-HEALING:", "OPS-BASE-ATTACK:", "OPS-BASE-SHUTDOWN:")

# Base Shutdown (scan + countdown 10 dtk = langsung menang) DIGANTI sistem Base HP:
# base hanya bisa dikalahkan dengan menembaknya sampai HP 0. Endpoint lama dimatikan agar
# tidak ada jalan pintas menang. Set True hanya bila ingin memakai mode lama lagi.
BASE_SHUTDOWN_ENABLED = False
BASE_SHUTDOWN_DISABLED_MSG = (
    "Base Shutdown sudah diganti sistem Base HP. Gunakan menu 03 SCAN BASE lalu tembak "
    "base lawan sampai HP-nya 0."
)
TEAM_CODES = ("RED", "BLUE", "GREEN", "BLACK")

# POSE HEAL (konsep acak): scan QR base sendiri → server mengacak 2 gerakan → tiap gerakan:
# animasi tutorial, bersiap 5 dtk, dinilai: butuh 6 dtk gerakan benar dalam jendela 10 dtk.
# Tiap gerakan lulus = +5 HP, jadi satu sesi (2 gerakan) maksimal +10 HP.
POSE_HEAL_AMOUNT = 5                 # HP per gerakan yang lulus
POSE_HEAL_MOVES_PER_SESSION = 2      # gerakan acak per sesi
POSE_HEAL_PREPARE_SECONDS = 5        # hitung mundur persiapan
POSE_HEAL_WINDOW_SECONDS = 10        # jendela penilaian per gerakan
POSE_HEAL_REQUIRED_SECONDS = 6       # total gerakan benar yang dibutuhkan dalam jendela
# Batas bawah jeda (dtk) antara awal sesi / gerakan sebelumnya dan klaim HP berikutnya.
# Bersiap 5 + benar 6 = 11 dtk; diberi toleransi 1 dtk untuk selisih jam & jaringan.
POSE_HEAL_MIN_MOVE_SECONDS = POSE_HEAL_PREPARE_SECONDS + POSE_HEAL_REQUIRED_SECONDS - 1
POSE_HEAL_SESSION_TTL_SECONDS = 240  # sesi kedaluwarsa bila tidak diselesaikan
# = URUTAN di proyek_militer_pose/web/aturan.js (nama kelas model KNN)
POSE_HEAL_MOVES = (
    "jumping_jack", "squat_to_punch", "torso_twist", "chest_expansions", "dance_brazil",
    "high_knees", "knee_to_elbow_jump", "skater_jump", "squat_jump", "side_jump",
)
# (match_id, player_id) -> {"id", "moves", "credited", "started_at", "last_mark", "expires_at"}
# Disimpan di memori proses (sama seperti _last_shot_at); cukup karena backend berjalan 1 proses.
_pose_heal_sessions = {}
_pose_heal_last_moves = {}  # (match_id, player_id) -> gerakan sesi sebelumnya (agar acakan bervariasi)

# Rover = treasure kebal dengan aturan Ghost Mode (station di tabel ghost_mode_stations),
# tetapi tiap station Rover hanya bisa dipakai SEKALI per pertandingan oleh siapa pun.
ROVER_QR_PREFIX = "OPS-ROVER:"

MIGRATION_HINT = "Jalankan pose_heal_base_rover_migration.sql di Supabase SQL Editor."


def _parse_base_qr(qr_payload: str):
    """'OPS-HEALING:BASE-RED' → ('BASE-RED', 'RED'). HTTP 400 bila bukan QR base."""
    payload = (qr_payload or "").strip()
    prefix = next((p for p in BASE_QR_PREFIXES if payload.startswith(p)), None)
    if not prefix:
        raise HTTPException(status_code=400, detail="QR Code bukan QR Base")
    station_code = payload[len(prefix):].strip().upper()
    team_code = station_code[len("BASE-"):] if station_code.startswith("BASE-") else ""
    if team_code not in TEAM_CODES:
        raise HTTPException(status_code=400, detail=f"Kode base tidak valid: {station_code or '-'}")
    return station_code, team_code


def _team_id_by_code(team_code: str):
    rows = supabase.table("teams").select("id").eq("team_code", team_code).limit(1).execute().data or []
    return rows[0]["id"] if rows else None


def _get_match_base(match_id: str, team_id):
    """Baris match_teams (berisi base_health) untuk tim di room ini, atau None bila tim tidak ikut."""
    try:
        rows = (supabase.table("match_teams")
            .select("team_id, base_health")
            .eq("match_id", match_id).eq("team_id", team_id).limit(1).execute().data or [])
    except Exception as error:
        print("BASE HEALTH READ ERROR:", repr(error))
        raise HTTPException(status_code=500, detail=f"Kolom match_teams.base_health belum ada. {MIGRATION_HINT}")
    return rows[0] if rows else None


def _complete_match_if_one_team_alive(match_id: str):
    """Akhiri match otomatis ketika seluruh pemain kecuali satu tim tereliminasi."""
    members_response = (
        supabase.table("match_players")
        .select("team_id, current_health, is_eliminated, player_status")
        .eq("match_id", match_id)
        .execute()
    )
    members = members_response.data or []
    team_states = {}
    for member in members:
        team_id = member.get("team_id")
        if not team_id:
            continue
        state = team_states.setdefault(team_id, {"total": 0, "alive": 0})
        state["total"] += 1
        hp = member.get("current_health")
        eliminated = (
            member.get("is_eliminated") is True
            or member.get("player_status") == "eliminated"
            or (hp is not None and hp <= 0)
        )
        if not eliminated:
            state["alive"] += 1

    # Tim tanpa pemain tidak ikut menentukan pemenang.
    if len(team_states) < 2:
        return None
    alive_team_ids = [team_id for team_id, state in team_states.items() if state["alive"] > 0]
    if len(alive_team_ids) != 1:
        return None

    winner_team_id = alive_team_ids[0]
    team_response = (
        supabase.table("teams")
        .select("team_code, team_name")
        .eq("id", winner_team_id)
        .limit(1)
        .execute()
    )
    team = team_response.data[0] if team_response.data else {}
    winner_code = team.get("team_code")

    completed_response = (
        supabase.table("matches")
        .update({
            "status": "completed",
            "ended_at": datetime.now(timezone.utc).isoformat(),
            "winner_team_code": winner_code,
        })
        .eq("id", match_id)
        .eq("status", "active")
        .execute()
    )
    if not completed_response.data:
        return None

    try:
        supabase.table("game_events").insert({
            "match_id": match_id,
            "event_type": "match_completed",
            "description": f"Tim {winner_code or team.get('team_name') or winner_team_id} memenangkan pertandingan setelah seluruh tim lawan tereliminasi",
            "event_data": {
                "winner_team_id": winner_team_id,
                "winner_team_code": winner_code,
                "reason": "team_elimination",
            },
        }).execute()
    except Exception as error:
        print("MATCH COMPLETION EVENT ERROR:", repr(error))

    return {
        "status": "completed",
        "winner_team_id": winner_team_id,
        "winner_team_code": winner_code,
        "reason": "team_elimination",
    }


_detect_frame_counter = 0

GUN_GRACE_SECONDS = 1.5
_last_gun_seen = {}  # (match_id, player_id) -> waktu terakhir prop senjata terlihat


def _is_gun_required(match_id: str) -> bool:
    """Baca pengaturan saklar require_gun dari tabel matches (default True)."""
    try:
        res = (
            supabase.table("matches")
            .select("require_gun")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )
        if res.data and res.data[0].get("require_gun") is not None:
            return bool(res.data[0]["require_gun"])
    except Exception as error:
        print("READ REQUIRE_GUN WARNING:", repr(error))
    return True


def set_match_require_gun(match_id: str, require_gun: bool):
    """Ubah aturan wajib deteksi prop senjata (ON/OFF) oleh Admin."""
    match_res = (
        supabase.table("matches")
        .select("id")
        .eq("id", match_id)
        .limit(1)
        .execute()
    )
    if not match_res.data:
        raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")

    val = bool(require_gun)
    supabase.table("matches").update({"require_gun": val}).eq("id", match_id).execute()
    return {
        "success": True,
        "match_id": match_id,
        "require_gun": val,
        "message": f"Deteksi prop senjata {'DIAKTIFKAN (ON)' if val else 'DINONAKTIFKAN (OFF)'}",
    }


def _run_gun_detection(image_b64, check_gun: bool = True):
    """Deteksi plat tim/nomor dan (jika check_gun=True) deteksi prop senjata."""
    from app.Services import gun_detector, plat_service

    frame = gun_detector.decode_image(image_b64)
    if frame is None:
        raise HTTPException(status_code=400, detail="Gambar tidak valid")
    try:
        plat_result = plat_service.detect_plates(frame)
    except RuntimeError as error:
        print("PLAT DETECTOR ERROR:", repr(error))
        raise HTTPException(status_code=503, detail=str(error))
    except Exception as error:
        print("PLAT DETECTOR ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal memproses deteksi plat")

    gun_result = {"detected": True, "on_target": True, "confidence": 1.0, "box": None, "skipped": True}
    if check_gun:
        try:
            gun_result = gun_detector.detect_gun(frame)
        except Exception as error:
            print("GUN DETECTOR ERROR:", repr(error))
            gun_result = {"detected": False, "on_target": False, "confidence": 0.0, "box": None}

    target = plat_result.get("target_plate")
    confidence = 0.0
    if target:
        confidence = (float(target.get("confidence_tim") or 0) + float(target.get("confidence_nomor") or 0)) / 2
    return {
        "detected": bool(target),
        "on_target": bool(target),
        "confidence": confidence,
        "box": target.get("box") if target else None,
        "plat": plat_result,
        "gun": gun_result,
        "gun_detected": bool(gun_result.get("detected")),
    }

def _find_target_by_plate(match_id: str, target_plate: dict):
  """Cari player_id di room berdasarkan team_code dan in_game_number dari plat."""
  target_number = target_plate.get("nomor")
  target_team_code = str(target_plate.get("team_code", "")).upper()

  members_res = (
      supabase.table("match_players")
      .select("player_id, team_id, is_eliminated, in_game_number")
      .eq("match_id", match_id)
      .execute()
  )
  members = members_res.data or []
  if not members:
    return None

  team_ids = list({m["team_id"] for m in members if m.get("team_id")})
  teams_res = (
      supabase.table("teams")
      .select("id, team_code")
      .in_("id", team_ids)
      .execute()
  )
  team_map = {
      t["id"]: str(t.get("team_code", "")).upper()
      for t in (teams_res.data or [])
  }

  for m in members:
    pid = m["player_id"]
    in_game_number = m.get("in_game_number")
    if in_game_number is not None and target_number is not None and int(in_game_number) == int(target_number) and (
        team_map.get(m.get("team_id")) == target_team_code
    ):
      return pid
  return None

_shooter_team_cache = {}  # (match_id, player_id) -> team_code


def _get_shooter_team_cached(match_id: str, player_id: str):
  key = (match_id, player_id)
  if key in _shooter_team_cache:
    return _shooter_team_cache[key]
  shooter_res = (
      supabase.table("match_players")
      .select("team_id")
      .eq("match_id", match_id)
      .eq("player_id", player_id)
      .limit(1)
      .execute()
  )
  if shooter_res.data:
    team_res = (
        supabase.table("teams")
        .select("team_code")
        .eq("id", shooter_res.data[0]["team_id"])
        .limit(1)
        .execute()
    )
    if team_res.data:
      code = str(team_res.data[0]["team_code"]).upper()
      _shooter_team_cache[key] = code
      return code
  return None

def detect_gun(match_id: str, data: GunDetectRequest):
    require_gun = _is_gun_required(match_id)
    result = _run_gun_detection(data.image, check_gun=require_gun)
    target_plate = (result.get("plat") or {}).get("target_plate")

    now = time.monotonic()
    if require_gun and result.get("gun_detected") and data.player_id:
        _last_gun_seen[(match_id, data.player_id)] = now

    gun_ok = (
        True
        if not require_gun
        else bool(result.get("gun_detected"))
        or ((now - _last_gun_seen.get((match_id, data.player_id), 0)) <= GUN_GRACE_SECONDS)
    )

    relation = "unknown"
    if target_plate and data.player_id:
        shooter_team = _get_shooter_team_cached(match_id, data.player_id)
        if shooter_team:
            target_team = str(target_plate.get("team_code", "")).upper()
            relation = "teammate" if shooter_team == target_team else "enemy"
    elif target_plate:
        relation = "detected"

    can_shoot = bool(
        result.get("detected") and target_plate and relation != "teammate" and gun_ok
    )

    target_player_id = _find_target_by_plate(match_id, target_plate) if target_plate else None
    detected_number = int(target_plate["nomor"]) if (target_plate and target_plate.get("nomor") is not None) else None

    return {
        "success": True,
        **result,
        "player_number": detected_number,
        "target_player_id": target_player_id,
        "require_gun": require_gun,
        "gun_detected": gun_ok,
        "relation": relation,
        "can_shoot": can_shoot,
    }

def get_match_health(match_id: str):
    try:
        # 1. Ambil anggota pertandingan
        members_response = (
            supabase.table("match_players")
            .select("*")
            .eq("match_id", match_id)
            .execute()
        )

        members = members_response.data or []

        if not members:
            return {
                "success": True,
                "total_players": 0,
                "players": []
            }

        # 2. Ambil data pemain
        player_ids = list(set(
            item["player_id"] for item in members
        ))

        players_response = (
            supabase.table("players")
            .select("id, username, full_name")
            .in_("id", player_ids)
            .execute()
        )

        player_map = {
            p["id"]: p for p in (players_response.data or [])
        }

        # 3. Ambil data tim
        team_ids = list(set(
            item["team_id"] for item in members
        ))

        teams_response = (
            supabase.table("teams")
            .select("id, team_code, team_name")
            .in_("id", team_ids)
            .execute()
        )

        team_map = {
            t["id"]: t for t in (teams_response.data or [])
        }

        # 4. Gabungkan data pemain dan Health Point
        result = []
        now_utc = datetime.now(timezone.utc)
        now_mono = time.monotonic()

        for member in members:
            player = player_map.get(member["player_id"])
            team = team_map.get(member["team_id"])

            if not player or not team:
                continue

            # Status Ghost Mode dihitung di server agar tidak bergantung jam perangkat
            ghost_remaining = 0
            ghost_until = member.get("ghost_mode_until")
            if ghost_until and not member.get("is_eliminated"):
                try:
                    expiry = datetime.fromisoformat(str(ghost_until).replace("Z", "+00:00"))
                    if expiry.tzinfo is None:
                        expiry = expiry.replace(tzinfo=timezone.utc)
                    ghost_remaining = max(0, int(math.ceil((expiry - now_utc).total_seconds())))
                except ValueError:
                    ghost_remaining = 0
            pose_session = _pose_heal_sessions.get((match_id, member["player_id"]))
            pose_healing = bool(pose_session and pose_session["expires_at"] > now_mono)

            result.append({
                "player_id": player["id"],
                "player_number": member.get("in_game_number"),
                "username": player["username"],
                "full_name": player["full_name"],
                "team": team["team_name"],
                "team_code": team["team_code"],
                "current_health": member.get("current_health"),
                "max_health": member.get("max_health"),
                "is_healing": member.get("is_healing"),
                "is_eliminated": member.get("is_eliminated"),
                "weapon_level": member.get("weapon_level", 1),
                "ghost_mode_until": member.get("ghost_mode_until"),
                "ghost_mode_active": ghost_remaining > 0,
                "ghost_mode_remaining_seconds": ghost_remaining,
                "is_pose_healing": pose_healing,
                "player_status": member.get("player_status")
            })

        # 5. HP base tiap tim (fitur Base HP). Bila migrasi belum dijalankan, daftar dikosongkan.
        bases = []
        try:
            try:
                # Koordinat base (base_location_migration.sql). Bila migrasi belum dijalankan, fallback tanpa koordinat.
                base_rows = (supabase.table("match_teams")
                    .select("team_id, base_health, base_latitude, base_longitude, teams(team_code)")
                    .eq("match_id", match_id).execute().data or [])
            except Exception:
                base_rows = (supabase.table("match_teams")
                    .select("team_id, base_health, teams(team_code)")
                    .eq("match_id", match_id).execute().data or [])
            for row in base_rows:
                code = str((row.get("teams") or {}).get("team_code", "")).upper()
                hp = row.get("base_health")
                bases.append({
                    "team_code": code,
                    "base_health": hp,
                    "base_max_health": BASE_MAX_HEALTH,
                    "destroyed": hp is not None and hp <= 0,
                    "base_latitude": row.get("base_latitude"),
                    "base_longitude": row.get("base_longitude"),
                })
        except Exception as error:
            print("BASE HEALTH LIST ERROR:", repr(error))

        return {
            "success": True,
            "match_id": match_id,
            "total_players": len(result),
            "players": result,
            "bases": bases,
            "server_time": now_utc.isoformat()
        }

    except Exception as error:
        raise HTTPException(
            status_code=500,
            detail=str(error)
        )


def update_player_health(match_id: str, data: HealthUpdate, record_event: bool = True):
    try:
        match_response = (
            supabase.table("matches")
            .select("id, status")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )

        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")

        if match_response.data[0]["status"] != "active":
            raise HTTPException(status_code=400, detail="Pertandingan belum aktif")

        member_response = (
            supabase.table("match_players")
            .select("*")
            .eq("match_id", match_id)
            .eq("player_id", data.player_id)
            .limit(1)
            .execute()
        )

        if not member_response.data:
            raise HTTPException(status_code=404, detail="Pemain tidak ditemukan dalam pertandingan")

        member = member_response.data[0]

        if member.get("is_eliminated"):
            raise HTTPException(status_code=400, detail="Pemain sudah tereliminasi")

        target_name = _get_player_display_name(data.player_id)

        ghost_until = member.get("ghost_mode_until")
        if ghost_until:
            try:
                ghost_expiry = datetime.fromisoformat(str(ghost_until).replace("Z", "+00:00"))
                now = datetime.now(timezone.utc)
                if ghost_expiry > now:
                    remaining = max(1, int((ghost_expiry - now).total_seconds()))
                    return {
                        "success": True,
                        "message": "Serangan tidak memberikan damage karena Ghost Mode aktif",
                        "player_id": data.player_id,
                        "current_health": member.get("current_health", 100),
                        "damage_applied": 0,
                        "blocked_by_ghost_mode": True,
                        "ghost_mode_until": ghost_until,
                        "ghost_mode_remaining_seconds": remaining
                    }
            except (TypeError, ValueError):
                pass

        current_hp = member.get("current_health") or 0
        max_hp = member.get("max_health") or 100
        new_hp = max(0, current_hp - data.amount)
        eliminated = new_hp <= 0

        update_data = {
            "current_health": new_hp,
            "is_eliminated": eliminated
        }
        if eliminated:
            update_data["player_status"] = "eliminated"

        update_response = (
            supabase.table("match_players")
            .update(update_data)
            .eq("match_id", match_id)
            .eq("player_id", data.player_id)
            .execute()
        )

        if not update_response.data:
            raise Exception("Gagal memperbarui Health Point")

        match_completion = (
            _complete_match_if_one_team_alive(match_id)
            if eliminated else None
        )

        if record_event:
            try:
                desc = (
                    f"{target_name} tereliminasi (0/{max_hp} HP)"
                    if eliminated
                    else f"{target_name} menerima {data.amount} damage ({new_hp}/{max_hp} HP)"
                )
                supabase.table("game_events").insert({
                    "match_id": match_id,
                    "actor_player_id": data.player_id,
                    "event_type": "player_eliminated" if eliminated else "player_damage",
                    "description": desc,
                    "event_data": {
                        "action": data.action,
                        "amount": data.amount,
                        "current_health": new_hp,
                        "max_health": max_hp,
                        "is_eliminated": eliminated
                    }
                }).execute()
            except Exception as event_error:
                print("HEALTH EVENT ERROR:", repr(event_error))

        return {
            "success": True,
            "message": (
                "Pemain tereliminasi. Pertandingan selesai!"
                if match_completion else "Health pemain berhasil diperbarui"
            ),
            "action": data.action,
            "amount": data.amount,
            "current_health": new_hp,
            "max_health": max_hp,
            "is_eliminated": eliminated,
            "match_completion": match_completion,
        }

    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error))


async def heal_player(match_id: str, data: PlayerHealRequest):
    """
    Memulihkan HP.
    Mendukung validasi QR Base Healing (OPS-HEALING:<station_code>) + Pose Verification,
    atau mode standar 5 detik timer.
    """
    try:
        player_name = _get_player_display_name(data.player_id)
        match_response = (
            supabase.table("matches")
            .select("id, status")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )
        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_response.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Healing hanya tersedia saat pertandingan aktif")

        member_response = (
            supabase.table("match_players")
            .select("player_id, team_id, player_status, current_health, max_health, is_eliminated, is_healing")
            .eq("match_id", match_id)
            .eq("player_id", data.player_id)
            .limit(1)
            .execute()
        )
        if not member_response.data:
            raise HTTPException(status_code=403, detail="Pemain tidak tergabung dalam pertandingan")
        member = member_response.data[0]

        team_response = (
            supabase.table("teams")
            .select("team_code")
            .eq("id", member.get("team_id"))
            .limit(1)
            .execute()
        )
        if not team_response.data:
            raise HTTPException(status_code=400, detail="Tim pemain tidak dapat diverifikasi")
        player_team = str(team_response.data[0].get("team_code", "")).upper()

        current_hp = member.get("current_health") if member.get("current_health") is not None else 100
        max_hp = member.get("max_health") or 100
        if member.get("is_eliminated") or member.get("player_status") == "eliminated" or current_hp <= 0:
            raise HTTPException(status_code=400, detail="Pemain tereliminasi dan tidak bisa healing")
        if current_hp >= max_hp:
            raise HTTPException(status_code=400, detail="Health pemain sudah maksimal")
        if member.get("is_healing"):
            raise HTTPException(status_code=409, detail="Pemain sedang melakukan healing")

        # JIKA MEMAKAI QR BASE → POSE DETECTION FOR HEAL (sesi acak)
        # Satu panggilan = satu gerakan dari sesi acak yang sudah lulus dinilai di Player Portal
        # (6 dtk benar dalam 10 dtk). +POSE_HEAL_AMOUNT HP (maks max_health); tiap gerakan
        # dalam satu sesi hanya bisa diklaim sekali.
        if data.qr_payload:
            station_code = _check_pose_heal_base(match_id, member, player_team, data.qr_payload)

            if not data.pose_verified:
                raise HTTPException(status_code=400, detail="Pose healing belum berhasil divalidasi")

            move = (data.pose_move or "").strip().lower()
            if move not in POSE_HEAL_MOVES:
                raise HTTPException(status_code=400, detail=f"Gerakan Pose Heal tidak dikenal: {data.pose_move or '-'}")

            session_key = (match_id, data.player_id)
            session = _pose_heal_sessions.get(session_key)
            now_mono = time.monotonic()
            if not session or session["id"] != (data.pose_session_id or ""):
                raise HTTPException(status_code=409, detail="Sesi Pose Heal tidak ditemukan. Scan ulang QR base.")
            if now_mono > session["expires_at"]:
                _pose_heal_sessions.pop(session_key, None)
                raise HTTPException(status_code=409, detail="Sesi Pose Heal kedaluwarsa. Scan ulang QR base.")
            if move not in session["moves"]:
                raise HTTPException(status_code=400, detail="Gerakan ini bukan bagian dari sesi acak kamu")
            if move in session["credited"]:
                raise HTTPException(status_code=409, detail="Gerakan ini sudah dihitung pada sesi ini")
            if now_mono - session["last_mark"] < POSE_HEAL_MIN_MOVE_SECONDS:
                raise HTTPException(status_code=400, detail="Gerakan selesai terlalu cepat, tidak sah")

            # Tandai dulu agar dua permintaan bersamaan tidak sama-sama mendapat HP
            session["credited"].add(move)
            session["last_mark"] = now_mono

            new_hp = min(max_hp, current_hp + POSE_HEAL_AMOUNT)
            healed_amount = new_hp - current_hp

            update_response = (
                supabase.table("match_players")
                .update({"current_health": new_hp, "is_healing": False})
                .eq("match_id", match_id)
                .eq("player_id", data.player_id)
                .eq("is_eliminated", False)
                .execute()
            )
            if not update_response.data:
                # HP gagal disimpan (mis. baru saja tereliminasi) → gerakan dikembalikan
                session["credited"].discard(move)
                raise HTTPException(status_code=409, detail="Gagal menyelesaikan healing")

            moves_done = len(session["credited"])
            if moves_done >= len(session["moves"]):
                _pose_heal_sessions.pop(session_key, None)

            player_name = _get_player_display_name(data.player_id)
            try:
                supabase.table("game_events").insert({
                    "match_id": match_id,
                    "actor_player_id": data.player_id,
                    "event_type": "player_heal",
                    "description": f"{player_name} memulihkan {healed_amount} HP di base {player_team}",
                    "event_data": {
                        "station_code": station_code,
                        "team_code": player_team,
                        "pose_move": move,
                        "pose_session_id": session["id"],
                        "healed_amount": healed_amount,
                        "current_health": new_hp,
                        "max_health": max_hp,
                        "pose_verified": True,
                        "moves_done": moves_done,
                        "moves_per_session": len(session["moves"]),
                    }
                }).execute()
            except Exception as event_error:
                print("HEAL EVENT ERROR:", repr(event_error))

            return {
                "success": True,
                "message": f"Healing berhasil! +{healed_amount} HP",
                "station_code": station_code,
                "pose_move": move,
                "healed_amount": healed_amount,
                "current_health": new_hp,
                "max_health": max_hp,
                "moves_done": moves_done,
                "moves_total": len(session["moves"]),
                "is_healing": False
            }

        # JIKA TANPA QR (STANDARD 5 SEC TIMER)
        healing_started = False
        try:
            start_response = (
                supabase.table("match_players")
                .update({"is_healing": True})
                .eq("match_id", match_id)
                .eq("player_id", data.player_id)
                .eq("is_healing", False)
                .eq("is_eliminated", False)
                .execute()
            )
            if not start_response.data:
                raise HTTPException(status_code=409, detail="Healing tidak dapat dimulai. Periksa status pemain.")
            healing_started = True

            await asyncio.sleep(5)

            latest_member = (
                supabase.table("match_players")
                .select("current_health, max_health, is_eliminated")
                .eq("match_id", match_id)
                .eq("player_id", data.player_id)
                .limit(1)
                .execute()
            )
            if not latest_member.data:
                raise HTTPException(status_code=404, detail="Data pemain tidak ditemukan")
            latest = latest_member.data[0]
            latest_hp = latest.get("current_health") if latest.get("current_health") is not None else 100
            latest_max = latest.get("max_health") or 100

            new_hp = min(latest_max, latest_hp + 20)
            update_response = (
                supabase.table("match_players")
                .update({"current_health": new_hp, "is_healing": False})
                .eq("match_id", match_id)
                .eq("player_id", data.player_id)
                .eq("is_eliminated", False)
                .execute()
            )
            healing_started = False
            healed_amount = new_hp - latest_hp

            try:
                supabase.table("game_events").insert({
                    "match_id": match_id,
                    "actor_player_id": data.player_id,
                    "event_type": "player_heal",
                    "description": f"{player_name} berhasil memulihkan {healed_amount} HP",
                    "event_data": {"healed_amount": healed_amount, "current_health": new_hp}
                }).execute()
            except Exception:
                pass

            return {
                "success": True,
                "message": "Healing berhasil diselesaikan",
                "healing_duration_seconds": 5,
                "healed_amount": healed_amount,
                "current_health": new_hp,
                "max_health": latest_max,
                "is_healing": False
            }
        finally:
            if healing_started:
                try:
                    supabase.table("match_players").update({"is_healing": False})\
                        .eq("match_id", match_id).eq("player_id", data.player_id).execute()
                except Exception:
                    pass

    except HTTPException:
        raise
    except Exception as error:
        print("HEALING ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Terjadi kesalahan saat memproses healing")


def _check_pose_heal_base(match_id: str, member: dict, player_team: str, qr_payload: str):
    """QR harus base tim sendiri, station aktif, dan base belum hancur. Mengembalikan station_code."""
    station_code, base_team = _parse_base_qr(qr_payload)

    station_response = (
        supabase.table("healing_stations")
        .select("station_code, team_code, is_active")
        .eq("station_code", station_code)
        .limit(1)
        .execute()
    )
    if not station_response.data or not station_response.data[0].get("is_active"):
        raise HTTPException(status_code=404, detail="Healing Station tidak ditemukan atau nonaktif")
    station = station_response.data[0]

    if player_team != str(station.get("team_code", "")).upper() or player_team != base_team:
        raise HTTPException(status_code=403, detail="Healing hanya dapat dilakukan di base tim sendiri")

    base = _get_match_base(match_id, member.get("team_id"))
    if base and base.get("base_health") is not None and base["base_health"] <= 0:
        raise HTTPException(status_code=400, detail="Base tim kamu sudah hancur, Pose Heal tidak tersedia")
    return station_code


def _pick_pose_moves(match_id: str, player_id: str):
    """Acak POSE_HEAL_MOVES_PER_SESSION gerakan berbeda; hindari gerakan sesi sebelumnya bila bisa."""
    previous = set(_pose_heal_last_moves.get((match_id, player_id), ()))
    pool = [m for m in POSE_HEAL_MOVES if m not in previous]
    if len(pool) < POSE_HEAL_MOVES_PER_SESSION:
        pool = list(POSE_HEAL_MOVES)
    return random.sample(pool, POSE_HEAL_MOVES_PER_SESSION)


def _pose_heal_config():
    return {
        "heal_per_move": POSE_HEAL_AMOUNT,
        "moves_per_session": POSE_HEAL_MOVES_PER_SESSION,
        "max_heal_per_session": POSE_HEAL_AMOUNT * POSE_HEAL_MOVES_PER_SESSION,
        "prepare_seconds": POSE_HEAL_PREPARE_SECONDS,
        "window_seconds": POSE_HEAL_WINDOW_SECONDS,
        "required_seconds": POSE_HEAL_REQUIRED_SECONDS,
    }


def start_pose_heal_session(match_id: str, data: PoseHealSessionRequest):
    """Scan QR base sendiri → acak gerakan yang harus dilakukan (sesi baru menggantikan yang lama)."""
    try:
        match_response = (supabase.table("matches").select("id, status")
            .eq("id", match_id).limit(1).execute())
        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_response.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Pose Heal hanya tersedia saat pertandingan aktif")

        member_response = (supabase.table("match_players")
            .select("player_id, team_id, player_status, current_health, max_health, is_eliminated")
            .eq("match_id", match_id).eq("player_id", data.player_id).limit(1).execute())
        if not member_response.data:
            raise HTTPException(status_code=403, detail="Pemain tidak tergabung dalam pertandingan")
        member = member_response.data[0]

        current_hp = member.get("current_health") if member.get("current_health") is not None else 100
        max_hp = member.get("max_health") or 100
        if member.get("is_eliminated") or member.get("player_status") == "eliminated" or current_hp <= 0:
            raise HTTPException(status_code=400, detail="Pemain tereliminasi dan tidak bisa healing")
        if current_hp >= max_hp:
            raise HTTPException(status_code=400, detail="HP kamu sudah penuh. Pose Heal belum diperlukan.")

        team_response = (supabase.table("teams").select("team_code")
            .eq("id", member.get("team_id")).limit(1).execute())
        if not team_response.data:
            raise HTTPException(status_code=400, detail="Tim pemain tidak dapat diverifikasi")
        player_team = str(team_response.data[0].get("team_code", "")).upper()

        station_code = _check_pose_heal_base(match_id, member, player_team, data.qr_payload)

        key = (match_id, data.player_id)
        moves = _pick_pose_moves(match_id, data.player_id)
        _pose_heal_last_moves[key] = tuple(moves)
        now_mono = time.monotonic()
        session_id = uuid.uuid4().hex
        _pose_heal_sessions[key] = {
            "id": session_id,
            "moves": moves,
            "credited": set(),
            "started_at": now_mono,
            "last_mark": now_mono,
            "expires_at": now_mono + POSE_HEAL_SESSION_TTL_SECONDS,
        }
        # Bersihkan sesi kedaluwarsa milik pemain lain agar dict tidak membengkak
        for other_key in [k for k, s in _pose_heal_sessions.items() if s["expires_at"] < now_mono]:
            _pose_heal_sessions.pop(other_key, None)

        return {
            "success": True,
            "session_id": session_id,
            "station_code": station_code,
            "team_code": player_team,
            "moves": moves,
            "current_health": current_hp,
            "max_health": max_hp,
            **_pose_heal_config(),
        }
    except HTTPException:
        raise
    except Exception as error:
        print("POSE HEAL SESSION ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal memulai sesi Pose Heal")


def get_pose_heal_status(match_id: str, player_id: str):
    """Aturan Pose Heal + sesi aktif pemain (bila ada)."""
    member_response = (supabase.table("match_players")
        .select("player_id, current_health, max_health, is_eliminated")
        .eq("match_id", match_id).eq("player_id", player_id).limit(1).execute())
    if not member_response.data:
        raise HTTPException(status_code=404, detail="Pemain tidak tergabung dalam pertandingan")
    member = member_response.data[0]
    session = _pose_heal_sessions.get((match_id, player_id))
    if session and time.monotonic() > session["expires_at"]:
        session = None
    return {
        "success": True,
        "player_id": player_id,
        "moves": list(POSE_HEAL_MOVES),
        "active_session": {
            "session_id": session["id"],
            "moves": session["moves"],
            "credited": sorted(session["credited"]),
        } if session else None,
        **_pose_heal_config(),
        "heal_amount": POSE_HEAL_AMOUNT,
        "current_health": member.get("current_health"),
        "max_health": member.get("max_health") or 100,
        "is_eliminated": bool(member.get("is_eliminated")),
    }


# ==========================================
# BASE HP: TEMBAK BASE LAWAN
# ==========================================

def _eliminate_team(match_id: str, team_id):
    """Base hancur → semua pemain tim tersebut tereliminasi."""
    supabase.table("match_players").update({
        "current_health": 0,
        "is_eliminated": True,
        "player_status": "eliminated",
        "is_healing": False,
    }).eq("match_id", match_id).eq("team_id", team_id).execute()


def attack_base(match_id: str, data: BaseAttackRequest):
    """Tembak base lawan lewat QR base. Damage mengikuti level senjata penembak."""
    try:
        match_res = (
            supabase.table("matches")
            .select("id, status")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )

        if not match_res.data:
            raise HTTPException(
                status_code=404,
                detail="Pertandingan tidak ditemukan"
            )

        if match_res.data[0].get("status") != "active":
            raise HTTPException(
                status_code=400,
                detail="Pertandingan tidak aktif atau sudah berakhir"
            )

        station_code, defender = _parse_base_qr(data.qr_payload)

        member_res = (
            supabase.table("match_players")
            .select(
                "player_id, team_id, player_status, is_eliminated, "
                "current_health, weapon_level"
            )
            .eq("match_id", match_id)
            .eq("player_id", data.player_id)
            .limit(1)
            .execute()
        )

        if not member_res.data:
            raise HTTPException(
                status_code=403,
                detail="Pemain tidak tergabung dalam pertandingan"
            )

        member = member_res.data[0]

        if (
            member.get("is_eliminated")
            or member.get("player_status") == "eliminated"
            or (
                member.get("current_health") is not None
                and member.get("current_health") <= 0
            )
        ):
            raise HTTPException(
                status_code=400,
                detail="Pemain sudah tereliminasi dan tidak dapat menembak"
            )

        team_res = (
            supabase.table("teams")
            .select("team_code")
            .eq("id", member.get("team_id"))
            .limit(1)
            .execute()
        )

        if not team_res.data:
            raise HTTPException(
                status_code=400,
                detail="Tim pemain tidak dapat diverifikasi"
            )

        attacker = str(
            team_res.data[0].get("team_code", "")
        ).upper()

        if attacker == defender:
            raise HTTPException(
                status_code=403,
                detail="Tidak dapat menembak base tim sendiri"
            )

        defender_team_id = _team_id_by_code(defender)

        base = (
            _get_match_base(match_id, defender_team_id)
            if defender_team_id else None
        )

        if not base:
            raise HTTPException(
                status_code=400,
                detail=f"Base {defender} tidak termasuk tim di room ini"
            )

        if base.get("base_health") is None:
            raise HTTPException(
                status_code=500,
                detail=f"HP base belum diatur. {MIGRATION_HINT}"
            )

        if base["base_health"] <= 0:
            raise HTTPException(
                status_code=409,
                detail=f"Base {defender} sudah hancur"
            )

        # ==========================================
        # SHOOT COOLDOWN
        # ==========================================

        now = time.monotonic()

        # Key unik berdasarkan pertandingan dan pemain.
        cooldown_key = (match_id, data.player_id)

        last_shot = _last_shot_at.get(cooldown_key, 0)

        if now - last_shot < SHOOT_COOLDOWN_SECONDS:
            raise HTTPException(
                status_code=429,
                detail="Senjata sedang cooldown"
            )

        # ==========================================
        # WEAPON DAMAGE
        # ==========================================

        weapon_level = int(member.get("weapon_level") or 1)

        damage = WEAPON_DAMAGE_BY_LEVEL.get(
            weapon_level, 10
        )

        # ==========================================
        # BASE HP UPDATE
        # ==========================================

        old_hp = new_hp = None

        for _ in range(5):
            old_hp = int(base["base_health"])

            if old_hp <= 0:
                raise HTTPException(
                    status_code=409,
                    detail=f"Base {defender} sudah hancur"
                )

            new_hp = max(0, old_hp - damage)

            updated = (
                supabase.table("match_teams")
                .update({"base_health": new_hp})
                .eq("match_id", match_id)
                .eq("team_id", defender_team_id)
                .eq("base_health", old_hp)
                .execute()
            )

            if updated.data:
                break

            base = _get_match_base(
                match_id,
                defender_team_id
            )

            if not base:
                raise HTTPException(
                    status_code=404,
                    detail="Data base tidak ditemukan"
                )

        else:
            raise HTTPException(
                status_code=409,
                detail="Base sedang diserang banyak pemain, coba lagi"
            )

        # Simpan cooldown setelah serangan berhasil.
        _last_shot_at[cooldown_key] = now

        destroyed = new_hp <= 0

        # ==========================================
        # GAME EVENT: BASE DAMAGE
        # ==========================================

        supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "base_damage",
            "description": (
                f"Tim {attacker} menembak Base {defender} "
                f"(Weapon Lv.{weapon_level}) -{damage} HP"
            ),
            "event_data": {
                "station_code": station_code,
                "attacker_team_code": attacker,
                "defender_team_code": defender,
                "weapon_level": weapon_level,
                "damage": damage,
                "base_health": new_hp,
                "base_max_health": BASE_MAX_HEALTH,
            }
        }).execute()

        # ==========================================
        # BASE DESTROYED
        # ==========================================

        winner = None
        match_status = "active"

        if destroyed:
            _eliminate_team(
                match_id,
                defender_team_id
            )

            remaining = (
                supabase.table("match_teams")
                .select("team_id, base_health, teams(team_code)")
                .eq("match_id", match_id)
                .gt("base_health", 0)
                .execute()
                .data or []
            )

            if len(remaining) == 1:
                winner = str(
                    (remaining[0].get("teams") or {}).get(
                        "team_code", ""
                    )
                ).upper() or attacker

                finished = (
                    supabase.table("matches")
                    .update({
                        "status": "completed",
                        "ended_at": datetime.now(
                            timezone.utc
                        ).isoformat(),
                        "winner_team_code": winner
                    })
                    .eq("id", match_id)
                    .eq("status", "active")
                    .execute()
                )

                if finished.data:
                    match_status = "completed"

            supabase.table("game_events").insert({
                "match_id": match_id,
                "actor_player_id": data.player_id,
                "event_type": "base_destroyed",
                "description": (
                    f"Base {defender} HANCUR oleh Tim {attacker}. "
                    f"Tim {defender} kalah."
                    + (
                        f" Tim {winner} MEMENANGKAN pertandingan!"
                        if winner else ""
                    )
                ),
                "event_data": {
                    "station_code": station_code,
                    "attacker_team_code": attacker,
                    "defender_team_code": defender,
                    "winner_team_code": winner,
                }
            }).execute()

        # ==========================================
        # RESPONSE
        # ==========================================

        if destroyed:
            message = (
                f"BASE {defender} HANCUR! "
                f"Tim {defender} kalah."
                + (
                    f" TIM {winner} MENANG!"
                    if winner else ""
                )
            )
        else:
            message = (
                f"Base {defender} terkena -{damage} HP "
                f"(Mk-{weapon_level}). "
                f"Sisa {new_hp}/{BASE_MAX_HEALTH}"
            )

        return {
            "success": True,
            "message": message,
            "attacker_team_code": attacker,
            "defender_team_code": defender,
            "weapon_level": weapon_level,
            "damage": damage,
            "base_health": new_hp,
            "base_max_health": BASE_MAX_HEALTH,
            "destroyed": destroyed,
            "winner_team_code": winner,
            "match_status": match_status,
        }

    except HTTPException:
        raise

    except Exception as error:
        print("BASE ATTACK ERROR:", repr(error))

        raise HTTPException(
            status_code=500,
            detail="Terjadi kesalahan saat menembak base"
        )

def shoot_player(match_id: str, data: PlayerShootRequest):
    try:
        match_response = (
            supabase.table("matches")
            .select("id, status")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )

        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")

        if match_response.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Pertandingan belum aktif")

        member_response = (
            supabase.table("match_players")
            .select("player_id, team_id, current_health, is_eliminated, weapon_level")
            .eq("match_id", match_id)
            .eq("player_id", data.player_id)
            .limit(1)
            .execute()
        )

        if not member_response.data:
            raise HTTPException(status_code=403, detail="Pemain tidak tergabung dalam pertandingan")

        member = member_response.data[0]
        if member.get("is_eliminated") or (
            member.get("current_health") is not None
            and member.get("current_health") <= 0
        ):
            raise HTTPException(
                status_code=400,
                detail="Pemain sudah tereliminasi dan tidak dapat menembak",
            )

        weapon_level = int(member.get("weapon_level") or 1)
        weapon_damage = WEAPON_DAMAGE_BY_LEVEL.get(weapon_level, 10)

        require_gun = _is_gun_required(match_id)
        now = time.monotonic()
        cooldown_key = (match_id, data.player_id)
        if now - _last_shot_at.get(cooldown_key, 0) < SHOOT_COOLDOWN_SECONDS:
            raise HTTPException(status_code=429, detail="Senjata sedang cooldown")

        target_plate = None
        target_player_id = data.target_player_id
        detection = {"detected": bool(target_player_id), "confidence": 0.0}
        gun_detected_now = False

        if data.image:
            from app.Services import gun_detector, plat_service
            frame = gun_detector.decode_image(data.image)
            if frame is None:
                raise HTTPException(status_code=400, detail="Gambar tidak valid")
            try:
                plat_res = plat_service.detect_plates(frame)
                target_plate = plat_res.get("target_plate")
                if target_plate:
                    detected_target_id = _find_target_by_plate(match_id, target_plate)
                    if detected_target_id:
                        target_player_id = detected_target_id
                    detection = {
                        "detected": True,
                        "confidence": (float(target_plate.get("confidence_tim") or 0) + float(target_plate.get("confidence_nomor") or 0)) / 2,
                    }
            except Exception as error:
                print("SHOOT PLATE RECHECK WARNING:", repr(error))

            if require_gun:
                try:
                    gun_res = gun_detector.detect_gun(frame)
                    if gun_res.get("detected"):
                        gun_detected_now = True
                        _last_gun_seen[(match_id, data.player_id)] = now
                except Exception as error:
                    print("SHOOT GUN RECHECK WARNING:", repr(error))

        if require_gun:
            gun_ok = gun_detected_now or ((now - _last_gun_seen.get((match_id, data.player_id), 0)) <= GUN_GRACE_SECONDS)
            if not gun_ok:
                raise HTTPException(
                    status_code=400,
                    detail="Prop senjata belum terdeteksi. Arahkan kamera ke prop senjata dan plat lawan.",
                )

        if not target_player_id:
            raise HTTPException(status_code=400, detail="Plat target belum terdeteksi. Arahkan kamera ke plat musuh.")

        if target_player_id == data.player_id:
            raise HTTPException(status_code=400, detail="Tidak dapat menembak diri sendiri")

        target_response = (
            supabase.table("match_players")
            .select("player_id, team_id, is_eliminated, current_health")
            .eq("match_id", match_id)
            .eq("player_id", target_player_id)
            .limit(1)
            .execute()
        )
        if not target_response.data:
            raise HTTPException(status_code=404, detail="Target tidak tergabung dalam pertandingan")
        target = target_response.data[0]
        if target.get("team_id") == member.get("team_id"):
            raise HTTPException(status_code=400, detail="Tidak dapat menembak rekan satu tim")
        if target.get("is_eliminated"):
            raise HTTPException(status_code=400, detail="Target sudah tereliminasi")

        _last_shot_at[cooldown_key] = now

        names = {}
        names_response = (
            supabase.table("players")
            .select("id, username, full_name")
            .in_("id", [data.player_id, target_player_id])
            .execute()
        )
        for row in names_response.data or []:
            names[row["id"]] = (
                row.get("full_name") or row.get("username") or "Pemain"
            )
        player_name = names.get(data.player_id, "Pemain")
        target_name = names.get(target_player_id, "Target")

        # Kurangi HP target (Ghost Mode & eliminasi ditangani update_player_health)
        health_result = update_player_health(
            match_id,
            HealthUpdate(
                player_id=target_player_id, action="damage", amount=weapon_damage
            ),
            record_event=False,
        )
        blocked = bool(health_result.get("blocked_by_ghost_mode"))
        damage_applied = 0 if blocked else weapon_damage

        event_response = (
            supabase.table("game_events")
            .insert({
                "match_id": match_id,
                "actor_player_id": data.player_id,
                "target_player_id": target_player_id,
                "event_type": "player_damage",
                "description": (
                    f"{player_name} menembak {target_name} (Weapon"
                    f" Lv.{weapon_level}) -{damage_applied} HP"
                    + (" [Ghost Mode]" if blocked else "")
                ),
                "event_data": {
                    "action": "shoot",
                    "weapon_level": weapon_level,
                    "weapon_damage": weapon_damage,
                    "damage_applied": damage_applied,
                    "target_health": health_result.get("current_health"),
                    "target_eliminated": health_result.get("is_eliminated", False),
                    "detection_confidence": detection.get("confidence", 0),
                    "plat_detected": target_plate,
                },
            })
            .execute()
        )

        return {
            "success": True,
            "message": (
                "Tembakan mengenai target"
                if not blocked
                else f"{target_name} sedang melakukan Ghost Mode, kamu tidak bisa menembaknya"
            ),
            "target_name": target_name,
            "ghost_mode_remaining_seconds": health_result.get("ghost_mode_remaining_seconds", 0) if blocked else 0,
            "weapon_level": weapon_level,
            "weapon_damage": weapon_damage,
            "damage_applied": damage_applied,
            "target_player_id": target_player_id,
            "target_plate": target_plate,
            "target_health": health_result.get("current_health"),
            "target_eliminated": health_result.get("is_eliminated", False),
            "blocked_by_ghost_mode": blocked,
            "event": event_response.data[0] if event_response.data else None,
        }

    except HTTPException:
        raise
    except Exception as error:
        print("SHOOT ERROR:", repr(error))
        raise HTTPException(
            status_code=500, detail="Gagal mencatat aktivitas tembakan"
        )

# ==========================================
# BASE SHUTDOWN CONTROLLERS
# ==========================================

def start_base_shutdown(match_id: str, data: BaseShutdownRequest):
    """Validasi awal dan umumkan ancaman shutdown ke tim pemilik base."""
    if not BASE_SHUTDOWN_ENABLED:
        raise HTTPException(status_code=410, detail=BASE_SHUTDOWN_DISABLED_MSG)
    try:
        match_res = supabase.table("matches").select("id,status").eq("id", match_id).limit(1).execute()
        if not match_res.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_res.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Pertandingan tidak aktif atau sudah berakhir")

        payload = data.qr_payload.strip()
        prefix = "OPS-BASE-SHUTDOWN:"
        if not payload.startswith(prefix):
            raise HTTPException(status_code=400, detail="QR bukan QR Base Shutdown")
        station_code = payload[len(prefix):].strip()
        station_res = supabase.table("base_shutdown_stations").select("station_code,team_code,is_active").eq("station_code", station_code).limit(1).execute()
        if not station_res.data or not station_res.data[0].get("is_active"):
            raise HTTPException(status_code=404, detail="QR Base Shutdown tidak ditemukan atau nonaktif")

        member_res = supabase.table("match_players").select("player_id,team_id,player_status,is_eliminated,current_health").eq("match_id", match_id).eq("player_id", data.player_id).limit(1).execute()
        if not member_res.data:
            raise HTTPException(status_code=403, detail="Pemain tidak tergabung dalam pertandingan")
        member = member_res.data[0]
        team_res = supabase.table("teams").select("team_code").eq("id", member.get("team_id")).limit(1).execute()
        if not team_res.data:
            raise HTTPException(status_code=400, detail="Tim pemain tidak dapat diverifikasi")

        attacker = str(team_res.data[0].get("team_code", "")).upper()
        defender = str(station_res.data[0].get("team_code", "")).upper()
        configured = supabase.table("match_teams").select("team_id").eq("match_id", match_id).execute().data or []
        configured_ids = {row.get("team_id") for row in configured}
        defender_team = supabase.table("teams").select("id").eq("team_code", defender).limit(1).execute().data or []
        if member.get("team_id") not in configured_ids or not defender_team or defender_team[0]["id"] not in configured_ids:
            raise HTTPException(status_code=400, detail="Identitas base tidak termasuk konfigurasi tim room ini")
        if attacker == defender:
            raise HTTPException(status_code=403, detail="Kamu tidak dapat menonaktifkan base tim sendiri")
        if member.get("is_eliminated") or member.get("player_status") == "eliminated" or (member.get("current_health") or 0) <= 0:
            raise HTTPException(status_code=400, detail="Pemain tereliminasi tidak dapat melakukan shutdown")

        player_name = _get_player_display_name(data.player_id)
        event = supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "base_shutdown_started",
            "description": f"{player_name} (Tim {attacker}) memulai proses shutdown Base {defender}",
            "event_data": {
                "station_code": station_code,
                "attacker_team_code": attacker,
                "defender_team_code": defender,
                "duration_seconds": 60
            }
        }).execute()
        return {
            "success": True,
            "message": f"Proses shutdown Base {defender} dimulai",
            "attacker_team_code": attacker,
            "defender_team_code": defender,
            "event": event.data[0] if event.data else None
        }
    except HTTPException:
        raise
    except Exception as error:
        print("BASE SHUTDOWN START ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal memulai proses Base Shutdown")


def complete_base_shutdown(match_id: str, data: BaseShutdownRequest):
    """Finalisasi shutdown base setelah countdown di Player Portal selesai."""
    if not BASE_SHUTDOWN_ENABLED:
        raise HTTPException(status_code=410, detail=BASE_SHUTDOWN_DISABLED_MSG)
    try:
        match_res = supabase.table("matches").select("id,status,winner_team_code").eq("id", match_id).limit(1).execute()
        if not match_res.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_res.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Pertandingan tidak aktif atau sudah berakhir")

        prefix = "OPS-BASE-SHUTDOWN:"
        payload = data.qr_payload.strip()
        if not payload.startswith(prefix):
            raise HTTPException(status_code=400, detail="QR bukan QR Base Shutdown")
        station_code = payload[len(prefix):].strip()
        station_res = supabase.table("base_shutdown_stations").select("station_code,team_code,is_active").eq("station_code", station_code).limit(1).execute()
        if not station_res.data or not station_res.data[0].get("is_active"):
            raise HTTPException(status_code=404, detail="QR Base Shutdown tidak ditemukan atau nonaktif")
        station = station_res.data[0]

        member_res = supabase.table("match_players").select("player_id,team_id,player_status,is_eliminated,current_health").eq("match_id", match_id).eq("player_id", data.player_id).limit(1).execute()
        if not member_res.data:
            raise HTTPException(status_code=403, detail="Pemain tidak tergabung dalam pertandingan")
        member = member_res.data[0]
        team_res = supabase.table("teams").select("team_code").eq("id", member.get("team_id")).limit(1).execute()
        if not team_res.data:
            raise HTTPException(status_code=400, detail="Tim pemain tidak dapat diverifikasi")

        attacker = str(team_res.data[0].get("team_code", "")).upper()
        defender = str(station.get("team_code", "")).upper()
        if attacker == defender:
            raise HTTPException(status_code=403, detail="Kamu tidak dapat menonaktifkan base tim sendiri")
        configured = supabase.table("match_teams").select("team_id").eq("match_id", match_id).execute().data or []
        configured_ids = {row.get("team_id") for row in configured}
        defender_team = supabase.table("teams").select("id").eq("team_code", defender).limit(1).execute().data or []
        if member.get("team_id") not in configured_ids or not defender_team or defender_team[0]["id"] not in configured_ids:
            raise HTTPException(status_code=400, detail="Identitas base tidak termasuk konfigurasi tim room ini")
        if member.get("is_eliminated") or member.get("player_status") == "eliminated" or (member.get("current_health") or 0) <= 0:
            raise HTTPException(status_code=400, detail="Pemain tereliminasi tidak dapat melakukan shutdown")

        try:
            supabase.table("base_shutdowns").insert({
                "match_id": match_id,
                "station_code": station_code,
                "attacker_team_code": attacker,
                "defender_team_code": defender,
                "player_id": data.player_id,
                "status": "completed"
            }).execute()
        except Exception:
            raise HTTPException(status_code=409, detail="Base sudah dinonaktifkan atau proses shutdown sudah diselesaikan")

        update = supabase.table("matches").update({
            "status": "completed",
            "ended_at": datetime.now(timezone.utc).isoformat(),
            "winner_team_code": attacker
        }).eq("id", match_id).eq("status", "active").execute()

        if not update.data:
            raise HTTPException(status_code=409, detail="Pertandingan sudah diselesaikan oleh proses lain")

        player_name = _get_player_display_name(data.player_id)
        supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "base_shutdown_success",
            "description": f"{player_name} (Tim {attacker}) berhasil menonaktifkan base {defender} dan memenangkan pertandingan",
            "event_data": {"station_code": station_code, "attacker_team_code": attacker, "defender_team_code": defender}
        }).execute()

        return {
            "success": True,
            "message": f"BASE {defender} BERHASIL DINONAKTIFKAN. TIM {attacker} MENANG!",
            "winner_team_code": attacker,
            "defeated_team_code": defender,
            "match_status": "completed"
        }
    except HTTPException:
        raise
    except Exception as error:
        print("BASE SHUTDOWN ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Terjadi kesalahan saat memproses Base Shutdown")


# ==========================================
# GHOST MODE CONTROLLERS
# ==========================================

# Mengunci cek "sudah dipakai?" + insert scan agar dua pemain yang memindai QR yang sama
# hampir bersamaan tidak sama-sama lolos (satu proses server).
_treasure_scan_lock = threading.Lock()


def activate_ghost_mode_qr(match_id: str, data: GhostModeScanRequest):
    """Aktifkan Ghost Mode / Rover melalui QR treasure.

    Tiap QR (GM-001..GM-006, RV-001) hanya berlaku SEKALI per pertandingan untuk SEMUA
    pemain: setelah diambil satu pemain, QR itu hangus sampai pertandingan berikutnya.
    """
    try:
        match_response = (supabase.table("matches").select("id, status")
            .eq("id", match_id).limit(1).execute())
        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_response.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Ghost Mode hanya dapat diambil saat pertandingan aktif")

        # Ghost Mode (OPS-GHOST-MODE:GM-001 s.d. GM-006) atau Rover (OPS-ROVER:RV-001); Rover memakai
        # mekanisme yang sama, stationnya juga terdaftar di ghost_mode_stations.
        payload = data.qr_payload.strip()
        prefix = next((p for p in ("OPS-GHOST-MODE:", ROVER_QR_PREFIX) if payload.startswith(p)), None)
        if not prefix:
            raise HTTPException(status_code=400, detail="QR Code bukan QR Treasure Ghost Mode / Rover")
        is_rover = prefix == ROVER_QR_PREFIX
        feature = "Rover" if is_rover else "Ghost Mode"
        station_code = payload[len(prefix):].strip()
        if not station_code or len(station_code) > 80:
            raise HTTPException(status_code=400, detail="Kode treasure tidak valid")

        station_response = (supabase.table("ghost_mode_stations")
            .select("station_code, station_name, duration_seconds, is_active")
            .eq("station_code", station_code).limit(1).execute())
        if not station_response.data or not station_response.data[0].get("is_active"):
            raise HTTPException(status_code=404, detail=f"Treasure {feature} tidak ditemukan atau nonaktif")
        station = station_response.data[0]

        member_response = (supabase.table("match_players")
            .select("player_id, player_status, is_eliminated, ghost_mode_until")
            .eq("match_id", match_id).eq("player_id", data.player_id).limit(1).execute())
        if not member_response.data:
            raise HTTPException(status_code=403, detail="Pemain tidak tergabung dalam pertandingan")
        member = member_response.data[0]
        if member.get("is_eliminated") or member.get("player_status") == "eliminated":
            raise HTTPException(status_code=400, detail=f"Pemain tereliminasi tidak dapat mengambil {feature}")

        # Tiap QR (Ghost Mode maupun Rover) hanya SEKALI per pertandingan untuk SEMUA pemain
        with _treasure_scan_lock:
            taken = (supabase.table("ghost_mode_scans")
                .select("player_id")
                .eq("match_id", match_id).eq("station_code", station_code).limit(1).execute().data or [])
            if taken:
                by_self = str(taken[0].get("player_id")) == str(data.player_id)
                raise HTTPException(
                    status_code=409,
                    detail=(f"QR {feature} {station_code} sudah kamu pakai pada pertandingan ini" if by_self
                            else f"QR {feature} {station_code} sudah dipakai pemain lain pada pertandingan ini. Cari QR {feature} lainnya!"))
            # dicek SETELAH "sudah dipakai" agar scan ulang QR yang sama memberi pesan yang tepat
            now = datetime.now(timezone.utc)
            current_until = member.get("ghost_mode_until")
            if current_until:
                try:
                    expiry = datetime.fromisoformat(str(current_until).replace("Z", "+00:00"))
                    if expiry > now:
                        raise HTTPException(status_code=409, detail="Mode kebal (Ghost Mode / Rover) masih aktif")
                except ValueError:
                    pass

            try:
                supabase.table("ghost_mode_scans").insert({
                    "match_id": match_id, "player_id": data.player_id, "station_code": station_code
                }).execute()
            except Exception:
                raise HTTPException(status_code=409, detail=f"QR {feature} {station_code} sudah pernah diambil pada pertandingan ini")

        duration = max(1, min(int(station.get("duration_seconds") or 30), 3600))
        expires_at = now + timedelta(seconds=duration)
        update_response = (supabase.table("match_players")
            .update({"ghost_mode_until": expires_at.isoformat()})
            .eq("match_id", match_id).eq("player_id", data.player_id).execute())
        if not update_response.data:
            raise HTTPException(status_code=500, detail=f"Gagal mengaktifkan {feature}")

        player_name = _get_player_display_name(data.player_id)
        supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "rover_activated" if is_rover else "ghost_mode_activated",
            "description": f"Pemain mengaktifkan {feature} selama {duration} detik",
            "event_data": {"station_code": station_code, "duration_seconds": duration, "ghost_mode_until": expires_at.isoformat(), "source": "rover" if is_rover else "ghost_mode"}
        }).execute()

        return {
            "success": True,
            "message": f"{feature} aktif selama {duration} detik! Kamu kebal terhadap serangan.",
            "feature": "rover" if is_rover else "ghost_mode",
            "player_id": data.player_id,
            "duration_seconds": duration,
            "ghost_mode_until": expires_at.isoformat()
        }
    except HTTPException:
        raise
    except Exception as error:
        print("GHOST MODE ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Terjadi kesalahan saat mengaktifkan Ghost Mode")


# ==========================================
# WEAPON UPGRADE CONTROLLERS
# ==========================================

def get_player_weapon(match_id: str, player_id: str):
    try:
        match_response = (supabase.table("matches").select("id, status")
            .eq("id", match_id).limit(1).execute())
        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")

        member_response = (supabase.table("match_players")
            .select("player_id, weapon_level, player_status, is_eliminated")
            .eq("match_id", match_id).eq("player_id", player_id)
            .limit(1).execute())
        if not member_response.data:
            raise HTTPException(status_code=404, detail="Pemain tidak ditemukan dalam pertandingan")

        member = member_response.data[0]
        level = int(member.get("weapon_level") or 1)
        return {
            "success": True,
            "player_id": player_id,
            "weapon_name": f"TACTICAL RIFLE MK-{level}",
            "weapon_level": level,
            "damage": WEAPON_DAMAGE_BY_LEVEL.get(level, 10),
            "available_levels": [
                {"level": key, "damage": value}
                for key, value in WEAPON_DAMAGE_BY_LEVEL.items()
            ]
        }
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error))


def scan_weapon_upgrade_qr(match_id: str, data: WeaponUpgradeScanRequest):
    """Upgrade satu level melalui QR station yang terdaftar; setiap station hanya sekali per pemain per match."""
    try:
        match_response = (supabase.table("matches").select("id, status")
            .eq("id", match_id).limit(1).execute())
        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_response.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Upgrade hanya tersedia saat pertandingan aktif")

        prefix = "OPS-WEAPON-UPGRADE:"
        payload = data.qr_payload.strip()
        if not payload.startswith(prefix):
            raise HTTPException(status_code=400, detail="QR Code bukan QR Weapon Upgrade")
        station_code = payload[len(prefix):].strip()
        if not station_code or len(station_code) > 80:
            raise HTTPException(status_code=400, detail="Kode stasiun tidak valid")

        station_response = (supabase.table("weapon_upgrade_stations")
            .select("station_code, station_name, is_active")
            .eq("station_code", station_code).limit(1).execute())
        if not station_response.data or not station_response.data[0].get("is_active"):
            raise HTTPException(status_code=404, detail="Weapon Upgrade Station tidak ditemukan atau nonaktif")
        station = station_response.data[0]

        member_response = (supabase.table("match_players")
            .select("player_id, weapon_level, player_status, is_eliminated")
            .eq("match_id", match_id).eq("player_id", data.player_id).limit(1).execute())
        if not member_response.data:
            raise HTTPException(status_code=404, detail="Pemain tidak terdaftar dalam pertandingan")
        member = member_response.data[0]
        if member.get("is_eliminated") or member.get("player_status") == "eliminated":
            raise HTTPException(status_code=400, detail="Pemain yang tereliminasi tidak dapat upgrade senjata")

        current_level = int(member.get("weapon_level") or 1)
        if current_level >= 4:
            raise HTTPException(status_code=400, detail="Level senjata sudah maksimum")

        try:
            supabase.table("weapon_upgrade_scans").insert({
                "match_id": match_id,
                "player_id": data.player_id,
                "station_code": station_code
            }).execute()
        except Exception:
            raise HTTPException(status_code=409, detail="QR station ini sudah pernah digunakan oleh pemain pada pertandingan ini")

        new_level = current_level + 1
        damage = WEAPON_DAMAGE_BY_LEVEL[new_level]
        update_response = (supabase.table("match_players")
            .update({"weapon_level": new_level})
            .eq("match_id", match_id).eq("player_id", data.player_id).execute())
        if not update_response.data:
            raise HTTPException(status_code=500, detail="Gagal menyimpan level senjata")

        player_name = _get_player_display_name(data.player_id)
        supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "weapon_upgrade",
            "description": f"{player_name} upgrade senjata ke Level {new_level} melalui {station.get('station_name') or station_code}",
            "event_data": {
                "station_code": station_code,
                "station_name": station.get("station_name"),
                "previous_level": current_level,
                "weapon_level": new_level,
                "damage": damage,
                "source": "qr_code"
            }
        }).execute()

        return {
            "success": True,
            "message": f"Upgrade berhasil! Senjata sekarang Level {new_level}",
            "player_id": data.player_id,
            "station_code": station_code,
            "weapon_name": f"TACTICAL RIFLE MK-{new_level}",
            "weapon_level": new_level,
            "damage": damage
        }
    except HTTPException:
        raise
    except Exception as error:
        print("WEAPON QR UPGRADE ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Terjadi kesalahan saat memproses QR upgrade")


def admin_update_weapon_level(match_id: str, data: WeaponLevelUpdate):
    try:
        match_response = (supabase.table("matches").select("id, status")
            .eq("id", match_id).limit(1).execute())
        if not match_response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_response.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Senjata hanya dapat diubah saat pertandingan aktif")

        update_response = (supabase.table("match_players")
            .update({"weapon_level": data.weapon_level})
            .eq("match_id", match_id).eq("player_id", data.player_id).execute())
        if not update_response.data:
            raise HTTPException(status_code=404, detail="Pemain tidak ditemukan dalam pertandingan")

        damage = WEAPON_DAMAGE_BY_LEVEL[data.weapon_level]
        player_name = _get_player_display_name(data.player_id)
        supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "weapon_upgrade",
            "description": f"{player_name} mendapatkan penetapan level senjata ke Level {data.weapon_level}",
            "event_data": {"weapon_level": data.weapon_level, "damage": damage}
        }).execute()
        return {
            "success": True,
            "message": "Level senjata berhasil diperbarui",
            "player_id": data.player_id,
            "weapon_level": data.weapon_level,
            "damage": damage
        }
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error))


# ==========================================
# MATCH CLOCK API (legacy endpoint)
# ==========================================

def get_match_timer(match_id: str):
    """Return match status and start time; matches no longer expire by duration."""
    try:
        response = (
            supabase.table("matches")
            .select("id, status, started_at, ended_at")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )
        if not response.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")

        match_data = response.data[0]
        return {
            "success": True,
            "status": match_data["status"],
            "started_at": match_data.get("started_at"),
            "ended_at": match_data.get("ended_at"),
            "server_time": datetime.now(timezone.utc).isoformat(),
            "remaining_seconds": None,
            "ends_at": None
        }
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error))


# ==========================================
# MATCH EVENTS & ANALYTICS
# ==========================================

def get_match_events(match_id: str, limit: int = 2000, since: str | None = None):
    """Ambil riwayat aktivitas pertandingan (kecuali log GPS) + 1 titik GPS terbaru per pemain untuk peta."""
    try:
        import re
        safe_limit = max(1, min(int(limit), 5000))

        # 1. Ambil event non-GPS (incremental jika parameter since diberikan)
        non_gps_query = (
            supabase.table("game_events")
            .select("*")
            .eq("match_id", match_id)
            .neq("event_type", "player_movement")
        )
        if since:
            non_gps_query = non_gps_query.gt("created_at", since)
        non_gps_res = (
            non_gps_query
            .order("created_at", desc=True)
            .limit(safe_limit)
            .execute()
        )
        non_gps_events = non_gps_res.data or []

        # 2. Ambil peta nama pemain agar tidak ada teks "Pemain" yang lolos & spasi rapi
        player_ids = list({
            pid
            for ev in non_gps_events
            for pid in (ev.get("actor_player_id"), ev.get("target_player_id"))
            if pid
        })
        name_map = {}
        if player_ids:
            players_res = (
                supabase.table("players")
                .select("id, full_name, username")
                .in_("id", player_ids)
                .execute()
            )
            for p in (players_res.data or []):
                name_map[p["id"]] = (
                    p.get("full_name")
                    or p.get("username")
                    or "Unknown Player"
                ).strip()

        for ev in non_gps_events:
            actor_name = name_map.get(ev.get("actor_player_id"))
            desc = str(ev.get("description") or "").strip()
            if actor_name and desc:
                if desc.lower().startswith("pemain "):
                    desc = f"{actor_name} {desc[7:].lstrip()}"
                elif re.search(r"\bpemain\b", desc, flags=re.IGNORECASE):
                    desc = re.sub(r"\bpemain\b", actor_name, desc, flags=re.IGNORECASE)

                # Pastikan setelah nama player selalu ada tepat 1 spasi
                if desc.startswith(actor_name) and len(desc) > len(actor_name):
                    rest = desc[len(actor_name):]
                    desc = f"{actor_name} {rest.lstrip()}"

                ev["description"] = desc

        # 3. Ambil 1 titik GPS terakhir per pemain khusus untuk plotting Live Field Map
        gps_res = (
            supabase.table("game_events")
            .select("*")
            .eq("match_id", match_id)
            .eq("event_type", "player_movement")
            .order("created_at", desc=True)
            .limit(100)
            .execute()
        )
        latest_gps_by_player = {}
        for ev in (gps_res.data or []):
            pid = ev.get("actor_player_id")
            if pid and pid not in latest_gps_by_player:
                latest_gps_by_player[pid] = ev

        combined_events = non_gps_events + list(latest_gps_by_player.values())

        return {
            "success": True,
            "match_id": match_id,
            "total_events": len(non_gps_events),
            "events": combined_events
        }
    except Exception as error:
        print("GET MATCH EVENTS ERROR:", repr(error))
        raise HTTPException(
            status_code=500,
            detail="Gagal mengambil event pertandingan"
        )


def clear_match_events(match_id: str):
    """Hapus riwayat event hanya jika pertandingan sudah selesai."""
    try:
        match_res = (
            supabase.table("matches")
            .select("status")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )
        if match_res.data and match_res.data[0].get("status") != "completed":
            raise HTTPException(
                status_code=400,
                detail="Event log tidak dapat dihapus sebelum pertandingan berakhir"
            )

        response = (
            supabase.table("game_events")
            .delete()
            .eq("match_id", match_id)
            .execute()
        )
        deleted_events = response.data or []
        return {
            "success": True,
            "message": "Riwayat event pertandingan berhasil dibersihkan",
            "match_id": match_id,
            "deleted_count": len(deleted_events)
        }
    except HTTPException:
        raise
    except Exception as error:
        print("CLEAR MATCH EVENTS ERROR:", repr(error))
        raise HTTPException(
            status_code=500,
            detail="Gagal menghapus event pertandingan"
        )



def _fetch_all_match_events(match_id: str, page_size: int = 1000, max_pages: int = 50):
    """Ambil seluruh game_events sebuah match dengan paginasi.

    Supabase membatasi 1000 baris per query, sedangkan event gerakan pemain
    dicatat terus-menerus, sehingga tanpa paginasi statistik bisa terpotong.
    """
    events = []
    for page in range(max_pages):
        start = page * page_size
        response = (
            supabase.table("game_events")
            .select("*")
            .eq("match_id", match_id)
            .order("created_at")
            .range(start, start + page_size - 1)
            .execute()
        )
        rows = response.data or []
        events.extend(rows)
        if len(rows) < page_size:
            break
    return events


def _parse_iso_datetime(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def get_match_result(match_id: str):
    """Ringkasan hasil pertandingan untuk layar 'match selesai' di player app."""
    try:
        match_res = (
            supabase.table("matches")
            .select("id, status, started_at, ended_at, winner_team_code")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )
        if not match_res.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")

        match_data = match_res.data[0]
        if match_data.get("status") != "completed":
            raise HTTPException(status_code=409, detail="Pertandingan belum selesai")

        winner = match_data.get("winner_team_code")

        # Alasan pertandingan berakhir
        reason = "admin"
        reason_text = "Pertandingan diakhiri oleh admin"
        end_events = (
            supabase.table("game_events")
            .select("event_type, event_data")
            .eq("match_id", match_id)
            .in_("event_type", ["base_destroyed", "base_shutdown_success", "match_completed"])
            .execute()
        ).data or []
        # Sistem Base HP: event base_destroyed yang mencatat pemenang = base terakhir yang
        # hancur dan mengakhiri pertandingan (base yang hancur lebih dulu tidak dihitung).
        final_destroyed = next(
            (e for e in end_events
             if e.get("event_type") == "base_destroyed" and (e.get("event_data") or {}).get("winner_team_code")),
            None,
        )
        base_event = next((e for e in end_events if e.get("event_type") == "base_shutdown_success"), None)
        elimination_event = next((e for e in end_events if e.get("event_type") == "match_completed"), None)
        if final_destroyed:
            defender = (final_destroyed.get("event_data") or {}).get("defender_team_code")
            reason = "base_destroyed"
            reason_text = f"Base {defender} hancur (HP 0)" if defender else "Base lawan hancur (HP 0)"
        elif base_event:
            reason = "base_shutdown"
            defender = (base_event.get("event_data") or {}).get("defender_team_code")
            reason_text = f"Base {defender} dinonaktifkan" if defender else "Base lawan dinonaktifkan"
        elif elimination_event:
            reason = "team_elimination"
            reason_text = "Seluruh tim lawan tereliminasi"

        # Durasi pertandingan
        started = _parse_iso_datetime(match_data.get("started_at"))
        ended = _parse_iso_datetime(match_data.get("ended_at"))
        duration_seconds = None
        if started and ended:
            duration_seconds = max(0, int((ended - started).total_seconds()))

        # Statistik pemain (urut: hit terbanyak, lalu akurasi, lalu tembakan paling sedikit)
        analytics = get_match_analytics(match_id)
        players = sorted(
            analytics.get("players", []),
            key=lambda p: (
                -(p.get("total_hit_given") or 0),
                -(p.get("accuracy_percent") or 0),
                p.get("total_shots") or 0,
            ),
        )
        for index, entry in enumerate(players, start=1):
            entry["rank"] = index
            entry["distance_meters"] = round(entry.get("distance_meters") or 0, 1)
            entry["is_mvp"] = index == 1 and (entry.get("total_hit_given") or 0) > 0

        return {
            "success": True,
            "match_id": match_id,
            "status": "completed",
            "winner_team_code": winner,
            "reason": reason,
            "reason_text": reason_text,
            "started_at": match_data.get("started_at"),
            "ended_at": match_data.get("ended_at"),
            "duration_seconds": duration_seconds,
            "players": players,
            "teams": analytics.get("teams", []),
        }
    except HTTPException:
        raise
    except Exception as error:
        print("GET MATCH RESULT ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal mengambil hasil pertandingan")


def get_match_analytics(match_id: str):
    """Mengambil statistik setiap pemain untuk Match History Dashboard."""
    try:
        # 1. Ambil anggota pertandingan
        members_response = (
            supabase.table("match_players")
            .select("*")
            .eq("match_id", match_id)
            .execute()
        )
        members = members_response.data or []

        if not members:
            return {
                "success": True,
                "match_id": match_id,
                "total_events": 0,
                "players": []
            }

        player_ids = list(set(
            member["player_id"] for member in members
        ))

        team_ids = list(set(
            member["team_id"] for member in members
            if member.get("team_id")
        ))

        # 2. Ambil profil pemain
        players_response = (
            supabase.table("players")
            .select("id, username, full_name")
            .in_("id", player_ids)
            .execute()
        )

        player_map = {
            player["id"]: player
            for player in (players_response.data or [])
        }

        # 3. Ambil data tim
        team_response = (
            supabase.table("teams")
            .select("id, team_code")
            .in_("id", team_ids)
            .execute()
        )

        team_map = {
            team["id"]: team.get("team_code")
            for team in (team_response.data or [])
        }

        # 4. Ambil seluruh event pertandingan
        events = _fetch_all_match_events(match_id)

        # 5. Siapkan statistik setiap pemain
        analytics = {}

        for member in members:
            player_id = member["player_id"]
            player = player_map.get(player_id, {})

            analytics[str(player_id)] = {
                "player_id": player_id,
                "player_number": member.get("in_game_number"),
                "username": player.get("username", "Unknown"),
                "full_name": player.get("full_name", "Unknown"),
                "team_code": team_map.get(member.get("team_id"), "-"),
                "total_shots": 0,
                "total_hit_given": 0,
                "total_hit_received": 0,
                "accuracy_percent": 0,
                "total_heal": 0,
                "distance_meters": 0
            }

        # 6. Hitung statistik berdasarkan event
        for event in events:
            actor_id = event.get("actor_player_id")
            target_id = event.get("target_player_id")
            event_type = str(
                event.get("event_type") or ""
            ).lower()

            actor_key = str(actor_id) if actor_id else None
            target_key = str(target_id) if target_id else None

            # Jumlah tembakan
            if event_type == "player_shot" and actor_key in analytics:
                analytics[actor_key]["total_shots"] += 1

            # Jumlah healing
            if event_type == "player_heal" and actor_key in analytics:
                analytics[actor_key]["total_heal"] += 1

            # Event hit / damage
            if event_type in (
                "player_hit",
                "player_damage",
                "player_shot_hit"
            ):
                if actor_key in analytics:
                    analytics[actor_key]["total_hit_given"] += 1

                if target_key in analytics:
                    analytics[target_key]["total_hit_received"] += 1

            # Jarak jika tersedia dalam event_data
            if actor_key in analytics:
                event_data = event.get("event_data") or {}

                distance = event_data.get("distance_meters", 0)

                # distance_meters pada event player_movement bersifat kumulatif,
                # jadi yang dipakai adalah nilai terbesar (bukan hasil penjumlahan).
                try:
                    analytics[actor_key]["distance_meters"] = max(
                        analytics[actor_key]["distance_meters"],
                        float(distance or 0)
                    )
                except (TypeError, ValueError):
                    pass

        # 7. Hitung akurasi
        for player in analytics.values():
            shots = player["total_shots"]
            hits = player["total_hit_given"]

            if shots > 0:
                player["accuracy_percent"] = round(
                    (hits / shots) * 100, 2
                )

        team_analytics = {}
        for player_data in analytics.values():
            code = player_data.get("team_code") or "-"
            aggregate = team_analytics.setdefault(code, {
                "team_code": code, "total_players": 0, "total_shots": 0,
                "total_hit_given": 0, "total_hit_received": 0, "total_heal": 0,
                "distance_meters": 0
            })
            aggregate["total_players"] += 1
            for key in ("total_shots", "total_hit_given", "total_hit_received", "total_heal", "distance_meters"):
                aggregate[key] += player_data.get(key, 0)
        for aggregate in team_analytics.values():
            aggregate["accuracy_percent"] = round(aggregate["total_hit_given"] / aggregate["total_shots"] * 100, 2) if aggregate["total_shots"] else 0

        return {
            "success": True,
            "match_id": match_id,
            "total_events": len(events),
            "players": list(analytics.values()),
            "teams": list(team_analytics.values())
        }

    except Exception as error:
        print("GET MATCH ANALYTICS ERROR:", repr(error))
        raise HTTPException(
            status_code=500,
            detail="Gagal mengambil analytics pertandingan"
        )
def _haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    )
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def record_player_movement(match_id: str, data: PlayerMovementRequest):
    try:
        match_res = (
            supabase.table("matches")
            .select("id, status")
            .eq("id", match_id)
            .limit(1)
            .execute()
        )
        if not match_res.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_res.data[0].get("status") != "active":
            return {"success": False, "message": "Pertandingan belum aktif"}

        prev_res = (
            supabase.table("game_events")
            .select("event_data")
            .eq("match_id", match_id)
            .eq("actor_player_id", data.player_id)
            .eq("event_type", "player_movement")
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )

        prev_distance = 0.0
        added_distance = 0.0

        if prev_res.data and isinstance(prev_res.data[0].get("event_data"), dict):
            prev_data = prev_res.data[0]["event_data"]
            prev_distance = float(prev_data.get("distance_meters", 0) or 0)
            prev_lat = prev_data.get("latitude")
            prev_lng = prev_data.get("longitude")
            if prev_lat is not None and prev_lng is not None:
                step_dist = _haversine_meters(
                    float(prev_lat), float(prev_lng), data.latitude, data.longitude
                )
                added_distance = step_dist

        total_distance = round(prev_distance + added_distance, 2)

        supabase.table("game_events").insert({
            "match_id": match_id,
            "actor_player_id": data.player_id,
            "event_type": "player_movement",
            "description": f"Update posisi GPS ({data.latitude:.5f}, {data.longitude:.5f})",
            "event_data": {
                "latitude": data.latitude,
                "longitude": data.longitude,
                "lat": data.latitude,
                "lng": data.longitude,
                "distance_meters": total_distance,
                "total_steps": 0,
            },
        }).execute()

        return {
            "success": True,
            "latitude": data.latitude,
            "longitude": data.longitude,
            "distance_meters": total_distance,
        }
    except HTTPException:
        raise
    except Exception as error:
        print("MOVEMENT ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal mencatat lokasi pemain")


def set_base_location(match_id: str, data: SetBaseLocationRequest):
    """Pemain nomor 1 tiap tim menandai koordinat base timnya. Hanya bisa SEKALI per tim per match."""
    try:
        match_res = (supabase.table("matches").select("id, status")
            .eq("id", match_id).limit(1).execute())
        if not match_res.data:
            raise HTTPException(status_code=404, detail="Pertandingan tidak ditemukan")
        if match_res.data[0].get("status") != "active":
            raise HTTPException(status_code=400, detail="Pertandingan belum aktif")

        member_rows = (supabase.table("match_players")
            .select("team_id, in_game_number")
            .eq("match_id", match_id).eq("player_id", data.player_id)
            .limit(1).execute().data or [])
        if not member_rows:
            raise HTTPException(status_code=404, detail="Pemain tidak terdaftar di pertandingan ini")
        member = member_rows[0]
        if member.get("in_game_number") != 1:
            raise HTTPException(status_code=403, detail="Hanya pemain nomor 1 yang dapat menentukan lokasi base")

        team_id = member["team_id"]
        now_iso = datetime.now(timezone.utc).isoformat()

        # Update atomik: hanya berhasil bila koordinat base tim ini masih kosong (cegah set ganda / race).
        try:
            updated = (supabase.table("match_teams")
                .update({
                    "base_latitude": data.latitude,
                    "base_longitude": data.longitude,
                    "base_location_set_by": data.player_id,
                    "base_location_set_at": now_iso,
                })
                .eq("match_id", match_id).eq("team_id", team_id)
                .is_("base_latitude", "null")
                .execute().data or [])
        except Exception as error:
            print("SET BASE LOCATION DB ERROR:", repr(error))
            raise HTTPException(status_code=500, detail="Kolom koordinat base belum ada. Jalankan base_location_migration.sql di Supabase SQL Editor.")

        if not updated:
            raise HTTPException(status_code=409, detail="Lokasi base tim ini sudah ditentukan dan tidak dapat diubah")

        try:
            supabase.table("game_events").insert({
                "match_id": match_id,
                "actor_player_id": data.player_id,
                "event_type": "base_location_set",
                "description": f"menentukan lokasi base tim ({data.latitude:.5f}, {data.longitude:.5f})",
                "event_data": {"team_id": team_id, "latitude": data.latitude, "longitude": data.longitude},
            }).execute()
        except Exception as error:
            print("BASE LOCATION EVENT LOG SKIPPED:", repr(error))

        return {"success": True, "latitude": data.latitude, "longitude": data.longitude,
                "message": "Lokasi base tim berhasil disimpan"}
    except HTTPException:
        raise
    except Exception as error:
        print("SET BASE LOCATION ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal menyimpan lokasi base")


def get_match_bases(match_id: str):
    """Ringan: HP + koordinat base tiap tim (untuk sinkron cepat peta admin)."""
    try:
        try:
            rows = (supabase.table("match_teams")
                .select("team_id, base_health, base_latitude, base_longitude, teams(team_code)")
                .eq("match_id", match_id).execute().data or [])
        except Exception:
            rows = (supabase.table("match_teams")
                .select("team_id, base_health, teams(team_code)")
                .eq("match_id", match_id).execute().data or [])
        bases = []
        for row in rows:
            hp = row.get("base_health")
            bases.append({
                "team_code": str((row.get("teams") or {}).get("team_code", "")).upper(),
                "base_health": hp,
                "base_max_health": BASE_MAX_HEALTH,
                "destroyed": hp is not None and hp <= 0,
                "base_latitude": row.get("base_latitude"),
                "base_longitude": row.get("base_longitude"),
            })
        return {"success": True, "match_id": match_id, "bases": bases}
    except Exception as error:
        print("GET MATCH BASES ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal mengambil data base")
