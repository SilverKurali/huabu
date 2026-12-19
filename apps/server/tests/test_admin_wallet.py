"""管理后台的钱包口径：模型免费单价、用户免费余额、用量按钱包拆分、供应商适配器/Key 池。

全部跑在 conftest 的内存 SQLite 上：没有真实供应商、没有真实网络
（probe/available-models 的 httpx 客户端在测试里被替换成假客户端）。
时间冻结在 Asia/Shanghai 09:00，这样"每日免费额度"的窗口一定是开的。
"""

import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import select

from app import wallet
from app.config import settings
from app.models import Canvas, Ledger, Model, Project, Provider, ProviderKey, Task, User
from app.providers.base import ADAPTERS
from app.routers import admin_providers

TZ = ZoneInfo("Asia/Shanghai")
#: 免费窗口内（07:00 之后）
OPEN_AT = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)


@pytest.fixture(autouse=True)
def frozen_clock(monkeypatch):
    """把免费额度的"现在"冻结在窗口内：否则半夜跑测试时余额必然是 0。"""
    monkeypatch.setattr(wallet, "local_now", lambda now=None: OPEN_AT.astimezone(TZ))
    return OPEN_AT


@pytest.fixture()
def admin_headers(client, session_factory):
    """和 tests/test_admin.py 一样：注册 root，再在库里把角色改成 admin。"""
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        u.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _make_provider(session_factory, name="测试供应商", api_key="sk-main-key-123456") -> uuid.UUID:
    with session_factory() as s:
        p = Provider(
            name=name,
            adapter="chat_completions",
            base_url="https://upstream.example",
            api_key=api_key,
        )
        s.add(p)
        s.commit()
        return p.id


def _model(session_factory, model_id: str) -> Model:
    with session_factory() as s:
        return s.scalar(select(Model).where(Model.id == model_id))


# ---------------------------------------------------------------- 模型免费字段


def test_model_list_create_patch_exposes_free_fields(client, admin_headers, session_factory):
    pid = _make_provider(session_factory)

    created = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "free-image",
            "provider_id": str(pid),
            "display_name": "免费出图",
            "kind": "image",
            "credit_rate": 0,
            "is_free": True,
            "free_credit_rate": 5,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["is_free"] is True
    assert created.json()["free_credit_rate"] == 5

    rows = client.get("/api/admin/models", headers=admin_headers)
    assert rows.status_code == 200
    row = next(r for r in rows.json() if r["id"] == "free-image")
    assert row["is_free"] is True
    assert row["free_credit_rate"] == 5

    patched = client.put(
        "/api/admin/models/free-image",
        headers=admin_headers,
        json={"is_free": True, "free_credit_rate": 7},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["is_free"] is True
    assert patched.json()["free_credit_rate"] == 7

    stored = _model(session_factory, "free-image")
    assert stored.is_free is True
    assert stored.free_credit_rate == 7

    rows = client.get("/api/admin/models", headers=admin_headers).json()
    row = next(r for r in rows if r["id"] == "free-image")
    assert row["free_credit_rate"] == 7


def test_bulk_create_returns_free_fields(client, admin_headers, session_factory):
    pid = _make_provider(session_factory, name="批量供应商")
    resp = client.post(
        "/api/admin/models/bulk",
        headers=admin_headers,
        json={
            "provider_id": str(pid),
            "models": [
                {
                    "id": "bulk-free",
                    "display_name": "批量免费",
                    "kind": "image",
                    "is_free": True,
                    "free_credit_rate": 4,
                },
                {"id": "bulk-paid", "display_name": "批量付费", "kind": "text", "credit_rate": 3},
            ],
        },
    )
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["created"] == 2
    by_id = {m["id"]: m for m in body["models"]}
    assert by_id["bulk-free"]["is_free"] is True
    assert by_id["bulk-free"]["free_credit_rate"] == 4
    # 不传就保持默认 1，旧的调用方不用改
    assert by_id["bulk-paid"]["is_free"] is False
    assert by_id["bulk-paid"]["free_credit_rate"] == 1

    rows = {m["id"]: m for m in client.get("/api/admin/models", headers=admin_headers).json()}
    assert rows["bulk-free"]["is_free"] is True
    assert rows["bulk-free"]["free_credit_rate"] == 4


@pytest.mark.parametrize("bad_rate", [0, -1, 10001])
def test_free_credit_rate_out_of_range_rejected(
    client, admin_headers, session_factory, bad_rate
):
    pid = _make_provider(session_factory, name=f"范围供应商{bad_rate}")
    created = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": f"range-{abs(bad_rate)}",
            "provider_id": str(pid),
            "display_name": "范围",
            "kind": "image",
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["free_credit_rate"] == 1

    # 新建：非法值直接 422
    assert (
        client.post(
            "/api/admin/models",
            headers=admin_headers,
            json={
                "id": f"range-new-{abs(bad_rate)}",
                "provider_id": str(pid),
                "display_name": "范围新建",
                "kind": "image",
                "free_credit_rate": bad_rate,
            },
        ).status_code
        == 422
    )
    # 批量：同样拦下
    assert (
        client.post(
            "/api/admin/models/bulk",
            headers=admin_headers,
            json={
                "provider_id": str(pid),
                "models": [
                    {
                        "id": f"range-bulk-{abs(bad_rate)}",
                        "display_name": "范围批量",
                        "kind": "image",
                        "free_credit_rate": bad_rate,
                    }
                ],
            },
        ).status_code
        == 422
    )
    # 改价：也拦下，并且库里保持原值
    patched = client.put(
        f"/api/admin/models/range-{abs(bad_rate)}",
        headers=admin_headers,
        json={"free_credit_rate": bad_rate},
    )
    assert patched.status_code == 422, patched.text
    assert _model(session_factory, f"range-{abs(bad_rate)}").free_credit_rate == 1


# ---------------------------------------------------------------- 显式价格保护


def test_explicit_credit_rate_survives_cost_only_edit(client, admin_headers, session_factory):
    """显式配置的售价不能被"只改成本"的请求悄悄冲掉。"""
    pid = _make_provider(session_factory, name="定价供应商")
    created = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "priced-image",
            "provider_id": str(pid),
            "display_name": "定价模型",
            "kind": "image",
        },
    )
    assert created.status_code == 201, created.text

    # 同一个请求里既改成本又给显式价：显式价原样采用（按成本算会得到 60）
    first = client.put(
        "/api/admin/models/priced-image",
        headers=admin_headers,
        json={"credit_rate": 25, "cost_input": 0.5, "margin": 1.2},
    )
    assert first.status_code == 200, first.text
    assert first.json()["credit_rate"] == 25
    assert first.json()["cost_input"] == 0.5

    # 只改成本（按公式会得到 108）：显式价必须活下来
    second = client.put(
        "/api/admin/models/priced-image",
        headers=admin_headers,
        json={"cost_input": 0.9},
    )
    assert second.status_code == 200, second.text
    assert second.json()["credit_rate"] == 25
    assert second.json()["cost_input"] == 0.9
    assert _model(session_factory, "priced-image").credit_rate == 25

    # 再显式改价仍然生效
    third = client.put(
        "/api/admin/models/priced-image", headers=admin_headers, json={"credit_rate": 33}
    )
    assert third.json()["credit_rate"] == 33


def test_cost_edit_never_recomputes_rate_even_when_it_matches_the_formula(
    client, admin_headers, session_factory
):
    """成本/毛利编辑绝不隐式改 credit_rate——即使当前价恰好等于公式值。

    旧行为是"库里 credit_rate == 旧成本按公式算出来的值就自动重算"，这让改一次成本
    就把预扣价/固定价悄悄冲掉（用户实扣与后台展示对不上）。成本只影响按量文本的
    冻结快照结算（settlement），预扣价只由显式 body.credit_rate 决定。
    """
    pid = _make_provider(session_factory, name="自动算价供应商")
    created = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "auto-image",
            "provider_id": str(pid),
            "display_name": "自动算价",
            "kind": "image",
            "credit_rate": 0,
        },
    )
    assert created.status_code == 201, created.text
    # 成本 0 的公式值也是 0：库里现价与公式完全相等，是最容易被"自动重算"误判的状态
    assert _model(session_factory, "auto-image").credit_rate == 0

    # 只改成本：按旧逻辑会算成 ceil(0.5*1.2/0.01)=60，现在必须保持 0
    updated = client.put(
        "/api/admin/models/auto-image", headers=admin_headers, json={"cost_input": 0.5}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["credit_rate"] == 0
    assert updated.json()["cost_input"] == 0.5
    assert _model(session_factory, "auto-image").credit_rate == 0

    # 再改毛利也一样：不重算
    margin_only = client.put(
        "/api/admin/models/auto-image", headers=admin_headers, json={"margin": 3}
    )
    assert margin_only.status_code == 200, margin_only.text
    assert margin_only.json()["credit_rate"] == 0
    assert margin_only.json()["margin"] == 3

    # 显式同请求改 credit_rate：照常生效（并保留同一请求里的成本改动）
    explicit = client.put(
        "/api/admin/models/auto-image",
        headers=admin_headers,
        json={"credit_rate": 42, "cost_input": 0.7, "margin": 1.5},
    )
    assert explicit.status_code == 200, explicit.text
    assert explicit.json()["credit_rate"] == 42
    assert explicit.json()["cost_input"] == 0.7
    assert _model(session_factory, "auto-image").credit_rate == 42

    # 之后单独改成本，显式价继续活下来
    after = client.put(
        "/api/admin/models/auto-image", headers=admin_headers, json={"cost_output": 0.9}
    )
    assert after.status_code == 200, after.text
    assert after.json()["credit_rate"] == 42


def test_cost_edit_never_recomputes_rate_for_metered_text_models(
    client, admin_headers, session_factory
):
    """按量文本模型：credit_rate 是预扣价/展示参考价，改成本同样不重算。

    实际结算仍由冻结的 cost×token×margin 决定（见 tests/test_settlement.py），
    所以这里只钉住"管理后台不会偷偷改价"这一半。
    """
    pid = _make_provider(session_factory, name="按量文本供应商")
    created = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "metered-text",
            "provider_id": str(pid),
            "display_name": "按量文本",
            "kind": "text",
            "credit_rate": 5,
            "cost_input": 0.1,
            "cost_output": 0.4,
            "cost_unit": "per_1m_token",
            "margin": 1.2,
        },
    )
    assert created.status_code == 201, created.text
    # ceil(0.4/1000 * 1.2 / 0.01) = 48：正好等于公式值，旧逻辑会在这里重算
    patched = client.put(
        "/api/admin/models/metered-text",
        headers=admin_headers,
        json={"cost_output": 0.4},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["credit_rate"] == 5

    changed = client.put(
        "/api/admin/models/metered-text",
        headers=admin_headers,
        json={"cost_input": 2.0, "cost_output": 8.0, "margin": 2.5},
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["credit_rate"] == 5
    assert changed.json()["cost_output"] == 8.0
    assert _model(session_factory, "metered-text").credit_rate == 5

    # 显式改预扣价仍然生效
    priced = client.put(
        "/api/admin/models/metered-text", headers=admin_headers, json={"credit_rate": 9}
    )
    assert priced.status_code == 200, priced.text
    assert priced.json()["credit_rate"] == 9


# ---------------------------------------------------------------- 用户免费余额


def test_user_rows_expose_free_credits(client, admin_headers, session_factory):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})

    resp = client.get("/api/admin/users?q=alice", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    item = resp.json()["items"][0]
    # 付费钱包没充过钱
    assert item["credits"] == 0
    # 免费额度读之前先物化：新用户也必须是 40，而不是 0
    assert item["free_credits"] == 40

    with session_factory() as s:
        uid = s.scalar(select(User.id).where(User.account == "alice"))
        grants = list(
            s.scalars(
                select(Ledger).where(Ledger.user_id == uid, Ledger.wallet == "free")
            )
        )
    assert len(grants) == 1
    assert grants[0].amount == 40
    assert grants[0].kind == "free_grant"
    assert grants[0].bucket == "2026-10-31"

    # 再读一次不会重复发放
    assert client.get("/api/admin/users?q=alice", headers=admin_headers).json()["items"][0][
        "free_credits"
    ] == 40


def test_user_detail_patch_row_has_free_credits(client, admin_headers, session_factory):
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    with session_factory() as s:
        uid = s.scalar(select(User.id).where(User.account == "bob"))
    resp = client.patch(
        f"/api/admin/users/{uid}", headers=admin_headers, json={"status": "active"}
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["free_credits"] == 40
    assert resp.json()["credits"] == 0


# ---------------------------------------------------------------- 用量口径


def test_usage_counts_paid_money_and_reports_free_separately(
    client, admin_headers, auth_headers, session_factory
):
    client.post("/api/auth/register", json={"account": "payer", "password": "secret123"})
    with session_factory() as s:
        uid = s.scalar(select(User.id).where(User.account == "payer"))
        proj = Project(owner_id=uid, name="钱包用量测试项目")
        s.add(proj)
        s.flush()
        canvas = Canvas(project_id=proj.id, name="钱包用量测试画布")
        s.add(canvas)
        s.flush()
        s.add(
            Task(
                node_id="paid-node",
                canvas_id=canvas.id,
                user_id=uid,
                model_id="paid-image",
                status="succeeded",
                wallet="paid",
                credit_cost=20,
                prompt_tokens=10,
                completion_tokens=20,
            )
        )
        s.add(
            Task(
                node_id="free-node",
                canvas_id=canvas.id,
                user_id=uid,
                model_id="free-image",
                status="succeeded",
                wallet="free",
                credit_cost=3,
                prompt_tokens=5,
                completion_tokens=5,
            )
        )
        s.commit()

    body = client.get("/api/admin/usage?days=7", headers=admin_headers).json()
    # 钱只看付费任务：免费那 3 分绝不能被算进金额
    assert body["totals"]["credits"] == 20
    assert body["totals"]["cny"] == round(20 * settings.credit_cny, 2)
    # 免费消耗单独报
    assert body["totals"]["free_credits"] == 3
    assert body["totals"]["free_tasks"] == 1
    assert body["totals"]["tasks"] == 2
    # 原有的标签键都还在
    assert body["credits_include_debt"] is True
    assert "credits_label" in body and "cny_label" in body

    day = body["daily"][0]
    assert day["credits"] == 20
    assert day["cny"] == round(20 * settings.credit_cny, 2)
    assert day["free_credits"] == 3

    by_model = {m["model"]: m for m in body["by_model"]}
    assert by_model["paid-image"]["credits"] == 20
    assert by_model["paid-image"]["free_credits"] == 0
    assert by_model["free-image"]["credits"] == 0
    assert by_model["free-image"]["free_credits"] == 3

    provider_totals = body["by_provider"][0]
    assert provider_totals["credits"] == 20
    assert provider_totals["free_credits"] == 3

    # 非管理员看不到这些数字
    assert client.get("/api/admin/usage?days=7", headers=auth_headers).status_code == 403


# ---------------------------------------------------------------- 供应商：适配器


def test_provider_list_catalog_and_patch_adapter(client, admin_headers, session_factory):
    created = client.post(
        "/api/admin/providers",
        headers=admin_headers,
        json={"name": "某中转", "base_url": "https://relay.example"},
    )
    assert created.status_code == 201, created.text
    pid = created.json()["id"]
    # 默认适配器必须是 app/providers/base.py 里真实存在的协议
    assert created.json()["adapter"] in ADAPTERS
    assert admin_providers.DEFAULT_ADAPTER in ADAPTERS

    listed = client.get("/api/admin/providers", headers=admin_headers)
    assert listed.status_code == 200, listed.text
    assert [p["id"] for p in listed.json()] == [pid]

    patched = client.patch(
        f"/api/admin/providers/{pid}",
        headers=admin_headers,
        json={"adapter": "anthropic_messages"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["adapter"] == "anthropic_messages"
    with session_factory() as s:
        assert s.get(Provider, uuid.UUID(pid)).adapter == "anthropic_messages"

    bad = client.patch(
        f"/api/admin/providers/{pid}", headers=admin_headers, json={"adapter": "laozhang"}
    )
    assert bad.status_code == 400
    assert bad.json()["code"] == "invalid_adapter"

    other = client.post(
        "/api/admin/providers",
        headers=admin_headers,
        json={"name": "另一家", "base_url": "https://other.example"},
    ).json()["id"]
    client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "cat-model",
            "provider_id": pid,
            "display_name": "目录模型",
            "kind": "image",
            "is_free": True,
            "free_credit_rate": 2,
        },
    )

    # 以前这里引用了不存在的 provider_id → NameError 500
    catalog = client.get("/api/admin/model-catalog", headers=admin_headers)
    assert catalog.status_code == 200, catalog.text
    entries = {p["provider_id"]: p for p in catalog.json()["providers"]}
    assert entries[pid]["registered"] == ["cat-model"]
    assert entries[pid]["adapter"] == "anthropic_messages"
    assert entries[other]["registered"] == []
    assert catalog.json()["registered_models"] == ["cat-model"]


# ---------------------------------------------------------------- 供应商：Key 池


class _FakeResponse:
    def __init__(self, status_code=200, payload=None, text=""):
        self.status_code = status_code
        self._payload = payload
        self.text = text or str(payload or "")

    def json(self):
        if self._payload is None:
            raise ValueError("not json")
        return self._payload


class _FakeClient:
    def __init__(self, recorder, response):
        self.recorder = recorder
        self.response = response

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def get(self, url, headers=None, **_kwargs):
        self.recorder.append({"url": url, "headers": dict(headers or {})})
        return self.response


def _install_fake_http(monkeypatch, response):
    """把 httpx 客户端换成假的：没有任何出网请求。"""
    recorder: list[dict] = []
    monkeypatch.setattr(
        admin_providers, "_http_client", lambda: _FakeClient(recorder, response)
    )
    return recorder


def _provider_with_pool_key(session_factory, name="池供应商") -> uuid.UUID:
    """主表 key 留空，只用 Key 池里的那条——证明 probe 真的走了池。"""
    with session_factory() as s:
        p = Provider(
            name=name,
            adapter="chat_completions",
            base_url="https://pool.example/",
            api_key="",
        )
        s.add(p)
        s.commit()
        s.add(ProviderKey(provider_id=p.id, name="备用", api_key="pool-key-abcdef123456"))
        s.commit()
        return p.id


def test_probe_uses_key_pool(client, admin_headers, session_factory, monkeypatch):
    pid = _provider_with_pool_key(session_factory)
    recorder = _install_fake_http(
        monkeypatch, _FakeResponse(200, {"data": [{"id": "m-one"}, {"id": "m-two"}]})
    )

    resp = client.post(f"/api/admin/providers/{pid}/probe", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is True
    assert body["models"] == ["m-one", "m-two"]

    assert recorder, "假客户端没有被调用"
    assert recorder[0]["url"] == "https://pool.example/models"
    assert recorder[0]["headers"]["Authorization"] == "Bearer pool-key-abcdef123456"

    with session_factory() as s:
        key = s.scalar(select(ProviderKey).where(ProviderKey.provider_id == pid))
        assert key.fail_count == 0
        assert key.cooldown_until is None
        assert key.last_used_at is not None


def test_available_models_uses_key_pool(client, admin_headers, session_factory, monkeypatch):
    pid = _provider_with_pool_key(session_factory, name="池供应商2")
    recorder = _install_fake_http(
        monkeypatch, _FakeResponse(200, {"data": [{"id": "gpt-image-1"}]})
    )

    resp = client.get(f"/api/admin/providers/{pid}/available-models", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    rows = resp.json()
    assert [r["id"] for r in rows] == ["gpt-image-1"]
    assert rows[0]["registered"] is False
    assert recorder[0]["headers"]["Authorization"] == "Bearer pool-key-abcdef123456"


def test_probe_failure_cools_down_the_pool_key(
    client, admin_headers, session_factory, monkeypatch
):
    pid = _provider_with_pool_key(session_factory, name="池供应商3")
    _install_fake_http(monkeypatch, _FakeResponse(401, {"error": "bad key"}, text="unauthorized"))

    resp = client.post(f"/api/admin/providers/{pid}/probe", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json()["ok"] is False
    assert "401" in resp.json()["message"]

    with session_factory() as s:
        key = s.scalar(select(ProviderKey).where(ProviderKey.provider_id == pid))
        assert key.fail_count == 1
        assert key.cooldown_until is not None
        # SQLite 读回来是 naive，统一按 UTC 比较
        cooldown = key.cooldown_until
        if cooldown.tzinfo is not None:
            cooldown = cooldown.astimezone(timezone.utc).replace(tzinfo=None)
        assert cooldown > datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=1)


# ---------------------------------------------------------------- R90 生成参数


def test_model_create_autofills_supported_params(client, admin_headers, session_factory):
    """不传 supported_params 时按模型名自动匹配；图片模型没有时长档。"""
    pid = _make_provider(session_factory)
    created = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "agnes-video-25-flash",
            "provider_id": str(pid),
            "display_name": "视频",
            "kind": "video",
        },
    )
    assert created.status_code == 201, created.text
    row = next(r for r in client.get("/api/admin/models", headers=admin_headers).json()
               if r["id"] == "agnes-video-25-flash")
    assert row["supported_params"]["durations"] == [4, 8, 12]
    assert "16:9" in row["supported_params"]["ratios"]

    img = client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "seedream-4",
            "provider_id": str(pid),
            "display_name": "出图",
            "kind": "image",
        },
    )
    assert img.status_code == 201, img.text
    row = next(r for r in client.get("/api/admin/models", headers=admin_headers).json()
               if r["id"] == "seedream-4")
    assert row["supported_params"]["durations"] == []
    assert "1:1" in row["supported_params"]["ratios"]


def test_model_create_explicit_params_win_and_patch_validates(client, admin_headers, session_factory):
    """显式传了就用传的（不做合并）；PATCH 白名单键外的一律拒绝。"""
    pid = _make_provider(session_factory)
    client.post(
        "/api/admin/models",
        headers=admin_headers,
        json={
            "id": "custom-video",
            "provider_id": str(pid),
            "display_name": "自定义档",
            "kind": "video",
            "supported_params": {"ratios": ["21:9"], "durations": [6]},
        },
    )
    row = next(r for r in client.get("/api/admin/models", headers=admin_headers).json()
               if r["id"] == "custom-video")
    assert row["supported_params"] == {"ratios": ["21:9"], "durations": [6]}

    # 未知键 → 400；合法更新 → 落库
    bad = client.put(
        f"/api/admin/models/custom-video",
        headers=admin_headers,
        json={"supported_params": {"fps": [30]}},
    )
    assert bad.status_code == 400
    good = client.put(
        f"/api/admin/models/custom-video",
        headers=admin_headers,
        json={"supported_params": {"ratios": ["16:9"], "resolutions": [720], "durations": [5]}},
    )
    assert good.status_code == 200, good.text
    assert good.json()["supported_params"]["ratios"] == ["16:9"]
