import uuid
from collections import defaultdict
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel
from config.config import LIVEKIT_URL
from app.Http.Controllers import comms_controller as ctrl

router = APIRouter(tags=["Referee Camera"])

VALID_SLOTS = {
    "red-1": "CAMERA 1 · RED TEAM",
    "red-2": "CAMERA 2 · RED TEAM",
    "blue-1": "CAMERA 1 · BLUE TEAM",
    "blue-2": "CAMERA 2 · BLUE TEAM",
    "green-1": "CAMERA 1 · GREEN TEAM",
    "green-2": "CAMERA 2 · GREEN TEAM",
    "black-1": "CAMERA 1 · BLACK TEAM",
    "black-2": "CAMERA 2 · BLACK TEAM",
}

# Struktur: rooms[match_id][slot_id] = {"referee": WebSocket | None, "admins": set[WebSocket]}
rooms: dict[str, dict[str, dict[str, object]]] = defaultdict(
    lambda: defaultdict(lambda: {"referee": None, "admins": set()})
)


class RefereeCamTokenRequest(BaseModel):
    match_id: str = "default"
    slot_id: str
    role: str = "admin"  # "referee" | "admin"


@router.post("/api/referee-cam/token")
async def create_referee_cam_token(payload: RefereeCamTokenRequest):
    slot_id = str(payload.slot_id or "").strip().lower()
    if slot_id not in VALID_SLOTS:
        raise HTTPException(status_code=400, detail="Slot kamera tidak valid.")

    match_id = str(payload.match_id or "default").strip() or "default"
    role = "referee" if payload.role == "referee" else "admin"
    room_name = f"ops-refcam-{match_id}-{slot_id}"
    identity = f"{role}-{slot_id}-{uuid.uuid4().hex[:6]}"
    display_name = (
        f"Referee ({VALID_SLOTS[slot_id]})"
        if role == "referee"
        else f"Command Center ({VALID_SLOTS[slot_id]})"
    )

    try:
        token = ctrl.create_livekit_token(
            identity=identity,
            name=display_name,
            room_name=room_name,
            can_publish=(role == "referee"),
        )
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Gagal membuat token LiveKit kamera: {exc}",
        )

    return {
        "success": True,
        "url": LIVEKIT_URL,
        "token": token,
        "room_name": room_name,
        "slot_id": slot_id,
        "label": VALID_SLOTS[slot_id],
    }


@router.get("/api/referee-cam/status/{match_id}")
async def get_referee_cam_status(match_id: str):
    match_rooms = rooms.get(match_id, {})
    status = {}
    for slot_id, label in VALID_SLOTS.items():
        slot_data = match_rooms.get(slot_id)
        is_online = bool(slot_data and slot_data.get("referee") is not None)
        status[slot_id] = {
            "slot_id": slot_id,
            "label": label,
            "online": is_online,
        }
    return {"match_id": match_id, "slots": status}


@router.websocket("/ws/referee-cam/{match_id}/{slot_id}")
async def referee_cam_slot_ws(
    websocket: WebSocket,
    match_id: str,
    slot_id: str,
    role: str = "referee",
):
    await websocket.accept()
    slot_room = rooms[match_id][slot_id]
    admins: set[WebSocket] = slot_room["admins"]  # type: ignore

    if role == "referee":
        slot_room["referee"] = websocket
        for admin_ws in list(admins):
            try:
                await admin_ws.send_json(
                    {
                        "type": "referee-status",
                        "slot_id": slot_id,
                        "label": VALID_SLOTS.get(slot_id, slot_id.upper()),
                        "online": True,
                    }
                )
            except Exception:
                admins.discard(admin_ws)
    else:
        admins.add(websocket)
        referee_ws: WebSocket | None = slot_room["referee"]  # type: ignore
        await websocket.send_json(
            {
                "type": "referee-status",
                "slot_id": slot_id,
                "label": VALID_SLOTS.get(slot_id, slot_id.upper()),
                "online": referee_ws is not None,
            }
        )

    try:
        while True:
            data = await websocket.receive_json()
            data["slot_id"] = slot_id
            data["label"] = VALID_SLOTS.get(slot_id, slot_id.upper())

            if role == "referee":
                for admin_ws in list(admins):
                    try:
                        await admin_ws.send_json(data)
                    except Exception:
                        admins.discard(admin_ws)
            else:
                referee_ws: WebSocket | None = slot_room["referee"]  # type: ignore
                if referee_ws is not None:
                    await referee_ws.send_json(data)
    except WebSocketDisconnect:
        if role == "referee":
            if slot_room["referee"] is websocket:
                slot_room["referee"] = None
            for admin_ws in list(admins):
                try:
                    await admin_ws.send_json(
                        {
                            "type": "referee-status",
                            "slot_id": slot_id,
                            "label": VALID_SLOTS.get(slot_id, slot_id.upper()),
                            "online": False,
                        }
                    )
                except Exception:
                    admins.discard(admin_ws)
        else:
            admins.discard(websocket)