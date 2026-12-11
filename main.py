import asyncio
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import socketio
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from config.config import CORS_ORIGINS
from routes.api import api_router
from routes.comms_routes import sio

BASE_DIR = Path(__file__).resolve().parent
VANGUARD_DIR = BASE_DIR / "vanguard"
if str(VANGUARD_DIR) not in sys.path:
    sys.path.insert(0, str(VANGUARD_DIR))

from server.main import app as vanguard_app
from server.services.stream_worker import stream_worker


@asynccontextmanager
async def lifespan(_app):
    stream_worker.set_event_loop(asyncio.get_running_loop())
    yield
    stream_worker.stop_all()

fastapi_app = FastAPI(
    title="OPERATION: SURABAYA API",
    description="Backend API for AI Tactical Game + Tactical Comms",
    version="1.0.0",
    lifespan=lifespan,
)

fastapi_app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"]
)

fastapi_app.include_router(api_router)

# Halaman, JS, dan CSS frontend: browser wajib mengecek versi terbaru ke server setiap dibuka
# (jawaban 304 bila tidak berubah, jadi tetap hemat). Tanpa header ini Chrome di HP menyimpan
# halaman lama dan revisi baru tidak muncul. Video/model tetap boleh disimpan cache.
_FRONTEND_PREFIXES = ("/player-app", "/admin-dashboard", "/referee-cam")
_NO_CACHE_EXT = (".html", ".js", ".mjs", ".css", ".json")


@fastapi_app.middleware("http")
async def no_cache_frontend(request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path.startswith(_FRONTEND_PREFIXES) and (path.endswith("/") or path.endswith(_NO_CACHE_EXT)
                                                or response.headers.get("content-type", "").startswith("text/html")):
        response.headers["Cache-Control"] = "no-cache"
    return response

fastapi_app.mount("/static/comms", StaticFiles(directory="resources/views/comms"), name="comms_static")
fastapi_app.mount("/player-app", StaticFiles(directory="resources/views/player-app", html=True), name="player_app")
fastapi_app.mount("/admin-dashboard", StaticFiles(directory="resources/views/admin-dashboard", html=True), name="admin_dashboard")
fastapi_app.mount("/referee-cam", StaticFiles(directory="resources/views/referee-cam", html=True), name="referee_cam")
fastapi_app.mount("/vanguard", vanguard_app)

app = socketio.ASGIApp(sio, other_asgi_app=fastapi_app)
