"""媒体编辑能力（R82/R86）：图片编辑 / 视频编辑 / 人声分离。

同步能力调用（对齐 ``routers/prompt.py`` 的 R69–R72 模式）：不扣积分、不入队。
R86 起**数据驱动**：每个操作 = 后台一条 ``Model`` 行（``media_operation`` 非空），
按操作从库解析供应商/上游模型名（``prompt._provider_for`` 样板），不再硬编码
``adapter=="liblibai"``。上游失败只透传稳定错误码，不把上游原文带给前端。
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..keypool import mark_failure, mark_success
from ..models import Asset, Model, User
from ..schemas import MEDIA_OPERATIONS, MediaEditIn, MediaEditOut, MediaSeparateOut, MediaStemOut
from ..storage import asset_path, save_asset
from .prompt import _provider_for

router = APIRouter(prefix="/api", tags=["media"])

_SAFE_UPSTREAM_CODES = {
    "provider_not_configured",
    "provider_bad_response",
    "provider_empty",
    "provider_timeout",
    "provider_unreachable",
    "provider_busy",
    "provider_error",
    "provider_task_failed",
    "unsupported_operation",
}


def _require_operation(operation: str, expected_kind: str) -> None:
    """校验操作合法且属于期望的媒体类型（image/video/audio）。"""
    if MEDIA_OPERATIONS.get(operation) != expected_kind:
        raise HTTPException(
            status_code=422, detail={"code": "invalid_operation", "message": "不支持的编辑操作"}
        )


def _resolve_media_provider(session: Session, operation: str):
    """按操作从库解析「媒体编辑能力」模型行 → 供应商 → 适配器 + Key。

    每个操作 = 后台一条 Model 行（``media_operation`` 非空），``id`` 是上游模型名，
    ``provider_id`` 指向能出该能力的供应商。解析供应商这段完全复用 ``prompt._provider_for``。
    """
    model = session.scalar(
        select(Model)
        .where(Model.media_operation == operation, Model.enabled.is_(True))
        .order_by(Model.sort, Model.uid)
    )
    if model is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "media_not_configured",
                "message": (
                    f"「{operation}」能力尚未配置供应商/模型，请在后台「模型与定价」里"
                    f"上架一条 media_operation={operation} 的模型"
                ),
            },
        )
    provider, provider_row, key = _provider_for(session, model)
    if not getattr(provider, "media_capable", False):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "media_adapter_unsupported",
                "message": "该能力配置的供应商适配器不支持媒体编辑，请换用具备媒体编辑能力的适配器（如 liblibai）",
            },
        )
    # 网关推理域名按供应商覆盖（空则回退 settings.liblibai_bridge_url）
    if hasattr(provider, "bridge_url") and provider_row.bridge_url:
        provider.bridge_url = provider_row.bridge_url.rstrip("/")
    return provider, provider_row, key, model


@router.post("/media/image/{asset_id}/edit", response_model=MediaEditOut)
def edit_image(
    asset_id: uuid.UUID,
    body: MediaEditIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> MediaEditOut:
    """对素材图片执行一次编辑，返回新素材（不覆盖原图）。"""
    _require_operation(body.operation, "image")

    asset = session.get(Asset, asset_id)
    if asset is None or (asset.owner_id != user.id and user.role != "admin"):
        raise HTTPException(
            status_code=404, detail={"code": "asset_not_found", "message": "素材不存在或无权访问"}
        )
    if asset.kind != "image":
        raise HTTPException(
            status_code=400, detail={"code": "not_image", "message": "这个素材不是图片"}
        )

    path = asset_path(asset.storage_key)
    if not path.is_file():
        raise HTTPException(
            status_code=400, detail={"code": "missing_asset", "message": "图片文件已丢失"}
        )
    raw = path.read_bytes()

    provider, provider_row, key, model = _resolve_media_provider(session, body.operation)
    # 网络调用前结束读事务（与 worker/admin_agent/prompt 一致，不持锁打网络）
    session.commit()

    params: dict = {}
    if body.scale is not None:
        params["scale"] = body.scale
    if body.width is not None:
        params["width"] = body.width
    if body.height is not None:
        params["height"] = body.height
    if body.prompt:
        params["prompt"] = body.prompt

    result = provider.edit_image(body.operation, raw, model=model.id, **params)
    if result.status != "succeeded" or not result.image_bytes:
        code = getattr(result, "error_code", None)
        if not isinstance(code, str) or code not in _SAFE_UPSTREAM_CODES:
            code = "media_upstream_error"
        mark_failure(session, provider_row, key)
        raise HTTPException(
            status_code=502, detail={"code": code, "message": "图片编辑失败，请稍后重试"}
        )

    mark_success(session, provider_row, key)

    # 结果统一按 PNG 落盘（适配器 GenResult 默认 mime 即 image/png；真 Key 联调
    # 若上游返回 JPEG/WebP 可在此嗅探魔数后调整扩展名）。
    mime = result.mime or "image/png"
    ext = "jpg" if mime == "image/jpeg" else ("webp" if mime == "image/webp" else "png")
    storage_key, size = save_asset(result.image_bytes, ext)

    new_asset = Asset(
        owner_id=user.id,
        kind="image",
        storage_key=storage_key,
        mime=mime,
        bytes=size,
        filename=f"{asset.filename or 'image'} · 编辑",
    )
    session.add(new_asset)
    session.commit()
    session.refresh(new_asset)
    return MediaEditOut(
        asset_id=str(new_asset.id),
        mime=new_asset.mime,
        bytes=new_asset.bytes,
        filename=new_asset.filename or "image.png",
    )


@router.post("/media/video/{asset_id}/edit", response_model=MediaEditOut)
def edit_video(
    asset_id: uuid.UUID,
    body: MediaEditIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> MediaEditOut:
    """对素材视频执行一次编辑（增强/去字幕/抠图），返回新视频素材。"""
    _require_operation(body.operation, "video")

    asset = session.get(Asset, asset_id)
    if asset is None or (asset.owner_id != user.id and user.role != "admin"):
        raise HTTPException(
            status_code=404, detail={"code": "asset_not_found", "message": "素材不存在或无权访问"}
        )
    if asset.kind != "video":
        raise HTTPException(
            status_code=400, detail={"code": "not_video", "message": "这个素材不是视频"}
        )

    path = asset_path(asset.storage_key)
    if not path.is_file():
        raise HTTPException(
            status_code=400, detail={"code": "missing_asset", "message": "视频文件已丢失"}
        )
    raw = path.read_bytes()

    provider, provider_row, key, model = _resolve_media_provider(session, body.operation)
    session.commit()

    params: dict = {}
    if body.prompt:
        params["prompt"] = body.prompt

    result = provider.edit_video(body.operation, raw, model=model.id, **params)
    if result.status != "succeeded" or not result.image_bytes:
        code = getattr(result, "error_code", None)
        if not isinstance(code, str) or code not in _SAFE_UPSTREAM_CODES:
            code = "media_upstream_error"
        mark_failure(session, provider_row, key)
        raise HTTPException(
            status_code=502, detail={"code": code, "message": "视频编辑失败，请稍后重试"}
        )

    mark_success(session, provider_row, key)

    mime = result.mime or "video/mp4"
    storage_key, size = save_asset(result.image_bytes, "mp4")
    new_asset = Asset(
        owner_id=user.id,
        kind="video",
        storage_key=storage_key,
        mime=mime,
        bytes=size,
        filename=f"{asset.filename or 'video'} · 编辑",
    )
    session.add(new_asset)
    session.commit()
    session.refresh(new_asset)
    return MediaEditOut(
        asset_id=str(new_asset.id),
        mime=new_asset.mime,
        bytes=new_asset.bytes,
        filename=new_asset.filename or "video.mp4",
    )


@router.post("/media/audio/{asset_id}/separate", response_model=MediaSeparateOut)
def separate_audio(
    asset_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> MediaSeparateOut:
    """人声分离：把音频拆成人声/伴奏等轨，每轨落成新音频素材。"""
    asset = session.get(Asset, asset_id)
    if asset is None or (asset.owner_id != user.id and user.role != "admin"):
        raise HTTPException(
            status_code=404, detail={"code": "asset_not_found", "message": "素材不存在或无权访问"}
        )
    if asset.kind != "audio":
        raise HTTPException(
            status_code=400, detail={"code": "not_audio", "message": "这个素材不是音频"}
        )

    path = asset_path(asset.storage_key)
    if not path.is_file():
        raise HTTPException(
            status_code=400, detail={"code": "missing_asset", "message": "音频文件已丢失"}
        )
    raw = path.read_bytes()

    provider, provider_row, key, model = _resolve_media_provider(session, "audio_separate")
    session.commit()

    result = provider.separate_audio(raw, model=model.id)
    if result.status != "succeeded" or not result.stems:
        code = getattr(result, "error_code", None)
        if not isinstance(code, str) or code not in _SAFE_UPSTREAM_CODES:
            code = "media_upstream_error"
        mark_failure(session, provider_row, key)
        raise HTTPException(
            status_code=502, detail={"code": code, "message": "人声分离失败，请稍后重试"}
        )

    mark_success(session, provider_row, key)

    stems: list[MediaStemOut] = []
    for name, stem_bytes in result.stems:
        storage_key, size = save_asset(stem_bytes, "mp3")
        stem = Asset(
            owner_id=user.id,
            kind="audio",
            storage_key=storage_key,
            mime="audio/mpeg",
            bytes=size,
            filename=f"{asset.filename or 'audio'} · {name}",
        )
        session.add(stem)
        session.commit()
        session.refresh(stem)
        stems.append(
            MediaStemOut(asset_id=str(stem.id), name=name, mime=stem.mime, bytes=stem.bytes)
        )
    return MediaSeparateOut(stems=stems)
