"""供应商与模型管理：后台可增删改供应商 Key、测试连通性、拉取并上架模型。"""

import uuid

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..models import Model, Provider
from ..providers.base import ADAPTERS as _ADAPTER_SPECS
from ..providers.base import build_provider
from ..schemas import MEDIA_OPERATIONS
from ..model_catalog import guess_capabilities
from .admin import require_admin

router = APIRouter(prefix="/api/admin", tags=["admin-providers"])

#: 适配器协议名的唯一来源是 app/providers/base.py 的 ADAPTERS（build_provider 认它）。
#: 这里只做集合视图用于校验，绝不再手写一份平行的名单——手写的那份曾漏掉新协议。
ADAPTERS = set(_ADAPTER_SPECS)
#: 新建供应商的默认适配器：必须是 ADAPTERS 里的键（"laozhang" 是平台名，不是协议）
DEFAULT_ADAPTER = "chat_completions"
_ADAPTER_HINT = " / ".join(sorted(ADAPTERS))
_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36"
#: 服务端允许上架的模型品类白名单（含 edit，worker 走 image 分支；与后台 Models.tsx 保持同步）
VALID_MODEL_KINDS = ("image", "video", "text", "audio", "transcribe", "edit")


def _adapter_supports_kind(adapter: str, kind: str) -> bool:
    """校验适配器是否支持指定模型品类（MiniMax 语音自有协议尚未适配）。"""
    if adapter == "minimax" and kind == "audio":
        return False
    return True


def _mask(key: str) -> str:
    if not key:
        return ""
    return key[:6] + "…" + key[-4:] if len(key) > 12 else "***"


class ProviderOut(BaseModel):
    id: uuid.UUID
    name: str
    adapter: str
    base_url: str
    api_key_masked: str
    has_key: bool
    enabled: bool
    rpm_limit: int
    bridge_url: str | None = None
    notes: str | None = None

    model_config = {"from_attributes": True}


def _to_out(p: Provider) -> ProviderOut:
    return ProviderOut(
        id=p.id,
        name=p.name,
        adapter=p.adapter,
        base_url=p.base_url,
        api_key_masked=_mask(p.api_key),
        has_key=bool(p.api_key),
        enabled=p.enabled,
        rpm_limit=p.rpm_limit,
        bridge_url=p.bridge_url,
        notes=p.notes,
    )


class ProviderIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    # 适配器 = 调用协议，默认走最通用的 Chat Completions（必须是 ADAPTERS 里的键）
    adapter: str = DEFAULT_ADAPTER
    base_url: str = Field(min_length=4, max_length=255)
    api_key: str = ""
    enabled: bool = True
    rpm_limit: int = Field(default=10, ge=1, le=10000)
    #: 媒体编辑网关推理域名（可空，空则回退 settings.liblibai_bridge_url）
    bridge_url: str | None = None
    notes: str | None = None


class ProviderPatch(BaseModel):
    name: str | None = None
    #: 改供应商的调用协议（必须是 ADAPTERS 里的键）
    adapter: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    enabled: bool | None = None
    rpm_limit: int | None = None
    bridge_url: str | None = None
    notes: str | None = None


def _check_adapter(adapter: str) -> str:
    if adapter not in ADAPTERS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_adapter",
                "message": f"适配器必须是：{_ADAPTER_HINT}",
            },
        )
    return adapter


def _normalize_media_operation(value: str | None) -> str | None:
    """媒体操作白名单校验：空 = 普通生成模型；否则必须是 MEDIA_OPERATIONS 里的键。"""
    if value is None or value == "":
        return None
    if value not in MEDIA_OPERATIONS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_media_operation",
                "message": f"媒体操作必须是：{' / '.join(sorted(MEDIA_OPERATIONS))}",
            },
        )
    return value


@router.get("/platform-templates")
def platform_templates(_=Depends(require_admin)) -> list[dict]:
    """内置平台模板：方便一键填入 base_url 与调用协议。"""
    from ..platforms import PLATFORMS

    return PLATFORMS


@router.get("/providers", response_model=list[ProviderOut])
def list_providers(
    _=Depends(require_admin), session: Session = Depends(get_session)
) -> list[ProviderOut]:
    return [_to_out(p) for p in session.scalars(select(Provider).order_by(Provider.created_at))]


@router.post("/providers", response_model=ProviderOut, status_code=201)
def create_provider(
    body: ProviderIn, _=Depends(require_admin), session: Session = Depends(get_session)
) -> ProviderOut:
    _check_adapter(body.adapter)
    row = Provider(
        name=body.name.strip(),
        adapter=body.adapter,
        base_url=body.base_url.strip().rstrip("/"),
        api_key=body.api_key.strip(),
        enabled=body.enabled,
        rpm_limit=body.rpm_limit,
        bridge_url=body.bridge_url.strip().rstrip("/") if body.bridge_url and body.bridge_url.strip() else None,
        notes=body.notes,
    )
    session.add(row)
    session.commit()
    session.refresh(row)
    return _to_out(row)


@router.patch("/providers/{provider_id}", response_model=ProviderOut)
def patch_provider(
    provider_id: uuid.UUID,
    body: ProviderPatch,
    _=Depends(require_admin),
    session: Session = Depends(get_session),
) -> ProviderOut:
    row = session.get(Provider, provider_id)
    if row is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    if body.name is not None:
        row.name = body.name.strip()
    if body.adapter is not None:
        row.adapter = _check_adapter(body.adapter)
    if body.base_url is not None:
        row.base_url = body.base_url.strip().rstrip("/")
    if body.api_key is not None and body.api_key.strip():
        row.api_key = body.api_key.strip()
    if body.enabled is not None:
        row.enabled = body.enabled
    if body.rpm_limit is not None:
        row.rpm_limit = body.rpm_limit
    if body.bridge_url is not None:
        row.bridge_url = body.bridge_url.strip().rstrip("/") or None
    if body.notes is not None:
        row.notes = body.notes
    session.commit()
    session.refresh(row)
    return _to_out(row)


@router.delete("/providers/{provider_id}", status_code=204)
def delete_provider(
    provider_id: uuid.UUID, _=Depends(require_admin), session: Session = Depends(get_session)
) -> None:
    row = session.get(Provider, provider_id)
    if row is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    used = session.scalar(select(Model).where(Model.provider_id == provider_id).limit(1))
    if used is not None:
        raise HTTPException(
            status_code=400,
            detail={"code": "provider_in_use", "message": "还有模型挂在这个供应商下，先迁移或删除模型"},
        )
    # 先清 Key 池：provider_keys.provider_id 有外键，带着 Key 直接删供应商会
    # FOREIGN KEY constraint failed（2026-11-06 实测抓到 500）。密钥随供应商
    # 一起消失是预期语义——供应商没了 Key 池没有独立存在的意义。
    from ..models import ProviderKey

    keys = list(session.scalars(select(ProviderKey).where(ProviderKey.provider_id == provider_id)))
    for key in keys:
        session.delete(key)
    # flush 把 Key 的 DELETE 先落到连接上：unitofwork 对无 relationship 关联的
    # 两张表不保证删除顺序，直接 delete(provider) 可能先执行而撞 FK
    session.flush()
    session.delete(row)
    session.commit()


class ProbeOut(BaseModel):
    ok: bool
    message: str
    models: list[str] = []


def _http_client() -> httpx.Client:
    """httpx 客户端工厂：测试里 monkeypatch 它就能完全离线，不碰真实供应商。"""
    return httpx.Client(timeout=20)


def _auth_headers(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}", "User-Agent": _UA}


def _probe_key(session: Session, provider: Provider) -> str:
    """从 Key 池挑一条当前可用的 Key（没有池记录时回退到供应商主表的 key）。

    与 worker 里的真实调用同源：多个账号轮换、冷却中的 Key 会被跳过，
    否则后台"测试连通"永远只测主表那一条，池里的 Key 坏了也发现不了。
    """
    from ..keypool import pick_key

    return (pick_key(session, provider) or "").strip()


def _models_url(provider: Provider) -> str:
    return f"{provider.base_url.rstrip('/')}/models"


@router.post("/providers/{provider_id}/probe", response_model=ProbeOut)
def probe_provider(
    provider_id: uuid.UUID, _=Depends(require_admin), session: Session = Depends(get_session)
) -> ProbeOut:
    """用 Key 池里的一条 Key 请求 /models，验证连通性并返回可用模型 ID。"""
    from ..keypool import mark_failure, mark_success

    row = session.get(Provider, provider_id)
    if row is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    key = _probe_key(session, row)
    if not key:
        return ProbeOut(ok=False, message="还没有填写 API Key")
    try:
        with _http_client() as client:
            resp = client.get(_models_url(row), headers=_auth_headers(key))
    except httpx.HTTPError as exc:
        # 失败给这条 Key 打冷却（和 worker 一样），别让坏 Key 一直挡在队首
        mark_failure(session, row, key)
        return ProbeOut(ok=False, message=f"连接失败：{str(exc)[:120]}")
    if resp.status_code != 200:
        mark_failure(session, row, key)
        return ProbeOut(ok=False, message=f"供应商返回 {resp.status_code}：{resp.text[:120]}")
    try:
        ids = [m["id"] for m in resp.json().get("data", [])]
    except (ValueError, KeyError):
        mark_failure(session, row, key)
        return ProbeOut(ok=False, message="返回格式无法解析")
    mark_success(session, row, key)
    return ProbeOut(ok=True, message=f"连通正常，可用模型 {len(ids)} 个", models=ids)


class ModelIn(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    provider_id: uuid.UUID
    display_name: str = Field(min_length=1, max_length=64)
    kind: str = "image"
    credit_rate: int = Field(default=10, ge=0, le=100000)
    supports_reference: bool = False
    enabled: bool = True
    sort: int = 100
    #: 是否作为"免费额度"通道上架
    is_free: bool = False
    #: 免费通道每次调用扣多少免费积分：1..10000（0 = 免费白用，直接拒绝）
    free_credit_rate: int = Field(default=1, ge=1, le=10000)
    #: 媒体编辑能力（R86）：非空 = 该行是媒体编辑能力而非生成模型，取值见 MEDIA_OPERATIONS
    media_operation: str | None = None
    #: 生成参数能力（R90）：不传时按模型名自动匹配；传空 dict 表示明确「无可调参数」
    supported_params: dict | None = None


class AvailableModel(BaseModel):
    id: str
    display_name: str
    kind: str
    credit_rate: int
    supports_reference: bool
    registered: bool
    #: R90：按模型名自动匹配的生成参数能力（上架时会自动填进模型行）
    supported_params: dict = {}


@router.get("/providers/{provider_id}/available-models", response_model=list[AvailableModel])
def available_models(
    provider_id: uuid.UUID, _=Depends(require_admin), session: Session = Depends(get_session)
) -> list[AvailableModel]:
    """实时拉取供应商的模型清单，并推断每个模型的类型/建议倍率/是否已上架。"""
    from ..model_catalog import (
        default_rate,
        guess_capabilities,
        guess_display_name,
        guess_kind,
        supports_reference_guess,
    )
    from ..keypool import mark_failure, mark_success

    provider = session.get(Provider, provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    # 同样走 Key 池：池里的 Key 才是真实调用用的那条
    key = _probe_key(session, provider)
    if not key:
        raise HTTPException(status_code=400, detail={"code": "no_key", "message": "该供应商还没有 Key"})

    try:
        with _http_client() as client:
            resp = client.get(_models_url(provider), headers=_auth_headers(key))
    except httpx.HTTPError as exc:
        mark_failure(session, provider, key)
        raise HTTPException(
            status_code=502, detail={"code": "probe_failed", "message": f"连接失败：{str(exc)[:120]}"}
        )
    if resp.status_code != 200:
        mark_failure(session, provider, key)
        raise HTTPException(
            status_code=502,
            detail={"code": "probe_failed", "message": f"供应商返回 {resp.status_code}：{resp.text[:120]}"},
        )
    try:
        ids = [m["id"] for m in resp.json().get("data", [])]
    except (ValueError, KeyError):
        mark_failure(session, provider, key)
        raise HTTPException(status_code=502, detail={"code": "bad_response", "message": "返回格式无法解析"})
    mark_success(session, provider, key)

    registered = {
        m.id
        for m in session.scalars(select(Model).where(Model.provider_id == provider_id))
    }
    out: list[AvailableModel] = []
    for mid in ids:
        kind = guess_kind(mid)
        out.append(
            AvailableModel(
                id=mid,
                display_name=guess_display_name(mid),
                kind=kind,
                credit_rate=default_rate(kind),
                supports_reference=supports_reference_guess(mid, kind),
                registered=mid in registered,
                supported_params=guess_capabilities(mid, kind),
            )
        )
    return out


class BulkModelItem(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    display_name: str = Field(min_length=1, max_length=64)
    kind: str = "image"
    credit_rate: int = Field(default=10, ge=0, le=100000)
    supports_reference: bool = False
    enabled: bool = True
    sort: int = 100
    is_free: bool = False
    free_credit_rate: int = Field(default=1, ge=1, le=10000)
    #: 媒体编辑能力（R86）
    media_operation: str | None = None
    #: 生成参数能力（R90）：不传时按模型名自动匹配
    supported_params: dict | None = None


class BulkModelIn(BaseModel):
    provider_id: uuid.UUID
    models: list[BulkModelItem]


def _model_brief(m: Model) -> dict:
    """新建/批量新建的返回行：把免费通道字段一起回给前端，省一次列表刷新。"""
    return {
        "id": m.id,
        "uid": str(m.uid),
        "is_free": bool(m.is_free),
        "free_credit_rate": 1 if m.free_credit_rate is None else int(m.free_credit_rate),
        "credit_rate": int(m.credit_rate),
        "enabled": bool(m.enabled),
    }


@router.post("/models/bulk", status_code=201)
def bulk_create_models(
    body: BulkModelIn, _=Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    provider = session.get(Provider, body.provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    created = 0
    skipped = 0
    rows: list[dict] = []
    for m in body.models:
        if m.kind not in VALID_MODEL_KINDS:
            continue
        if not _adapter_supports_kind(provider.adapter, m.kind):
            skipped += 1
            continue
        media_operation = _normalize_media_operation(m.media_operation)
        dup = session.scalar(
            select(Model).where(Model.id == m.id, Model.provider_id == provider.id)
        )
        if dup is not None:
            skipped += 1
            rows.append({**_model_brief(dup), "created": False})
            continue
        row = Model(
            id=m.id,
            provider=str(provider.id),
            provider_id=provider.id,
            display_name=m.display_name,
            kind=m.kind,
            credit_rate=m.credit_rate,
            supports_reference=m.supports_reference,
            enabled=m.enabled,
            sort=m.sort,
            is_free=m.is_free,
            free_credit_rate=m.free_credit_rate,
            media_operation=media_operation,
            supported_params=m.supported_params
            if m.supported_params is not None
            else guess_capabilities(m.id, m.kind),
        )
        session.add(row)
        session.flush()
        rows.append({**_model_brief(row), "created": True})
        created += 1
    session.commit()
    return {"created": created, "skipped": skipped, "models": rows}


@router.post("/models", status_code=201)
def create_model(
    body: ModelIn, _=Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    exists = session.scalar(
        select(Model).where(Model.id == body.id, Model.provider_id == body.provider_id)
    )
    if exists is not None:
        raise HTTPException(
            status_code=400,
            detail={"code": "model_exists", "message": "该供应商下已有同名模型"},
        )
    provider = session.get(Provider, body.provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    if body.kind not in VALID_MODEL_KINDS:
        raise HTTPException(status_code=400, detail={"code": "invalid_kind", "message": "模型类型非法"})
    if not _adapter_supports_kind(provider.adapter, body.kind):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "adapter_kind_unsupported",
                "message": "MiniMax 适配器暂不支持语音（audio）品类模型",
            },
        )
    media_operation = _normalize_media_operation(body.media_operation)
    row = Model(
        id=body.id,
        provider=str(provider.id),
        provider_id=provider.id,
        display_name=body.display_name,
        kind=body.kind,
        credit_rate=body.credit_rate,
        supports_reference=body.supports_reference,
        enabled=body.enabled,
        sort=body.sort,
        is_free=body.is_free,
        free_credit_rate=body.free_credit_rate,
        media_operation=media_operation,
        supported_params=body.supported_params
        if body.supported_params is not None
        else guess_capabilities(body.id, body.kind),
    )
    session.add(row)
    session.commit()
    session.refresh(row)
    return {**_model_brief(row), "ok": True}


@router.delete("/models/{model_id}", status_code=204)
def delete_model(
    model_id: str, _=Depends(require_admin), session: Session = Depends(get_session)
) -> None:
    from ..model_lookup import resolve_model

    row = resolve_model(session, model_id)
    if row is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "模型不存在"})
    session.delete(row)
    session.commit()


@router.post("/models/backfill-params")
def backfill_model_params(
    _=Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """一键回填存量模型的 supported_params（R90 补漏）。

    R90 只在「新建/批量上架」时按模型名自动匹配 supported_params，上线前的存量
    模型仍是 NULL，客户端只能拿通用兜底档。这里只补生成模型里仍为 NULL 的行：
    - 媒体编辑能力行（media_operation 非空）不动——它走的是媒体编辑参数，不适用
      比例/分辨率/时长；
    - 已手动填过的行不覆盖（尊重运营改过的值）。
    幂等：跑第二次 updated=0。
    """
    rows = list(
        session.scalars(
            select(Model).where(
                Model.supported_params.is_(None),
                Model.media_operation.is_(None),
            )
        )
    )
    for m in rows:
        m.supported_params = guess_capabilities(m.id, m.kind)
    session.commit()
    return {"updated": len(rows)}


@router.get("/model-catalog")
def model_catalog(_=Depends(require_admin), session: Session = Depends(get_session)) -> dict:
    """已上架模型 + 每个供应商下未上架的可选模型。"""
    providers = list(session.scalars(select(Provider).order_by(Provider.created_at)))
    # 每个供应商的已上架模型 ID 单独统计（之前这里引用了不存在的 provider_id，
    # 整个接口直接 NameError；也不能把别家供应商的模型算进来）
    registered: dict[str, set[str]] = {
        str(p.id): {m.id for m in session.scalars(select(Model).where(Model.provider_id == p.id))}
        for p in providers
    }
    all_registered = {mid for ids in registered.values() for mid in ids}
    out = []
    for p in providers:
        ids = registered[str(p.id)]
        out.append(
            {
                "provider_id": str(p.id),
                "provider_name": p.name,
                "adapter": p.adapter,
                "base_url": p.base_url,
                "enabled": p.enabled,
                "registered": sorted(ids),
            }
        )
    return {"providers": out, "registered_models": sorted(all_registered)}


# ---------- Key 池 ----------


class KeyOut(BaseModel):
    id: uuid.UUID
    name: str
    api_key_masked: str
    enabled: bool
    fail_count: int
    in_cooldown: bool
    last_used_at: str | None = None


class KeyIn(BaseModel):
    name: str = "默认"
    api_key: str = Field(min_length=8)


class KeyPatch(BaseModel):
    name: str | None = None
    api_key: str | None = None
    enabled: bool | None = None
    reset_cooldown: bool = False


def _key_out(k) -> KeyOut:
    from datetime import datetime, timezone

    from ..timeutil import as_utc

    now = datetime.now(timezone.utc)
    # SQLite 读回来是 naive，直接跟 aware 的 now 比会 TypeError（2026-11-30 实测 500）
    cd = as_utc(k.cooldown_until)
    return KeyOut(
        id=k.id,
        name=k.name,
        api_key_masked=_mask(k.api_key),
        enabled=k.enabled,
        fail_count=k.fail_count,
        in_cooldown=bool(cd and cd > now),
        last_used_at=k.last_used_at.isoformat() if k.last_used_at else None,
    )


@router.get("/providers/{provider_id}/keys", response_model=list[KeyOut])
def list_keys(provider_id: uuid.UUID, _=Depends(require_admin), session: Session = Depends(get_session)):
    from ..keypool import ensure_default_key
    from ..models import ProviderKey

    provider = session.get(Provider, provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    # 老数据：主表里的 key 自动补成一条默认 Key，保证面板里能看到
    ensure_default_key(session, provider)

    rows = session.scalars(
        select(ProviderKey)
        .where(ProviderKey.provider_id == provider_id)
        .order_by(ProviderKey.created_at)
    )
    return [_key_out(k) for k in rows]


@router.post("/providers/{provider_id}/keys", response_model=KeyOut, status_code=201)
def add_key(
    provider_id: uuid.UUID,
    body: KeyIn,
    _=Depends(require_admin),
    session: Session = Depends(get_session),
):
    from ..models import ProviderKey

    provider = session.get(Provider, provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "供应商不存在"})
    row = ProviderKey(provider_id=provider_id, name=body.name.strip() or "默认", api_key=body.api_key.strip())
    session.add(row)
    session.commit()
    session.refresh(row)
    return _key_out(row)


@router.patch("/providers/{provider_id}/keys/{key_id}", response_model=KeyOut)
def patch_key(
    provider_id: uuid.UUID,
    key_id: uuid.UUID,
    body: KeyPatch,
    _=Depends(require_admin),
    session: Session = Depends(get_session),
):
    from ..models import ProviderKey

    row = session.get(ProviderKey, key_id)
    if row is None or row.provider_id != provider_id:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "Key 不存在"})
    if body.name is not None:
        row.name = body.name.strip() or row.name
    if body.api_key:
        row.api_key = body.api_key.strip()
    if body.enabled is not None:
        row.enabled = body.enabled
    if body.reset_cooldown:
        row.cooldown_until = None
        row.fail_count = 0
    session.commit()
    session.refresh(row)
    return _key_out(row)


@router.delete("/providers/{provider_id}/keys/{key_id}", status_code=204)
def delete_key(
    provider_id: uuid.UUID,
    key_id: uuid.UUID,
    _=Depends(require_admin),
    session: Session = Depends(get_session),
) -> None:
    from ..models import ProviderKey

    row = session.get(ProviderKey, key_id)
    if row is None or row.provider_id != provider_id:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "Key 不存在"})
    session.delete(row)
    session.commit()
