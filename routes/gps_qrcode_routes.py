"""GPS QR CODE — posisi HP penjaga QR upgrade senjata.

Mandiri: membuat client Supabase sendiri dari .env, jadi tidak bergantung pada
modul config lain. Didaftarkan di main.py lewat fastapi_app.include_router(...).
"""
import os
import threading
from datetime import datetime, timezone

from dotenv import load_dotenv
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from supabase import create_client

load_dotenv()

supabase = create_client(
    os.getenv("SUPABASE_URL"),
    os.getenv("SUPABASE_SERVICE_ROLE_KEY"),
)

gps_qrcode_router = APIRouter()

# Catatan: data hilang saat server restart dan tidak dibagi antar worker.
# Jalankan uvicorn dengan 1 worker, atau pindahkan ke tabel Supabase bila perlu.

GPS_QR_STALE_SECONDS = 120
GPS_QR_STATIONS: dict = {}          # match_id -> {station_id: data}
GPS_QR_LOCK = threading.Lock()


class GpsQrLocation(BaseModel):
    room_code: str = Field(min_length=4, max_length=12)
    station_id: str = Field(min_length=1, max_length=32)
    station_name: str = Field(default="QR UPGRADE", max_length=40)
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    accuracy: float | None = None
    timestamp: str | None = None


class GpsQrStop(BaseModel):
    room_code: str = Field(min_length=4, max_length=12)
    station_id: str = Field(min_length=1, max_length=32)


def _find_match_by_room_code(room_code: str):
    response = (
        supabase.table("matches")
        .select("id, status")
        .eq("room_code", room_code.strip().upper())
        .limit(1)
        .execute()
    )
    return response.data[0] if response.data else None


@gps_qrcode_router.post("/api/gps-qrcode/location")
def gps_qrcode_location(data: GpsQrLocation):
    try:
        match = _find_match_by_room_code(data.room_code)
        if not match or match["status"] in ("completed", "cancelled"):
            raise HTTPException(
                status_code=404,
                detail="Room tidak ditemukan atau sudah selesai"
            )

        station_id = data.station_id.strip()
        with GPS_QR_LOCK:
            GPS_QR_STATIONS.setdefault(match["id"], {})[station_id] = {
                "station_id": station_id,
                "station_name": data.station_name.strip() or "QR UPGRADE",
                "latitude": data.latitude,
                "longitude": data.longitude,
                "accuracy": data.accuracy,
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "active": True
            }

        return {"success": True, "ok": True}

    except HTTPException:
        raise
    except Exception as error:
        print("GPS QR LOCATION ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal menyimpan lokasi stasiun QR")


@gps_qrcode_router.post("/api/gps-qrcode/stop")
def gps_qrcode_stop(data: GpsQrStop):
    try:
        match = _find_match_by_room_code(data.room_code)
        if match:
            with GPS_QR_LOCK:
                station = GPS_QR_STATIONS.get(match["id"], {}).get(data.station_id.strip())
                if station:
                    station["active"] = False
        return {"success": True, "ok": True}

    except Exception as error:
        print("GPS QR STOP ERROR:", repr(error))
        raise HTTPException(status_code=500, detail="Gagal menghentikan stasiun QR")


@gps_qrcode_router.get("/api/matches/{match_id}/gps-qrcode")
def gps_qrcode_list(match_id: str):
    now = datetime.now(timezone.utc)
    stations = []

    with GPS_QR_LOCK:
        bucket = GPS_QR_STATIONS.get(match_id, {})
        for station_id in list(bucket.keys()):
            station = bucket[station_id]
            try:
                updated = datetime.fromisoformat(station["updated_at"])
                age = (now - updated).total_seconds()
            except (KeyError, ValueError):
                age = GPS_QR_STALE_SECONDS + 1

            # Buang stasiun yang sudah lama tidak mengirim posisi
            if age > GPS_QR_STALE_SECONDS * 5:
                del bucket[station_id]
                continue

            if station.get("active") and age <= GPS_QR_STALE_SECONDS:
                stations.append(dict(station))

    return {"success": True, "stations": stations}
