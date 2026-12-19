"""队列字段的升级路径：旧库（14 表 / 16 表）→ 带持久队列字段的库。

单独一个文件而不是塞进 ``test_migrate.py``，是因为这里断言的重点不是"DDL 原子性"
（那边已经覆盖），而是**升级之后旧任务行到底可不可用**：

- 旧 ``pending`` 行加列后必须是"可领取"的（phase=queued / attempt=0），
  否则用户升级完发现排队的任务永远不动。
- 旧 ``running`` 行是"旧实现在 Web 进程里跑过、没有 checkpoint"的行，
  升级后**不可领取**，只能由 worker 原子地失败退款一次。
- dry-run 零写入；重复执行零改动；14 表与 16 表（含管理控制台两张表）都要能升级。
"""

from __future__ import annotations

import sqlite3
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.dialects import sqlite as sqlite_dialect
from sqlalchemy.orm import sessionmaker

from app import migrate, task_queue, worker
from app.models import Ledger, Task, User

QUEUE_COLUMNS = {
    "phase",
    "attempt",
    "lease_owner",
    "lease_expires_at",
    "heartbeat_at",
    "deadline_at",
    "next_poll_at",
    "submitted_at",
    "provider_key_ref",
    "provider_fingerprint",
}


def _legacy_ddl(metadata) -> list[str]:
    """按冻结的 v1 基线拼 ``CREATE TABLE``（列 = BASELINE_V1_COLUMNS）。"""
    dialect = sqlite_dialect.dialect()
    statements: list[str] = []
    for name, columns in migrate.BASELINE_V1_COLUMNS.items():
        table = metadata.tables[name]
        rendered = []
        for column_name in columns:
            type_sql = table.c[column_name].type.compile(dialect=dialect)
            rendered.append(f'"{column_name}" {type_sql}')
        statements.append(f'CREATE TABLE "{name}" ({", ".join(rendered)})')
    return statements


def build_legacy_db(path, *, with_admin: bool = False) -> str:
    """造一个"升级前"的库：v1 的全部列，**没有**任何 vNext 列。

    ``with_admin=True`` 时再补上管理控制台的两张表，覆盖"16 表库"这条路径。
    """
    metadata = migrate.load_metadata()
    connection = sqlite3.connect(path)
    try:
        for statement in _legacy_ddl(metadata):
            connection.execute(statement)
        if with_admin:
            dialect = sqlite_dialect.dialect()
            for name in sorted(metadata.tables):
                if name in migrate.BASELINE_V1_COLUMNS:
                    continue
                # "16 表库"的两张管理表是完整的：列按模型全量造，
                # 否则会被迁移器判成"缺字段 = 库被改坏"（那是它该做的事）。
                table = metadata.tables[name]
                rendered = [
                    f'"{column.name}" {column.type.compile(dialect=dialect)}'
                    for column in table.columns
                ]
                connection.execute(f'CREATE TABLE "{name}" ({", ".join(rendered)})')
        connection.commit()
    finally:
        connection.close()
    return f"sqlite:///{path}"


def seed_legacy_rows(path, *, user_id: uuid.UUID, task_ids: dict[str, uuid.UUID]) -> None:
    """插一行用户 + 三行不同历史状态的任务（列只用到 v1 就有的）。"""
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")
    old = (datetime.now(timezone.utc) - timedelta(minutes=5)).strftime("%Y-%m-%d %H:%M:%S.%f")
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            'INSERT INTO "users" ("id","account","password_hash","role","credits","status","created_at")'
            " VALUES (?,?,?,?,?,?,?)",
            (user_id.hex, "alice", "x", "user", 100, "active", now),
        )
        rows = [
            (task_ids["pending"], "pending", "20", None),
            # 旧实现领取时一定写了 started_at
            (task_ids["running"], "running", "20", old),
            (task_ids["done"], "succeeded", "0", old),
        ]
        for task_id, status, credit, started in rows:
            connection.execute(
                'INSERT INTO "tasks" ("id","node_id","canvas_id","user_id","model_id","provider",'
                '"params_json","status","credit_cost","prompt_tokens","completion_tokens",'
                '"latency_ms","created_at","started_at") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                (
                    task_id.hex, "n1", uuid.uuid4().hex, user_id.hex, "m1", "mock",
                    '{"prompt": "x"}', status, credit, 0, 0, 0, old, started,
                ),
            )
        connection.commit()
    finally:
        connection.close()


def columns_of(path, table: str) -> set[str]:
    connection = sqlite3.connect(path)
    try:
        return {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
    finally:
        connection.close()


def indexes_of(path, table: str) -> dict[str, tuple[str, ...]]:
    """{索引名: 列序}；``sqlite_autoindex_*`` 是唯一约束自带的，不算本工具建的。"""
    connection = sqlite3.connect(path)
    try:
        indexes: dict[str, tuple[str, ...]] = {}
        for _seq, name, _unique, _origin, _partial in connection.execute(
            f'PRAGMA index_list("{table}")'
        ):
            if name.startswith("sqlite_autoindex_"):
                continue
            indexes[name] = tuple(
                row[2] for row in connection.execute(f'PRAGMA index_info("{name}")')
            )
        return indexes
    finally:
        connection.close()


#: 旧库升级必须补建的索引（与 app/migrate.py::V_NEXT_INDEXES 一致）。
EXPECTED_NEW_INDEXES = {
    "ledgers": {
        "ix_ledgers_created_at_id": ("created_at", "id"),
        "ix_ledgers_user_id_created_at": ("user_id", "created_at"),
        "ix_ledgers_bucket": ("bucket",),
    },
    "tasks": {
        "ix_tasks_created_at_id": ("created_at", "id"),
        "ix_tasks_status_created_at": ("status", "created_at"),
        "ix_tasks_user_id_created_at": ("user_id", "created_at"),
    },
}


@pytest.fixture()
def legacy(tmp_path):
    """14 表旧库 + 三行历史任务。"""
    db_path = tmp_path / "legacy.db"
    url = build_legacy_db(db_path)
    user_id = uuid.uuid4()
    task_ids = {"pending": uuid.uuid4(), "running": uuid.uuid4(), "done": uuid.uuid4()}
    seed_legacy_rows(db_path, user_id=user_id, task_ids=task_ids)
    return {
        "path": db_path,
        "url": url,
        "user_id": user_id,
        "tasks": task_ids,
        "tmp": tmp_path,
    }


def test_legacy_14_table_db_gets_queue_columns_with_usable_defaults(legacy):
    result = migrate.migrate(legacy["url"])
    assert result.changed

    columns = columns_of(legacy["path"], "tasks")
    assert QUEUE_COLUMNS <= columns
    # 计划里必须不多不少，恰好是本轮允许的列
    assert {addition.label for addition in result.plan.additions} == {
        "assets.tags_json",
        "assets.rating",
        "assets.rating_count",
        "canvases.deleted_at",
        "projects.deleted_at",
        "projects.share_token",
        "projects.folder",
        "ledgers.wallet",
        "ledgers.bucket",
        "models.free_credit_rate",
        "models.media_operation",
        "models.supported_params",
        "providers.bridge_url",
        "tasks.wallet",
        "users.email",
        "users.phone",
        "users.avatar_key",
        *{f"tasks.{name}" for name in QUEUE_COLUMNS},
    }

    # 账本/任务列表的排序索引也一并补上：旧库这两张表原先一个索引都没有
    assert {(c.table, c.index) for c in result.indexes_created} == {
        (table, index) for table, per in EXPECTED_NEW_INDEXES.items() for index in per
    }
    for table, per in EXPECTED_NEW_INDEXES.items():
        actual = indexes_of(legacy["path"], table)
        for index_name, columns in per.items():
            assert actual.get(index_name) == columns

    connection = sqlite3.connect(legacy["path"])
    try:
        rows = {
            status: (phase, attempt)
            for status, phase, attempt in connection.execute(
                'SELECT status, phase, attempt FROM "tasks" ORDER BY status'
            )
        }
        # 旧行加列后必须"可用"：默认值不是 NULL，也不是空串
        assert rows["pending"] == (task_queue.PHASE_QUEUED, 0)
        assert rows["running"] == (task_queue.PHASE_QUEUED, 0)
        assert rows["succeeded"] == (task_queue.PHASE_QUEUED, 0)
        assert connection.execute('SELECT COUNT(*) FROM "tasks"').fetchone()[0] == 3
    finally:
        connection.close()


def test_dry_run_writes_nothing_and_repeat_is_idempotent(legacy):
    before = columns_of(legacy["path"], "tasks")
    plan_result = migrate.migrate(legacy["url"], dry_run=True)
    assert plan_result.dry_run
    assert columns_of(legacy["path"], "tasks") == before, "dry-run 不许改库"
    assert not list(legacy["path"].parent.glob("*.bak-*")), "dry-run 不许产生备份"

    migrate.migrate(legacy["url"])
    after = columns_of(legacy["path"], "tasks")
    assert QUEUE_COLUMNS <= after

    again = migrate.migrate(legacy["url"])
    assert not again.changed, "重复执行必须零改动"
    assert again.indexes_created == (), "重复执行不该再建索引"
    assert columns_of(legacy["path"], "tasks") == after


def test_legacy_db_with_admin_tables_also_upgrades(tmp_path):
    """16 表（含管理控制台两张）的库同样只加队列列，不重建既有表。"""
    db_path = tmp_path / "legacy16.db"
    url = build_legacy_db(db_path, with_admin=True)
    result = migrate.migrate(url)
    assert QUEUE_COLUMNS <= columns_of(db_path, "tasks")
    assert "admin_change_proposals" in result.plan.existing_tables
    assert "admin_change_proposals" not in result.plan.tables_to_create

    again = migrate.migrate(url)
    assert not again.changed


def test_upgraded_pending_row_is_claimable_after_deadline_is_materialized(legacy):
    """旧 pending 行加列后 ``deadline_at`` 是 NULL：先物化截止，再可领取。

    没有截止的任务不许被领取——否则供应商一直 pending 时它会永不到期、永久占额度。
    """
    migrate.migrate(legacy["url"])
    engine = create_engine(f"sqlite:///{legacy['path']}", connect_args={"check_same_thread": False})
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    with factory() as session:
        assert (
            task_queue.claim_task(session, legacy["tasks"]["pending"], owner="w") is None
        ), "没有截止的旧行不许直接领取"
        session.rollback()

    with factory() as session:
        filled = task_queue.materialize_deadlines(session)
        session.commit()
    assert legacy["tasks"]["pending"] in filled

    with factory() as session:
        task = task_queue.claim_task(
            session, legacy["tasks"]["pending"], owner="w", lease_seconds=60
        )
        assert task is not None, "物化截止后旧 pending 行必须能被领取"
        assert task.phase == task_queue.PHASE_CLAIMED
        assert task.attempt == 1
        session.commit()
    engine.dispose()


def test_upgraded_legacy_running_row_is_failed_once_and_refunded(legacy, monkeypatch):
    """升级后的旧 running 行：不可领取，由回收原子失败退款一次（不重复发起）。"""
    migrate.migrate(legacy["url"])
    engine = create_engine(f"sqlite:///{legacy['path']}", connect_args={"check_same_thread": False})
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.storage.ASSET_DIR", legacy["tmp"] / "assets")

    with factory() as session:
        # 预扣是真的发生过：库里的余额也是 80（不是 100）
        user = session.get(User, legacy["user_id"])
        user.credits = 80
        session.add(
            Ledger(
                user_id=legacy["user_id"],
                kind="consume",
                amount=-20,
                balance_after=80,
                ref_type="task",
                ref_id=str(legacy["tasks"]["running"]),
            )
        )
        session.commit()

        assert (
            task_queue.claim_task(session, legacy["tasks"]["running"], owner="w") is None
        ), "旧 running 行不可被领取（可能已经花过钱）"
        session.rollback()

    report = worker.recover_stale()
    assert report.failed == 1

    with factory() as session:
        row = session.get(Task, legacy["tasks"]["running"])
        assert row.status == "failed"
        assert row.error_code == "provider_submit_uncertain"
        assert row.provider_task_id is None
        assert row.credit_cost == 0
        user = session.get(User, legacy["user_id"])
        assert user.credits == 100, "预扣必须退回原钱包"
        refunds = list(session.scalars(select(Ledger).where(Ledger.kind == "refund")))
        assert len(refunds) == 1

    # 再回收一次：幂等，不产生第二笔退款
    assert worker.recover_stale().failed == 0
    with factory() as session:
        assert len(list(session.scalars(select(Ledger).where(Ledger.kind == "refund")))) == 1
    engine.dispose()


def test_upgraded_finished_row_stays_terminal(legacy):
    migrate.migrate(legacy["url"])
    engine = create_engine(f"sqlite:///{legacy['path']}", connect_args={"check_same_thread": False})
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with factory() as session:
        assert task_queue.claim_task(session, legacy["tasks"]["done"], owner="w") is None
        session.rollback()
    engine.dispose()
