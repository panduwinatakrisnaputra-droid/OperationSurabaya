# GPS QR CODE — stasiun QR upgrade senjata

Penjaga QR (printout) membuka `https://<domain-app>/gps-qrcode/` di HP-nya, mengisi
**kode room** + **nama stasiun**, lalu menekan **NYALAKAN GPS**. Posisinya dikirim
tiap ±4 dtk (heartbeat 10 dtk) dan tampil sebagai marker **⬆ QR UPGRADE** di:

- **Map player** — sudah jadi (`player-map.js`, minimap + peta penuh). Terlihat oleh semua tim.
- **Dashboard admin** — perlu ditambahkan (contoh di bawah; dashboard tidak ada di zip).

Link siap pakai (bisa dijadikan QR agar penjaga tinggal scan):
`/gps-qrcode/?room=1F6B49C2&name=QR%20UPGRADE%201`

## Kontrak API (yang harus ada di server)

| Method | Path | Auth | Body / Respons |
|---|---|---|---|
| POST | `/api/gps-qrcode/location` | tanpa login (pakai `room_code`) | `{room_code, station_id, station_name, latitude, longitude, accuracy, timestamp}` |
| POST | `/api/gps-qrcode/stop` | tanpa login | `{room_code, station_id}` |
| GET | `/api/matches/{match_id}/gps-qrcode` | token pemain / admin | `{ "stations": [{station_id, station_name, latitude, longitude, accuracy, updated_at, active}] }` |

Aturan server yang disarankan:
- `room_code` → cari match; 404 bila room tidak ada / match sudah selesai.
- Validasi `latitude` ∈ [-90, 90], `longitude` ∈ [-180, 180]; `station_id`/`station_name` dibatasi panjangnya.
- Simpan `updated_at` = waktu **server**. Stasiun dianggap offline bila > 2 menit tanpa update
  (peta player sudah menyembunyikannya sendiri setelah 2 menit, dan memudar setelah 30 dtk).
- `stop` → set `active=false`.
- Opsional: PIN penjaga per room agar orang lain yang tahu kode room tidak bisa memalsukan stasiun.

### Contoh (FastAPI, penyimpanan memori — sesuaikan dengan stack kamu)

```python
from datetime import datetime, timezone
from fastapi import HTTPException
from pydantic import BaseModel, Field

class QrLoc(BaseModel):
    room_code: str
    station_id: str = Field(max_length=32)
    station_name: str = Field(max_length=40)
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    accuracy: float | None = None

class QrStop(BaseModel):
    room_code: str
    station_id: str

STATIONS: dict[int, dict[str, dict]] = {}   # match_id -> station_id -> data

@app.post("/api/gps-qrcode/location")
def qr_location(b: QrLoc):
    match = find_match_by_room_code(b.room_code.upper())      # <- fungsi milikmu
    if not match or match.status == "completed":
        raise HTTPException(404, "Room tidak ditemukan atau sudah selesai")
    STATIONS.setdefault(match.id, {})[b.station_id] = {
        "station_id": b.station_id, "station_name": b.station_name,
        "latitude": b.latitude, "longitude": b.longitude, "accuracy": b.accuracy,
        "updated_at": datetime.now(timezone.utc).isoformat(), "active": True,
    }
    return {"ok": True}

@app.post("/api/gps-qrcode/stop")
def qr_stop(b: QrStop):
    match = find_match_by_room_code(b.room_code.upper())
    if match and b.station_id in STATIONS.get(match.id, {}):
        STATIONS[match.id][b.station_id]["active"] = False
    return {"ok": True}

@app.get("/api/matches/{match_id}/gps-qrcode")
def qr_list(match_id: int):                                   # + dependency auth pemain/admin
    return {"stations": list(STATIONS.get(match_id, {}).values())}
```

## Dashboard admin (Leaflet)

Tambahkan di peta dashboard yang sudah ada (`map` = instance Leaflet milikmu, `matchId` = match aktif):

```js
const qrMarkers = new Map();
const qrIcon = (stale) => L.divIcon({
  className: '',
  html: `<div style="width:26px;height:26px;display:grid;place-items:center;background:#0a1017;
    border:2px solid #ffb020;border-radius:4px;color:#ffb020;font:800 13px monospace;
    box-shadow:0 0 10px #ffb020;opacity:${stale ? .45 : 1}">⬆</div>`,
  iconSize: [26, 26], iconAnchor: [13, 13]
});

async function refreshQrStations() {
  const res = await fetch(`${API_BASE}/api/matches/${matchId}/gps-qrcode`, { headers: authHeaders })
    .then(r => r.json()).catch(() => ({ stations: [] }));
  const seen = new Set();
  for (const s of res.stations || []) {
    const age = Date.now() - new Date(s.updated_at).getTime();
    if (s.active === false || age > 120000) continue;
    seen.add(s.station_id);
    const pos = [s.latitude, s.longitude];
    const html = `<b>${s.station_name}</b><br>QR UPGRADE SENJATA<br>±${Math.round(s.accuracy || 0)} m · ${Math.round(age / 1000)} dtk lalu`;
    let m = qrMarkers.get(s.station_id);
    if (!m) { m = L.marker(pos, { icon: qrIcon(age > 30000) }).addTo(map).bindPopup(html); qrMarkers.set(s.station_id, m); }
    else { m.setLatLng(pos).setIcon(qrIcon(age > 30000)).setPopupContent(html); }
  }
  for (const [id, m] of qrMarkers) if (!seen.has(id)) { map.removeLayer(m); qrMarkers.delete(id); }
}
setInterval(refreshQrStations, 3000);
refreshQrStations();
```

## Catatan
- Browser hanya memberi GPS lewat **HTTPS** (atau `localhost`).
- GPS browser berhenti bila layar terkunci / tab di latar belakang; halaman menahan layar tetap
  menyala (Wake Lock) bila browser mendukung.
- Satu HP = satu stasiun (ID tersimpan di browser). Beberapa stasiun = beberapa HP.
