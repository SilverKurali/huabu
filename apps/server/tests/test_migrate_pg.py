"""PostgreSQL 旧库增量迁移的集成测试（``app/migrate.py`` 的 PG 分支）。

门控
----
只有设置了 ``HUABU_TEST_DATABASE_URL`` 且它指向 PostgreSQL 时才会跑；否则整个
文件 skip —— 默认套件只保证 SQLite，PG 用例需要真库：

    HUABU_TEST_DATABASE_URL=postgresql://huabu:huabu@127.0.0.1:5433/huabu_test \\
        .venv/bin/python -m pytest tests/test_migrate_pg.py -q

隔离
----
每个用例在**独立 schema** 里干活：URL 里带 ``options=-csearch_path%3D<schema>``，
用例结束后 ``DROP SCHEMA ... CASCADE``。测试库的 ``public`` 完全不碰，也就不用管
``conftest.py`` 里 ``_external_db_engine`` 在会话开始时对 public 做的 drop/create。

v1 形状怎么造
-------------
先用模型元数据建 14 张核心表，再删掉 ``BASELINE_V1_COLUMNS`` 里没有的列
（PG 的 ``DROP COLUMN`` 会连带删掉挂在这些列上的索引/约束），最后显式 DROP 掉
``V_NEXT_INDEXES`` 里的索引。这样"v1 形状"永远跟着 ``BASELINE_V1_COLUMNS`` 走，
模型演进时不用手改 DDL 副本。
"""

from __future__ import annotations

import os
import subprocess
import sys
import uuid
from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import Engine, make_url

from app import migrate as M

SERVER_DIR = Path(__file__).resolve().parents[1]

DATABASE_URL = os.environ.get("HUABU_TEST_DATABASE_URL", "").strip()
_HAS_PG_URL = bool(DATABASE_URL) and make_url(DATABASE_URL).get_backend_name() == "postgresql"

pytestmark = pytest.mark.skipif(
    not _HAS_PG_URL,
    reason=(
        "需要 HUABU_TEST_DATABASE_URL 指向一个有建库权限的 PostgreSQL（psycopg 驱动）；"
        "未设置时 PostgreSQL 旧库增量迁移用例整体跳过，SQLite 侧覆盖见 tests/test_migrate.py"
    ),
)

CORE_TABLES = tuple(sorted(M.CORE_TABLES))
V1_USER_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")


# --------------------------------------------------------------------------- #
# 夹具
# --------------------------------------------------------------------------- #


def _schema_url(schema: str) -> str:
    """把命令行给的库 URL 改造成"只在这个 schema 里干活"的 URL。"""
    base = make_url(DATABASE_URL)
    query = dict(base.query)
    query["options"] = f"-csearch_path={schema}"
    return base.set(query=query).render_as_string(hide_password=False)


@pytest.fixture(scope="module")
def admin_engine() -> Engine:
    engine = create_engine(DATABASE_URL)
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def schema(admin_engine: Engine):
    name = f"huabu_mig_{uuid.uuid4().hex[:10]}"
    with admin_engine.begin() as conn:
        conn.execute(text(f'DROP SCHEMA IF EXISTS "{name}" CASCADE'))
        conn.execute(text(f'CREATE SCHEMA "{name}"'))
    try:
        yield name
    finally:
        with admin_engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{name}" CASCADE'))


@pytest.fixture
def pg_url(schema: str) -> str:
    return _schema_url(schema)


@pytest.fixture
def pg_engine(pg_url: str) -> Engine:
    engine = create_engine(pg_url)
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def v1_engine(pg_engine: Engine) -> Engine:
    """v1 形状的旧库（还带两行 v1 数据）。"""
    create_v1_shape(pg_engine)
    seed_v1_rows(pg_engine)
    return pg_engine


# --------------------------------------------------------------------------- #
# 辅助
# --------------------------------------------------------------------------- #


def create_v1_shape(engine: Engine) -> None:
    metadata = M.load_metadata()
    metadata.create_all(engine, tables=[metadata.tables[name] for name in CORE_TABLES])
    with engine.begin() as conn:
        for name in CORE_TABLES:
            actual = {column["name"] for column in inspect(conn).get_columns(name)}
            for column in sorted(actual - set(M.BASELINE_V1_COLUMNS[name])):
                conn.execute(text(f'ALTER TABLE "{name}" DROP COLUMN "{column}"'))
        for indexes in M.V_NEXT_INDEXES.values():
            for index_name in indexes:
                conn.execute(text(f'DROP INDEX IF EXISTS "{index_name}"'))


def seed_v1_rows(engine: Engine) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO users"
                " (id, account, password_hash, role, credits, status, created_at)"
                " VALUES (CAST(:id AS uuid), 'v1-user', 'hash', 'admin', 7, 'active', now())"
            ),
            {"id": str(V1_USER_ID)},
        )
        conn.execute(
            text("INSERT INTO app_settings (key, value) VALUES ('site_title', 'v1')")
        )


def tables_of(engine: Engine) -> set[str]:
    return set(inspect(engine).get_table_names())


def columns_of(engine: Engine, table: str) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns(table)}


def indexes_of(engine: Engine, table: str) -> dict[str, tuple[str, ...]]:
    return {
        item["name"]: tuple(item["column_names"] or ())
        for item in inspect(engine).get_indexes(table)
        if item.get("name")
    }


def schema_snapshot(engine: Engine) -> dict[str, set[str]]:
    """结构指纹：表 → 列集合。用来断言"零副作用"。"""
    return {name: columns_of(engine, name) for name in sorted(tables_of(engine))}


def expected_additions() -> set[str]:
    """v1 旧库里"要补的列"。

    只看核心表：``forum_topics`` 这类表在 v1 里根本不存在，它是本轮新建的表，
    建表时列就已经齐了，不会走 ``ADD COLUMN``。
    """
    return {
        f"{table}.{column}"
        for table, columns in M.V_NEXT_COLUMNS.items()
        if table in CORE_TABLES
        for column in columns
    }


def expected_indexes() -> set[tuple[str, str]]:
    return {
        (table, index)
        for table, indexes in M.V_NEXT_INDEXES.items()
        if table in CORE_TABLES
        for index in indexes
    }


def scalar(engine: Engine, sql: str, **params: object) -> object:
    with engine.connect() as conn:
        return conn.execute(text(sql), params).scalar()


def cli_env() -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if key != "DATABASE_URL"}
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "app.migrate", *args],
        cwd=str(SERVER_DIR),
        capture_output=True,
        text=True,
        env=cli_env(),
        timeout=300,
    )


# --------------------------------------------------------------------------- #
# 空库
# --------------------------------------------------------------------------- #


def test_empty_database_is_fresh_and_gets_every_model_table(pg_engine: Engine, pg_url: str):
    metadata = M.load_metadata()
    plan = M.build_plan(pg_engine)

    assert plan.is_fresh is True
    assert plan.existing_tables == ()
    assert plan.additions == ()
    assert set(plan.tables_to_create) == set(metadata.tables)
    # PG 没有文件可备份：不许编一个路径出来。
    assert plan.backup_path is None
    assert plan.database_path is None

    lines: list[str] = []
    result = M.migrate(pg_url, out=lines.append)

    assert result.backup_created is None
    assert any(M.POSTGRES_NO_BACKUP_MESSAGE in line for line in lines), "\n".join(lines)
    assert set(plan.tables_to_create) == set(tables_of(pg_engine))
    for table in metadata.tables:
        for column in metadata.tables[table].columns:
            assert column.name in columns_of(pg_engine, table), f"{table}.{column.name} 没建出来"
    # 主键/唯一约束这类由模型声明的索引也要在
    assert "ix_tasks_created_at_id" in indexes_of(pg_engine, "tasks")


# --------------------------------------------------------------------------- #
# v1 旧库 → 增量迁移
# --------------------------------------------------------------------------- #


def test_v1_database_gets_next_columns_indexes_and_keeps_rows(v1_engine: Engine, pg_url: str):
    before_tables = tables_of(v1_engine)
    plan = M.build_plan(v1_engine)

    assert plan.is_fresh is False
    assert plan.backup_path is None  # PG 不生成备份文件（不是漏了，见 docstring 第 6 条）
    assert {addition.label for addition in plan.additions} == expected_additions()
    assert {(item.table, item.index) for item in plan.indexes_to_create} == expected_indexes()
    assert set(plan.tables_to_create) == set(M.load_metadata().tables) - set(CORE_TABLES)

    lines: list[str] = []
    result = M.migrate(pg_url, out=lines.append)

    assert result.backup_created is None
    assert any(M.POSTGRES_NO_BACKUP_MESSAGE in line for line in lines), "\n".join(lines)
    assert len(result.columns_added) == len(expected_additions())
    assert len(result.indexes_created) == len(expected_indexes())

    # 1) 新表补齐
    assert set(tables_of(v1_engine)) >= before_tables
    for table in plan.tables_to_create:
        assert table in tables_of(v1_engine)

    # 2) 新列补齐
    for label in expected_additions():
        table, column = label.split(".", 1)
        assert column in columns_of(v1_engine, table), f"{label} 没补上"

    # 3) 索引补齐，且列序与白名单一致（列序错了 ORDER BY 就吃不掉）
    for table, indexes in M.V_NEXT_INDEXES.items():
        actual = indexes_of(v1_engine, table)
        for index_name, columns in indexes.items():
            assert actual.get(index_name) == columns, f"{table}.{index_name} 列序不对：{actual}"

    # 4) 原有行数据一行不少、一个字段不变
    assert scalar(v1_engine, "SELECT count(*) FROM users") == 1
    with v1_engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT account, password_hash, role, credits, status, email, phone,"
                " avatar_key FROM users WHERE id = CAST(:id AS uuid)"
            ),
            {"id": str(V1_USER_ID)},
        ).one()
    assert row.account == "v1-user"
    assert row.password_hash == "hash"
    assert row.role == "admin"
    assert row.credits == 7
    assert row.status == "active"
    # 新列在旧行上是 NULL（模型里就是 nullable），不是被塞了假值
    assert row.email is None and row.phone is None and row.avatar_key is None
    assert scalar(v1_engine, "SELECT value FROM app_settings WHERE key = 'site_title'") == "v1"


def test_second_plan_is_idempotent_and_rerun_is_noop(v1_engine: Engine, pg_url: str):
    M.migrate(pg_url, out=lambda _line: None)

    plan = M.build_plan(v1_engine)
    assert plan.has_changes is False
    assert plan.additions == ()
    assert plan.indexes_to_create == ()
    assert plan.tables_to_create == ()

    snapshot = schema_snapshot(v1_engine)
    lines: list[str] = []
    result = M.migrate(pg_url, out=lines.append)

    assert result.dry_run is False
    assert result.tables_created == ()
    assert result.columns_added == ()
    assert result.indexes_created == ()
    assert any("已是最新" in line for line in lines), "\n".join(lines)
    assert schema_snapshot(v1_engine) == snapshot


# --------------------------------------------------------------------------- #
# fail-closed 三条
# --------------------------------------------------------------------------- #


def test_missing_core_table_fails_closed(v1_engine: Engine):
    with v1_engine.begin() as conn:
        conn.execute(text("DROP TABLE canvas_edges"))

    with pytest.raises(M.MigrationError) as excinfo:
        M.build_plan(v1_engine)
    assert "缺少核心表" in str(excinfo.value)
    assert "canvas_edges" in str(excinfo.value)


def test_missing_baseline_column_fails_closed(v1_engine: Engine):
    with v1_engine.begin() as conn:
        conn.execute(text('ALTER TABLE "providers" DROP COLUMN "notes"'))

    with pytest.raises(M.MigrationError) as excinfo:
        M.build_plan(v1_engine)
    message = str(excinfo.value)
    assert "缺少 v1 就应存在的字段" in message
    assert "providers" in message and "notes" in message


def test_same_index_name_with_different_column_order_fails_closed(v1_engine: Engine):
    with v1_engine.begin() as conn:
        conn.execute(
            text('CREATE INDEX "ix_tasks_status_created_at" ON tasks (created_at, status)')
        )

    with pytest.raises(M.MigrationError) as excinfo:
        M.build_plan(v1_engine)
    message = str(excinfo.value)
    assert "ix_tasks_status_created_at" in message
    assert "列序" in message


# --------------------------------------------------------------------------- #
# 事务性 DDL：一条失败，前面的一条都不能落地
# --------------------------------------------------------------------------- #


def test_failed_statement_rolls_back_every_earlier_ddl(v1_engine: Engine):
    metadata = M.load_metadata()
    plan = M.build_plan(v1_engine)
    statements = list(M.migration_statements(plan, metadata, v1_engine))
    assert len(statements) > 3, statements

    # 前两条是真 DDL（一条建表 + 一条建索引），第三条必定失败。
    first_label = statements[0][0]
    assert first_label.startswith("create-table "), first_label
    first_table = first_label.split(" ", 1)[1]
    broken = statements[:2] + [
        ("boom", 'ALTER TABLE "huabu_no_such_table" ADD COLUMN "x" TEXT')
    ]

    before_tables = tables_of(v1_engine)
    before_columns = schema_snapshot(v1_engine)
    with pytest.raises(Exception) as excinfo:  # noqa: PT011 - DBAPI 异常类型随驱动变
        M.apply_plan(v1_engine, plan, statements=broken)
    assert "huabu_no_such_table" in str(excinfo.value)

    # 一句话：PG 的 DDL 是事务性的 —— 前面那些 CREATE TABLE / 索引一条都没留下。
    assert tables_of(v1_engine) == before_tables
    assert schema_snapshot(v1_engine) == before_columns
    assert first_table not in tables_of(v1_engine)
    assert first_table in plan.tables_to_create


# --------------------------------------------------------------------------- #
# CLI dry-run：零副作用
# --------------------------------------------------------------------------- #


def test_cli_dry_run_has_no_side_effects(v1_engine: Engine, pg_url: str):
    before = schema_snapshot(v1_engine)

    proc = run_cli("--dry-run", "--database-url", pg_url)

    assert proc.returncode == 0, proc.stderr
    assert M.POSTGRES_NO_BACKUP_MESSAGE in proc.stdout, proc.stdout
    assert "DRY-RUN" in proc.stdout
    assert "Traceback" not in proc.stderr
    assert schema_snapshot(v1_engine) == before
    assert M.build_plan(v1_engine).has_changes is True  # 计划还在，说明真的没执行


# --------------------------------------------------------------------------- #
# advisory lock（单进程验证，多进程真实并发未压测）
# --------------------------------------------------------------------------- #


def test_auto_migrate_holds_advisory_lock_and_releases_it(v1_engine: Engine, monkeypatch):
    from app import schema_init

    key = schema_init.MIGRATE_ADVISORY_LOCK_KEY
    observed: dict[str, object] = {}

    def fake_do_migrate(bind: Engine) -> None:
        # 迁移进行中：另一个会话必须拿不到这把锁。
        with bind.connect() as other:
            acquired = other.execute(
                text("SELECT pg_try_advisory_lock(:key)"), {"key": key}
            ).scalar()
            if acquired:
                other.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": key})
            observed["other_session_acquired"] = acquired

    monkeypatch.setattr(schema_init, "_do_migrate", fake_do_migrate)
    schema_init._auto_migrate(v1_engine)

    assert observed["other_session_acquired"] is False, "迁移期间锁没拿住"

    # 迁移结束后锁必须已经放掉，否则下一次启动会一直等。
    with v1_engine.connect() as conn:
        assert conn.execute(
            text("SELECT pg_try_advisory_lock(:key)"), {"key": key}
        ).scalar() is True
        conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": key})


def test_auto_migrate_actually_migrates_then_skips(v1_engine: Engine):
    from app import schema_init

    schema_init._auto_migrate(v1_engine)
    assert M.build_plan(v1_engine).has_changes is False

    # 第二次：进锁后重新 build_plan 看到"已是最新"，什么都不做、也不报错。
    schema_init._auto_migrate(v1_engine)
    assert M.build_plan(v1_engine).has_changes is False
