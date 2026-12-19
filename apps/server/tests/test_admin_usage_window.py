"""用量页：时间窗 / 环比 / 空窗口回落 / 占比 / Top / 月度预算。

这一组钉的是**页面口径**，不是内部实现：

- ``window`` 取代裸 ``days``（旧的 ``days=N`` 仍要能用）；
- ``totals.prev`` 是上一等长窗口的同指标，环比由前端算（后端只给事实）；
- ``fail_rate`` 在 0 次调用时是 ``null``——绝不再拿 100% 冒充"全成功"；
- 窗口内没有调用时自动回落 7d → 30d → 90d → 全部，并在 ``meta.fallback_from``
  点明是从哪个空窗口回落的（页面据此提示"近 7 天没有调用，已显示近 30 天"）；
- ``share_pct`` 按花费占比；全站花费为 0（纯免费额度）时退化为按请求占比，
  两种情况下合计都 ≈ 100，进度条不会全空；
- ``top_users`` / ``errors`` 各 Top 10 并按积分 / 次数降序；
- 月度预算存 ``app_settings``（不建表不加列），``projected_cny`` 按当月日均外推；
- 非 admin 一律 403。

时间窗按 Asia/Shanghai 的自然日切，所以造数据一律用"今天往前 N 天"的相对时间。
"""

import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from app.config import settings
from app.models import Canvas, Project, Task, User

TZ = ZoneInfo("Asia/Shanghai")


@pytest.fixture()
def admin_headers(client, session_factory):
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


@pytest.fixture()
def user_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "plain", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "plain", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _register(client, session_factory, account: str) -> uuid.UUID:
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        return s.query(User).filter(User.account == account).one().id


def _make_user(session_factory, account: str) -> uuid.UUID:
    """直接建用户：注册接口有按 host 的限流，批量造 Top10 数据会被 429 挡住。"""
    from app.security import hash_password

    with session_factory() as s:
        u = User(account=account, password_hash=hash_password("secret123"))
        s.add(u)
        s.commit()
        return u.id


def _task(
    session_factory,
    uid,
    *,
    days_ago: float = 0,
    credits: int = 0,
    status: str = "succeeded",
    model_id: str = "m-text",
    wallet: str = "paid",
    latency: int = 0,
    error_code: str | None = None,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
) -> None:
    """按"今天往前 N 天"造一条任务，时间口径与窗口一致（UTC 存储）。"""
    created = datetime.now(timezone.utc) - timedelta(days=days_ago)
    with session_factory() as s:
        canvas = s.query(Canvas).join(Project, Project.id == Canvas.project_id).filter(Project.owner_id == uid).first()
        if canvas is None:
            proj = Project(owner_id=uid, name="用量测试项目")
            s.add(proj)
            s.flush()
            canvas = Canvas(project_id=proj.id, name="用量测试画布")
            s.add(canvas)
            s.flush()
        s.add(
            Task(
                node_id=f"n-{uuid.uuid4().hex[:8]}",
                canvas_id=canvas.id,
                user_id=uid,
                model_id=model_id,
                status=status,
                wallet=wallet,
                credit_cost=credits,
                latency_ms=latency,
                error_code=error_code,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                created_at=created,
            )
        )
        s.commit()


def _usage(client, headers, **params):
    resp = client.get("/api/admin/usage", params=params, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


# --------------------------------------------------------------- window / days


def test_window_names_and_legacy_days_agree(client, admin_headers, session_factory):
    """window=7d 与旧的 days=7 命中同一段时间、同一个实际窗口。"""
    uid = _register(client, session_factory, "warm")
    _task(session_factory, uid, days_ago=1, credits=10)

    new = _usage(client, admin_headers, window="7d")
    old = _usage(client, admin_headers, days=7)
    assert new["meta"]["window"] == "7d"
    assert new["meta"]["actual_window"] == "7d"
    assert new["meta"]["timezone"] == "Asia/Shanghai"
    assert new["meta"]["fallback_from"] is None
    assert new["range_days"] == 7 and old["range_days"] == 7
    assert new["totals"]["tasks"] == old["totals"]["tasks"] == 1
    assert new["meta"]["date_from"] == old["meta"]["date_from"]
    assert new["meta"]["date_to"] == old["meta"]["date_to"]


def test_invalid_window_is_400(client, admin_headers):
    resp = client.get("/api/admin/usage?window=42d", headers=admin_headers)
    assert resp.status_code == 400
    assert resp.json()["code"] == "invalid_window"


def test_custom_window_requires_both_dates(client, admin_headers):
    resp = client.get("/api/admin/usage?window=custom", headers=admin_headers)
    assert resp.status_code == 400
    assert resp.json()["code"] == "invalid_range"


# --------------------------------------------------------------- 环比 / 失败率


def test_fail_rate_is_null_when_no_calls(client, admin_headers):
    """0 次调用：fail_rate / success_rate 都是 null，不再显示"成功率 100%"。"""
    body = _usage(client, admin_headers, window="7d")
    assert body["totals"]["tasks"] == 0
    assert body["totals"]["fail_rate"] is None
    assert body["totals"]["success_rate"] is None
    assert body["totals"]["has_data"] is False
    assert body["totals"]["prev"]["tasks"] == 0
    assert body["totals"]["prev"]["fail_rate"] is None


def test_prev_uses_the_same_length_window_before(client, admin_headers, session_factory):
    """prev = 紧挨着当前窗口之前的等长窗口。"""
    uid = _register(client, session_factory, "delta")
    # 当前 7 天：2 次（1 失败）
    _task(session_factory, uid, days_ago=0, credits=10)
    _task(session_factory, uid, days_ago=1, credits=5, status="failed", error_code="upstream_500")
    # 上一等长窗口（第 7~13 天前）：1 次成功
    _task(session_factory, uid, days_ago=9, credits=7)

    body = _usage(client, admin_headers, window="7d")
    totals = body["totals"]
    assert totals["tasks"] == 2 and totals["failed"] == 1
    assert totals["fail_rate"] == 0.5
    assert totals["credits"] == 15
    assert totals["prev"]["tasks"] == 1
    assert totals["prev"]["failed"] == 0
    assert totals["prev"]["credits"] == 7
    assert totals["prev"]["has_data"] is True
    # 环比由前端算：(15 - 7) / 7
    assert round((totals["credits"] - totals["prev"]["credits"]) / totals["prev"]["credits"], 4) == round(
        8 / 7, 4
    )


def test_series_fields_per_day_and_per_hour(client, admin_headers, session_factory):
    """series 带 requests/failed/tokens/credits；今天窗口按小时分桶。"""
    uid = _register(client, session_factory, "series")
    _task(session_factory, uid, days_ago=0, credits=4, prompt_tokens=10, completion_tokens=20)

    day = _usage(client, admin_headers, window="7d")
    assert day["meta"]["grain"] == "day"
    today_bucket = [d for d in day["series"] if d["requests"]]
    assert len(today_bucket) == 1
    row = today_bucket[0]
    assert row["date"].count("-") == 2 and len(row["date"]) == 10
    assert row["requests"] == 1 and row["failed"] == 0 and row["succeeded"] == 1
    assert row["tokens"] == 30 and row["credits"] == 4
    # 兼容字段仍在（旧前端读 daily / tasks / total_tokens）
    assert day["daily"] == day["series"]
    assert row["total_tokens"] == 30

    hour = _usage(client, admin_headers, window="today")
    assert hour["meta"]["grain"] == "hour"
    assert len(hour["series"]) >= 1
    assert ":" in hour["series"][-1]["date"]


# --------------------------------------------------------------- 空窗口回落


def test_empty_window_falls_back_to_larger_window(client, admin_headers, session_factory):
    """近 7 天没有调用 → 自动显示近 30 天，并标注是从 7d 回落的。"""
    uid = _register(client, session_factory, "old")
    _task(session_factory, uid, days_ago=20, credits=30)

    body = _usage(client, admin_headers, window="7d")
    assert body["meta"]["window"] == "7d"
    assert body["meta"]["fallback_from"] == "7d"
    assert body["meta"]["actual_window"] == "30d"
    assert body["totals"]["has_data"] is True
    assert body["totals"]["tasks"] == 1
    # 回落后 range_days 报实际窗口，前端据此写"已显示近 30 天"
    assert body["range_days"] == 30

    # 同一个库用 30d 直接查：结果一致，且没有回落标注
    direct = _usage(client, admin_headers, window="30d")
    assert direct["meta"]["fallback_from"] is None
    assert direct["totals"]["tasks"] == body["totals"]["tasks"]


def test_fallback_chain_reaches_all_when_every_named_window_is_empty(
    client, admin_headers, session_factory
):
    """7d/30d/90d 都空 → 回落到"全部"。"""
    uid = _register(client, session_factory, "ancient")
    _task(session_factory, uid, days_ago=150, credits=3)

    body = _usage(client, admin_headers, window="7d")
    assert body["meta"]["actual_window"] == "all"
    assert body["meta"]["fallback_from"] == "7d"
    assert body["totals"]["tasks"] == 1


def test_custom_window_never_falls_back(client, admin_headers, session_factory):
    """自定义范围是用户明确要的，空了就报空，不许偷换成别的窗口。"""
    uid = _register(client, session_factory, "custom")
    _task(session_factory, uid, days_ago=1, credits=1)
    days_from = (datetime.now(timezone.utc) - timedelta(days=40)).date().isoformat()
    days_to = (datetime.now(timezone.utc) - timedelta(days=30)).date().isoformat()

    body = _usage(
        client, admin_headers, window="custom", date_from=days_from, date_to=days_to
    )
    assert body["meta"]["actual_window"] == "custom"
    assert body["meta"]["fallback_from"] is None
    assert body["meta"]["date_from"] == days_from
    assert body["meta"]["date_to"] == days_to
    assert body["totals"]["has_data"] is False
    assert body["totals"]["fail_rate"] is None


# --------------------------------------------------------------- 占比 / P95


def test_share_pct_sums_to_about_100(client, admin_headers, session_factory):
    """按花费占比，合计 ≈ 100（进度条不会缩成一条线）。"""
    uid = _register(client, session_factory, "sharer")
    for model_id, credits in (("m-a", 50), ("m-b", 30), ("m-c", 20)):
        _task(session_factory, uid, days_ago=1, credits=credits, model_id=model_id)

    body = _usage(client, admin_headers, window="7d")
    assert body["share_basis"] == "credits"
    by_model = {m["model"]: m for m in body["by_model"]}
    assert by_model["m-a"]["share_pct"] == 50.0
    assert by_model["m-b"]["share_pct"] == 30.0
    assert abs(sum(m["share_pct"] for m in body["by_model"]) - 100) < 0.5
    assert abs(sum(p["share_pct"] for p in body["by_provider"]) - 100) < 0.5


def test_free_only_traffic_falls_back_to_request_share(client, admin_headers, session_factory):
    """纯免费额度：花费为 0，占比退化按请求数，仍是 ≈ 100 而不是全 0。"""
    uid = _register(client, session_factory, "freebie")
    for _ in range(3):
        _task(session_factory, uid, days_ago=1, credits=3, wallet="free", model_id="m-free")
    _task(session_factory, uid, days_ago=1, credits=1, wallet="free", model_id="m-other")

    body = _usage(client, admin_headers, window="7d")
    assert body["totals"]["credits"] == 0
    assert body["share_basis"] == "tasks"
    by_model = {m["model"]: m for m in body["by_model"]}
    assert by_model["m-free"]["share_pct"] == 75.0
    assert by_model["m-other"]["share_pct"] == 25.0
    assert abs(sum(m["share_pct"] for m in body["by_model"]) - 100) < 0.5


def test_p95_and_fail_rate_per_model_and_provider(client, admin_headers, session_factory):
    """P95 用最近秩法，失败率按行算；供应商行是模型行的汇总。"""
    uid = _register(client, session_factory, "latency")
    for latency in (100, 200, 300, 400, 5000):
        _task(session_factory, uid, days_ago=1, credits=2, model_id="m-slow", latency=latency)
    _task(
        session_factory,
        uid,
        days_ago=1,
        credits=2,
        model_id="m-slow",
        status="failed",
        error_code="timeout",
        latency=1000,
    )

    body = _usage(client, admin_headers, window="7d")
    row = next(m for m in body["by_model"] if m["model"] == "m-slow")
    assert row["tasks"] == 6 and row["failed"] == 1
    assert row["fail_rate"] == round(1 / 6, 4)
    assert row["p95_ms"] == 5000  # 6 个样本，ceil(0.95*6)=6 → 最大值
    provider = body["by_provider"][0]
    assert provider["tasks"] == 6
    assert provider["p95_ms"] == row["p95_ms"]


# --------------------------------------------------------------- Top 用户 / 错误码


def test_top_users_sorted_by_credits_and_capped(client, admin_headers, session_factory):
    """Top 用户按积分降序，最多 10 行，占比合计 ≈ 100。"""
    for name, credits in (("u-a", 30), ("u-b", 50), ("u-c", 20)):
        _task(session_factory, _make_user(session_factory, name), days_ago=1, credits=credits)

    body = _usage(client, admin_headers, window="7d")
    top = body["top_users"]
    assert [u["account"] for u in top] == ["u-b", "u-a", "u-c"]
    assert top[0]["credits"] == 50
    assert top[0]["share_pct"] == 50.0
    assert abs(sum(u["share_pct"] for u in top) - 100) < 0.5
    assert len(top) <= 10


def test_top_users_is_capped_at_ten(client, admin_headers, session_factory):
    for i in range(12):
        uid = _make_user(session_factory, f"bulk-{i}")
        _task(session_factory, uid, days_ago=1, credits=i + 1)

    top = _usage(client, admin_headers, window="7d")["top_users"]
    assert len(top) == 10
    assert [u["credits"] for u in top] == list(range(12, 2, -1))


def test_errors_sorted_by_count_with_share(client, admin_headers, session_factory):
    """错误码按次数降序，占比是"占失败总数的比例"。"""
    uid = _register(client, session_factory, "errs")
    for _ in range(3):
        _task(session_factory, uid, days_ago=1, status="failed", error_code="upstream_500")
    _task(session_factory, uid, days_ago=1, status="failed", error_code="timeout")
    _task(session_factory, uid, days_ago=1, status="succeeded")

    body = _usage(client, admin_headers, window="7d")
    assert body["totals"]["failed"] == 4
    assert [e["error_code"] for e in body["errors"]] == ["upstream_500", "timeout"]
    assert body["errors"][0]["count"] == 3
    assert body["errors"][0]["share_pct"] == 75.0
    assert body["errors"][1]["share_pct"] == 25.0


# --------------------------------------------------------------- 月度预算


def test_budget_is_null_until_set(client, admin_headers, session_factory):
    uid = _register(client, session_factory, "budget0")
    _task(session_factory, uid, days_ago=0, credits=200)

    resp = client.get("/api/admin/usage/budget", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["monthly_cny"] is None
    assert body["used_cny"] is None
    assert body["pct"] is None
    assert body["projected_cny"] is None
    local_today = datetime.now(timezone.utc).astimezone(TZ).date()
    assert body["month"] == f"{local_today.year:04d}-{local_today.month:02d}"

    usage = _usage(client, admin_headers, window="today")
    assert usage["budget"]["monthly_cny"] is None


def test_budget_set_get_and_projection(client, admin_headers, session_factory):
    """设置预算后：已用、百分比、按当月日均外推的月底预计都要对。"""
    uid = _register(client, session_factory, "budget1")
    _task(session_factory, uid, days_ago=0, credits=200)  # 200 积分 = ¥2.00

    put = client.put(
        "/api/admin/usage/budget", json={"monthly_cny": 100}, headers=admin_headers
    )
    assert put.status_code == 200, put.text
    body = put.json()
    used = round(200 * settings.credit_cny, 2)
    assert body["monthly_cny"] == 100.0
    assert body["used_cny"] == used
    assert body["pct"] == round(used / 100 * 100, 1)

    # 月底预计 = 当月已用 / 已过天数 × 当月天数（时区与窗口一致：Asia/Shanghai）
    from calendar import monthrange

    local_today = datetime.now(timezone.utc).astimezone(TZ).date()
    days_in_month = monthrange(local_today.year, local_today.month)[1]
    expected = round(used / local_today.day * days_in_month, 2)
    assert body["projected_cny"] in {expected, round(used / (local_today.day + 1) * days_in_month, 2)}

    # 读回来一致（存 app_settings，不建表）
    got = client.get("/api/admin/usage/budget", headers=admin_headers).json()
    assert got["monthly_cny"] == 100.0
    assert got["used_cny"] == used

    usage = _usage(client, admin_headers, window="today")
    assert usage["budget"]["monthly_cny"] == 100.0
    assert usage["budget"]["used_cny"] == used

    # 清空
    cleared = client.put(
        "/api/admin/usage/budget", json={"monthly_cny": None}, headers=admin_headers
    ).json()
    assert cleared["monthly_cny"] is None


def test_budget_rejects_negative(client, admin_headers):
    resp = client.put(
        "/api/admin/usage/budget", json={"monthly_cny": -1}, headers=admin_headers
    )
    assert resp.status_code == 422


# --------------------------------------------------------------- 权限


def test_non_admin_forbidden(client, user_headers):
    assert client.get("/api/admin/usage?window=7d", headers=user_headers).status_code == 403
    assert client.get("/api/admin/usage/budget", headers=user_headers).status_code == 403
    assert (
        client.put(
            "/api/admin/usage/budget", json={"monthly_cny": 10}, headers=user_headers
        ).status_code
        == 403
    )
