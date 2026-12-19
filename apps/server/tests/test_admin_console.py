"""管理控制台只读查询：任务 / 账本 / Agent 操作记录。

这里只验证"查询本身"——权限、筛选、分页、钱包维度。
写路径（提案/确认/审计）在 test_admin_agent.py。

全部使用内存临时库 + 直接 INSERT 夹具，不碰开发库、不调供应商。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.models import Asset, Canvas, CanvasNode, Ledger, Model, Project, Task, User


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def make_admin(client, session_factory, account="root"):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == account).one()
        u.role = "admin"
        u.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def admin_headers(client, session_factory):
    return make_admin(client, session_factory)


@pytest.fixture()
def other_admin_headers(client, session_factory):
    return make_admin(client, session_factory, account="root2")


@pytest.fixture()
def seeded(session_factory):
    """一个画布 + 5 个任务（paid/free 混合）+ 4 条账本 + 1 个同名模型对。"""
    with session_factory() as s:
        user = User(account="zoe", password_hash="x", role="user", credits=-15)
        bob = User(account="bob", password_hash="x", role="user", credits=100)
        s.add_all([user, bob])
        s.flush()

        proj = Project(owner_id=user.id, name="p")
        s.add(proj)
        s.flush()
        canvas = Canvas(project_id=proj.id, name="c")
        s.add(canvas)
        s.flush()
        node = CanvasNode(id="n1", canvas_id=canvas.id, kind="text", title="n")
        s.add(node)

        now = _utcnow()
        tasks = [
            Task(node_id="n1", canvas_id=canvas.id, user_id=user.id, model_id="gpt-x",
                 provider="p1", status="succeeded", credit_cost=10, wallet="paid",
                 created_at=now - timedelta(minutes=5)),
            Task(node_id="n1", canvas_id=canvas.id, user_id=user.id, model_id="free-y",
                 provider="p1", status="failed", credit_cost=2, wallet="free",
                 error_code="provider_error", error_message="上游 500",
                 created_at=now - timedelta(minutes=4)),
            Task(node_id="n1", canvas_id=canvas.id, user_id=bob.id, model_id="gpt-x",
                 provider="p2", status="running", credit_cost=10, wallet="paid",
                 created_at=now - timedelta(minutes=3)),
            Task(node_id="n1", canvas_id=canvas.id, user_id=bob.id, model_id="free-y",
                 provider="p1", status="queued", credit_cost=1, wallet="free",
                 created_at=now - timedelta(minutes=2)),
            Task(node_id="n1", canvas_id=canvas.id, user_id=bob.id, model_id="gpt-x",
                 provider="p1", status="succeeded", credit_cost=10, wallet="paid",
                 created_at=now - timedelta(minutes=1)),
        ]
        s.add_all(tasks)

        ledgers = [
            Ledger(user_id=user.id, kind="consume", amount=-10, balance_after=-10,
                   ref_type="task", ref_id="t1", wallet="paid"),
            Ledger(user_id=user.id, kind="adjust", amount=-5, balance_after=-15,
                   ref_type="manual", ref_id="a1", wallet="paid", note="后台调整"),
            Ledger(user_id=user.id, kind="consume", amount=-2, balance_after=38,
                   ref_type="task", ref_id="t2", wallet="free", bucket="2026-10-31"),
            Ledger(user_id=bob.id, kind="recharge", amount=100, balance_after=100,
                   ref_type="recharge", ref_id="r1", wallet="paid"),
        ]
        s.add_all(ledgers)

        # 同名模型挂在两个供应商下：确认必须只改指定 uid，不能碰另一个
        s.add_all([
            Model(uid=uuid.uuid4(), id="gpt-x", provider="p1", display_name="GPT X",
                  kind="text", credit_rate=10, cost_unit="per_1m_token"),
            Model(uid=uuid.uuid4(), id="gpt-x", provider="p2", display_name="GPT X(备)",
                  kind="text", credit_rate=10, cost_unit="per_1m_token"),
        ])
        s.commit()
        return {
            "zoe": user.id,
            "bob": bob.id,
            "canvas": canvas.id,
        }


# ---------- 权限 ----------

@pytest.mark.parametrize(
    "path",
    [
        "/api/admin/console/tasks",
        "/api/admin/console/ledger",
        "/api/admin/console/audit",
    ],
)
def test_console_requires_admin(client, auth_headers, path):
    assert client.get(path, headers=auth_headers).status_code == 403


def test_console_requires_login(client, path="/api/admin/console/tasks"):
    assert client.get(path).status_code == 401


# ---------- 任务 ----------

def test_tasks_shape_and_total(client, admin_headers, seeded):
    r = client.get("/api/admin/console/tasks", headers=admin_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"items", "total", "page", "size"}
    assert body["total"] == 5
    assert len(body["items"]) == 5
    item = body["items"][0]
    assert {
        "id", "user_id", "account", "model_id", "model_uid", "wallet", "status",
        "credit_cost", "error_code", "error_message", "created_at", "finished_at",
        "latency_ms", "asset_id",
    } <= item.keys()
    # 最新在前
    assert body["items"][0]["status"] == "succeeded"


def test_tasks_wallet_filter(client, admin_headers, seeded):
    paid = client.get("/api/admin/console/tasks?wallet=paid", headers=admin_headers).json()
    free = client.get("/api/admin/console/tasks?wallet=free", headers=admin_headers).json()
    assert paid["total"] == 3
    assert free["total"] == 2
    assert all(i["wallet"] == "free" for i in free["items"])


def test_tasks_status_and_keyword_filter(client, admin_headers, seeded):
    failed = client.get("/api/admin/console/tasks?status=failed", headers=admin_headers).json()
    assert failed["total"] == 1
    assert failed["items"][0]["error_code"] == "provider_error"
    assert failed["items"][0]["error_message"] == "上游 500"

    by_account = client.get("/api/admin/console/tasks?q=bob", headers=admin_headers).json()
    assert by_account["total"] == 3

    by_model = client.get("/api/admin/console/tasks?q=free-y", headers=admin_headers).json()
    assert by_model["total"] == 2


def test_tasks_pagination(client, admin_headers, seeded):
    p1 = client.get("/api/admin/console/tasks?page=1&size=2", headers=admin_headers).json()
    p3 = client.get("/api/admin/console/tasks?page=3&size=2", headers=admin_headers).json()
    assert p1["total"] == 5 and len(p1["items"]) == 2
    assert p3["total"] == 5 and len(p3["items"]) == 1
    ids = {i["id"] for i in p1["items"]} | {i["id"] for i in p3["items"]}
    assert len(ids) == 3


def test_tasks_size_is_bounded(client, admin_headers, seeded):
    """size 上限必须被夹住，不能让一个请求把整库拉走。"""
    body = client.get("/api/admin/console/tasks?size=100000", headers=admin_headers).json()
    assert body["size"] <= 200


# ---------- 账本 ----------

def test_ledger_shape_and_wallet_filter(client, admin_headers, seeded):
    r = client.get("/api/admin/console/ledger", headers=admin_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    paid = client.get("/api/admin/console/ledger?wallet=paid", headers=admin_headers).json()
    free = client.get("/api/admin/console/ledger?wallet=free", headers=admin_headers).json()

    # 不写死"总共 4 条"：07:00 之后管理员自己也会有一条当日常规 free_grant。
    # 真正的不变量是"全量 = 两个钱包之和"，而付费流水只能来自种子数据。
    assert body["total"] == paid["total"] + free["total"]
    assert {
        "id", "user_id", "account", "wallet", "bucket", "kind", "amount",
        "balance_after", "ref_type", "ref_id", "operator_id", "note", "created_at",
    } <= body["items"][0].keys()

    assert paid["total"] == 3
    assert all(i["bucket"] is None for i in paid["items"])

    buckets = {i["bucket"] for i in free["items"]}
    assert "2026-10-31" in buckets, "种子里的免费流水必须仍在"
    assert free["total"] == len(free["items"]) >= 1
    # 免费钱包里的行要么是当日常规发放，要么带日期桶——不存在"无桶免费流水"
    assert all(i["kind"] == "free_grant" or i["bucket"] for i in free["items"])


def test_ledger_kind_and_user_filter(client, admin_headers, seeded):
    consume = client.get("/api/admin/console/ledger?kind=consume", headers=admin_headers).json()
    assert consume["total"] == 2

    uid = seeded["zoe"]
    mine = client.get(
        f"/api/admin/console/ledger?user_id={uid}", headers=admin_headers
    ).json()
    assert mine["total"] == 3
    assert all(i["account"] == "zoe" for i in mine["items"])


def test_ledger_keyword_matches_account_and_ref(client, admin_headers, seeded):
    by_account = client.get("/api/admin/console/ledger?q=bob", headers=admin_headers).json()
    assert by_account["total"] == 1
    by_ref = client.get("/api/admin/console/ledger?q=r1", headers=admin_headers).json()
    assert by_ref["total"] == 1


def test_ledger_rejects_malformed_user_id(client, admin_headers, seeded):
    r = client.get("/api/admin/console/ledger?user_id=not-a-uuid", headers=admin_headers)
    assert r.status_code == 400


# ---------- 审计 ----------

def test_audit_list_starts_empty_and_is_admin_only(client, admin_headers, auth_headers, seeded):
    body = client.get("/api/admin/console/audit", headers=admin_headers).json()
    assert body["total"] == 0
    assert body["items"] == []
    assert client.get("/api/admin/console/audit", headers=auth_headers).status_code == 403


# ---------- schema 注册（防止 main.py 里那行 import 被误删） ----------

def test_control_tables_are_registered_through_app_entrypoint(tmp_path):
    """管理控制台的两张表必须经 `app.main` 入口注册到 metadata 与 REQUIRED_TABLES。

    `schema_init.REQUIRED_TABLES` 是模块级快照，只在 `admin_control_models` 被 import 过之后
    才会有这两张表。`main.py` 里那行 `from . import admin_control_models` 一旦被删：
    - 空库启动时不会建表 → 运行到第一次提案才炸；
    - 旧库缺表也不会被拦 → 变成"能起来但功能半死"。
    两者都比"启动失败"更难查，所以在这里钉住。
    """
    from sqlalchemy import create_engine, inspect

    import app.main  # noqa: F401
    from app import schema_init
    from app.models import Base

    assert {"admin_change_proposals", "admin_action_audits"} <= set(Base.metadata.tables)
    assert {"admin_change_proposals", "admin_action_audits"} <= set(schema_init.REQUIRED_TABLES)

    engine = create_engine(f"sqlite:///{tmp_path / 'fresh.db'}")
    assert schema_init.ensure_schema(engine) == schema_init.CREATED
    assert {"admin_change_proposals", "admin_action_audits"} <= set(
        inspect(engine).get_table_names()
    )


def test_old_db_without_control_tables_is_auto_migrated(tmp_path):
    """旧库缺管理控制台表时，启动自动迁移补齐（完整建表，不是半截 create_all）。

    以前这里是"拒绝启动"——怕 create_all 只补表不补字段造成半坏库。现在
    ensure_schema 复用 app.migrate：完整 CreateTable + CreateIndex + 备份 + 原子 DDL，
    所以"缺表"是安全的增量，自动补上。
    """
    from sqlalchemy import create_engine, inspect

    import app.main  # noqa: F401
    from app import schema_init
    from app.models import Base

    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    old_tables = [
        t for t in Base.metadata.sorted_tables if not t.name.startswith("admin_")
    ]
    Base.metadata.create_all(engine, tables=old_tables)

    assert schema_init.ensure_schema(engine) == schema_init.MIGRATED
    assert {"admin_change_proposals", "admin_action_audits"} <= set(
        inspect(engine).get_table_names()
    )


def test_auto_migrate_still_refuses_corrupt_db(tmp_path):
    """缺核心表 = 坏库，自动迁移也要拒绝启动（fail-closed 保留）。"""
    from sqlalchemy import create_engine

    import app.main  # noqa: F401
    from app import schema_init

    engine = create_engine(f"sqlite:///{tmp_path / 'corrupt.db'}")
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)")

    with pytest.raises(RuntimeError) as exc:
        schema_init.ensure_schema(engine)
    assert "核心表" in str(exc.value)
