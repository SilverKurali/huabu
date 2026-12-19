"""工作台首页聚合端点（``/api/admin/dashboard/*``）的行为与性能用例。

所有数据都在**临时 sqlite**（conftest 的内存库）里造，不读真实库、不调供应商。
时间点位一律从 ``_window_bounds`` 反算，不用「now - 26 小时」这类硬编码偏移——
后者在跨整点/跨日的时刻会因为窗口边界移动而偶发失败。
"""

import time
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import insert

from app.models import (
    Canvas,
    Ledger,
    Model,
    Project,
    Provider,
    RechargeRequest,
    Task,
    User,
)
from app.routers.admin_dashboard import _window_bounds


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        user = s.query(User).filter(User.account == "root").one()
        user.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def plain_headers(client):
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _seed_owner(session) -> User:
    """造一个带 canvas 的用户（tasks 的 canvas_id 是真 FK，但测试库不强制，
    这里仍造实体，免得将来开 FK 校验时用例集体失效）。"""
    user = User(account=f"u{uuid.uuid4().hex[:8]}", password_hash="x", role="user", credits=1000)
    session.add(user)
    session.flush()
    project = Project(owner_id=user.id, name="p")
    session.add(project)
    session.flush()
    canvas = Canvas(project_id=project.id, name="c")
    session.add(canvas)
    session.flush()
    return user, canvas


def _task(user: User, canvas: Canvas, **kwargs) -> Task:
    base = dict(
        node_id="n1",
        canvas_id=canvas.id,
        user_id=user.id,
        model_id="seedream-4",
        provider="volcengine",
        params_json="{}",
        status="succeeded",
        wallet="paid",
        credit_cost=10,
        latency_ms=5000,
    )
    base.update(kwargs)
    for key in ("created_at", "started_at", "finished_at", "submitted_at"):
        if base.get(key) is not None:
            base[key] = _as_stored(base[key])
    return Task(**base)


def _window1d(now: datetime) -> dict:
    return _window_bounds("1d", now)


def _as_stored(moment: datetime) -> datetime:
    """落库口径：SQLite 的 DateTime 只存墙钟时间、读回是 naive（应用全局按 UTC 解释），
    所以测试写入的时间必须**先转成 UTC**，否则 +08:00 的本地时刻读回来会被当成 UTC，
    整体错位 8 小时（分桶与窗口边界都会歪）。"""
    return moment.astimezone(timezone.utc)


# ---------------------------------------------------------------- KPI 对比


def test_kpi_prev_and_delta_pct(client, admin_headers, session_factory):
    """窗口内 3 成功 1 失败，上一窗口 2 成功 2 失败 → 数字与 delta 都要对得上。"""
    now = _utcnow()
    win = _window1d(now)
    in_window = win["start"] + timedelta(hours=1, minutes=30)
    prev_window = win["start"] - timedelta(hours=1)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add_all(
            [
                _task(user, canvas, status="succeeded", created_at=in_window, latency_ms=1000),
                _task(user, canvas, status="succeeded", created_at=in_window, latency_ms=3000),
                _task(user, canvas, status="succeeded", created_at=in_window, latency_ms=9000),
                _task(user, canvas, status="failed", created_at=in_window, error_code="provider_timeout"),
                _task(user, canvas, status="succeeded", created_at=prev_window),
                _task(user, canvas, status="succeeded", created_at=prev_window),
                _task(user, canvas, status="failed", created_at=prev_window),
                _task(user, canvas, status="failed", created_at=prev_window),
            ]
        )
        s.commit()

    r = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()

    tasks = body["kpis"]["tasks"]
    assert tasks["value"] == 4
    assert tasks["prev"] == 4
    assert tasks["delta_pct"] == 0.0

    rate = body["kpis"]["success_rate"]
    assert rate["value"] == 0.75  # 3/4
    assert rate["prev"] == 0.5  # 2/4
    assert rate["delta_pct"] == 50.0  # (0.75-0.5)/0.5*100
    # 延迟分位取的是**成功**任务的真实毫秒值：p50=3000，p95 落在 9000
    assert rate["p50_ms"] == 3000
    assert rate["p95_ms"] == 9000

    # 窗口自述：1d 粒度，24 个桶，时区 Asia/Shanghai，无回落
    assert body["window"]["kind"] == "1d"
    assert body["window"]["granularity"] == "hour"
    assert body["window"]["buckets"] == 24
    assert body["window"]["timezone"] == "Asia/Shanghai"
    assert body["window"]["fallback_from"] is None
    assert body["window"]["date_from"].endswith("+08:00")


def test_delta_pct_is_null_when_prev_is_zero(client, admin_headers, session_factory):
    """上一窗口 0 → delta_pct 必须是 null（前端显示「—」），不编 100%。"""
    now = _utcnow()
    win = _window1d(now)
    in_window = win["start"] + timedelta(hours=2, minutes=10)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add(_task(user, canvas, status="succeeded", created_at=in_window))
        s.add(
            RechargeRequest(
                user_id=user.id,
                amount_cny=100,
                credits=10000,
                status="approved",
                created_at=_as_stored(in_window),
            )
        )
        s.add(
            Ledger(
                user_id=user.id,
                kind="consume",
                amount=-30,
                balance_after=970,
                ref_type="task",
                ref_id=str(uuid.uuid4()),
                wallet="paid",
                created_at=_as_stored(in_window),
            )
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()

    assert body["kpis"]["tasks"]["prev"] == 0
    assert body["kpis"]["tasks"]["delta_pct"] is None
    assert body["kpis"]["spend"]["prev"] == 0
    assert body["kpis"]["spend"]["delta_pct"] is None
    assert body["kpis"]["recharge"]["prev"] == 0
    assert body["kpis"]["recharge"]["delta_pct"] is None

    # 有数据的那一侧照常算：消耗 30 积分 × 0.01 = 0.30 元；充值 100 元
    assert body["kpis"]["spend"]["value_credits"] == 30
    assert body["kpis"]["spend"]["value_cny"] == 0.30
    assert body["kpis"]["recharge"]["value_cny"] == 100
    # 成本没有数据就不编
    assert body["kpis"]["spend"]["cost_cny"] is None
    assert body["kpis"]["spend"]["cost_configured"] is False


# ---------------------------------------------------------------- 空窗口回落


def test_empty_window_falls_back_to_30d(client, admin_headers, session_factory):
    """1d 窗口 0 任务时自动回落到 30d，并写明 fallback_from 与真实生效区间。"""
    now = _utcnow()
    win30 = _window_bounds("30d", now)
    old = win30["start"] + timedelta(days=20)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add(_task(user, canvas, status="succeeded", created_at=old))
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()

    assert body["window"]["fallback_from"] == "1d"
    assert body["window"]["kind"] == "30d"
    assert body["window"]["granularity"] == "day"
    assert body["window"]["buckets"] == 30
    assert body["kpis"]["tasks"]["value"] == 1
    assert len(body["series"]["points"]) == 30
    assert body["series"]["granularity"] == "day"
    assert "daily" in body["series"] and "hourly" not in body["series"]


def test_total_empty_still_explains_itself(client, admin_headers, session_factory):
    """30d 也全空：仍要给日期区间与 fallback_from，不能返回无解释的空图。"""
    body = client.get("/api/admin/dashboard/summary?window=7d", headers=admin_headers).json()

    assert body["window"]["fallback_from"] == "7d"
    assert body["window"]["kind"] == "30d"
    assert body["kpis"]["tasks"]["value"] == 0
    assert body["kpis"]["tasks"]["delta_pct"] is None
    assert len(body["series"]["points"]) == 30
    assert body["funnel"][0]["count"] == 0
    # 一个已结算任务都没有时成功率是「没数据」而不是 0%，否则前端会显示 0% 误导人
    assert body["kpis"]["success_rate"]["value"] is None
    assert body["kpis"]["success_rate"]["prev"] is None
    assert body["kpis"]["success_rate"]["delta_pct"] is None
    assert body["kpis"]["success_rate"]["p50_ms"] is None
    # 成本口径没配置：如实给 null，不编毛利
    assert body["kpis"]["spend"]["cost_cny"] is None
    assert body["kpis"]["spend"]["cost_configured"] is False


# ---------------------------------------------------------------- 序列长度


def test_hourly_series_lengths_and_alignment(client, admin_headers, session_factory):
    """1d：hourly 与 yesterday_hourly 都是 24 点，索引对齐（同钟点可直接对比）。"""
    now = _utcnow()
    win = _window1d(now)
    t0 = win["start"] + timedelta(minutes=20)
    t1 = win["start"] + timedelta(hours=3, minutes=5)
    prev_t0 = win["start"] - timedelta(hours=24) + timedelta(minutes=20)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add_all(
            [
                _task(user, canvas, status="succeeded", created_at=t0),
                _task(user, canvas, status="failed", created_at=t1),
                _task(user, canvas, status="failed", created_at=prev_t0),
            ]
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()
    hourly = body["series"]["hourly"]
    yesterday = body["series"]["yesterday_hourly"]

    assert len(hourly) == 24
    assert len(yesterday) == 24
    # 第 0 桶：本桶 1 成功；昨日同钟点 1 失败
    assert hourly[0]["success"] == 1 and hourly[0]["failed"] == 0
    assert yesterday[0]["failed"] == 1
    # 第 3 桶：1 失败
    assert hourly[3]["failed"] == 1
    # kpi 的 sparkline 也是 24 点，且合计等于窗口任务数
    assert len(body["kpis"]["tasks"]["series"]) == 24
    assert sum(body["kpis"]["tasks"]["series"]) == 2
    # 空桶的成功率是 null（不是 0，0 会被误读成「0% 成功率」）
    assert body["kpis"]["success_rate"]["series"][5] is None


def test_7d_series_uses_daily_buckets(client, admin_headers, session_factory):
    now = _utcnow()
    win7 = _window_bounds("7d", now)
    day2 = win7["start"] + timedelta(days=2, hours=12)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add(_task(user, canvas, status="succeeded", created_at=day2))
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=7d", headers=admin_headers).json()

    assert body["window"]["kind"] == "7d"
    assert len(body["series"]["daily"]) == 7
    assert len(body["series"]["previous_daily"]) == 7
    assert len(body["kpis"]["tasks"]["series"]) == 7
    assert body["series"]["daily"][2]["success"] == 1


# ---------------------------------------------------------------- 漏斗


def test_funnel_four_stages(client, admin_headers, session_factory):
    """submitted ⊇ queued ⊇ succeeded；paid = 窗口内付费扣费的去重任务数。"""
    now = _utcnow()
    win = _window1d(now)
    t = win["start"] + timedelta(hours=4, minutes=5)
    paid_task_id = str(uuid.uuid4())

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add_all(
            [
                # 成功且被 worker 领取
                _task(user, canvas, status="succeeded", created_at=t, started_at=t),
                # 失败且被领取
                _task(user, canvas, status="failed", created_at=t, started_at=t),
                # 还在排队（没被领取）
                _task(user, canvas, status="pending", created_at=t, started_at=None),
            ]
        )
        s.add(
            Ledger(
                user_id=user.id,
                kind="consume",
                amount=-40,
                balance_after=960,
                ref_type="task",
                ref_id=paid_task_id,
                wallet="paid",
                created_at=_as_stored(t),
            )
        )
        # 免费钱包的扣费不算进 paid 漏斗
        s.add(
            Ledger(
                user_id=user.id,
                kind="consume",
                amount=-1,
                balance_after=39,
                ref_type="task",
                ref_id=str(uuid.uuid4()),
                wallet="free",
                created_at=_as_stored(t),
            )
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()
    funnel = {item["stage"]: item["count"] for item in body["funnel"]}

    assert [item["stage"] for item in body["funnel"]] == [
        "submitted",
        "queued",
        "succeeded",
        "paid",
    ]
    assert funnel["submitted"] == 3
    assert funnel["queued"] == 2
    assert funnel["succeeded"] == 1
    assert funnel["paid"] == 1


# ---------------------------------------------------------------- 待办


def test_todos_all_six_kinds(client, admin_headers, session_factory):
    now = _utcnow()
    win = _window1d(now)
    in_window = win["start"] + timedelta(hours=5, minutes=5)

    with session_factory() as s:
        # 1) 余额不足（active 普通用户，credits < 50）
        poor = User(account="poor", password_hash="x", role="user", credits=10, status="active")
        s.add(poor)
        # 2) 停用供应商（另一个正常供应商不算）
        s.add(Provider(name="down", adapter="openai_compatible", base_url="http://x", enabled=False))
        s.add(Provider(name="up", adapter="openai_compatible", base_url="http://y", enabled=True))
        # 3) 停用模型
        s.add(Model(id="m-off", display_name="下架模型", provider="p", enabled=False))
        s.add(Model(id="m-on", display_name="在架模型", provider="p", enabled=True))
        owner, canvas = _seed_owner(s)
        # 4) 待核对充值工单
        s.add(
            RechargeRequest(
                user_id=owner.id,
                amount_cny=50,
                credits=5000,
                status="pending",
                created_at=_as_stored(in_window),
            )
        )
        # 5) 窗口内同错误码失败 3 次（≥ 阈值）
        s.add_all(
            [
                _task(owner, canvas, status="failed", created_at=in_window, error_code="provider_timeout")
                for _ in range(3)
            ]
        )
        # 6) 卡死任务：running + 未结束 + 创建超过 30 分钟
        s.add(
            _task(
                owner,
                canvas,
                status="running",
                created_at=now - timedelta(minutes=45),
                finished_at=None,
            )
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()
    keys = {item["key"] for item in body["todo"]}

    assert keys == {
        "low_balance",
        "disabled_provider",
        "disabled_model",
        "pending_recharge",
        "provider_errors",
        "stuck_tasks",
    }
    for item in body["todo"]:
        assert item["severity"] in ("high", "medium", "low")
        assert item["action"]["href"].startswith("#/")
        assert item["action"]["label"]
    by_key = {item["key"]: item for item in body["todo"]}
    assert by_key["pending_recharge"]["since"] is not None  # 最老待办工单时刻
    assert by_key["disabled_provider"]["action"]["href"] == "#/providers"
    assert by_key["provider_errors"]["action"]["href"] == "#/tasks?only_problem=1"
    assert by_key["low_balance"]["action"]["href"] == "#/users"


def test_todos_not_triggered_when_below_threshold(client, admin_headers, session_factory):
    """每类都不满足条件时，待办必须为空（不制造噪音）。"""
    now = _utcnow()
    win = _window1d(now)
    in_window = win["start"] + timedelta(hours=6, minutes=5)

    with session_factory() as s:
        rich = User(account="rich", password_hash="x", role="user", credits=5000, status="active")
        s.add(rich)
        owner, canvas = _seed_owner(s)
        # 同错误码只失败 2 次（< 3，不报）
        s.add_all(
            [
                _task(owner, canvas, status="failed", created_at=in_window, error_code="provider_timeout")
                for _ in range(2)
            ]
        )
        # 卡死判定差一点：只过去 5 分钟
        s.add(
            _task(
                owner,
                canvas,
                status="running",
                created_at=now - timedelta(minutes=5),
                finished_at=None,
            )
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()

    assert body["todo"] == []
    assert body["funnel"][0]["count"] == 3  # 3 个任务确实在窗口里，只是不构成待办


# ---------------------------------------------------------------- 忽略 / 恢复


def test_dismiss_hides_todo_and_expires_after_ttl(client, admin_headers, session_factory):
    with session_factory() as s:
        s.add(Provider(name="down", adapter="openai_compatible", base_url="http://x", enabled=False))
        s.commit()

    before = client.get("/api/admin/dashboard/summary", headers=admin_headers).json()
    assert "disabled_provider" in {item["key"] for item in before["todo"]}

    r = client.post(
        "/api/admin/dashboard/todos/dismiss",
        json={"key": "disabled_provider"},
        headers=admin_headers,
    )
    assert r.status_code == 200
    assert r.json()["ok"] is True
    assert r.json()["ttl_days"] == 7

    after = client.get("/api/admin/dashboard/summary", headers=admin_headers).json()
    assert "disabled_provider" not in {item["key"] for item in after["todo"]}

    # 「已忽略」抽屉能列出来（未过期）
    listed = client.get("/api/admin/dashboard/todos/dismissed", headers=admin_headers).json()
    entry = [item for item in listed["dismissed"] if item["key"] == "disabled_provider"][0]
    assert entry["expired"] is False
    assert entry["by"] == "root"
    assert entry["until"] is not None

    # 把 until 改到过去 = 模拟 7 天到期 → 待办自动回来（无需 job 清理）
    with session_factory() as s:
        from app.models import AppSetting

        stale = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        row = s.get(AppSetting, "dashboard_todos_dismissed")
        row.value = '{"disabled_provider": {"until": "%s", "by": "root"}}' % stale
        s.commit()

    back = client.get("/api/admin/dashboard/summary", headers=admin_headers).json()
    assert "disabled_provider" in {item["key"] for item in back["todo"]}

    # 恢复接口：过期条目还留在存储里 → 第一次 restore 把它清掉(True)，之后再 restore 就是 False
    assert (
        client.post(
            "/api/admin/dashboard/todos/restore",
            json={"key": "disabled_provider"},
            headers=admin_headers,
        ).json()["restored"]
        is True
    )
    assert (
        client.post(
            "/api/admin/dashboard/todos/restore",
            json={"key": "disabled_provider"},
            headers=admin_headers,
        ).json()["restored"]
        is False
    )
    client.post(
        "/api/admin/dashboard/todos/dismiss",
        json={"key": "disabled_provider"},
        headers=admin_headers,
    )
    assert (
        client.post(
            "/api/admin/dashboard/todos/restore",
            json={"key": "disabled_provider"},
            headers=admin_headers,
        ).json()["restored"]
        is True
    )


def test_dismiss_accepts_todo_id_alias(client, admin_headers):
    """前端早期命名 ``todo_id`` 也接受（同一语义）。"""
    r = client.post(
        "/api/admin/dashboard/todos/dismiss",
        json={"todo_id": "stuck_tasks"},
        headers=admin_headers,
    )
    assert r.status_code == 200
    assert r.json()["key"] == "stuck_tasks"


def test_dismiss_requires_key(client, admin_headers):
    r = client.post("/api/admin/dashboard/todos/dismiss", json={}, headers=admin_headers)
    assert r.status_code == 422
    assert r.json()["code"] == "missing_key"


def test_dismiss_rejects_unknown_key(client, admin_headers):
    """拼错的 key 直接 422，不许污染 app_settings 里的忽略列表。"""
    r = client.post(
        "/api/admin/dashboard/todos/dismiss", json={"key": "nope"}, headers=admin_headers
    )
    assert r.status_code == 422
    assert r.json()["code"] == "unknown_key"
    assert "stuck_tasks" in r.json()["allowed"]


# ---------------------------------------------------------------- 权限与旧接口


def test_non_admin_forbidden(client, plain_headers):
    assert client.get("/api/admin/dashboard/summary", headers=plain_headers).status_code == 403
    assert (
        client.post(
            "/api/admin/dashboard/todos/dismiss",
            json={"key": "stuck_tasks"},
            headers=plain_headers,
        ).status_code
        == 403
    )
    assert (
        client.get("/api/admin/dashboard/todos/dismissed", headers=plain_headers).status_code == 403
    )


def test_old_overview_endpoint_unchanged(client, admin_headers):
    """旧接口不动：结构里仍然是 alerts / today 这些老字段。"""
    r = client.get("/api/admin/overview", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    # 旧结构原样：todo / health / money / users / issues，且没有新接口的 kpis/funnel
    assert set(body) == {"todo", "health", "money", "users", "issues"}
    assert set(body["todo"]) == {
        "pending_recharges",
        "low_balance_users",
        "disabled_models",
        "disabled_providers",
    }
    assert set(body["health"]) >= {"today_tasks", "tasks_delta", "today_failed", "fail_rate"}
    assert "kpis" not in body and "funnel" not in body


def test_invalid_window_rejected(client, admin_headers):
    assert client.get("/api/admin/dashboard/summary?window=2d", headers=admin_headers).status_code == 422


# ---------------------------------------------------------------- 排行


def test_row_limit_truncation_is_flagged(client, admin_headers, session_factory, monkeypatch):
    """超过逐行上限时不能假装数据完整：必须在响应里标注 truncated。"""
    from app.routers import admin_dashboard as dash

    now = _utcnow()
    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add_all(
            [
                _task(user, canvas, status="succeeded", created_at=now - timedelta(minutes=30 + i))
                for i in range(5)
            ]
        )
        s.commit()

    monkeypatch.setattr(dash, "ROW_LIMIT", 2)
    body = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers).json()

    assert body["series"]["truncated"] is True
    # 只聚合前 2 行，别装作统计了 5 个任务
    assert body["kpis"]["tasks"]["value"] == 2


def test_top_models_and_providers(client, admin_headers, session_factory):
    now = _utcnow()
    win = _window1d(now)
    t = win["start"] + timedelta(hours=7, minutes=5)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        s.add_all(
            [
                _task(user, canvas, model_id="good", provider="pa", status="succeeded", created_at=t),
                _task(user, canvas, model_id="good", provider="pa", status="succeeded", created_at=t),
                _task(
                    user,
                    canvas,
                    model_id="bad",
                    provider="pb",
                    status="failed",
                    created_at=t,
                    error_code="provider_error",
                ),
                _task(
                    user,
                    canvas,
                    model_id="bad",
                    provider="pb",
                    status="succeeded",
                    created_at=t,
                ),
                _task(user, canvas, model_id="bad", provider="pb", status="succeeded", created_at=t),
            ]
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary", headers=admin_headers).json()

    models = {row["model_id"]: row for row in body["top_models"]}
    assert models["bad"]["tasks"] == 3
    assert models["bad"]["failed"] == 1
    assert models["bad"]["fail_rate"] == 0.3333
    assert models["good"]["fail_rate"] == 0.0
    assert models["good"]["spend_credits"] == 20  # 两个成功任务 × 10

    providers = {row["provider"]: row for row in body["top_providers"]}
    assert providers["pb"]["tasks"] == 3
    assert providers["pa"]["p95_ms"] == 5000
    # 裸值是历史 adapter 名、providers 表里没有对应行 ⇒ 原样展示，不硬编「未命名供应商」
    assert providers["pb"]["provider_name"] == "pb"
    assert providers["pb"]["provider_id"] is None
    assert providers["pb"]["adapter"] is None
    assert providers["pb"]["enabled"] is None


def test_rankings_return_provider_names(client, admin_headers, session_factory):
    """榜单要给人看得懂的名字：UUID → Provider.name，缺失时按固定回退规则。

    `Task.provider` 存的是 `str(model.provider_id or model.provider)`，
    所以真实库里就是供应商 UUID；页面直接展示就是一串短 ID（用户报的 bug）。
    """
    now = _utcnow()
    win = _window1d(now)
    t = win["start"] + timedelta(hours=5, minutes=1)
    ghost_id = "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b"

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        named = Provider(
            name="上海 InternAI", adapter="sapiens", base_url="http://a", enabled=False
        )
        blank = Provider(name="   ", adapter="chat_completions", base_url="http://b", enabled=True)
        adapter_named = Provider(
            name="老张中转", adapter="laozhang", base_url="http://c", enabled=True
        )
        s.add_all([named, blank, adapter_named])
        s.flush()
        named_id, blank_id = str(named.id), str(blank.id)

        s.add_all(
            [
                # UUID 能对上 Provider 行（有名字 + adapter + enabled）
                _task(
                    user, canvas, model_id="intern-image", provider=named_id, status="succeeded",
                    created_at=t,
                ),
                _task(
                    user, canvas, model_id="intern-image", provider=named_id, status="failed",
                    created_at=t, error_code="provider_error",
                ),
                # UUID 能对上 Provider 行，但表里名字是空白
                _task(
                    user, canvas, model_id="blank-model", provider=blank_id, status="succeeded",
                    created_at=t,
                ),
                # 历史上 provider_id 为空，落的是 adapter 名，providers 表里有这一行
                _task(
                    user, canvas, model_id="laozhang-video", provider="laozhang", status="succeeded",
                    created_at=t,
                ),
                # UUID 在 providers 表里查不到（供应商被删）
                _task(
                    user, canvas, model_id="ghost-model", provider=ghost_id, status="succeeded",
                    created_at=t,
                ),
            ]
        )
        s.commit()

    body = client.get("/api/admin/dashboard/summary", headers=admin_headers).json()

    providers = {row["provider"]: row for row in body["top_providers"]}
    # 1) 有名字：直接用 Provider.name，并补上 id/adapter/enabled
    intern = providers[named_id]
    assert intern["provider_name"] == "上海 InternAI"
    assert intern["provider_id"] == named_id
    assert intern["adapter"] == "sapiens"
    assert intern["enabled"] is False
    assert intern["tasks"] == 2
    assert intern["failed"] == 1
    # 2) 表里名字空白：兜底成「未命名供应商(前 8 位)」
    assert providers[blank_id]["provider_name"] == f"未命名供应商({blank_id[:8]})"
    assert providers[blank_id]["adapter"] == "chat_completions"
    assert providers[blank_id]["enabled"] is True
    # 3) 历史 adapter 裸值：能通过 adapter 别名解析到真人名字
    assert providers["laozhang"]["provider_name"] == "老张中转"
    assert providers["laozhang"]["provider_id"] == str(adapter_named.id)
    # 4) Provider 已被删除：provider_id 保留、名字兜底，前端不用自己截 UUID
    ghost = providers[ghost_id]
    assert ghost["provider_name"] == f"未命名供应商({ghost_id[:8]})"
    assert ghost["provider_id"] == ghost_id
    assert ghost["adapter"] is None
    assert ghost["enabled"] is None

    models = {row["model_id"]: row for row in body["top_models"]}
    assert models["intern-image"]["provider_name"] == "上海 InternAI"
    assert models["intern-image"]["provider_id"] == named_id
    assert models["intern-image"]["provider"] == named_id  # 裸值保留，旧前端不炸
    assert models["blank-model"]["provider_name"] == f"未命名供应商({blank_id[:8]})"
    assert models["laozhang-video"]["provider_name"] == "老张中转"
    assert models["ghost-model"]["provider_name"] == f"未命名供应商({ghost_id[:8]})"
    # 旧字段一个都不能少
    for row in body["top_providers"]:
        for field in ("provider", "tasks", "succeeded", "failed", "fail_rate", "p95_ms", "spend_credits"):
            assert field in row


# ---------------------------------------------------------------- 性能


def test_summary_perf_50k_tasks(client, admin_headers, session_factory):
    """5 万行窗口内数据的聚合耗时（P95 目标 < 300ms）。

    只断言「跑得完且数字对」，耗时**打印出来**作为证据，不当成硬阈值——
    机器负载会浮动，把 300ms 写成断言会让用例变成随机失败源。
    """
    now = _utcnow()
    win = _window1d(now)
    # 造数留在窗口内侧：1d 窗口按当前整点向前推，跨整点时窗口下界会前移 1 小时，
    # 贴边造的数据会掉出窗口（曾在本机 22:59→23:00 跨点跑挂过）。留 2 小时余量。
    start = win["start"] + timedelta(hours=2)

    with session_factory() as s:
        user, canvas = _seed_owner(s)
        rows = []
        for i in range(50_000):
            rows.append(
                {
                    "id": uuid.uuid4(),
                    "node_id": f"n{i % 50}",
                    "canvas_id": canvas.id,
                    "user_id": user.id,
                    "model_id": f"model-{i % 12}",
                    "provider": f"prov-{i % 4}",
                    "params_json": "{}",
                    "status": "failed" if i % 10 == 0 else "succeeded",
                    "wallet": "paid",
                    "credit_cost": 10,
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "latency_ms": 1000 + (i % 9000),
                    "created_at": _as_stored(start + timedelta(seconds=(i % 14400))),
                    "phase": "queued",
                    "attempt": 0,
                }
            )
        s.execute(insert(Task), rows)
        s.commit()

    timings = []
    for _ in range(5):
        began = time.perf_counter()
        r = client.get("/api/admin/dashboard/summary?window=1d", headers=admin_headers)
        timings.append((time.perf_counter() - began) * 1000)
        assert r.status_code == 200

    body = r.json()
    assert body["kpis"]["tasks"]["value"] == 50_000
    assert len(body["top_models"]) == 12
    assert len(body["top_providers"]) == 4
    steady = sorted(timings[1:])  # 第一次含查询缓存冷启动，单列出来
    print(
        "\n[perf] dashboard/summary 5 万任务（24h 窗口）耗时(ms)："
        + ", ".join(f"{ms:.1f}" for ms in timings)
        + f" | 冷启动 {timings[0]:.1f}ms | 稳态最快 {steady[0]:.1f}ms / 中位 {steady[len(steady)//2]:.1f}ms"
    )
    # 只兜住「数量级回归」（比如误加全表扫描）；300ms 目标用实测值汇报，不写成断言，
    # 避免机器负载波动把用例变成随机失败源。
    assert steady[0] < 2000
