"""社区角色：分享角色卡，按积分定价兑换，收入归分享者或捐赠给服务器。"""

import json
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import ledger, wallet
from ..db import get_session
from ..deps import get_current_user
from ..models import Asset, CharacterAsset, CharacterRedemption, User
from ..schemas import (
    CharacterAssetDetail,
    CharacterAssetPage,
    CharacterAssetSummary,
    CharacterRedeemOut,
    CharacterShareIn,
)
from ..storage import asset_path, save_asset

router = APIRouter(prefix="/api/community/characters", tags=["community-characters"])


def _bad(code: str, message: str, status: int = 400) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _asset(session: Session, asset_id: uuid.UUID) -> CharacterAsset:
    asset = session.get(CharacterAsset, asset_id)
    if asset is None or asset.deleted_at is not None:
        raise _bad("not_found", "角色不存在", 404)
    return asset


def _status(asset: CharacterAsset) -> str:
    if asset.expires_at is not None and _utc(asset.expires_at) <= datetime.now(timezone.utc):
        return "expired"
    if asset.remaining is not None and asset.remaining <= 0:
        return "sold_out"
    return "available"


def _summary(asset: CharacterAsset, author: str) -> CharacterAssetSummary:
    return CharacterAssetSummary(
        id=asset.id, name=asset.name, description=asset.description,
        owner_id=asset.owner_id, author=author, price=asset.price,
        currency=asset.currency, donation_percent=asset.donation_percent,
        status=_status(asset), copy_count=asset.copy_count, published_at=_iso(asset.published_at),
    )


def _detail(asset: CharacterAsset, author: str, user: User) -> CharacterAssetDetail:
    return CharacterAssetDetail(
        **_summary(asset, author).model_dump(), setting=asset.setting,
        ref_asset_ids=json.loads(asset.ref_asset_ids_json or "[]"), voice=asset.voice,
        remaining=asset.remaining, total_quantity=asset.total_quantity,
        expires_at=_iso(asset.expires_at), owned=asset.owner_id == user.id,
    )


@router.post("", response_model=CharacterAssetDetail)
def share_character(
    body: CharacterShareIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
):
    name = body.name.strip()
    if not name:
        raise _bad("invalid_name", "角色名不能为空")
    if body.currency not in ("free", "paid"):
        raise _bad("invalid_currency", "计价币种只能是免费积分或付费积分")
    if body.currency == "free" and body.price > wallet.daily_grant():
        raise _bad("price_too_high", f"免费积分售价不能超过每日发放额度（当前 {wallet.daily_grant()}）")
    if body.total_quantity is not None and body.total_quantity < 1:
        raise _bad("invalid_quantity", "限量数量必须大于等于 1")
    expires_at = None
    if body.expires_at:
        try:
            expires_at = datetime.fromisoformat(body.expires_at.replace("Z", "+00:00"))
        except ValueError:
            raise _bad("invalid_expiry", "限时期限不是有效时间")
        if _utc(expires_at) <= datetime.now(timezone.utc):
            raise _bad("already_expired", "限时期限必须晚于当前时间")
    for asset_id in body.ref_asset_ids:
        try:
            parsed = uuid.UUID(asset_id)
        except ValueError:
            raise _bad("foreign_asset", "参考图素材不属于你")
        image = session.get(Asset, parsed)
        if image is None or image.owner_id != user.id:
            raise _bad("foreign_asset", "参考图素材不属于你")

    asset = CharacterAsset(
        owner_id=user.id, name=name, description=body.description, setting=body.setting,
        ref_asset_ids_json=json.dumps(body.ref_asset_ids), voice=body.voice,
        price=body.price, currency=body.currency, expires_at=expires_at,
        total_quantity=body.total_quantity, remaining=body.total_quantity,
        donation_percent=body.donation_percent,
    )
    session.add(asset)
    session.commit()
    return _detail(asset, user.account, user)


@router.get("", response_model=CharacterAssetPage)
def list_characters(
    q: str | None = Query(None), page: int = Query(1), page_size: int = Query(24),
    user: User = Depends(get_current_user), session: Session = Depends(get_session),
):
    if q is not None and len(q) > 60:
        raise HTTPException(status_code=422, detail={"code": "invalid_q", "message": "q 最多 60 个字符"})
    if page < 1:
        raise HTTPException(status_code=422, detail={"code": "invalid_page", "message": "page 必须大于等于 1"})
    if not 1 <= page_size <= 48:
        raise HTTPException(status_code=422, detail={"code": "invalid_page_size", "message": "page_size 必须在 1..48 之间"})
    filters = [CharacterAsset.deleted_at.is_(None)]
    if q:
        pattern = f"%{q}%"
        filters.append(CharacterAsset.name.ilike(pattern) | CharacterAsset.description.ilike(pattern))
    total = session.scalar(select(func.count()).select_from(CharacterAsset).where(*filters)) or 0
    assets = list(session.scalars(
        select(CharacterAsset).where(*filters)
        .order_by(CharacterAsset.copy_count.desc(), CharacterAsset.published_at.desc(), CharacterAsset.id.asc())
        .offset((page - 1) * page_size).limit(page_size)
    ))
    accounts = {}
    if assets:
        accounts = {u.id: u.account for u in session.scalars(select(User).where(User.id.in_({a.owner_id for a in assets})))}
    return CharacterAssetPage(
        items=[_summary(a, accounts.get(a.owner_id, "未知作者")) for a in assets],
        total=total, page=page, page_size=page_size,
    )


@router.get("/{asset_id}", response_model=CharacterAssetDetail)
def character_detail(
    asset_id: uuid.UUID, user: User = Depends(get_current_user), session: Session = Depends(get_session),
):
    asset = _asset(session, asset_id)
    author = session.scalar(select(User.account).where(User.id == asset.owner_id)) or "未知作者"
    return _detail(asset, author, user)


def _copy_images(session: Session, asset: CharacterAsset, buyer_id: uuid.UUID) -> list[str]:
    copied = []
    for raw_id in json.loads(asset.ref_asset_ids_json or "[]"):
        original = session.get(Asset, uuid.UUID(raw_id))
        if original is None:
            continue
        path = asset_path(original.storage_key)
        if not path.exists():
            continue
        key, size = save_asset(path.read_bytes(), original.storage_key.rsplit(".", 1)[-1])
        new_asset = Asset(
            owner_id=buyer_id, kind=original.kind, storage_key=key, mime=original.mime,
            bytes=size, width=original.width, height=original.height, filename=original.filename,
        )
        session.add(new_asset)
        session.flush()
        copied.append(str(new_asset.id))
    return copied


@router.post("/{asset_id}/redeem", response_model=CharacterRedeemOut)
def redeem_character(
    asset_id: uuid.UUID, user: User = Depends(get_current_user), session: Session = Depends(get_session),
):
    asset = _asset(session, asset_id)
    if asset.owner_id == user.id:
        raise _bad("cannot_redeem_own", "不能兑换自己分享的角色")
    status = _status(asset)
    if status == "expired":
        raise _bad("expired", "这个角色已过期")
    if status == "sold_out":
        raise _bad("sold_out", "这个角色已售罄")

    redemption = CharacterRedemption(
        asset_id=asset.id, buyer_id=user.id,
        currency=asset.currency if asset.price else "none", price=asset.price,
    )
    ref_id = str(redemption.id)
    if asset.price:
        if asset.currency == "paid":
            try:
                ledger.consume(session, user, asset.price, "character_redemption", ref_id)
            except ledger.InsufficientCredits:
                raise _bad("insufficient_credits", "付费积分不足")
        else:
            try:
                wallet.charge_free(session, user.id, asset.price, "character_redemption", ref_id)
            except (wallet.InsufficientFreeCredits, wallet.FreeQuotaUnavailable):
                raise _bad("insufficient_free_credits", "免费积分不足或当前不在免费额度时段")

        redemption.owner_share = asset.price * (100 - asset.donation_percent) // 100
        redemption.donation = asset.price - redemption.owner_share
        if redemption.owner_share:
            owner = session.get(User, asset.owner_id)
            if asset.currency == "paid":
                ledger.adjust(session, owner, redemption.owner_share, "character_income", ref_id)
            else:
                wallet.credit_free(session, owner.id, redemption.owner_share, "character_income", ref_id)

    copied = _copy_images(session, asset, user.id)
    session.add(redemption)
    asset.copy_count += 1
    if asset.remaining is not None:
        asset.remaining -= 1
    session.commit()
    return CharacterRedeemOut(
        redemption_id=redemption.id, name=asset.name, setting=asset.setting,
        ref_asset_ids=copied, voice=asset.voice,
    )


@router.delete("/{asset_id}", status_code=204)
def unshare_character(
    asset_id: uuid.UUID, user: User = Depends(get_current_user), session: Session = Depends(get_session),
):
    asset = _asset(session, asset_id)
    if asset.owner_id != user.id and user.role != "admin":
        raise _bad("forbidden", "无权操作该角色", 403)
    asset.deleted_at = datetime.now(timezone.utc)
    session.commit()
