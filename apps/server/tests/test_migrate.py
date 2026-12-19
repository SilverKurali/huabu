"""``app.migrate``（显式迁移 CLI）的测试。

全部只用 ``tmp_path`` 里的 SQLite 文件：不碰开发库、不碰网络、不读 ``.env``。
退出码那几条一律用 ``subprocess`` 跑 ``python -m app.migrate``，
确保"打包进镜像后用 ``python -m`` 真能跑起来"这件事本身被验证到。
"""

from __future__ import annotations

import dataclasses
import os
import sqlite3
import subprocess
import sys
from pathlib import Path
from typing import Callable, Sequence

import pytest
from sqlalchemy import Column

import app.admin_control_models  # noqa: F401  (让它注册进 Base.metadata，与 CLI 行为一致)
from app import migrate as migrate_module
from app.models import Base

#: `python -m app.migrate` 必须能在这个目录里找到 app 包
SERVER_DIR = Path(__file__).resolve().parents[1]

#: 旧库形状：核心表都在，但缺 wallet 时代的字段
#: (ledgers.wallet / ledgers.bucket / models.free_credit_rate / tasks.wallet)
OLD_CORE_DDL: dict[str, str] = {
    "users": """
        CREATE TABLE users (
            id CHAR(32) PRIMARY KEY,
            account VARCHAR(64) NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(16) NOT NULL,
            credits INTEGER NOT NULL,
            status VARCHAR(16) NOT NULL,
            created_at DATETIME NOT NULL
        )
    """,
    "projects": """
        CREATE TABLE projects (
            id CHAR(32) PRIMARY KEY,
            owner_id CHAR(32) NOT NULL,
            name VARCHAR(128) NOT NULL,
            created_at DATETIME NOT NULL
        )
    """,
    "canvases": """
        CREATE TABLE canvases (
            id CHAR(32) PRIMARY KEY,
            project_id CHAR(32) NOT NULL,
            name VARCHAR(128) NOT NULL,
            viewport_json TEXT NOT NULL,
            version INTEGER NOT NULL,
            created_at DATETIME NOT NULL
        )
    """,
    "canvas_nodes": """
        CREATE TABLE canvas_nodes (
            id VARCHAR(64) PRIMARY KEY,
            canvas_id CHAR(32) NOT NULL,
            kind VARCHAR(16) NOT NULL,
            title VARCHAR(128) NOT NULL,
            x DOUBLE NOT NULL,
            y DOUBLE NOT NULL,
            status VARCHAR(16) NOT NULL,
            params_json TEXT NOT NULL,
            asset_id CHAR(32),
            updated_at DATETIME NOT NULL
        )
    """,
    "canvas_edges": """
        CREATE TABLE canvas_edges (
            id VARCHAR(64) PRIMARY KEY,
            canvas_id CHAR(32) NOT NULL,
            source VARCHAR(64) NOT NULL,
            target VARCHAR(64) NOT NULL
        )
    """,
    "canvas_groups": """
        CREATE TABLE canvas_groups (
            id VARCHAR(64) PRIMARY KEY,
            canvas_id CHAR(32) NOT NULL,
            name VARCHAR(64) NOT NULL,
            x DOUBLE NOT NULL,
            y DOUBLE NOT NULL,
            w DOUBLE NOT NULL,
            h DOUBLE NOT NULL,
            member_ids_json TEXT NOT NULL,
            created_at DATETIME NOT NULL
        )
    """,
    "providers": """
        CREATE TABLE providers (
            id CHAR(32) PRIMARY KEY,
            name VARCHAR(64) NOT NULL,
            adapter VARCHAR(32) NOT NULL,
            base_url VARCHAR(255) NOT NULL,
            api_key VARCHAR(255) NOT NULL,
            enabled BOOLEAN NOT NULL,
            rpm_limit INTEGER NOT NULL,
            notes TEXT,
            created_at DATETIME NOT NULL
        )
    """,
    "provider_keys": """
        CREATE TABLE provider_keys (
            id CHAR(32) PRIMARY KEY,
            provider_id CHAR(32) NOT NULL,
            name VARCHAR(64) NOT NULL,
            api_key VARCHAR(255) NOT NULL,
            enabled BOOLEAN NOT NULL,
            fail_count INTEGER NOT NULL,
            cooldown_until DATETIME,
            last_used_at DATETIME,
            created_at DATETIME NOT NULL
        )
    """,
    "models": """
        CREATE TABLE models (
            uid CHAR(32) PRIMARY KEY,
            id VARCHAR(64) NOT NULL,
            provider VARCHAR(64) NOT NULL,
            provider_id CHAR(32),
            display_name VARCHAR(64) NOT NULL,
            kind VARCHAR(16) NOT NULL,
            credit_rate INTEGER NOT NULL,
            enabled BOOLEAN NOT NULL,
            sort INTEGER NOT NULL,
            supports_reference BOOLEAN NOT NULL,
            supports_image_input BOOLEAN NOT NULL,
            cost_input FLOAT NOT NULL,
            cost_output FLOAT NOT NULL,
            cost_unit VARCHAR(24) NOT NULL,
            margin FLOAT NOT NULL,
            is_free BOOLEAN NOT NULL
        )
    """,
    "tasks": """
        CREATE TABLE tasks (
            id CHAR(32) PRIMARY KEY,
            node_id VARCHAR(64) NOT NULL,
            canvas_id CHAR(32) NOT NULL,
            user_id CHAR(32) NOT NULL,
            model_id VARCHAR(64) NOT NULL,
            model_uid CHAR(32),
            provider VARCHAR(32) NOT NULL,
            params_json TEXT NOT NULL,
            status VARCHAR(16) NOT NULL,
            provider_task_id VARCHAR(128),
            credit_cost INTEGER NOT NULL,
            prompt_tokens INTEGER NOT NULL,
            completion_tokens INTEGER NOT NULL,
            latency_ms INTEGER NOT NULL,
            asset_id CHAR(32),
            error_code VARCHAR(64),
            error_message TEXT,
            created_at DATETIME NOT NULL,
            started_at DATETIME,
            finished_at DATETIME
        )
    """,
    "assets": """
        CREATE TABLE assets (
            id CHAR(32) PRIMARY KEY,
            owner_id CHAR(32) NOT NULL,
            kind VARCHAR(16) NOT NULL,
            storage_key VARCHAR(255) NOT NULL,
            mime VARCHAR(64) NOT NULL,
            bytes INTEGER NOT NULL,
            width INTEGER,
            height INTEGER,
            filename VARCHAR(255),
            created_at DATETIME NOT NULL
        )
    """,
    "ledgers": """
        CREATE TABLE ledgers (
            id CHAR(32) PRIMARY KEY,
            user_id CHAR(32) NOT NULL,
            kind VARCHAR(16) NOT NULL,
            amount INTEGER NOT NULL,
            balance_after INTEGER NOT NULL,
            ref_type VARCHAR(32) NOT NULL,
            ref_id VARCHAR(64) NOT NULL,
            note TEXT,
            operator_id CHAR(32),
            created_at DATETIME NOT NULL
        )
    """,
    "app_settings": """
        CREATE TABLE app_settings (
            key VARCHAR(64) PRIMARY KEY,
            value TEXT NOT NULL
        )
    """,
    "recharge_requests": """
        CREATE TABLE recharge_requests (
            id CHAR(32) PRIMARY KEY,
            user_id CHAR(32) NOT NULL,
            amount_cny INTEGER NOT NULL,
            credits INTEGER NOT NULL,
            screenshot_key VARCHAR(255),
            note TEXT,
            status VARCHAR(16) NOT NULL,
            operator_id CHAR(32),
            reject_reason TEXT,
            created_at DATETIME NOT NULL,
            handled_at DATETIME
        )
    """,
}

#: 新增字段的期望集合（v1 基线之后允许新增的全部列）。
#: = 计费四列 + 持久队列在 tasks 上的十个执行态字段 + 项目/画布软删除两列。
#: 旧库升级后这些列必须**带着可用默认值**出现（phase='queued'、attempt=0、
#: deleted_at/其余为 NULL）。
EXPECTED_NEW_COLUMNS = {
    "canvases.deleted_at",
    "projects.deleted_at",
    "projects.share_token",
    "projects.folder",
    "assets.tags_json",
    "assets.rating",
    "assets.rating_count",
    "ledgers.wallet",
    "ledgers.bucket",
    "models.free_credit_rate",
    # R86 媒体编辑能力配置化：模型加媒体操作列 + 供应商加网关域名
    "models.media_operation",
    "providers.bridge_url",
    # R90 模型能力声明：支持的比例/分辨率/时长
    "models.supported_params",
    "tasks.wallet",
    # 持久队列（Task 即队列）
    "tasks.phase",
    "tasks.attempt",
    "tasks.lease_owner",
    "tasks.lease_expires_at",
    "tasks.heartbeat_at",
    "tasks.deadline_at",
    "tasks.next_poll_at",
    "tasks.submitted_at",
    "tasks.provider_key_ref",
    "tasks.provider_fingerprint",
    # R73 注册登录：邮箱 + 手机号（老账号两列 NULL）
    "users.email",
    "users.phone",
    # R79 账号完善：头像存储 key（老账号 NULL）
    "users.avatar_key",
}

#: 迁移后 model 层声明了、库里却没有的表
EXPECTED_NEW_TABLES = {
    "admin_change_proposals",
    "admin_action_audits",
    # R92 管理 Agent 会话
    "admin_agent_sessions",
    "admin_agent_messages",
    "project_templates",
    "template_likes",
    "character_assets",
    "character_redemptions",
    "project_comments",
    "project_likes",
    "project_favorites",
    "canvas_snapshots",
    "events",
    "event_entries",
    "courses",
    "reports",
    "voice_favorites",
    "asset_ratings",
    "api_keys",
    "project_collaborators",
    # R73 注册登录：邮箱验证码 + 发件邮箱
    "email_codes",
    "mailboxes",
    # R76 意见反馈
    "feedbacks",
    # R77 站内公告
    "announcements",
    "announcement_reads",
    # R81 站内私信
    "messages",
    # R78 论坛
    "forum_categories",
    "forum_topics",
    "forum_posts",
    # R80 论坛增强：点赞 + 收藏
    "forum_topic_likes",
    "forum_topic_favorites",
    # 把画布发布为案例（契约 docs/specs/2026-12-02-case-publish.md §1）
    "case_submissions",
}

#: 旧库升级后必须**补建**的索引（表已在、索引缺）。
#: 值与 ``app/migrate.py::V_NEXT_INDEXES`` 和 ``app/models.py`` 的 ``Index(...)``
#: 三处一致；不同步的话 ``build_plan`` 会 fail-closed（模型/白名单漂移）。
#: 列序有意义：``(created_at, id)`` 才吃得住 ``ORDER BY created_at DESC, id DESC``。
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

SENTINEL = {
    "user_id": "11111111111111111111111111111111",
    "ledger_id": "22222222222222222222222222222222",
    "task_id": "33333333333333333333333333333333",
    "model_uid": "44444444444444444444444444444444",
    "note": "迁移前写入的哨兵流水",
}


# --------------------------------------------------------------------------- #
# 工具
# --------------------------------------------------------------------------- #


def url_for(db_path: Path) -> str:
    return f"sqlite:///{db_path}"


def make_old_db(tmp_path: Path, *, tables: list[str] | None = None) -> Path:
    """按旧形状手工建库（不经过 SQLAlchemy，避免"用模型建旧库"的循环论证）。"""
    db_path = tmp_path / "huabu.db"
    conn = sqlite3.connect(db_path)
    try:
        for name, ddl in OLD_CORE_DDL.items():
            if tables is not None and name not in tables:
                continue
            conn.execute(ddl)
        conn.commit()
    finally:
        conn.close()
    return db_path


def seed_old_rows(db_path: Path) -> None:
    """在旧库里写入哨兵数据：迁移后这些行必须还在，且新字段拿到默认值。"""
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "INSERT INTO users (id, account, password_hash, role, credits, status, created_at)"
            " VALUES (?, 'alice', 'hash', 'user', 7, 'active', '2024-01-01 00:00:00')",
            (SENTINEL["user_id"],),
        )
        conn.execute(
            "INSERT INTO ledgers (id, user_id, kind, amount, balance_after, ref_type, ref_id,"
            " note, operator_id, created_at)"
            " VALUES (?, ?, 'consume', 15, 0, 'task', 't-sentinel', ?, NULL,"
            " '2024-01-01 00:00:00')",
            (SENTINEL["ledger_id"], SENTINEL["user_id"], SENTINEL["note"]),
        )
        conn.execute(
            "INSERT INTO tasks (id, node_id, canvas_id, user_id, model_id, model_uid, provider,"
            " params_json, status, provider_task_id, credit_cost, prompt_tokens,"
            " completion_tokens, latency_ms, asset_id, error_code, error_message,"
            " created_at, started_at, finished_at)"
            " VALUES (?, 'node-1', 'canvas-1', ?, 'gpt-image-1', NULL, 'laozhang',"
            " '{\"prompt\": \"sentinel\"}', 'succeeded', NULL, 15, 0, 0, 0, NULL, NULL, NULL,"
            " '2024-01-01 00:00:00', NULL, NULL)",
            (SENTINEL["task_id"], SENTINEL["user_id"]),
        )
        conn.execute(
            "INSERT INTO models (uid, id, provider, provider_id, display_name, kind, credit_rate,"
            " enabled, sort, supports_reference, supports_image_input, cost_input, cost_output,"
            " cost_unit, margin, is_free)"
            " VALUES (?, 'gpt-image-1', 'laozhang', NULL, '哨兵模型', 'image', 15, 1, 0, 0, 0,"
            " 0.0, 0.0, 'per_image', 1.2, 0)",
            (SENTINEL["model_uid"],),
        )
        conn.commit()
    finally:
        conn.close()


def run_cli(db_path: Path, *extra: str) -> subprocess.CompletedProcess[str]:
    """真跑 ``python -m app.migrate``：这才是镜像里的入口。"""
    env = {key: value for key, value in os.environ.items() if key != "DATABASE_URL"}
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "app.migrate",
            "--database-url",
            url_for(db_path),
            *extra,
        ],
        cwd=str(SERVER_DIR),
        capture_output=True,
        text=True,
        env=env,
        timeout=180,
    )


def columns_of(db_path: Path, table: str) -> set[str]:
    conn = sqlite3.connect(db_path)
    try:
        return {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
    finally:
        conn.close()


def tables_of(db_path: Path) -> set[str]:
    conn = sqlite3.connect(db_path)
    try:
        return {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            if not row[0].startswith("sqlite_")
        }
    finally:
        conn.close()


def scalar(db_path: Path, sql: str, params: tuple = ()):
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute(sql, params).fetchone()
    finally:
        conn.close()


def schema_dump(db_path: Path) -> list[tuple]:
    """整个 schema 的快照，用来断言"第二次运行什么都没写"。"""
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall()
    finally:
        conn.close()


def indexes_of(db_path: Path, table: str) -> dict[str, tuple[str, ...]]:
    """{索引名: 列序}；只看显式建的索引，``sqlite_autoindex_*`` 是唯一约束自带的。"""
    conn = sqlite3.connect(db_path)
    try:
        indexes: dict[str, tuple[str, ...]] = {}
        for _seq, name, _unique, _origin, _partial in conn.execute(
            f'PRAGMA index_list("{table}")'
        ):
            if name.startswith("sqlite_autoindex_"):
                continue
            columns = tuple(
                row[2] for row in conn.execute(f'PRAGMA index_info("{name}")')
            )
            indexes[name] = columns
        return indexes
    finally:
        conn.close()


def collect() -> tuple[list[str], Callable[[str], None]]:
    """收集 CLI 输出：``out`` 参数就是一个普通的行回调。"""
    lines: list[str] = []
    return lines, lines.append


def run_cli_url(database_url: str, *extra: str) -> subprocess.CompletedProcess[str]:
    """同一个 CLI 入口，但 URL 由调用方给（用来喂非 SQLite 的假 URL）。"""
    env = {key: value for key, value in os.environ.items() if key != "DATABASE_URL"}
    return subprocess.run(
        [sys.executable, "-m", "app.migrate", "--database-url", database_url, *extra],
        cwd=str(SERVER_DIR),
        capture_output=True,
        text=True,
        env=env,
        timeout=180,
    )


def drop_column(db_path: Path, table: str, column: str) -> None:
    """干掉一个 v1 列，模拟"库被改坏"。"""
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(f'ALTER TABLE "{table}" DROP COLUMN "{column}"')
        conn.commit()
    finally:
        conn.close()


def backup_files(directory: Path) -> list[Path]:
    return sorted(directory.glob("*.bak-*"))


def plan_for(db_path: Path):
    """(engine, plan)：调用方负责 ``engine.dispose()``。"""
    engine = migrate_module.make_engine(url_for(db_path))
    plan = migrate_module.build_plan(engine, database_url=url_for(db_path))
    return engine, plan


#: 一条在 SQLite 上**真的**会失败的 ALTER。
#:
#: 注意：``ADD COLUMN x NO_SUCH_TYPE`` 在 SQLite 上不会失败 —— 未知类型名是合法的
#: （落到 NUMERIC affinity），拿它做失败注入等于什么都没注入。这里用"重复列名"，
#: 才是确定的 ``duplicate column name`` 错误。
FAILING_ALTER_DDL = 'ALTER TABLE models ADD COLUMN "id" TEXT'


def with_broken_alter(plan, index: int = 1):
    """把计划里第 ``index`` 条 ALTER 换成必然失败的 DDL（前一条会先成功）。"""
    additions = list(plan.additions)
    additions[index] = dataclasses.replace(additions[index], ddl=FAILING_ALTER_DDL)
    return dataclasses.replace(plan, additions=tuple(additions))


# --------------------------------------------------------------------------- #
# dry-run
# --------------------------------------------------------------------------- #


def test_dry_run_prints_plan_and_changes_nothing(tmp_path):
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    before = columns_of(db_path, "ledgers"), columns_of(db_path, "tasks"), columns_of(
        db_path, "models"
    )

    lines, sink = collect()
    result = migrate_module.migrate(database_url=url_for(db_path), dry_run=True, out=sink)
    text = "\n".join(lines)

    # 计划里必须逐条列出要加的字段（含 DDL）与要建的表
    for label in ("ledgers.wallet", "ledgers.bucket", "models.free_credit_rate", "tasks.wallet"):
        assert label in text
    assert "ALTER TABLE \"ledgers\" ADD COLUMN \"wallet\"" in text
    assert "NOT NULL DEFAULT 'paid'" in text
    for table in EXPECTED_NEW_TABLES:
        assert table in text
    assert "DRY-RUN" in text
    assert result.dry_run is True
    assert result.changed is False
    assert {add.label for add in result.plan.additions} == EXPECTED_NEW_COLUMNS
    # 旧库一个索引都没有 → 计划里必须列出要补的索引，且此时库里还没建
    assert {
        (creation.table, creation.index, creation.columns)
        for creation in result.plan.indexes_to_create
    } == {
        (table, index, columns)
        for table, per_table in EXPECTED_NEW_INDEXES.items()
        for index, columns in per_table.items()
    }
    assert "要补建的索引" in text
    assert "CREATE INDEX IF NOT EXISTS ix_ledgers_created_at_id" in text
    for table, per_table in EXPECTED_NEW_INDEXES.items():
        assert not (set(per_table) & set(indexes_of(db_path, table)))

    # 库里什么都没变：没有新字段、没有新表、没有备份文件
    assert columns_of(db_path, "ledgers") == before[0]
    assert columns_of(db_path, "tasks") == before[1]
    assert columns_of(db_path, "models") == before[2]
    assert not (EXPECTED_NEW_TABLES & tables_of(db_path))
    assert list(tmp_path.glob("*.bak-*")) == []


def test_cli_dry_run_exit_code_zero(tmp_path):
    db_path = make_old_db(tmp_path)
    completed = run_cli(db_path, "--dry-run")
    assert completed.returncode == 0, completed.stderr
    assert "ledgers.wallet" in completed.stdout
    assert "DRY-RUN" in completed.stdout
    assert "wallet" not in columns_of(db_path, "ledgers")


# --------------------------------------------------------------------------- #
# 真跑
# --------------------------------------------------------------------------- #


def test_real_run_adds_wallet_columns_with_defaults_and_keeps_data(tmp_path):
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)

    lines, sink = collect()
    result = migrate_module.migrate(database_url=url_for(db_path), out=sink)

    assert result.changed is True
    assert {add.label for add in result.plan.additions} == EXPECTED_NEW_COLUMNS

    # 字段到位
    assert {"wallet", "bucket"} <= columns_of(db_path, "ledgers")
    assert "free_credit_rate" in columns_of(db_path, "models")
    assert "wallet" in columns_of(db_path, "tasks")

    # 已有行拿到默认值
    assert scalar(db_path, "SELECT wallet, bucket FROM ledgers") == ("paid", None)
    assert scalar(db_path, "SELECT free_credit_rate FROM models") == (1,)
    assert scalar(db_path, "SELECT wallet FROM tasks") == ("paid",)

    # 原有数据一字未动
    assert scalar(
        db_path, "SELECT note, amount, balance_after, ref_id FROM ledgers"
    ) == (SENTINEL["note"], 15, 0, "t-sentinel")
    assert scalar(db_path, "SELECT params_json, status, credit_cost FROM tasks") == (
        '{"prompt": "sentinel"}',
        "succeeded",
        15,
    )
    assert scalar(db_path, "SELECT account, credits FROM users") == ("alice", 7)
    assert scalar(db_path, "SELECT display_name, credit_rate FROM models") == ("哨兵模型", 15)

    # 模型里声明、旧库里没有的表也建出来了
    assert EXPECTED_NEW_TABLES <= tables_of(db_path)
    assert tables_of(db_path) == set(Base.metadata.tables)


def test_second_run_is_idempotent(tmp_path):
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)

    migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)
    schema_before = schema_dump(db_path)

    lines, sink = collect()
    second = migrate_module.migrate(database_url=url_for(db_path), out=sink)
    text = "\n".join(lines)

    assert second.changed is False
    assert second.plan.has_changes is False
    assert "already up to date" in text
    assert second.backup_created is None

    schema_after = schema_dump(db_path)
    assert schema_after == schema_before


# --------------------------------------------------------------------------- #
# 索引补建（账本 / 任务列表的排序索引）
# --------------------------------------------------------------------------- #


def test_vnext_indexes_match_the_model_declarations():
    """白名单 → 模型 → 期望集合三处必须是同一份事实。"""
    metadata = Base.metadata
    for table, per_table in migrate_module.V_NEXT_INDEXES.items():
        declared = {index.name: index for index in metadata.tables[table].indexes}
        for index_name, columns in per_table.items():
            assert index_name in declared, f"{table}.{index_name} 没在模型里声明"
            assert tuple(column.name for column in declared[index_name].columns) == columns
    # 反向：期望集合里写的就是这三张表的索引，不多不少
    assert {
        table: dict(per_table) for table, per_table in migrate_module.V_NEXT_INDEXES.items()
    } == EXPECTED_NEW_INDEXES


def test_real_run_builds_ledger_and_task_indexes_with_the_same_column_order(tmp_path):
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)

    lines, sink = collect()
    result = migrate_module.migrate(database_url=url_for(db_path), out=sink)
    text = "\n".join(lines)

    assert {(c.table, c.index) for c in result.indexes_created} == {
        (table, index)
        for table, per_table in EXPECTED_NEW_INDEXES.items()
        for index in per_table
    }
    assert "已建索引: ledgers.ix_ledgers_created_at_id" in text

    for table, per_table in EXPECTED_NEW_INDEXES.items():
        actual = indexes_of(db_path, table)
        for index_name, columns in per_table.items():
            assert actual.get(index_name) == columns, f"{table}.{index_name} 列序不对"

    # 索引只是加速读，数据一行没动
    assert scalar(db_path, "SELECT note FROM ledgers") == (SENTINEL["note"],)


def test_indexes_are_idempotent_on_second_run(tmp_path):
    db_path = make_old_db(tmp_path)
    migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)
    before = {table: indexes_of(db_path, table) for table in EXPECTED_NEW_INDEXES}

    second = migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)

    assert second.changed is False
    assert second.indexes_created == ()
    assert {table: indexes_of(db_path, table) for table in EXPECTED_NEW_INDEXES} == before


def test_existing_index_with_wrong_column_order_fails_closed(tmp_path):
    """同名索引、列序反了：不能当"已升级"，也不能 DROP 重建 —— 必须中止且不动库。"""
    db_path = make_old_db(tmp_path)
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "CREATE INDEX ix_ledgers_created_at_id ON ledgers (id, created_at)"
        )
        conn.commit()
    finally:
        conn.close()

    engine = migrate_module.make_engine(url_for(db_path))
    try:
        with pytest.raises(migrate_module.MigrationError) as excinfo:
            migrate_module.build_plan(engine, database_url=url_for(db_path))
    finally:
        engine.dispose()
    assert "列序" in str(excinfo.value)

    # fail-closed 之后库还是原样（只有我们手工建的那条错序索引，列也没加）
    assert indexes_of(db_path, "ledgers") == {"ix_ledgers_created_at_id": ("id", "created_at")}
    assert "wallet" not in columns_of(db_path, "ledgers")


def test_allowlisted_index_missing_from_model_fails_closed(tmp_path, monkeypatch):
    """白名单写了模型没声明的索引 → 两条建表路径会分叉，必须中止。"""
    db_path = make_old_db(tmp_path)
    monkeypatch.setitem(
        migrate_module.V_NEXT_INDEXES,
        "ledgers",
        {
            **migrate_module.V_NEXT_INDEXES["ledgers"],
            "ix_ledgers_typo": ("amount",),
        },
    )
    engine = migrate_module.make_engine(url_for(db_path))
    try:
        with pytest.raises(migrate_module.MigrationError) as excinfo:
            migrate_module.build_plan(engine, database_url=url_for(db_path))
    finally:
        engine.dispose()
    assert "索引白名单与模型不一致" in str(excinfo.value)


def test_schema_init_detects_missing_indexes_as_out_of_date(tmp_path):
    """列都齐了、只是没索引 → 启动路径也必须认为"过旧"并自动补索引。

    回归点：``schema_init`` 原先把"待升级"判定成"缺表 + 缺列"，于是
    ``create_all`` 建过一遍表、索引又被 DB 丢掉（或旧版本建的库）时，
    账本列表会一直全表排序而没人发现。
    """
    from app import schema_init

    db_path = tmp_path / "fresh.db"
    engine = migrate_module.make_engine(url_for(db_path))
    try:
        Base.metadata.create_all(engine)
        assert schema_init._out_of_date(engine) is False

        # 手动丢掉索引，模拟"列齐全但没有索引"的旧库
        conn = sqlite3.connect(db_path)
        try:
            for table, per_table in EXPECTED_NEW_INDEXES.items():
                for index_name in per_table:
                    conn.execute(f'DROP INDEX "{index_name}"')
            conn.commit()
        finally:
            conn.close()

        assert schema_init._out_of_date(engine) is True
        assert schema_init._out_of_date_indexes(engine) == [
            "ledgers.ix_ledgers_bucket",
            "ledgers.ix_ledgers_created_at_id",
            "ledgers.ix_ledgers_user_id_created_at",
            "tasks.ix_tasks_created_at_id",
            "tasks.ix_tasks_status_created_at",
            "tasks.ix_tasks_user_id_created_at",
        ]

        assert schema_init.ensure_schema(engine) == schema_init.MIGRATED
        assert schema_init._out_of_date(engine) is False
        for table, per_table in EXPECTED_NEW_INDEXES.items():
            assert set(per_table) <= set(indexes_of(db_path, table))
    finally:
        engine.dispose()


def test_cli_second_run_exits_zero(tmp_path):
    db_path = make_old_db(tmp_path)
    first = run_cli(db_path)
    assert first.returncode == 0, first.stderr

    second = run_cli(db_path)
    assert second.returncode == 0, second.stderr
    assert "already up to date" in second.stdout


# --------------------------------------------------------------------------- #
# 备份
# --------------------------------------------------------------------------- #


def test_real_run_creates_backup_with_old_schema(tmp_path):
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)

    migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)

    backups = sorted(tmp_path.glob("huabu.db.bak-*"))
    assert len(backups) == 1
    backup = backups[0]
    assert backup.is_file() and backup.stat().st_size > 0

    # 备份里还是旧结构（没有新字段）
    assert "wallet" not in columns_of(backup, "ledgers")
    assert "bucket" not in columns_of(backup, "ledgers")
    assert "wallet" not in columns_of(backup, "tasks")
    assert "free_credit_rate" not in columns_of(backup, "models")
    assert not (EXPECTED_NEW_TABLES & tables_of(backup))

    # 备份里哨兵数据完好（备份发生在任何改动之前）
    assert scalar(backup, "SELECT note FROM ledgers") == (SENTINEL["note"],)
    assert scalar(backup, "SELECT account FROM users") == ("alice",)

    # 主库确实已经迁移过，两者不同源
    assert "wallet" in columns_of(db_path, "ledgers")


# --------------------------------------------------------------------------- #
# fail-closed
# --------------------------------------------------------------------------- #


def test_damaged_db_exits_nonzero_without_changes(tmp_path):
    db_path = make_old_db(tmp_path, tables=["users", "projects"])
    columns_before = columns_of(db_path, "users")
    tables_before = tables_of(db_path)

    completed = run_cli(db_path)

    assert completed.returncode != 0
    message = completed.stdout + completed.stderr
    assert "tasks" in message  # 明确点出缺的核心表
    assert "缺少核心表" in message or "核心表" in message

    # 什么都没建、什么都没改、也没有备份
    assert tables_of(db_path) == tables_before
    assert columns_of(db_path, "users") == columns_before
    assert list(tmp_path.glob("*.bak-*")) == []


# --------------------------------------------------------------------------- #
# 全新库
# --------------------------------------------------------------------------- #


def test_fresh_empty_file_creates_all_tables_without_seed(tmp_path):
    db_path = tmp_path / "huabu.db"
    db_path.touch()  # 空文件：应当被当成全新库

    completed = run_cli(db_path)
    assert completed.returncode == 0, completed.stderr

    assert tables_of(db_path) == set(Base.metadata.tables)
    for table in EXPECTED_NEW_TABLES:
        assert table in tables_of(db_path)
    for table in ("users", "models", "tasks", "ledgers"):
        assert scalar(db_path, f'SELECT COUNT(*) FROM "{table}"') == (0,)


def test_fresh_directory_is_created(tmp_path):
    """默认部署路径下的父目录不存在时也要能建库。"""
    db_path = tmp_path / "data" / "huabu.db"
    completed = run_cli(db_path)
    assert completed.returncode == 0, completed.stderr
    assert db_path.is_file()
    assert {"wallet", "bucket"} <= columns_of(db_path, "ledgers")


# --------------------------------------------------------------------------- #
# 隔离：迁移模块自己不许碰真实库
# --------------------------------------------------------------------------- #


def test_import_does_not_load_app_db_or_settings(tmp_path):
    """``import app.migrate`` 不许顺带导入 ``app.db``（那会读 settings/.env）。"""
    code = (
        "import sys, app.migrate as m; "
        "meta = m.load_metadata(); "
        "print('admin_change_proposals' in meta.tables, "
        "'admin_action_audits' in meta.tables, "
        "'app.db' in sys.modules, 'app.config' in sys.modules)"
    )
    completed = subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(SERVER_DIR),
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert completed.returncode == 0, completed.stderr
    # 管理控制台的两张表必须已注册，且全程没有导入 app.db / app.config
    assert completed.stdout.split() == ["True", "True", "False", "False"]


def test_explicit_url_wins_over_env(tmp_path, monkeypatch):
    """``--database-url`` 必须优先于环境变量，环境变量优先于内置默认值。"""
    (tmp_path / "env").mkdir()
    env_db = make_old_db(tmp_path / "env", tables=[])
    explicit_db = tmp_path / "explicit.db"

    monkeypatch.setenv("DATABASE_URL", url_for(env_db))
    assert migrate_module.resolve_database_url() == url_for(env_db)
    assert migrate_module.resolve_database_url(url_for(explicit_db)) == url_for(explicit_db)

    monkeypatch.delenv("DATABASE_URL")
    assert migrate_module.resolve_database_url() == migrate_module.DEFAULT_DATABASE_URL


# --------------------------------------------------------------------------- #
# v1 基线：14 张核心表都要有完整列映射（缺陷 2）
# --------------------------------------------------------------------------- #


def test_baseline_v1_columns_cover_all_core_tables():
    """基线必须覆盖全部核心表，且恰好等于"ORM 列 − vNext 四个新列"。"""
    baseline = migrate_module.BASELINE_V1_COLUMNS
    assert set(baseline) == set(migrate_module.CORE_TABLES)

    for name in migrate_module.CORE_TABLES:
        v1 = set(baseline[name])
        new = set(migrate_module.V_NEXT_COLUMNS.get(name, frozenset()))
        assert not (v1 & new), f"{name}: 基线不该包含 vNext 新列 {v1 & new}"
        orm = {column.name for column in Base.metadata.tables[name].columns}
        assert orm == v1 | new, f"{name}: 基线+新列 != ORM 列（差 {orm ^ (v1 | new)}）"


def test_old_fixture_is_exactly_the_v1_shape():
    """手工旧库的 DDL 必须与冻结基线逐列一致，否则"旧库能迁移"就不可信。"""
    conn = sqlite3.connect(":memory:")
    try:
        for ddl in OLD_CORE_DDL.values():
            conn.execute(ddl)
        for name in OLD_CORE_DDL:
            columns = {row[1] for row in conn.execute(f'PRAGMA table_info("{name}")')}
            assert columns == set(migrate_module.BASELINE_V1_COLUMNS[name]), name
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("table", "column"),
    [
        ("users", "credits"),
        ("assets", "storage_key"),
        ("tasks", "error_message"),
    ],
)
def test_missing_legacy_column_anywhere_is_rejected(tmp_path, table, column):
    """任何核心表丢任意 v1 列都必须 fail-closed：非零退出、零改动、零备份。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    drop_column(db_path, table, column)
    columns_before = columns_of(db_path, table)
    tables_before = tables_of(db_path)

    completed = run_cli(db_path)

    assert completed.returncode != 0
    blob = completed.stdout + completed.stderr
    assert f"{table}({column})" in blob, blob
    assert "旧库结构不完整" in blob

    # 非零退出就绝不能有半截迁移、也不能留下备份
    assert columns_of(db_path, table) == columns_before
    assert tables_of(db_path) == tables_before
    assert not (EXPECTED_NEW_TABLES & tables_of(db_path))
    assert backup_files(tmp_path) == []
    assert scalar(db_path, "SELECT COUNT(*) FROM ledgers") == (1,)


# --------------------------------------------------------------------------- #
# 原子性：注入失败必须整体回滚（缺陷 1）
# --------------------------------------------------------------------------- #


def test_failed_second_alter_rolls_back_columns_and_tables(tmp_path):
    """默认顺序（建表 → 加字段）：第二条 ALTER 炸了，前面加好的列和建好的表都要没。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    engine, plan = plan_for(db_path)
    assert plan.tables_to_create == tuple(sorted(EXPECTED_NEW_TABLES))
    # 加字段按表名排序：assets 排在 canvases 之前，所以第一条是 assets 的新列
    assert [add.label for add in plan.additions][0] == "assets.tags_json"
    columns_before = {
        name: columns_of(db_path, name)
        for name in ("assets", "canvases", "projects", "ledgers", "models", "tasks")
    }

    try:
        with pytest.raises(Exception) as excinfo:
            migrate_module.apply_plan(engine, with_broken_alter(plan, 1))
    finally:
        engine.dispose()
    assert "duplicate column name" in str(excinfo.value)

    # 前面几条 ALTER（canvases.deleted_at、projects.deleted_at…）已经执行过，
    # 但它们必须跟着失败的这条一起回滚
    assert columns_of(db_path, "canvases") == columns_before["canvases"]
    assert columns_of(db_path, "projects") == columns_before["projects"]
    assert columns_of(db_path, "ledgers") == columns_before["ledgers"]
    assert columns_of(db_path, "models") == columns_before["models"]
    assert columns_of(db_path, "tasks") == columns_before["tasks"]
    assert "wallet" not in columns_of(db_path, "ledgers")
    # 先建出来的两张表也必须消失
    assert not (EXPECTED_NEW_TABLES & tables_of(db_path))
    # 原有数据一行不少
    assert scalar(db_path, "SELECT COUNT(*) FROM ledgers") == (1,)
    assert scalar(db_path, "SELECT note FROM ledgers") == (SENTINEL["note"],)


def test_failed_create_after_alters_rolls_back_added_columns(tmp_path):
    """反过来的顺序（先加字段、再建表）：建表失败时，已加的列也必须全部撤销。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    engine, plan = plan_for(db_path)
    columns_before = {name: columns_of(db_path, name) for name in ("ledgers", "models", "tasks")}

    statements = migrate_module.migration_statements(plan, migrate_module.load_metadata(), engine)
    alters = tuple(item for item in statements if item[0].startswith("alter "))
    creates = tuple(item for item in statements if not item[0].startswith("alter "))
    assert len(alters) == len(EXPECTED_NEW_COLUMNS)
    assert len(creates) >= len(EXPECTED_NEW_TABLES)
    # 先跑完四条 ALTER，再让建表这一步失败（ledgers 已存在 → table already exists）
    collision = ('CREATE TABLE "ledgers" ("id" CHAR(32))',)
    reordered = alters + creates + (("create-table collision",) + collision,)

    try:
        with pytest.raises(Exception) as excinfo:
            migrate_module.apply_plan(engine, plan, statements=reordered)
    finally:
        engine.dispose()
    assert "already exists" in str(excinfo.value) or "no such table" in str(excinfo.value)

    assert columns_of(db_path, "ledgers") == columns_before["ledgers"]
    assert columns_of(db_path, "models") == columns_before["models"]
    assert columns_of(db_path, "tasks") == columns_before["tasks"]
    assert not (EXPECTED_NEW_TABLES & tables_of(db_path))
    assert scalar(db_path, "SELECT COUNT(*) FROM ledgers") == (1,)


def test_apply_plan_does_not_route_ddl_through_metadata_create_all(tmp_path, monkeypatch):
    """DDL 必须由我们自己编译：``create_all`` 自己管连接/事务，塞不进手工事务。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    engine, plan = plan_for(db_path)

    def forbidden(*_args, **_kwargs):  # pragma: no cover - 被调用就是失败
        raise AssertionError("apply_plan 不该调用 MetaData.create_all")

    monkeypatch.setattr(migrate_module.MetaData, "create_all", forbidden)
    try:
        migrate_module.apply_plan(engine, plan)
    finally:
        engine.dispose()

    assert {"wallet", "bucket"} <= columns_of(db_path, "ledgers")
    assert EXPECTED_NEW_TABLES <= tables_of(db_path)


def test_created_tables_carry_the_same_ddl_and_indexes_as_create_all(tmp_path):
    """手编译的建表语句要和 ``create_all`` 等价：否则迁移出来的库与全新建的库不同源。"""
    reference = tmp_path / "reference.db"
    reference_engine = migrate_module.make_engine(url_for(reference))
    Base.metadata.create_all(reference_engine)
    reference_engine.dispose()

    workdir = tmp_path / "work"
    workdir.mkdir()
    db_path = make_old_db(workdir)
    migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)

    def dump(path: Path) -> dict[tuple[str, str], str | None]:
        conn = sqlite3.connect(path)
        try:
            return {
                (row[0], row[1]): row[3]
                for row in conn.execute(
                    "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name"
                )
            }
        finally:
            conn.close()

    reference_dump = dump(reference)
    migrated_dump = dump(db_path)
    for table in EXPECTED_NEW_TABLES:
        assert migrated_dump[("table", table)] == reference_dump[("table", table)]
    for key, sql in reference_dump.items():
        if key[0] != "index":
            continue
        if not any(name in key[1] for name in EXPECTED_NEW_TABLES):
            continue
        assert key in migrated_dump, f"漏建索引 {key[1]}"
        assert migrated_dump[key] == sql


# --------------------------------------------------------------------------- #
# 备份：WAL 安全、可校验、幂等（缺陷 3）
# --------------------------------------------------------------------------- #


def test_backup_in_wal_mode_contains_uncheckpointed_rows(tmp_path):
    """WAL 模式 + 未 checkpoint 的写：备份里必须能看到这些行（copy2 会丢）。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)

    keeper = sqlite3.connect(db_path)
    try:
        assert keeper.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        keeper.execute("PRAGMA wal_autocheckpoint=0")
        keeper.execute(
            "INSERT INTO users (id, account, password_hash, role, credits, status, created_at)"
            " VALUES ('55555555555555555555555555555555', 'bob-wal', 'hash', 'user', 3,"
            " 'active', '2024-02-02 00:00:00')"
        )
        keeper.execute(
            "INSERT INTO ledgers (id, user_id, kind, amount, balance_after, ref_type, ref_id,"
            " note, operator_id, created_at)"
            " VALUES ('66666666666666666666666666666666',"
            " '55555555555555555555555555555555', 'recharge', 3, 3, 'recharge', 'r-wal',"
            " '还在 WAL 里的一行', NULL, '2024-02-02 00:00:00')"
        )
        keeper.commit()
        wal_path = Path(str(db_path) + "-wal")
        assert wal_path.exists() and wal_path.stat().st_size > 0, "写没有留在 -wal 里，测试前提不成立"

        result = migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)
    finally:
        keeper.close()

    assert result.backup_created is not None
    backup = result.backup_created
    assert backup.is_file()
    # 备份里既有哨兵行，也有只存在于 -wal 的那两行
    assert scalar(backup, "SELECT COUNT(*) FROM users") == (2,)
    assert scalar(backup, "SELECT account FROM users WHERE account = 'bob-wal'") == ("bob-wal",)
    assert scalar(backup, "SELECT note FROM ledgers WHERE ref_id = 'r-wal'") == (
        "还在 WAL 里的一行",
    )
    # 备份是迁移前的形状
    assert "wallet" not in columns_of(backup, "ledgers")
    assert not (EXPECTED_NEW_TABLES & tables_of(backup))


def test_backup_row_counts_match_source_and_integrity_is_checked(tmp_path):
    """备份必须能打开、integrity_check 为 ok、每张表行数与源库一致。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    expected = {
        name: scalar(db_path, f'SELECT COUNT(*) FROM "{name}"')[0]
        for name in migrate_module.CORE_TABLES
    }

    result = migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)
    backup = result.backup_created
    assert backup is not None

    conn = sqlite3.connect(backup)
    try:
        assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        tables = conn.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='table'").fetchone()
        assert tables[0] > 0
    finally:
        conn.close()
    for name, count in expected.items():
        assert scalar(backup, f'SELECT COUNT(*) FROM "{name}"') == (count,), name


def test_backup_verification_failure_aborts_before_any_ddl(tmp_path, monkeypatch):
    """行数校验不过就不许动原库：一个字段都不加，一张表都不建。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)
    columns_before = {name: columns_of(db_path, name) for name in ("ledgers", "models", "tasks")}
    calls: list[int] = []

    def lying_counts(_connection, tables):
        calls.append(1)
        # 第一次读源库、第二次读备份：让两边行数不一致
        return {name: (1 if len(calls) == 1 else 0) for name in tables} if calls else {}

    monkeypatch.setattr(migrate_module, "_table_row_counts", lying_counts)
    with pytest.raises(migrate_module.MigrationError) as excinfo:
        migrate_module.migrate(database_url=url_for(db_path), out=lambda _line: None)
    assert "备份校验失败" in str(excinfo.value)

    for name, before in columns_before.items():
        assert columns_of(db_path, name) == before, name
    assert not (EXPECTED_NEW_TABLES & tables_of(db_path))
    assert backup_files(tmp_path), "备份文件已经生成（但它没通过校验，所以原库没动）"


def test_second_run_adds_no_new_backup_file(tmp_path):
    """已经迁移过的库再跑一次：退出码 0、不产生第二个备份文件。"""
    db_path = make_old_db(tmp_path)
    seed_old_rows(db_path)

    first = run_cli(db_path)
    assert first.returncode == 0, first.stderr
    backups_after_first = backup_files(tmp_path)
    assert len(backups_after_first) == 1

    second = run_cli(db_path)
    assert second.returncode == 0, second.stderr
    assert "already up to date" in second.stdout
    assert backup_files(tmp_path) == backups_after_first


# --------------------------------------------------------------------------- #
# 后端白名单：sqlite + postgresql 放行，其它在建 engine 之前拒绝（缺陷 4）
# --------------------------------------------------------------------------- #

MYSQL_URL = "mysql+pymysql://user:secret@localhost:3306/huabu"
POSTGRES_URL = "postgresql+psycopg://user:secret@localhost:5432/huabu"


def test_supported_schemes_are_sqlite_and_postgresql():
    """sqlite 与 postgresql 都在白名单里；校验是纯字符串操作，不 import 驱动。"""
    assert migrate_module.SUPPORTED_SCHEMES == ("postgresql", "sqlite")
    assert migrate_module.validate_database_url(POSTGRES_URL) == POSTGRES_URL
    plain = "postgresql://u:p@localhost:5432/huabu"
    assert migrate_module.validate_database_url(plain) == plain
    assert migrate_module.url_scheme(POSTGRES_URL) == "postgresql"

    # 与上面那条一致：常规 SQLite 测试路径下不提前加载 psycopg（PG 套件跑过就说不准了）。
    if not os.environ.get("HUABU_TEST_DATABASE_URL"):
        assert "psycopg" not in sys.modules
    assert "psycopg2" not in sys.modules


def test_unsupported_backend_is_rejected_before_create_engine(monkeypatch):
    """MySQL 等其它后端必须在 create_engine 之前拒绝：不能去 import 驱动、也不能连接。"""
    def _fail_if_called(*_args, **_kwargs):
        raise AssertionError("不支持的后端 URL 不应在校验前调用 create_engine")

    monkeypatch.setattr(migrate_module, "create_engine", _fail_if_called)

    with pytest.raises(migrate_module.MigrationError) as excinfo:
        migrate_module.make_engine(MYSQL_URL)
    message = str(excinfo.value)
    assert "只支持 sqlite 与 postgresql" in message
    assert "mysql" in message.lower()
    assert "secret" not in message  # 报错不回显密码

    with pytest.raises(migrate_module.MigrationError):
        migrate_module.migrate(database_url=MYSQL_URL, out=lambda _line: None)


def test_cli_unsupported_backend_exits_nonzero_with_clear_message(tmp_path):
    completed = run_cli_url(MYSQL_URL)
    assert completed.returncode != 0
    blob = completed.stdout + completed.stderr
    assert "只支持 sqlite 与 postgresql" in blob
    assert "mysql" in blob.lower()
    # 没有半路 import 驱动，也没有 traceback / 建出任何库文件
    assert "No module named" not in blob
    assert "Traceback" not in blob
    assert list(tmp_path.iterdir()) == []


def test_literals_and_ddl_render_by_backend(tmp_path):
    """字面量按 dialect 分支：SQLite 逐字不变，PG 布尔是 TRUE/FALSE。"""
    from sqlalchemy import Boolean, JSON

    assert migrate_module._sql_literal(True) == "1"
    assert migrate_module._sql_literal(False) == "0"
    assert migrate_module._sql_literal(True, migrate_module.POSTGRESQL) == "TRUE"
    assert migrate_module._sql_literal(False, migrate_module.POSTGRESQL) == "FALSE"
    assert migrate_module._sql_literal("a'b") == "'a''b'"

    # 类型兜底：给不出 NOT NULL 常量的坑只在 PG 上 fail-closed
    assert migrate_module._fallback_literal(Boolean()) == "0"
    assert migrate_module._fallback_literal(JSON()) == "''"
    assert migrate_module._fallback_literal(Boolean(), migrate_module.POSTGRESQL) == "FALSE"
    assert migrate_module._fallback_literal(JSON(), migrate_module.POSTGRESQL) == "'{}'"

    column = Column("is_free", Boolean(), nullable=False, default=False)
    sqlite_engine = migrate_module.make_engine(url_for(tmp_path / "huabu.db"))
    sqlite_ddl = migrate_module.add_column_ddl("models", column, sqlite_engine)
    assert sqlite_ddl == 'ALTER TABLE "models" ADD COLUMN "is_free" BOOLEAN NOT NULL DEFAULT 0'

    # create_engine 不连接，只为拿一份 PG dialect
    pg_engine = migrate_module.make_engine(POSTGRES_URL)
    pg_ddl = migrate_module.add_column_ddl("models", column, pg_engine)
    assert pg_ddl == 'ALTER TABLE "models" ADD COLUMN "is_free" BOOLEAN NOT NULL DEFAULT FALSE'


# --------------------------------------------------------------------------- #
# dry-run 零副作用
# --------------------------------------------------------------------------- #


def test_dry_run_never_creates_the_sqlite_file_or_its_directory(tmp_path):
    db_path = tmp_path / "nested" / "data" / "huabu.db"

    lines, sink = collect()
    result = migrate_module.migrate(database_url=url_for(db_path), dry_run=True, out=sink)

    assert result.dry_run is True
    assert result.plan.is_fresh is True
    assert "DRY-RUN" in "\n".join(lines)
    assert not db_path.exists()
    assert not db_path.parent.exists()
    assert list(tmp_path.iterdir()) == []


def test_cli_dry_run_on_missing_file_creates_nothing(tmp_path):
    db_path = tmp_path / "missing" / "huabu.db"
    completed = run_cli_url(url_for(db_path), "--dry-run")
    assert completed.returncode == 0, completed.stderr
    assert not db_path.exists()
    assert list(tmp_path.iterdir()) == []
