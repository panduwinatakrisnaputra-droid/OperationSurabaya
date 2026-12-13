#!/usr/bin/env python3
"""
Load test harness untuk OPERATION: SURABAYA.

Menjalankan pemain virtual (default 25) yang meniru trafik player-app:
  - login, join room, join match
  - polling health / timer / events / lobby
  - kirim GPS (movement)
  - tembak target musuh (menghormati cooldown server 1 detik)
  - koneksi Socket.IO comms + chat

Mode:
  setup  : daftarkan akun uji (face_descriptor 128D acak) lalu simpan ke file
  run    : login -> buat room -> join -> start -> trafik selama --duration
  socket : hanya uji beban Socket.IO
  all    : setup (bila file belum ada) + run

Contoh:
  python loadtest.py --base-url http://localhost:8000 --players 25 --duration 300
  python loadtest.py --mode setup --players 25
  python loadtest.py --mode run --base-url https://operationsurabaya.pipip.my.id --duration 180
  python loadtest.py --read-only --base-url https://operationsurabaya.pipip.my.id --match-id <id>

PERINGATAN: mode tulis (default) membuat akun, room, match, dan event di database
server tujuan. Gunakan --read-only untuk server produksi bila tidak ingin menulis data.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import random
import sys
import time
import uuid
from collections import Counter, defaultdict
from pathlib import Path

import aiohttp

try:
    import socketio
except ImportError:  # socket test dilewati bila paket tidak terpasang
    socketio = None

DEFAULT_PLAYERS_FILE = Path(__file__).with_name("loadtest_players.json")
SURABAYA_CENTER = (-7.2575, 112.7521)
SHOOT_COOLDOWN = 1.0  # detik, sama dengan SHOOT_COOLDOWN_SECONDS di server


# ==========================================
# Statistik & laporan
# ==========================================
class Stats:
    def __init__(self) -> None:
        self.rows = defaultdict(
            lambda: {
                "count": 0,
                "errors": 0,
                "lat": [],
                "statuses": Counter(),
                "samples": Counter(),
            }
        )
        self.started = time.perf_counter()

    def add(self, name, ok, status, elapsed_ms, sample=None) -> None:
        row = self.rows[name]
        row["count"] += 1
        row["lat"].append(elapsed_ms)
        row["statuses"][status if status is not None else "EXC"] += 1
        if not ok:
            row["errors"] += 1
            if sample:
                row["samples"][str(sample)[:160]] += 1

    def totals(self):
        total = sum(row["count"] for row in self.rows.values())
        errors = sum(row["errors"] for row in self.rows.values())
        return total, errors

    def elapsed(self) -> float:
        return max(1e-6, time.perf_counter() - self.started)


def percentile(values, p) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    pos = (len(ordered) - 1) * p / 100.0
    low = int(pos)
    high = min(low + 1, len(ordered) - 1)
    if low == high:
        return ordered[low]
    return ordered[low] + (ordered[high] - ordered[low]) * (pos - low)


def render_report(stats: Stats, socket_state, args, wall_seconds) -> str:
    total, errors = stats.totals()
    elapsed = stats.elapsed()
    all_lat = [value for row in stats.rows.values() for value in row["lat"]]
    lines = []
    lines.append("")
    lines.append("=" * 82)
    lines.append("HASIL LOAD TEST - OPERATION: SURABAYA")
    lines.append("=" * 82)
    lines.append(f"Target          : {args.base_url}")
    lines.append(f"Pemain virtual  : {args.players}")
    lines.append(f"Durasi          : {wall_seconds:.1f} s")
    lines.append(f"Total request   : {total} ({total / elapsed:.1f} req/s)")
    err_pct = (errors / total * 100.0) if total else 0.0
    lines.append(f"Error           : {errors} ({err_pct:.2f}%)")
    if all_lat:
        lines.append(
            "Latensi overall : p50 {:.0f} ms | p95 {:.0f} ms | p99 {:.0f} ms | max {:.0f} ms".format(
                percentile(all_lat, 50),
                percentile(all_lat, 95),
                percentile(all_lat, 99),
                max(all_lat),
            )
        )
    if socket_state:
        lines.append(
            "Socket.IO       : connected {}/{} | events diterima {} | error {}".format(
                socket_state.get("connected", 0),
                args.players,
                socket_state.get("events", 0),
                socket_state.get("errors", 0),
            )
        )
    lines.append("")
    header = "{:<46}{:>8}{:>7}{:>8}{:>9}{:>9}{:>9}".format(
        "Endpoint", "Req", "Err", "Err%", "p50", "p95", "p99"
    )
    lines.append(header)
    lines.append("-" * len(header))
    for name in sorted(stats.rows, key=lambda key: -stats.rows[key]["count"]):
        row = stats.rows[name]
        row_err_pct = (row["errors"] / row["count"] * 100.0) if row["count"] else 0.0
        lines.append(
            "{:<46}{:>8}{:>7}{:>7.1f}%{:>9.0f}{:>9.0f}{:>9.0f}".format(
                name[:46],
                row["count"],
                row["errors"],
                row_err_pct,
                percentile(row["lat"], 50),
                percentile(row["lat"], 95),
                percentile(row["lat"], 99),
            )
        )

    samples = Counter()
    for name, row in stats.rows.items():
        for message, count in row["samples"].items():
            samples[f"{name} -> {message}"] += count
    if samples:
        lines.append("")
        lines.append("Contoh error terbanyak:")
        for message, count in samples.most_common(10):
            lines.append(f"  x{count:<5} {message}")

    lines.append("")
    lines.append("Catatan: status 4xx dari endpoint gameplay (mis. target sudah tereliminasi)")
    lines.append("dihitung sebagai error karena bukan respons 2xx. Lihat rincian di atas.")
    return "\n".join(lines)


# ==========================================
# HTTP client
# ==========================================
class Api:
    def __init__(self, session, base_url, stats, verbose=False) -> None:
        self.session = session
        self.base_url = base_url.rstrip("/")
        self.stats = stats
        self.verbose = verbose

    async def request(self, name, method, path, payload=None, timeout=30):
        url = self.base_url + path
        started = time.perf_counter()
        try:
            async with self.session.request(
                method, url, json=payload, timeout=aiohttp.ClientTimeout(total=timeout)
            ) as response:
                body = await response.read()
                elapsed = (time.perf_counter() - started) * 1000.0
                ok = 200 <= response.status < 300
                sample = None
                if not ok:
                    sample = "{} {}".format(
                        response.status, body[:150].decode("utf-8", "replace")
                    )
                self.stats.add(name, ok, response.status, elapsed, sample)
                if self.verbose and not ok:
                    print(f"  ! {name} -> {sample}")
                data = None
                if ok:
                    try:
                        data = json.loads(body)
                    except ValueError:
                        data = None
                return response.status, data
        except Exception as exc:  # timeout, koneksi putus, dsb.
            elapsed = (time.perf_counter() - started) * 1000.0
            sample = "{}: {}".format(type(exc).__name__, exc)[:150]
            self.stats.add(name, False, None, elapsed, sample)
            if self.verbose:
                print(f"  ! {name} -> {sample}")
            return None, None

    async def get(self, name, path):
        return await self.request(name, "GET", path)

    async def post(self, name, path, payload=None):
        return await self.request(name, "POST", path, payload)


# ==========================================
# Setup akun uji
# ==========================================
def random_descriptor():
    # Vektor 128D acak; jarak antar vektor ~1.8 sehingga lolos cek duplikasi wajah (0.60).
    return [round(random.uniform(-0.2, 0.2), 4) for _ in range(128)]


def save_players(path, players) -> None:
    Path(path).write_text(json.dumps(players, indent=2), encoding="utf-8")


def load_players(path):
    file = Path(path)
    if not file.exists():
        return []
    try:
        return json.loads(file.read_text(encoding="utf-8"))
    except ValueError:
        return []


async def setup_players(api, args, existing=None):
    players = list(existing or [])
    missing = args.players - len(players)
    if missing <= 0:
        print(f"Akun uji sudah cukup: {len(players)} (diminta {args.players})")
        return players
    tag = time.strftime("%m%d%H%M")
    print(f"Mendaftarkan {missing} akun uji (tag {tag}) ...")
    for index in range(missing):
        username = f"lt_{tag}_{index:02d}"
        email = f"{username}@loadtest.local"
        payload = {
            "username": username,
            "full_name": f"Load Test {index:02d}",
            "email": email,
            "password": "loadtest123",
            "face_descriptor": random_descriptor(),
        }
        status, data = await api.post(
            "POST /api/players/register", "/api/players/register", payload
        )
        player = data.get("player") if isinstance(data, dict) else None
        if status == 200 and player:
            players.append(
                {
                    "username": username,
                    "email": email,
                    "password": payload["password"],
                    "player_id": player.get("id"),
                }
            )
            print(f"  [{index + 1}/{missing}] {username} -> {player.get('id')}")
        else:
            print(f"  [{index + 1}/{missing}] {username} GAGAL (status={status})")
    if players:
        save_players(args.players_file, players)
        print(f"Total akun tersimpan: {len(players)} -> {args.players_file}")
    return players


async def login_players(api, players):
    for index, player in enumerate(players):
        status, data = await api.post(
            "POST /api/players/login",
            "/api/players/login",
            {"email": player["email"], "password": player.get("password", "loadtest123")},
        )
        result = data.get("player") if isinstance(data, dict) else None
        if status == 200 and result:
            player["player_id"] = result.get("id") or player.get("player_id")
            session = data.get("session") or {}
            player["token"] = session.get("access_token") or f"lt_{uuid.uuid4().hex[:12]}"
        else:
            # Login gagal tidak menghentikan test; token acak tetap bisa dipakai untuk comms.
            player["token"] = player.get("token") or f"lt_{uuid.uuid4().hex[:12]}"
        if not player.get("player_id"):
            print(f"  ! pemain #{index} tidak punya player_id; dilewati")
    return [player for player in players if player.get("player_id")]


async def create_room(api, host_id, player_count, args):
    capacity = max(2, math.ceil(player_count / 2) + 2)
    payload = {
        "match_name": f"LOADTEST {time.strftime('%Y-%m-%d %H:%M:%S')}",
        "host_player_id": host_id,
        "team_code": "RED",
        "teams": [
            {"team_code": "RED", "capacity": capacity},
            {"team_code": "BLUE", "capacity": capacity},
        ],
        "arena_name": "Load Test Arena",
    }
    status, data = await api.post("POST /api/rooms/create", "/api/rooms/create", payload)
    room = data.get("room") if isinstance(data, dict) else None
    if status != 200 or not room:
        raise SystemExit(f"Gagal membuat room (status={status}): {data}")
    print(f"Room dibuat: {room['room_code']} (match_id={room['id']})")
    return room


async def join_players(api, players, room_code):
    for index, player in enumerate(players):
        team = "RED" if index % 2 == 0 else "BLUE"
        player["team"] = team
        await api.post(
            "POST /api/rooms/join",
            "/api/rooms/join",
            {
                "room_code": room_code,
                "player_id": player["player_id"],
                "team_code": team,
            },
        )


async def start_match(api, match_id):
    await api.post(
        "POST /api/admin/matches/{id}/start", f"/api/admin/matches/{match_id}/start"
    )
    # Matikan syarat deteksi prop senjata agar tembakan tanpa kamera tetap sah.
    await api.post(
        "POST /api/matches/{id}/require-gun",
        f"/api/matches/{match_id}/require-gun",
        {"require_gun": False},
    )


# ==========================================
# Trafik pemain virtual
# ==========================================
class Ctx:
    def __init__(self, api, args, match_id, room_code, room_name, players) -> None:
        self.api = api
        self.args = args
        self.match_id = match_id
        self.room_code = room_code
        self.room_name = room_name
        self.players = players
        self.stop = asyncio.Event()
        self.alive = {}  # player_id -> bool (dari polling health)
        self.qr_lock = asyncio.Lock()
        self.ghost_left = 6
        self.socket = {"connected": 0, "events": 0, "errors": 0}


async def nap(ctx, seconds) -> None:
    """Tidur yang bisa dibatalkan cepat saat test berhenti."""
    end = time.monotonic() + seconds
    while not ctx.stop.is_set():
        remaining = end - time.monotonic()
        if remaining <= 0:
            return
        await asyncio.sleep(min(remaining, 0.5))


async def health_loop(ctx, me):
    name = "GET /api/matches/{id}/health"
    while not ctx.stop.is_set():
        status, data = await ctx.api.get(name, f"/api/matches/{ctx.match_id}/health")
        if status == 200 and isinstance(data, dict):
            for row in data.get("players") or []:
                ctx.alive[row.get("player_id")] = not bool(row.get("is_eliminated"))
        await nap(ctx, ctx.args.health_interval)


async def timer_loop(ctx, me):
    name = "GET /api/matches/{id}/timer"
    while not ctx.stop.is_set():
        await ctx.api.get(name, f"/api/matches/{ctx.match_id}/timer")
        await nap(ctx, ctx.args.timer_interval)


async def events_loop(ctx, me):
    name = "GET /api/matches/{id}/events"
    while not ctx.stop.is_set():
        await ctx.api.get(name, f"/api/matches/{ctx.match_id}/events?limit=50")
        await nap(ctx, ctx.args.events_interval)


async def lobby_loop(ctx, me):
    name = "GET /api/matches/{id}/lobby"
    while not ctx.stop.is_set():
        await ctx.api.get(name, f"/api/matches/{ctx.match_id}/lobby")
        await nap(ctx, ctx.args.lobby_interval)


async def rooms_loop(ctx, me):
    name = "GET /api/rooms"
    while not ctx.stop.is_set():
        await ctx.api.get(name, "/api/rooms?status=all&page=1&page_size=20")
        await nap(ctx, ctx.args.lobby_interval)


async def weapon_loop(ctx, me):
    name = "GET /api/matches/{id}/weapon/{player_id}"
    while not ctx.stop.is_set():
        await ctx.api.get(
            name, f"/api/matches/{ctx.match_id}/weapon/{me['player_id']}"
        )
        await nap(ctx, ctx.args.weapon_interval)


async def movement_loop(ctx, me):
    name = "POST /api/matches/{id}/movement"
    lat, lon = SURABAYA_CENTER
    while not ctx.stop.is_set():
        await ctx.api.post(
            name,
            f"/api/matches/{ctx.match_id}/movement",
            {
                "player_id": me["player_id"],
                "latitude": lat + random.uniform(-0.002, 0.002),
                "longitude": lon + random.uniform(-0.002, 0.002),
            },
        )
        await nap(ctx, ctx.args.move_interval)


async def shoot_loop(ctx, me):
    name = "POST /api/matches/{id}/shoot"
    while not ctx.stop.is_set():
        enemies = [
            player
            for player in ctx.players
            if player.get("team") != me.get("team")
            and ctx.alive.get(player["player_id"], True)
        ]
        if enemies:
            target = random.choice(enemies)
            await ctx.api.post(
                name,
                f"/api/matches/{ctx.match_id}/shoot",
                {
                    "player_id": me["player_id"],
                    "target_player_id": target["player_id"],
                },
            )
        # Jitter agar tembakan tidak menumpuk tepat di batas cooldown.
        await nap(ctx, ctx.args.shoot_interval * random.uniform(0.85, 1.15))


async def qr_actions(ctx, me):
    """Aksi QR sekali pakai: weapon station (1x per pemain) dan ghost mode (6 QR per match)."""
    await nap(ctx, random.uniform(3, 20))
    if ctx.stop.is_set():
        return
    for station in (1, 2, 3):
        if ctx.stop.is_set():
            return
        await ctx.api.post(
            "POST /api/matches/{id}/weapon/upgrade/scan",
            f"/api/matches/{ctx.match_id}/weapon/upgrade/scan",
            {
                "player_id": me["player_id"],
                "qr_payload": f"OPS-WEAPON-UPGRADE:WS-{station:03d}",
            },
        )
        await nap(ctx, random.uniform(1, 4))

    ghost_index = None
    async with ctx.qr_lock:
        if ctx.ghost_left > 0:
            ctx.ghost_left -= 1
            ghost_index = 6 - ctx.ghost_left
    if ghost_index and not ctx.stop.is_set():
        await ctx.api.post(
            "POST /api/matches/{id}/ghost-mode/scan",
            f"/api/matches/{ctx.match_id}/ghost-mode/scan",
            {
                "player_id": me["player_id"],
                "qr_payload": f"OPS-GHOST-MODE:GM-{ghost_index:03d}",
            },
        )


async def socket_loop(ctx, me):
    if socketio is None:
        return
    client = socketio.AsyncClient(reconnection=False, request_timeout=15)

    @client.on("*")
    async def _any(event, data=None):
        ctx.socket["events"] += 1

    @client.on("player_error")
    async def _player_error(data=None):
        ctx.socket["errors"] += 1

    started = time.perf_counter()
    try:
        await client.connect(
            ctx.api.base_url, transports=["websocket"], wait_timeout=15
        )
        ctx.socket["connected"] += 1
        ctx.api.stats.add(
            "socket connect", True, 101, (time.perf_counter() - started) * 1000.0
        )
    except Exception as exc:
        ctx.api.stats.add(
            "socket connect",
            False,
            None,
            (time.perf_counter() - started) * 1000.0,
            "{}: {}".format(type(exc).__name__, exc),
        )
        return

    await client.emit(
        "player_join_room",
        {
            "room_id": ctx.room_code,
            "room_name": ctx.room_name,
            "name": me.get("username") or "Load Test",
            "team": me.get("team") or "RED",
            "player_token": me.get("token") or uuid.uuid4().hex,
            "auto_create": True,
        },
    )
    try:
        while not ctx.stop.is_set():
            await nap(ctx, ctx.args.chat_interval)
            if ctx.stop.is_set():
                break
            await client.emit("send_text", {"text": "loadtest ping"})
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


async def player_worker(ctx, me, delay):
    await nap(ctx, delay)
    if ctx.stop.is_set():
        return
    loops = []
    args = ctx.args
    # Tanpa match_id (mis. mode socket murni) hanya comms + room browser yang diuji.
    gameplay = bool(ctx.match_id) and args.mode != "socket"
    if gameplay:
        if args.health_interval > 0:
            loops.append(health_loop)
        if args.timer_interval > 0:
            loops.append(timer_loop)
        if args.events_interval > 0:
            loops.append(events_loop)
        if args.lobby_interval > 0:
            loops.append(lobby_loop)
        if args.weapon_interval > 0:
            loops.append(weapon_loop)
        if args.move_interval > 0 and not args.read_only:
            loops.append(movement_loop)
        if args.shoot_interval > 0 and not args.read_only:
            loops.append(shoot_loop)
        if args.qr_actions and not args.read_only:
            loops.append(qr_actions)
    if args.lobby_interval > 0:
        loops.append(rooms_loop)
    if not args.no_socket:
        loops.append(socket_loop)

    await asyncio.gather(*(loop(ctx, me) for loop in loops), return_exceptions=True)


async def progress_monitor(ctx, interval=10.0):
    stats = ctx.api.stats
    last_total = 0
    last_time = time.perf_counter()
    while not ctx.stop.is_set():
        await asyncio.sleep(interval)
        total, errors = stats.totals()
        now = time.perf_counter()
        rps = (total - last_total) / max(1e-6, now - last_time)
        last_total, last_time = total, now
        print(
            f"[{time.strftime('%H:%M:%S')}] req={total} err={errors} rps={rps:.1f} "
            f"socket={ctx.socket['connected']}"
        )


async def run_traffic(ctx, duration):
    total_players = len(ctx.players)
    tasks = []
    for index, player in enumerate(ctx.players):
        delay = ctx.args.ramp_up * (index / total_players) if total_players else 0.0
        tasks.append(asyncio.create_task(player_worker(ctx, player, delay)))
    monitor = asyncio.create_task(progress_monitor(ctx))
    print(f"Menjalankan trafik {total_players} pemain selama {duration:.0f} detik ...")
    try:
        await asyncio.sleep(duration)
    except asyncio.CancelledError:
        pass
    finally:
        ctx.stop.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)


# ==========================================
# Entry point
# ==========================================
def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Load test harness OPERATION: SURABAYA",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--mode", choices=["all", "setup", "run", "socket"], default="all")
    parser.add_argument("--base-url", default="http://localhost:8000")
    parser.add_argument("--players", type=int, default=25)
    parser.add_argument("--duration", type=float, default=300.0)
    parser.add_argument("--ramp-up", type=float, default=20.0)
    parser.add_argument("--players-file", default=str(DEFAULT_PLAYERS_FILE))
    parser.add_argument("--match-id", default=None)
    parser.add_argument("--room-code", default=None)
    parser.add_argument(
        "--read-only",
        action="store_true",
        help="Jangan tulis apa pun: hanya polling GET + koneksi Socket.IO.",
    )
    parser.add_argument("--no-socket", action="store_true")
    parser.add_argument("--qr-actions", action="store_true", help="Ikut uji scan QR.")
    parser.add_argument("--health-interval", type=float, default=4.0)
    parser.add_argument("--events-interval", type=float, default=3.0)
    parser.add_argument("--move-interval", type=float, default=3.0)
    parser.add_argument("--lobby-interval", type=float, default=6.0)
    parser.add_argument("--timer-interval", type=float, default=10.0)
    parser.add_argument("--weapon-interval", type=float, default=15.0)
    parser.add_argument("--shoot-interval", type=float, default=15.0)
    parser.add_argument("--chat-interval", type=float, default=15.0)
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--json-out", default=None)
    return parser.parse_args(argv)


def synthetic_players(count):
    players = []
    for index in range(count):
        players.append(
            {
                "username": f"lt_readonly_{index:02d}",
                "player_id": f"readonly-{index:02d}",
                "team": "RED" if index % 2 == 0 else "BLUE",
                "token": uuid.uuid4().hex,
            }
        )
    return players


async def main_async(args):
    stats = Stats()
    connector = aiohttp.TCPConnector(limit=0, ttl_dns_cache=60)
    async with aiohttp.ClientSession(connector=connector) as session:
        api = Api(session, args.base_url, stats, args.verbose)

        status, data = await api.get("GET /health", "/health")
        if status != 200:
            raise SystemExit(
                f"Server tidak merespons /health (status={status}). Periksa --base-url."
            )
        print(f"Server OK: {data}")

        players = load_players(args.players_file)

        if args.mode in ("setup", "all") and not args.read_only:
            if args.mode == "setup" or len(players) < args.players:
                players = await setup_players(api, args, players)
            else:
                print(f"Memakai akun uji yang sudah ada: {args.players_file}")

        if args.mode == "setup":
            print(render_report(stats, None, args, stats.elapsed()))
            return

        if args.read_only:
            if not players:
                players = synthetic_players(args.players)
            players = players[: args.players]
            match_id = args.match_id
            room_code = args.room_code or "LOADTEST-READONLY"
            room_name = "Load Test (read-only)"
        elif args.mode == "socket":
            if not players:
                players = synthetic_players(args.players)
            players = players[: args.players]
            match_id = args.match_id
            room_code = args.room_code or "LOADTEST-SOCKET"
            room_name = "Load Test Socket"
        else:
            if not players:
                raise SystemExit(
                    "Belum ada akun uji. Jalankan --mode setup lebih dulu."
                )
            players = players[: args.players]
            players = await login_players(api, players)
            if not players:
                raise SystemExit("Tidak ada pemain yang berhasil login.")

            if args.room_code:
                room_code = args.room_code
                match_id = args.match_id
                room_name = f"LOADTEST {room_code}"
                print(f"Memakai room yang sudah ada: {room_code}")
            else:
                room = await create_room(api, players[0]["player_id"], len(players), args)
                room_code = room["room_code"]
                match_id = room["id"]
                room_name = room["match_name"]

            await join_players(api, players, room_code)
            await start_match(api, match_id)
            print(f"Match aktif: {match_id}")

        ctx = Ctx(api, args, match_id, room_code, room_name, players)
        wall_started = time.perf_counter()
        try:
            await run_traffic(ctx, args.duration)
        except KeyboardInterrupt:
            ctx.stop.set()
        wall_seconds = time.perf_counter() - wall_started

        print(render_report(stats, ctx.socket, args, wall_seconds))
        if args.json_out:
            payload = {
                "target": args.base_url,
                "players": len(players),
                "duration_seconds": wall_seconds,
                "socket": ctx.socket,
                "endpoints": {
                    name: {
                        "count": row["count"],
                        "errors": row["errors"],
                        "statuses": dict(row["statuses"]),
                        "p50_ms": percentile(row["lat"], 50),
                        "p95_ms": percentile(row["lat"], 95),
                        "p99_ms": percentile(row["lat"], 99),
                    }
                    for name, row in stats.rows.items()
                },
            }
            Path(args.json_out).write_text(
                json.dumps(payload, indent=2), encoding="utf-8"
            )
            print(f"Ringkasan JSON ditulis ke {args.json_out}")


def main(argv=None):
    args = parse_args(argv)
    try:
        asyncio.run(main_async(args))
    except KeyboardInterrupt:
        print("\nDihentikan oleh pengguna.")
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
