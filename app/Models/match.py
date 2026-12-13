from typing import Optional, List
from pydantic import BaseModel, Field

TEAM_CODES = ("RED", "BLUE", "GREEN", "BLACK")

class TeamCapacityInput(BaseModel):
    team_code: str = Field(pattern="^(RED|BLUE|GREEN|BLACK)$")
    capacity: int = Field(ge=1, le=50)

class TeamSelection(BaseModel):
    player_id: str
    team_code: str = Field(pattern="^(RED|BLUE|GREEN|BLACK)$")

class LeaveTeamRequest(BaseModel):
    player_id: str

class HealthUpdate(BaseModel):
    player_id: str
    action: str = Field(pattern="^damage$")
    amount: int = Field(gt=0, le=100)

class PlayerHealRequest(BaseModel):
    player_id: str = Field(min_length=1)
    qr_payload: Optional[str] = Field(default=None, max_length=300)
    pose_verified: bool = False
    # Gerakan Pose Heal yang berhasil (wajib bila memakai QR base). Lihat POSE_HEAL_MOVES.
    pose_move: Optional[str] = Field(default=None, max_length=40)
    # Sesi acak dari POST /pose-heal/session (wajib bila memakai QR base).
    pose_session_id: Optional[str] = Field(default=None, max_length=64)

class PoseHealSessionRequest(BaseModel):
    """Mulai sesi Pose Heal: server mengacak gerakan yang harus dilakukan."""
    player_id: str = Field(min_length=1)
    qr_payload: str = Field(min_length=1, max_length=300)

class BaseAttackRequest(BaseModel):
    """Tembak base lawan: QR base (OPS-HEALING:BASE-XXX / OPS-BASE-ATTACK:BASE-XXX)."""
    player_id: str = Field(min_length=1)
    qr_payload: str = Field(min_length=1, max_length=300)

class PlayerShootRequest(BaseModel):
    player_id: str = Field(min_length=1)
    target_player_id: Optional[str] = None
    image: Optional[str] = Field(default=None, max_length=3_000_000)

class GunDetectRequest(BaseModel):
  image: str = Field(min_length=1, max_length=3_000_000)
  player_id: Optional[str] = None

class BaseShutdownRequest(BaseModel):
    player_id: str = Field(min_length=1)
    qr_payload: str = Field(min_length=1, max_length=300)

class GhostModeScanRequest(BaseModel):
    player_id: str = Field(min_length=1)
    qr_payload: str = Field(min_length=1, max_length=300)

class WeaponLevelUpdate(BaseModel):
    player_id: str = Field(min_length=1)
    weapon_level: int = Field(ge=1, le=4)

class WeaponUpgradeScanRequest(BaseModel):
    player_id: str = Field(min_length=1)
    qr_payload: str = Field(min_length=1, max_length=300)

class CreateRoomRequest(BaseModel):
    match_name: str = Field(min_length=3, max_length=100)
    host_player_id: str
    team_code: str = Field(default="RED", pattern="^(RED|BLUE|GREEN|BLACK)$")
    teams: List[TeamCapacityInput] = Field(min_length=2, max_length=4)
    arena_name: str = Field(min_length=2, max_length=100)

class JoinRoomByCodeRequest(BaseModel):
    room_code: str = Field(min_length=8, max_length=8)
    player_id: str
    team_code: str = Field(pattern="^(RED|BLUE|GREEN|BLACK)$")

class PlayerMovementRequest(BaseModel):
    player_id: str
    latitude: float
    longitude: float

class SetBaseLocationRequest(BaseModel):
    player_id: str
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)

class ToggleRequireGunRequest(BaseModel):
    require_gun: bool