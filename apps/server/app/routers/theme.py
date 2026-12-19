import json
from pathlib import Path

from fastapi import APIRouter, HTTPException

router = APIRouter(prefix="/api/public", tags=["theme"])

THEME_PATH = Path(__file__).resolve().parents[2] / "theme" / "default.json"


@router.get("/theme")
def get_theme() -> dict:
    try:
        return json.loads(THEME_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HTTPException(
            status_code=500, detail={"code": "theme_missing", "message": "主题配置缺失"}
        )
