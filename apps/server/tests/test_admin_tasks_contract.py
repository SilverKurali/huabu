"""任务日志契约端点 ``/api/admin/tasks`` 与 ``/summary`` 的行为用例。

背景（为什么需要这些断言）：任务表每生成一次至少 1 行，老接口是
``ORDER BY created_at DESC`` + OFFSET + 独立 ``COUNT(*)``，行数一多就每次开页面
全表走一遍。这里验四件不能退让的事：

1. **默认时间窗**：不传参数就是近 7 天（Asia/Shanghai），响应回显实际窗口；
   ``window=all`` 仍然显式可选；
2. **游标翻页不重不漏**：逐页拿完，id 集合必须与一次性全量完全一致；
3. **``total`` 是有上限估算**：超过上限返回 ``total_capped=true``（这里把上限
   monkeypatch 成 2 来验，不造假 10 万行数据）；
4. **``only_problem`` 与新增筛选/汇总**的命中与不命中两侧都对。

全部使用内存临时库 + 直接 INSERT 夹具，不碰演示库、不调供应商。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app import admin_listing
from app.models import Canvas, CanvasNode, Ledger, Project, Task, User


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def make_admin(client, session_factory, account="root"):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        user = s.query(User).filter(User.account == account).one()
        user.role = "admin"
        user.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def admin_headers(client, session_factory):
    return make_admin(client, session_factory)


@pytest.fixture()
def task_factory(client, session_factory):
    """建用户/项目/画布/节点一次，然后按需塞任务行。"""

    def _make(*, status="succeeded", model_id="gpt-x", provider="p1", wallet="paid",
              credit_cost=10, created_at=None, latency_ms=0, error_code=None,
              error_message=None, phase="queued", finished_at=None, account="zoe"):
        with session_factory() as s:
            user = s.query(User).filter(User.account == account).one_or_none()
            if user is None:
                user = User(account=account, password_hash="x", role="user", credits=0)
                s.add(user)
                s.flush()
            project = s.query(Project).filter(Project.owner_id == user.id).one_or_none()
            if project is None:
                project = Project(owner_id=user.id, name="p")
                s.add(project)
                s.flush()
            canvas = s.query(Canvas).filter(Canvas.project_id == project.id).one_or_none()
            if canvas is None:
                canvas = Canvas(project_id=project.id, name="c")
                s.add(canvas)
                s.flush()
            node_id = f"n-{uuid.uuid4().hex[:8]}"
            s.add(CanvasNode(id=node_id, canvas_id=canvas.id, kind="text", title="n"))
            task = Task(
                node_id=node_id,
                canvas_id=canvas.id,
                user_id=user.id,
                model_id=model_id,
                provider=provider,
                status=status,
                wallet=wallet,
                credit_cost=credit_cost,
                created_at=created_at or _utcnow(),
                latency_ms=latency_ms,
                error_code=error_code,
                error_message=error_message,
                phase=phase,
                finished_at=finished_at,
            )
            s.add(task)
            s.commit()
            return task.id

    return _make


# --------------------------------------------------------------------------- #
# 权限与形状
# --------------------------------------------------------------------------- #


def test_tasks_requires_admin(client, auth_headers):
    assert client.get("/api/admin/tasks", headers=auth_headers).status_code == 403
    assert client.get("/api/admin/tasks").status_code == 401
    assert client.get("/api/admin/tasks/summary", headers=auth_headers).status_code == 403


def test_tasks_shape_has_cursor_and_window(client, admin_headers, task_factory):
    task_factory()
    body = client.get("/api/admin/tasks", headers=admin_headers).json()
    assert {
        "items", "total", "total_capped", "page", "size", "next_cursor",
        "window", "date_from", "date_to", "date_from_utc", "date_to_utc", "timezone",
    } <= body.keys()
    assert body["window"] == "7d"
    assert body["total_capped"] is False
    item = body["items"][0]
    assert {
        "id", "user_id", "account", "model_id", "model_uid", "provider", "phase",
        "wallet", "status", "credit_cost", "error_code", "error_message",
        "created_at", "finished_at", "latency_ms", "asset_id",
    } <= item.keys()
    assert item["provider"] == "p1"
    assert item["phase"] == "queued"


# --------------------------------------------------------------------------- #
# 默认时间窗
# --------------------------------------------------------------------------- #


def test_default_window_is_last_seven_days(client, admin_headers, task_factory):
    fresh = task_factory(created_at=_utcnow() - timedelta(days=1))
    stale = task_factory(created_at=_utcnow() - timedelta(days=40))

    body = client.get("/api/admin/tasks", headers=admin_headers).json()
    ids = {item["id"] for item in body["items"]}
    assert str(fresh) in ids
    assert str(stale) not in ids, "40 天前的任务不该出现在默认窗口里"
    assert body["total"] == 1

    everything = client.get("/api/admin/tasks?window=all", headers=admin_headers).json()
    all_ids = {item["id"] for item in everything["items"]}
    assert everything["window"] == "all"
    assert {str(fresh), str(stale)} <= all_ids
    assert everything["total"] == 2


def test_explicit_date_range_and_window_conflict(client, admin_headers, task_factory):
    task_factory(created_at=_utcnow() - timedelta(days=3))
    r = client.get(
        "/api/admin/tasks?window=all&date_from=2026-01-01", headers=admin_headers
    )
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_filter"

    r = client.get(
        "/api/admin/tasks?date_from=2026-11-01&date_to=2026-11-30", headers=admin_headers
    )
    assert r.status_code == 200
    assert r.json()["window"] == "custom"


def test_bad_date_is_400(client, admin_headers):
    r = client.get("/api/admin/tasks?date_from=abc", headers=admin_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_filter"


# --------------------------------------------------------------------------- #
# 游标翻页：不重不漏
# --------------------------------------------------------------------------- #


def test_cursor_paging_covers_every_row_exactly_once(client, admin_headers, task_factory):
    base = _utcnow() - timedelta(hours=6)
    # 故意让两条 created_at 完全相同：证明"复合游标"用 id 兜底，不会漏行
    created = [
        task_factory(created_at=base + timedelta(minutes=i)) for i in range(5)
    ]
    created.append(task_factory(created_at=base + timedelta(minutes=1)))

    seen: list[str] = []
    cursor = None
    pages = 0
    while True:
        params = {"size": 2}
        if cursor:
            params["cursor"] = cursor
        body = client.get("/api/admin/tasks", headers=admin_headers, params=params).json()
        seen.extend(item["id"] for item in body["items"])
        pages += 1
        cursor = body["next_cursor"]
        if not cursor:
            break
        assert pages < 10, "翻页没有收敛，游标可能没有推进"

    assert len(seen) == len(set(seen)), "同一个任务不能被翻到两次"
    assert set(seen) == {str(task_id) for task_id in created}, "所有任务都必须被翻到"
    assert pages == 3  # 6 行 / 每页 2 行：最后一页就是满的，不该再多一个空页


def test_legacy_page_param_still_works(client, admin_headers, task_factory):
    base = _utcnow() - timedelta(hours=6)
    for i in range(3):
        task_factory(created_at=base + timedelta(minutes=i))
    first = client.get("/api/admin/tasks?page=1&size=2", headers=admin_headers).json()
    last = client.get("/api/admin/tasks?page=2&size=2", headers=admin_headers).json()
    assert len(first["items"]) == 2 and len(last["items"]) == 1
    assert first["total"] == last["total"] == 3
    assert first["page"] == 1 and last["page"] == 2


# --------------------------------------------------------------------------- #
# 有上限的总数
# --------------------------------------------------------------------------- #


def test_total_is_capped_and_reported(client, admin_headers, task_factory, monkeypatch):
    for _ in range(3):
        task_factory()
    monkeypatch.setattr(admin_listing, "TOTAL_CAP", 2)
    monkeypatch.setattr(admin_listing, "_TOTAL_PROBE", 3)
    body = client.get("/api/admin/tasks", headers=admin_headers).json()
    assert body["total"] == 2
    assert body["total_capped"] is True


# --------------------------------------------------------------------------- #
# 筛选：命中与不命中
# --------------------------------------------------------------------------- #


def test_only_problem_selects_error_failed_and_slow(client, admin_headers, task_factory):
    ok = task_factory(status="succeeded", latency_ms=1_000)
    failed = task_factory(status="failed", error_code="provider_error")
    coded = task_factory(status="succeeded", error_code="rate_limited")
    slow = task_factory(status="succeeded", latency_ms=90_000)

    clean = client.get("/api/admin/tasks", headers=admin_headers).json()
    assert {str(ok), str(failed), str(coded), str(slow)} <= {
        item["id"] for item in clean["items"]
    }

    problems = client.get(
        "/api/admin/tasks?only_problem=1", headers=admin_headers
    ).json()
    ids = {item["id"] for item in problems["items"]}
    assert ids == {str(failed), str(coded), str(slow)}
    assert str(ok) not in ids
    assert problems["total"] == 3


def test_only_problem_threshold_is_configurable(client, admin_headers, task_factory):
    task_factory(status="succeeded", latency_ms=5_000)
    assert client.get("/api/admin/tasks?only_problem=1", headers=admin_headers).json()["total"] == 0
    body = client.get(
        "/api/admin/tasks?only_problem=1&slow_ms=1000", headers=admin_headers
    ).json()
    assert body["total"] == 1


def test_model_provider_phase_and_finished_filters(client, admin_headers, task_factory):
    a = task_factory(model_id="m-a", provider="p1", phase="queued", status="pending")
    b = task_factory(model_id="m-b", provider="p2", phase="submitted", status="running")
    c = task_factory(
        model_id="m-a", provider="p2", phase="finalizing", status="succeeded",
        finished_at=_utcnow(),
    )

    assert {i["id"] for i in client.get("/api/admin/tasks?model_id=m-a", headers=admin_headers).json()["items"]} == {str(a), str(c)}
    assert {i["id"] for i in client.get("/api/admin/tasks?provider=p2", headers=admin_headers).json()["items"]} == {str(b), str(c)}
    # phase 的三个人话别名
    assert {i["id"] for i in client.get("/api/admin/tasks?phase=queued", headers=admin_headers).json()["items"]} == {str(a)}
    assert {i["id"] for i in client.get("/api/admin/tasks?phase=running", headers=admin_headers).json()["items"]} == {str(b)}
    assert {i["id"] for i in client.get("/api/admin/tasks?phase=done", headers=admin_headers).json()["items"]} == {str(c)}
    # finished 两个方向
    assert {i["id"] for i in client.get("/api/admin/tasks?finished=1", headers=admin_headers).json()["items"]} == {str(c)}
    assert {i["id"] for i in client.get("/api/admin/tasks?finished=0", headers=admin_headers).json()["items"]} == {str(a), str(b)}


def test_phase_done_also_covers_terminal_statuses(client, admin_headers, task_factory):
    """「完成」按用户语义 = 这一单结束了，不只是队列相位走到 finalizing。

    真实库里终态任务常常停在 queued/submitting（失败在排队或提交阶段就结束了），
    若 done 只映射 finalizing，点「完成」会看到 0 条。
    """
    waiting = task_factory(phase="queued", status="pending")
    failed_in_queue = task_factory(phase="queued", status="failed", error_code="deadline_exceeded")
    finishing = task_factory(phase="finalizing", status="succeeded", finished_at=_utcnow())

    done = {i["id"] for i in client.get("/api/admin/tasks?phase=done", headers=admin_headers).json()["items"]}
    assert done == {str(failed_in_queue), str(finishing)}
    assert str(waiting) not in done


def test_unknown_phase_is_400(client, admin_headers):
    r = client.get("/api/admin/tasks?phase=whatever", headers=admin_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_filter"


def test_keyword_matches_account_model_and_error(client, admin_headers, task_factory):
    task_factory(model_id="gpt-x", account="zoe", status="succeeded")
    task_factory(model_id="wan-y", account="bob", status="failed", error_code="quota")
    assert client.get("/api/admin/tasks?q=zoe", headers=admin_headers).json()["total"] == 1
    assert client.get("/api/admin/tasks?q=wan-", headers=admin_headers).json()["total"] == 1
    assert client.get("/api/admin/tasks?q=quota", headers=admin_headers).json()["total"] == 1
    assert client.get("/api/admin/tasks?q=zzz", headers=admin_headers).json()["total"] == 0


# --------------------------------------------------------------------------- #
# 汇总
# --------------------------------------------------------------------------- #


def test_summary_counts_models_errors_and_latency(client, admin_headers, task_factory):
    now = _utcnow()
    task_factory(status="succeeded", model_id="m-a", latency_ms=1000, finished_at=now)
    task_factory(status="succeeded", model_id="m-a", latency_ms=2000, finished_at=now)
    task_factory(status="failed", model_id="m-b", latency_ms=3000, finished_at=now,
                 error_code="provider_error")
    task_factory(status="failed", model_id="m-b", latency_ms=4000, finished_at=now,
                 error_code="provider_error")
    task_factory(status="failed", model_id="m-b", latency_ms=5000, finished_at=now,
                 error_code="timeout")
    # 排队中的任务不算延迟样本（没有 finished_at / latency 0）
    task_factory(status="pending", model_id="m-a", latency_ms=0)

    body = client.get("/api/admin/tasks/summary", headers=admin_headers).json()
    assert body["window"] == "7d"
    assert body["status_counts"] == {"succeeded": 2, "failed": 3, "pending": 1}
    assert body["window_total"] == 6

    models = {row["model_id"]: row["count"] for row in body["model_counts"]}
    assert models == {"m-a": 3, "m-b": 3}
    assert len(body["model_counts"]) <= 20

    errors = {row["error_code"]: row["count"] for row in body["error_top"]}
    assert errors == {"provider_error": 2, "timeout": 1}
    assert len(body["error_top"]) <= 10

    latency = body["latency"]
    assert latency["sample"] == 5, "只有 finished_at 非空且 latency_ms>0 的才算样本"
    assert latency["p50_ms"] == 3000
    assert latency["p95_ms"] == 5000
    assert latency["method"]


def test_summary_respects_window(client, admin_headers, task_factory):
    task_factory(status="succeeded", created_at=_utcnow() - timedelta(days=30),
                 finished_at=_utcnow() - timedelta(days=30), latency_ms=1000)
    task_factory(status="failed", created_at=_utcnow() - timedelta(days=1))

    week = client.get("/api/admin/tasks/summary", headers=admin_headers).json()
    assert week["status_counts"] == {"failed": 1}

    whole = client.get(
        "/api/admin/tasks/summary?window=all", headers=admin_headers
    ).json()
    assert whole["status_counts"] == {"succeeded": 1, "failed": 1}


def test_summary_empty_window_is_all_zero(client, admin_headers):
    body = client.get("/api/admin/tasks/summary", headers=admin_headers).json()
    assert body["status_counts"] == {}
    assert body["model_counts"] == []
    assert body["error_top"] == []
    assert body["latency"] == {
        **body["latency"],
        "p50_ms": None,
        "p95_ms": None,
        "sample": 0,
    }
    assert body["window_total"] == 0
    assert body["problem_total"] == 0
