"""显式迁移 CLI：``python -m app.migrate [--dry-run] [--database-url URL]``。

同时也是 ``schema_init`` 启动自动迁移的引擎：旧库缺表/缺列时，``ensure_schema``
会调用本模块的 ``build_plan`` / ``backup_database`` / ``apply_plan`` 自动升级
（带备份 + fail-closed 校验 + 原子 DDL + 幂等）；CLI 仍保留，用于人工核对计划。

为什么要有这个模块
------------------
``app/schema_init.py`` 只会在**空库**上建表，它刻意不做迁移：``create_all``
只补"缺的表"，不会给已有表加字段。所以旧库（表在、字段缺）必须有一条显式的
升级路径，否则应用启动时只会 fail-closed 地报错，运维除了重建库没有别的办法。

本模块就是那条路径，规则如下：

1. **不 import ``app.db``**。``app.db`` 一导入就读 ``app.config.settings``（读 ``.env``）
   并建出一个指向真实库的 engine。迁移工具的目标库必须由 ``--database-url`` 或
   环境变量 ``DATABASE_URL`` 明确给出，engine 由本模块自己建。
2. **只认 SQLite 与 PostgreSQL**：URL scheme 不在 ``SUPPORTED_SCHEMES``
   （``sqlite`` / ``postgresql``；后者写成 ``postgresql+psycopg://`` 也认，
   ``url_scheme`` 会剥掉驱动后缀）时，在建 engine **之前** 就拒绝（非零退出）。
   顺序很关键：``create_engine`` 会立刻 import 对应驱动，MySQL 等本轮没有验证过的
   后端不能假装支持 —— 报错文案明确写「支持 sqlite 与 postgresql，其它后端没有
   验证过」，并且不会去 import 它的驱动。两个后端共用同一条计划/校验/执行路径，
   差异只集中在与方言有关的四处：``check_same_thread``（仅 SQLite）、常量字面量与
   类型渲染（PG 的布尔是 ``TRUE``/``FALSE``）、事务起始语句（SQLite
   ``BEGIN IMMEDIATE`` / PG ``BEGIN``）、提交前自检的取数语句（``sqlite_master``
   + ``PRAGMA`` / ``information_schema`` + ``pg_indexes``）。
3. **fail-closed**：库里已经有表、但缺任何一张核心表（``CORE_TABLES``）时，
   说明这不是"我们的 ku"而是无关/损坏的库 —— 直接非零退出，一张表都不建。
   绝不在未知库里凭空造表。同理，任何一张核心表缺 v1 就应存在的字段
   （``BASELINE_V1_COLUMNS``，覆盖全部 14 张核心表，例如 ``users.credits``、
   ``assets.storage_key``）也一律拒绝：这不是"正常升级"，是库被改坏了。
4. **只加不删**：``ALTER TABLE ... ADD COLUMN``（由 SQLAlchemy 列元数据推导），
   加上按模型 DDL 建"模型里声明了但库里没有"的表。永不 DROP、永不改类型、
   永不回填/清空数据、永不 seed 任何行。本轮允许新增的列恰好只有
   ``ledgers.wallet`` / ``ledgers.bucket`` / ``models.free_credit_rate`` /
   ``tasks.wallet``，以及持久队列在 ``tasks`` 上的十个执行态字段
   （``phase`` / ``attempt`` / ``lease_owner`` / ``lease_expires_at`` /
   ``heartbeat_at`` / ``deadline_at`` / ``next_poll_at`` / ``submitted_at`` /
   ``provider_key_ref`` / ``provider_fingerprint``），再加上两张管理控制台表；
   以及项目/画布软删除用的 ``projects.deleted_at`` / ``canvases.deleted_at``
   （nullable，无默认值，旧行保持 NULL = 未删除，表数仍是 16，``tasks`` 仍是 31 列）。
   队列字段全部**带可用默认值**（NOT NULL 的只给常量默认），所以旧行加列后
   直接可用：``phase`` 默认 ``queued``、``attempt`` 默认 0，其余为 NULL。
   旧 ``running`` 行的"明确衔接"不在这里做数据回填——它由 worker 在领取/回收
   时按"有新队列阶段标识吗"判定（见 ``task_queue.take_over``），本工具不动数据。
5. **原子**：所有 DDL（建表 + 建索引 + 加字段）跑在**同一条 raw DBAPI 连接**
   的**同一条显式事务**里 —— SQLite 用 ``BEGIN IMMEDIATE``、PostgreSQL 用
   ``BEGIN`` —— 提交前还会自检一遍；任何一条失败就整条 ``ROLLBACK``。绝不经过
   ``MetaData.create_all(bind=conn)`` —— 那个助手自己管连接/事务，塞进手工事务里
   就没法保证"失败即整体回滚"，会留下"表建了、字段加了一半"的中间态。
   PG 的 DDL 本身是事务性的，所以"失败即整体回滚"在 PG 上是数据库保证，不靠本模块
   的记忆；跨进程串行（server 与 worker 同时启动）由 ``schema_init`` 的会话级
   advisory lock 负责，SQLite 侧仍是 ``fcntl`` 文件锁。**建表顺序**是第 5 个方言
   差异：SQLite 不校验 ``CREATE TABLE`` 里的外键目标，保持改前的字母序；PostgreSQL
   当场就校验，必须按 ``metadata.sorted_tables`` 的依赖序建，否则
   ``admin_action_audits`` 会排在它引用的 ``admin_change_proposals`` 之前，
   直接 ``relation ... does not exist``（见 ``_create_order``）。
6. **可回滚，备份按后端分档**：
   - **SQLite**：动结构之前用 ``sqlite3`` 的 backup API（对 WAL 库安全，``copy2``
     会丢还没 checkpoint 的写）备份成 ``<db>.bak-<UTC 时间戳>``，然后校验备份能
     打开、``integrity_check`` 为 ok、每张表行数与源库一致；校验不过就不动原库。
   - **PostgreSQL**：**不生成备份文件** —— 依赖里没有 ``pg_dump``，也没有 sqlite3
     那样的 backup API 可用。这不是"省事"：PG 的 DDL 是事务性的，整轮 DDL 在
     单条事务里，任何一条失败即整体 ``ROLLBACK``，不存在"改了一半"的中间态，
     真正的回滚保障来自事务而不是文件副本。所以 ``plan.backup_path`` 是 ``None``，
     并且 CLI 与日志会**明确打印**「PostgreSQL 后端不生成备份文件：整轮 DDL 在
     单条事务里，失败即整体回滚」——不假装有备份，也不偷偷跳过不吭声。
   已经在目标结构上时不产生任何备份文件。
7. **幂等**：已经是目标结构时什么都不做，打印 ``already up to date``，退出码 0，
   也不会再生成一个备份文件。
8. **``--dry-run`` 零副作用**：只打印计划（每张表要加的字段、要建的表、备份路径），
   不写任何东西。对还不存在的库连连接都不建、父目录也不建 —— SQLite 连一个
   不存在的路径会顺手把文件建出来，那也算副作用。
9. **索引也在这条路上补**：``V_NEXT_INDEXES`` 是"允许自动补建"的索引白名单
   （目前只有 ``ledgers`` 的三个查询索引）。``ALTER TABLE`` 加不了索引，所以
   单独生成幂等的 ``CREATE INDEX IF NOT EXISTS``，与加列同处一条事务、同样
   提交前自检 + 提交后复检。索引名已存在但列序不同一律 fail-closed：本工具
   永 DROP、永不重建索引。
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Sequence

from sqlalchemy import create_engine, inspect, types as sa_types
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.schema import Column, CreateIndex, CreateTable, MetaData

DEFAULT_DATABASE_URL = "sqlite:///./data/huabu.db"
DATABASE_URL_ENV = "DATABASE_URL"

#: 本轮在哪些后端上验证过（见模块 docstring 第 2 条）。
SUPPORTED_SCHEMES: tuple[str, ...] = ("postgresql", "sqlite")

#: PostgreSQL 的方言名（``engine.dialect.name``），避免到处写裸字符串。
POSTGRESQL = "postgresql"
SQLITE = "sqlite"

#: 不支持的其它后端时的统一说法，测试与运维都按这句话找原因。
UNSUPPORTED_BACKEND_MESSAGE = "只支持 sqlite 与 postgresql，其它后端没有验证过"

#: PostgreSQL 不做文件备份时对外统一的说法（CLI/日志都用这一句，见 docstring 第 6 条）。
POSTGRES_NO_BACKUP_MESSAGE = (
    "PostgreSQL 后端不生成备份文件：整轮 DDL 在单条事务里，失败即整体回滚"
)

#: 旧库必须已经具备的核心表。缺任何一张都视为"这不是本产品的库"，拒绝迁移。
CORE_TABLES: tuple[str, ...] = (
    "app_settings",
    "assets",
    "canvas_edges",
    "canvas_groups",
    "canvas_nodes",
    "canvases",
    "ledgers",
    "models",
    "projects",
    "provider_keys",
    "providers",
    "recharge_requests",
    "tasks",
    "users",
)

PREFIX = "[huabu-migrate]"

Emit = Callable[[str], None]


class MigrationError(RuntimeError):
    """前置条件不满足（fail-closed）：立刻中止，数据库不做任何修改。"""


# --------------------------------------------------------------------------- #
# 元数据装载
# --------------------------------------------------------------------------- #

_metadata_cache: MetaData | None = None


def load_metadata() -> MetaData:
    """返回 ``Base.metadata``，并保证管理控制台的两张表也注册在里面。

    ``app.admin_control_models`` 的表与核心表共用同一个 ``Base``，但它不被
    ``app.models`` 间接导入，所以必须在这里显式 import 一次，否则
    ``admin_change_proposals`` / ``admin_action_audits`` 永远不会出现在
    ``Base.metadata`` 里，迁移就会漏建它们。

    ``app.ledger`` 也一并导入：它只用 ``.models`` 和 ``.tx``，不开库、不读
    settings，属于"安全导入"，顺手保证模型侧没有被漏掉的注册点。
    """
    global _metadata_cache
    if _metadata_cache is not None:
        return _metadata_cache

    from .models import Base

    try:
        from . import admin_control_models  # noqa: F401  (import 的副作用就是注册表)
    except ImportError:  # pragma: no cover - 模块存在即走不到
        pass
    try:
        from . import ledger  # noqa: F401  (同上，不打开任何数据库连接)
    except ImportError:  # pragma: no cover
        pass

    missing = [name for name in CORE_TABLES if name not in Base.metadata.tables]
    if missing:
        raise MigrationError(
            "模型元数据缺少核心表：" + "、".join(missing) + "（模型定义被改动了吗？）"
        )

    _metadata_cache = Base.metadata
    return _metadata_cache


def resolve_database_url(database_url: str | None = None) -> str:
    """优先级：显式参数 > 环境变量 ``DATABASE_URL`` > 本项目默认值。"""
    if database_url:
        return database_url
    env_value = os.environ.get(DATABASE_URL_ENV)
    if env_value:
        return env_value
    return DEFAULT_DATABASE_URL


def url_scheme(database_url: str) -> str:
    """URL 的驱动无关 scheme：``postgresql+psycopg://…`` → ``postgresql``。"""
    head, separator, _rest = database_url.partition("://")
    if not separator:
        return ""
    return head.split("+", 1)[0].strip().lower()


def display_database_url(database_url: str) -> str:
    """打印用 URL：非 SQLite 时把密码遮掉（CLI/日志不该出现数据库凭据）。

    SQLite 原样返回，保持"输出逐字不变"；其它后端交给
    ``render_as_string(hide_password=True)``，解析不了就退回原串。
    """
    if url_scheme(database_url) == SQLITE:
        return database_url
    try:
        return make_url(database_url).render_as_string(hide_password=True)
    except Exception:  # noqa: BLE001 - 打印用，解析失败不该影响迁移
        return database_url


def validate_database_url(database_url: str) -> str:
    """在 ``create_engine`` 之前就把不支持的后端拦下来，返回原 URL。

    顺序很重要：``create_engine("postgresql+psycopg://…")`` 会立刻去 import
    ``psycopg``，那既可能装不上、也会给出与"迁移没验证过这个后端"无关的报错。
    """
    scheme = url_scheme(database_url)
    if scheme not in SUPPORTED_SCHEMES:
        raise MigrationError(
            f"{UNSUPPORTED_BACKEND_MESSAGE}：不支持的数据库 URL"
            f"「{display_database_url(database_url)}」"
            "（支持 sqlite:///… 与 postgresql://…（含 postgresql+psycopg://）；"
            "MySQL 等其它后端需要单独的迁移脚本与真实验证，不能假装已支持；"
            "本工具不会去连接它，也不会 import 它的驱动。）"
        )
    return database_url


def make_engine(database_url: str) -> Engine:
    """只按给定 URL 建 engine；不读 settings，不碰任何"默认真实库"。

    ``check_same_thread`` 只对 SQLite 有意义：别的后端传这个 connect_args 会被
    驱动当成未知参数丢掉或直接报错，所以按后端分支。
    """
    validate_database_url(database_url)
    if url_scheme(database_url) == SQLITE:
        return create_engine(database_url, connect_args={"check_same_thread": False})
    return create_engine(database_url)


# --------------------------------------------------------------------------- #
# 计划
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class ColumnAddition:
    """一条 ``ALTER TABLE ... ADD COLUMN``。"""

    table: str
    column: str
    ddl: str

    @property
    def label(self) -> str:
        return f"{self.table}.{self.column}"


@dataclass(frozen=True)
class IndexCreation:
    """一条 ``CREATE INDEX IF NOT EXISTS``（补"表在、索引缺"的旧库）。

    索引不是列，``ADD COLUMN`` 那条路走不通，所以单独建模；DDL 仍然从模型里
    声明的 ``Index`` 编译出来，保证"旧库补出来的索引"与"空库 ``create_all``
    建出来的索引"是同一条语句、同样的列序。
    """

    table: str
    index: str
    columns: tuple[str, ...]
    ddl: str

    @property
    def label(self) -> str:
        return f"{self.table}.{self.index}"


@dataclass(frozen=True)
class MigrationPlan:
    database_url: str
    database_path: Path | None
    existing_tables: tuple[str, ...]
    tables_to_create: tuple[str, ...]
    additions: tuple[ColumnAddition, ...]
    backup_path: Path | None
    indexes_to_create: tuple[IndexCreation, ...] = ()

    @property
    def is_fresh(self) -> bool:
        """库里一张表都没有：按模型全量建表（不 seed）。"""
        return not self.existing_tables

    @property
    def has_changes(self) -> bool:
        return bool(self.tables_to_create or self.additions or self.indexes_to_create)


@dataclass(frozen=True)
class MigrationResult:
    plan: MigrationPlan
    dry_run: bool
    tables_created: tuple[str, ...] = ()
    columns_added: tuple[ColumnAddition, ...] = ()
    backup_created: Path | None = None
    indexes_created: tuple[IndexCreation, ...] = ()

    @property
    def changed(self) -> bool:
        return bool(self.tables_created or self.columns_added or self.indexes_created)


# --------------------------------------------------------------------------- #
# 库状态快照
# --------------------------------------------------------------------------- #


def sqlite_file_path(engine: Engine) -> Path | None:
    """SQLite 文件库返回路径；内存库/非 SQLite 返回 ``None``。"""
    if engine.url.get_backend_name() != "sqlite":
        return None
    database = engine.url.database
    if not database or database == ":memory:" or database.startswith("file:"):
        return None
    return Path(database).expanduser()


def _snapshot(engine: Engine) -> tuple[set[str], dict[str, set[str]]]:
    """(已有表名, 每张表已有的列名)。

    文件还不存在时直接返回空集：SQLite 会在 connect 时把文件建出来，
    那属于"修改磁盘"，不该只是为了看一眼而发生。
    """
    path = sqlite_file_path(engine)
    if path is not None and not path.exists():
        return set(), {}

    tables: set[str] = set()
    columns: dict[str, set[str]] = {}
    with engine.connect() as conn:
        inspector = inspect(conn)
        tables = set(inspector.get_table_names())
        for name in tables:
            columns[name] = {col["name"] for col in inspector.get_columns(name)}
    return tables, columns


def _index_snapshot(engine: Engine) -> dict[str, dict[str, tuple[str, ...]]]:
    """{表名: {索引名: 列名元组}}，只看已有索引，不做任何修改。

    索引名与列序都要比对：同名但列序不同（``(a, b)`` vs ``(b, a)``）在 SQLite
    里是两个不同的索引，对 `ORDER BY a, b` 也完全不同——那不是"已升级",
    必须 fail-closed 让人来看，而不是悄悄当成功。
    """
    path = sqlite_file_path(engine)
    if path is not None and not path.exists():
        return {}

    indexes: dict[str, dict[str, tuple[str, ...]]] = {}
    with engine.connect() as conn:
        inspector = inspect(conn)
        for name in set(inspector.get_table_names()):
            per_table: dict[str, tuple[str, ...]] = {}
            for info in inspector.get_indexes(name):
                index_name = info.get("name")
                if not index_name:
                    continue
                per_table[index_name] = tuple(info.get("column_names") or ())
            indexes[name] = per_table
    return indexes


# --------------------------------------------------------------------------- #
# DDL 推导
# --------------------------------------------------------------------------- #


def _sql_literal(value: object, backend: str = SQLITE) -> str:
    """把 Python 标量渲染成目标后端认的常量字面量。

    SQLite 的布尔是 ``1``/``0``，PostgreSQL 是 ``TRUE``/``FALSE``；其余类型两边
    写法一致。``backend`` 默认 ``sqlite`` = 改前行为逐字不变。
    """
    if isinstance(value, bool):
        if backend == POSTGRESQL:
            return "TRUE" if value else "FALSE"
        return "1" if value else "0"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return repr(value)
    if isinstance(value, str):
        return "'" + value.replace("'", "''") + "'"
    if isinstance(value, (bytes, bytearray)):
        return "X'" + bytes(value).hex() + "'"
    return "'" + str(value).replace("'", "''") + "'"


def _fallback_literal(column_type: object, backend: str = SQLITE) -> str:
    """模型没声明默认值时，按类型给一个"不会破坏约束"的常量默认值。

    ``ADD COLUMN ... NOT NULL`` 必须带默认值，否则已有行会违反约束直接失败。
    SQLite 那边仍然是 ``0`` / ``''``；PG 的布尔走 ``FALSE``，JSON 给 ``{}``，
    实在给不出常量（``Uuid`` 之类）就 fail-closed，而不是塞一个必然报错的字面量。
    """
    if isinstance(column_type, sa_types.Boolean):
        return _sql_literal(False, backend)
    if isinstance(column_type, sa_types.Integer):
        return "0"
    if isinstance(column_type, (sa_types.Float, sa_types.Numeric)):
        return "0"
    if isinstance(column_type, (sa_types.DateTime, sa_types.Date, sa_types.Time)):
        # 两边的 ``CURRENT_TIMESTAMP`` 都不能用在 ADD COLUMN 的默认值上
        # （SQLite 不接受非常量默认值，PG 会把它算成"易变表达式"），写一个固定时刻。
        return _sql_literal(
            datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f"), backend
        )
    if isinstance(column_type, sa_types.JSON):
        if backend == POSTGRESQL:
            return "'{}'"
        return "''"
    if backend == POSTGRESQL and isinstance(
        column_type, (sa_types.Uuid, sa_types.LargeBinary, sa_types.ARRAY)
    ):
        raise MigrationError(
            "PostgreSQL 后端没法为类型 "
            f"{column_type!s} 生成常量默认值：请在模型里给这一列声明明确的标量"
            "默认值（``default=...``），否则 NOT NULL 的新列无法加到旧行上。"
        )
    # String / Text / 其它：空串是最保守的选择
    return "''"


def column_default_literal(column: Column, backend: str = SQLITE) -> str:
    """优先用模型声明的标量默认值（``default='paid'``、``default=1``），否则按类型兜底。

    这样 ``ledgers.wallet`` 落到已有行上是 ``'paid'``、``models.free_credit_rate``
    是 ``1``，与"新写入的行"语义一致，而不是一刀切 0/''。
    """
    default = column.default
    if default is not None and getattr(default, "is_scalar", False):
        return _sql_literal(default.arg, backend)
    return _fallback_literal(column.type, backend)


def add_column_ddl(table: str, column: Column, engine: Engine) -> str:
    """``ALTER TABLE <t> ADD COLUMN <c> <type> [NOT NULL DEFAULT <v>]``。

    类型按目标 dialect 编译、常量字面量按后端渲染：SQLite 生成的 SQL 与改前
    逐字一致（布尔仍是 ``1``/``0``），PG 那边布尔是 ``TRUE``/``FALSE``。
    """
    backend = engine.dialect.name
    type_sql = column.type.compile(dialect=engine.dialect)
    ddl = f'ALTER TABLE "{table}" ADD COLUMN "{column.name}" {type_sql}'
    if not column.nullable:
        ddl += " NOT NULL DEFAULT " + column_default_literal(column, backend)
    return ddl


# --------------------------------------------------------------------------- #
# v1 基线（冻结）
# --------------------------------------------------------------------------- #

#: v1 就应存在的列，覆盖全部 14 张核心表。
#:
#: 用法是"缺任何一列就 fail-closed"：这些列不在本轮允许新增的范围内
#: （见 ``V_NEXT_COLUMNS``），所以它们缺席只可能是库被改坏、或者根本不是
#: huabu 的库。以前这里只列了 ledgers/models/tasks 三张表，于是
#: ``users.credits``、``assets.storage_key`` 这类缺失会被当成"正常"继续迁移，
#: 结果是把一个已经坏掉的库升到"看着是 vNext"的状态 —— 那比直接报错危险得多。
#:
#: 这份映射是**冻结**的 v1 形状（= 当前 ORM 列 − ``V_NEXT_COLUMNS``），
#: 不要随模型演进随手改它，否则损坏检测会跟着一起失效。
BASELINE_V1_COLUMNS: dict[str, tuple[str, ...]] = {
    "app_settings": (
        "key", "value"
    ),
    "assets": (
        "id", "owner_id", "kind", "storage_key", "mime", "bytes", "width", "height",
        "filename", "created_at"
    ),
    "canvas_edges": (
        "id", "canvas_id", "source", "target"
    ),
    "canvas_groups": (
        "id", "canvas_id", "name", "x", "y", "w", "h", "member_ids_json", "created_at"
    ),
    "canvas_nodes": (
        "id", "canvas_id", "kind", "title", "x", "y", "status", "params_json", "asset_id",
        "updated_at"
    ),
    "canvases": (
        "id", "project_id", "name", "viewport_json", "version", "created_at"
    ),
    "ledgers": (
        "id", "user_id", "kind", "amount", "balance_after", "ref_type", "ref_id", "note",
        "operator_id", "created_at"
    ),
    "models": (
        "uid", "id", "provider", "provider_id", "display_name", "kind", "credit_rate",
        "enabled", "sort", "supports_reference", "supports_image_input", "cost_input",
        "cost_output", "cost_unit", "margin", "is_free"
    ),
    "projects": (
        "id", "owner_id", "name", "created_at"
    ),
    "provider_keys": (
        "id", "provider_id", "name", "api_key", "enabled", "fail_count", "cooldown_until",
        "last_used_at", "created_at"
    ),
    "providers": (
        "id", "name", "adapter", "base_url", "api_key", "enabled", "rpm_limit", "notes",
        "created_at"
    ),
    "recharge_requests": (
        "id", "user_id", "amount_cny", "credits", "screenshot_key", "note", "status",
        "operator_id", "reject_reason", "created_at", "handled_at"
    ),
    "tasks": (
        "id", "node_id", "canvas_id", "user_id", "model_id", "model_uid", "provider",
        "params_json", "status", "provider_task_id", "credit_cost", "prompt_tokens",
        "completion_tokens", "latency_ms", "asset_id", "error_code", "error_message",
        "created_at", "started_at", "finished_at"
    ),
    "users": (
        "id", "account", "password_hash", "role", "credits", "status", "created_at"
    ),
}

#: 本轮唯一允许新增的列。其余"旧表缺字段"一律 fail-closed。
V_NEXT_COLUMNS: dict[str, frozenset[str]] = {
    # R73 注册登录：邮箱（唯一，可空）+ 手机号（可空）。老账号两列均为 NULL。
    # R79 账号完善：头像存储 key（可空）。
    "users": frozenset({"email", "phone", "avatar_key"}),
    # 软删除：删项目/画布只打 deleted_at，保留 tasks/ledgers/assets/groups 历史。
    "canvases": frozenset({"deleted_at"}),
    "projects": frozenset({"deleted_at", "share_token", "folder"}),
    "assets": frozenset({"tags_json", "rating", "rating_count"}),
    "ledgers": frozenset({"wallet", "bucket"}),
    "models": frozenset({"free_credit_rate", "media_operation", "supported_params"}),
    "providers": frozenset({"bridge_url"}),
    "tasks": frozenset(
        {
            "wallet",
            # 持久队列（Task 即队列）：阶段、fence token、租约、心跳、总截止、
            # 轮询退避、远端提交时刻、账户句柄与漂移指纹。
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
    ),
    # R80 论坛增强：帖子点赞数（去归一化）。R78 旧库的 forum_topics 缺这一列。
    "forum_topics": frozenset({"like_count"}),
}

#: 本轮唯一允许补建的**索引**（表已存在、索引缺失时）。
#:
#: 为什么需要这份白名单：列可以 ``ALTER TABLE ADD COLUMN``，索引只能
#: ``CREATE INDEX``，而 ``schema_init`` 原先只比较"表/列"，于是"列都齐了、
#: 只是没索引"的老库永远不会补索引，账本列表就随行数一起变慢。
#: 规则与 ``V_NEXT_COLUMNS`` 相同：只有这里列出的才自动建，其余差异一律
#: fail-closed；同一索引名已存在但列序不同也 fail-closed（见 ``build_plan``）。
#:
#: 值必须与 ``app/models.py`` 里 ``Ledger.__table_args__`` 声明的
#: ``Index(...)`` 完全一致（名字 + 列序），否则视为模型与白名单漂移。
V_NEXT_INDEXES: dict[str, dict[str, tuple[str, ...]]] = {
    "ledgers": {
        # 后台账本列表 / 体检明细都按 (created_at DESC, id DESC) 翻页，
        # 游标分页拿这两列做复合比较。
        "ix_ledgers_created_at_id": ("created_at", "id"),
        # 逐用户顺序扫描（balance_gap / user_drift）与"某用户的流水"筛选。
        "ix_ledgers_user_id_created_at": ("user_id", "created_at"),
        # 免费额度的日期桶（dup_grant / bucket_cross_day / 按桶对账）。
        "ix_ledgers_bucket": ("bucket",),
    },
    # 任务列表 / 任务汇总同款问题：行数比账本涨得更快（每生成一次至少 1 行），
    # 列表按 (created_at DESC, id DESC) 翻页、汇总按 status 分组计数。
    "tasks": {
        "ix_tasks_created_at_id": ("created_at", "id"),
        "ix_tasks_status_created_at": ("status", "created_at"),
        "ix_tasks_user_id_created_at": ("user_id", "created_at"),
    },
}


# --------------------------------------------------------------------------- #
# 计划构建
# --------------------------------------------------------------------------- #


def _utc_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")


def _backup_target(plan_path: Path, stamp: str | None = None) -> Path:
    """``<db>.bak-<stamp>``；同名已存在时追加序号，绝不覆盖旧备份。"""
    stamp = stamp or _utc_stamp()
    candidate = plan_path.with_name(f"{plan_path.name}.bak-{stamp}")
    suffix = 0
    while candidate.exists():
        suffix += 1
        candidate = plan_path.with_name(f"{plan_path.name}.bak-{stamp}-{suffix}")
    return candidate


def _planned_indexes(
    metadata: MetaData, tables: Sequence[str], engine: Engine
) -> tuple[IndexCreation, ...]:
    """算出"表已存在、白名单索引缺失"的那几条 ``CREATE INDEX``。

    三重 fail-closed：
    1. 白名单里的索引名必须在模型里声明过（否则空库路径建不出来，两条路会分叉）；
    2. 白名单里的列序必须与模型声明一致；
    3. 同名索引已存在但列序不同 → 拒绝（本工具永不 DROP / 重建索引）。
    """
    existing_by_table = _index_snapshot(engine)
    planned: list[IndexCreation] = []
    for name in sorted(tables):
        allowlist = V_NEXT_INDEXES.get(name)
        if not allowlist:
            continue
        table = metadata.tables[name]
        declared = {index.name: index for index in table.indexes if index.name}
        existing = existing_by_table.get(name, {})
        for index_name in sorted(allowlist):
            columns = tuple(allowlist[index_name])
            index = declared.get(index_name)
            if index is None:
                raise MigrationError(
                    f"索引白名单与模型不一致：{name}.{index_name} 在 "
                    f"{'、'.join(sorted(declared)) or '（模型没有任何具名索引）'} "
                    "里找不到。要么模型里的 Index(...) 被改名/删掉了，要么白名单写错了；"
                    "两条路径（空库建表 / 旧库补索引）必须一致，因此这里直接中止。"
                )
            model_columns = tuple(column.name for column in index.columns)
            if model_columns != columns:
                raise MigrationError(
                    f"索引白名单与模型不一致：{name}.{index_name} 模型列序是 "
                    f"{model_columns}，白名单是 {columns}。列序决定能不能吃掉 "
                    "ORDER BY，不能含糊。"
                )
            if index_name in existing:
                if tuple(existing[index_name]) != columns:
                    raise MigrationError(
                        f"表 {name} 已有索引 {index_name}，但列序是 "
                        f"{tuple(existing[index_name])}，期望 {columns}。"
                        "本工具只加不删，不会 DROP 重建索引；请人工确认后处理。"
                    )
                continue
            planned.append(
                IndexCreation(
                    table=name,
                    index=index_name,
                    columns=columns,
                    ddl=str(
                        CreateIndex(index, if_not_exists=True).compile(
                            dialect=engine.dialect
                        )
                    ).strip(),
                )
            )
    return tuple(planned)


def build_plan(
    engine: Engine,
    database_url: str | None = None,
    metadata: MetaData | None = None,
) -> MigrationPlan:
    """只读地算出"要做什么"。除了一次 connect 之外没有任何副作用。"""
    metadata = metadata or load_metadata()
    url = database_url or str(engine.url)
    path = sqlite_file_path(engine)

    present, actual_columns = _snapshot(engine)

    if present:
        missing_core = [name for name in CORE_TABLES if name not in present]
        if missing_core:
            raise MigrationError(
                "这个库里已经有表，但缺少核心表："
                + "、".join(missing_core)
                + "。它不像 huabu 的数据库（或已损坏），因此不在这里建表、也不改结构。"
                " 请确认 --database-url 指向的是正确的文件；若确实要用它，请人工处理或改用空库。"
            )

    # 损坏检测：任何一张在场核心表缺 v1 列都 fail-closed（不只是 ledgers/models/tasks）。
    damaged: list[str] = []
    for name in CORE_TABLES:
        if name not in present:
            continue
        expected_old = set(BASELINE_V1_COLUMNS[name])
        lost = sorted(expected_old - actual_columns.get(name, set()))
        if lost:
            damaged.append(f"{name}({'、'.join(lost)})")
    if damaged:
        raise MigrationError(
            "旧库结构不完整，缺少 v1 就应存在的字段："
            + "、".join(damaged[:6])
            + ("…" if len(damaged) > 6 else "")
            + "。这不像正常升级，像是库被改坏或不是 huabu 的库；"
            "本工具只加 vNext 的四个已知列，不做修补。请先人工修复/从备份恢复。"
        )

    declared = set(metadata.tables)
    tables_to_create = tuple(sorted(declared - present))

    additions: list[ColumnAddition] = []
    for name in sorted(declared & present):
        table = metadata.tables[name]
        existing = actual_columns.get(name, set())
        for column in table.columns:
            if column.name in existing:
                continue
            allowed = V_NEXT_COLUMNS.get(name)
            if allowed is None or column.name not in allowed:
                raise MigrationError(
                    f"表 {name} 缺少未预期的列 {column.name}：本工具只处理 vNext 已知列，"
                    "其余差异请人工确认后单独迁移。"
                )
            if column.primary_key:
                raise MigrationError(
                    f"表 {name} 缺少主键列 {column.name}："
                    "SQLite 与 PostgreSQL 都不能通过 ADD COLUMN 补主键，"
                    "这张表需要人工重建（本工具不会 DROP 任何表）。"
                )
            additions.append(
                ColumnAddition(
                    table=name,
                    column=column.name,
                    ddl=add_column_ddl(name, column, engine),
                )
            )

    indexes_to_create = _planned_indexes(metadata, declared & present, engine)

    # 备份只对"有文件可拷"的 SQLite 有意义：``sqlite_file_path`` 对 PG 恒为 None，
    # 于是 PG 的 ``backup_path`` 恒为 None（不是漏了，见 docstring 第 6 条），
    # 这一点由 ``_emit_plan`` / 日志显式说出来，不静默。
    backup_path = None
    if path is not None and path.exists() and (
        tables_to_create or additions or indexes_to_create
    ):
        backup_path = _backup_target(path)

    return MigrationPlan(
        database_url=url,
        database_path=path,
        existing_tables=tuple(sorted(present)),
        tables_to_create=tables_to_create,
        additions=tuple(additions),
        backup_path=backup_path,
        indexes_to_create=indexes_to_create,
    )


# --------------------------------------------------------------------------- #
# 语句编译
# --------------------------------------------------------------------------- #


def _create_order(
    metadata: MetaData, names: Sequence[str], engine: Engine
) -> tuple[str, ...]:
    """建表顺序。

    SQLite 保持改前的字母序：SQLite 不校验 ``CREATE TABLE`` 里的外键目标，
    顺序随便都不会报错（也正因为如此，下面的 PG 问题在 SQLite 上一直没暴露）。
    PostgreSQL 会当场校验外键目标必须已存在，所以必须按 ``metadata.sorted_tables``
    的依赖序建：``plan.tables_to_create`` 是字母序，``admin_action_audits``
    会排在它引用的 ``admin_change_proposals`` 前面，直接
    ``relation ... does not exist``。
    """
    if engine.dialect.name != POSTGRESQL:
        return tuple(names)
    wanted = set(names)
    ordered = [table.name for table in metadata.sorted_tables if table.name in wanted]
    # 理论上 sorted_tables 覆盖全部模型表；漏掉的（不该发生）按字母序补在后面，
    # 让它们照样有机会被创建，而不是悄悄消失。
    ordered.extend(name for name in sorted(wanted) if name not in set(ordered))
    return tuple(ordered)


def migration_statements(
    plan: MigrationPlan, metadata: MetaData, engine: Engine
) -> tuple[tuple[str, str], ...]:
    """把计划编译成按执行顺序排列的 ``(标签, SQL)``。

    建表用 ``CreateTable`` 自己拼 DDL，不用 ``MetaData.create_all``：后者自带
    连接/事务处理，塞进手工事务就保不住"失败即整体回滚"。索引也必须显式补
    ``CreateIndex``，否则建出来的表比 ``create_all`` 少索引。
    """
    statements: list[tuple[str, str]] = []
    for name in _create_order(metadata, plan.tables_to_create, engine):
        table = metadata.tables[name]
        statements.append(
            (
                f"create-table {name}",
                str(CreateTable(table).compile(dialect=engine.dialect)).strip(),
            )
        )
        for index in sorted(table.indexes, key=lambda item: item.name or ""):
            statements.append(
                (
                    f"create-index {index.name}",
                    str(CreateIndex(index).compile(dialect=engine.dialect)).strip(),
                )
            )
    for addition in plan.additions:
        statements.append((f"alter {addition.label}", addition.ddl))
    # 旧库补索引放在加列之后：索引可能覆盖刚加上的列（ledgers 的 wallet/bucket
    # 就是"先加列、再按 bucket 建索引"），顺序反了会报 no such column。
    for creation in plan.indexes_to_create:
        statements.append((f"create-index {creation.label}", creation.ddl))
    return tuple(statements)


# --------------------------------------------------------------------------- #
# 执行
# --------------------------------------------------------------------------- #


def _manual_transaction_mode(dbapi_connection: object) -> Callable[[], None]:
    """让 DBAPI 驱动不再自己管事务，返回"恢复原状"的回调。

    pysqlite（legacy 模式）会在 DML 前偷偷 BEGIN、在某些 DDL 前后插
    BEGIN/COMMIT，于是我们手工开的 ``BEGIN IMMEDIATE`` 可能被它提前提交掉，
    "第二条 ALTER 失败后第一条还在"就是这么来的。psycopg 同理会用隐式事务包住
    每条语句，让我们的 ``BEGIN`` 变成"事务里再 BEGIN"（PG 只给个 warning，
    但那已经不是我们想要的边界了）。两个后端都用同一个办法：把事务完全交给我们
    自己 —— Python 3.12+ 的 sqlite3 与 psycopg 都有 ``autocommit``，
    更老的 pysqlite 退回 ``isolation_level = None``。
    """
    if hasattr(dbapi_connection, "autocommit"):
        previous_autocommit = dbapi_connection.autocommit  # type: ignore[attr-defined]
        dbapi_connection.autocommit = True  # type: ignore[attr-defined]
        return lambda: setattr(dbapi_connection, "autocommit", previous_autocommit)

    previous_isolation = dbapi_connection.isolation_level  # type: ignore[attr-defined]
    dbapi_connection.isolation_level = None  # type: ignore[attr-defined]
    return lambda: setattr(dbapi_connection, "isolation_level", previous_isolation)


def _discard_transaction(cursor: object, dbapi_connection: object) -> None:
    """尽力回滚；驱动已经自己回滚过时，别用 ROLLBACK 的错盖住原始异常。"""
    try:
        cursor.execute("ROLLBACK")  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - 回滚失败不是本轮要报告的原因
        try:
            dbapi_connection.rollback()  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


def _pg_literal(value: object) -> str:
    """PG 自检语句里内联标识符用：反正这些名字都来自我们自己的元数据。"""
    return _sql_literal(value, POSTGRESQL)


def _verify_statements_applied_sqlite(cursor: object, plan: MigrationPlan) -> None:
    """SQLite 的提交前自检：``sqlite_master`` + ``PRAGMA table_info``。"""
    for name in plan.tables_to_create:
        row = cursor.execute(  # type: ignore[attr-defined]
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
        ).fetchone()
        if row is None:
            raise MigrationError(f"建表自检失败：{name} 不在库里（本轮迁移已整体回滚）")
    for addition in plan.additions:
        columns = {
            info[1]
            for info in cursor.execute(  # type: ignore[attr-defined]
                f'PRAGMA table_info("{addition.table}")'
            )
        }
        if addition.column not in columns:
            raise MigrationError(
                f"加列自检失败：{addition.label} 不在库里（本轮迁移已整体回滚）"
            )
    for creation in plan.indexes_to_create:
        row = cursor.execute(  # type: ignore[attr-defined]
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?",
            (creation.index, creation.table),
        ).fetchone()
        if row is None:
            raise MigrationError(
                f"建索引自检失败：{creation.label} 不在库里（本轮迁移已整体回滚）"
            )


def _verify_statements_applied_pg(cursor: object, plan: MigrationPlan) -> None:
    """PostgreSQL 的提交前自检：``information_schema``（表/列）+ ``pg_indexes``（索引）。

    全部限定 ``current_schema()``：我们发的 DDL 是不带 schema 前缀的，落在
    search_path 的第一张 schema 里，``current_schema()`` 就是同一张。
    """
    for name in plan.tables_to_create:
        row = cursor.execute(  # type: ignore[attr-defined]
            "SELECT 1 FROM information_schema.tables"
            " WHERE table_schema = current_schema() AND table_name = " + _pg_literal(name)
        ).fetchone()
        if row is None:
            raise MigrationError(f"建表自检失败：{name} 不在库里（本轮迁移已整体回滚）")
    for addition in plan.additions:
        row = cursor.execute(  # type: ignore[attr-defined]
            "SELECT 1 FROM information_schema.columns"
            " WHERE table_schema = current_schema()"
            " AND table_name = " + _pg_literal(addition.table) +
            " AND column_name = " + _pg_literal(addition.column)
        ).fetchone()
        if row is None:
            raise MigrationError(
                f"加列自检失败：{addition.label} 不在库里（本轮迁移已整体回滚）"
            )
    for creation in plan.indexes_to_create:
        row = cursor.execute(  # type: ignore[attr-defined]
            "SELECT 1 FROM pg_indexes"
            " WHERE schemaname = current_schema()"
            " AND tablename = " + _pg_literal(creation.table) +
            " AND indexname = " + _pg_literal(creation.index)
        ).fetchone()
        if row is None:
            raise MigrationError(
                f"建索引自检失败：{creation.label} 不在库里（本轮迁移已整体回滚）"
            )


def _verify_statements_applied(
    cursor: object, plan: MigrationPlan, backend: str = SQLITE
) -> None:
    """提交前自检：表真的建了、列真的加了、索引真的有了。不满足就抛错触发整体回滚。"""
    if backend == POSTGRESQL:
        _verify_statements_applied_pg(cursor, plan)
        return
    _verify_statements_applied_sqlite(cursor, plan)


def run_in_transaction(
    engine: Engine,
    statements: Sequence[tuple[str, str]],
    check: Callable[[object], None] | None = None,
) -> None:
    """在一条 raw DBAPI 连接上跑完所有语句：全成功才 COMMIT，否则整体 ROLLBACK。

    ``check`` 在最后一条语句之后、``COMMIT`` 之前执行，用来确认"计划真的落地了"；
    它抛错同样触发整体回滚。

    绕开 SQLAlchemy 的 Connection/Transaction 对象是刻意的：SQLite 与 PostgreSQL
    的 DDL 都是事务性的，只要"确实只有一条连接、确实只有一条事务"，失败就一定能
    整体撤销。起始语句按后端分支：SQLite 用 ``BEGIN IMMEDIATE``（立刻拿写锁、
    不让两个迁移进程交错），PG 用普通 ``BEGIN``（PG 没有 IMMEDIATE 语义，
    DDL 本身就会拿排他锁）。
    """
    backend = engine.dialect.name
    begin_sql = "BEGIN IMMEDIATE" if backend == SQLITE else "BEGIN"
    raw = engine.raw_connection()
    dbapi_connection = getattr(raw, "driver_connection", None) or raw.connection
    restore = _manual_transaction_mode(dbapi_connection)
    try:
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute(begin_sql)
            try:
                for _label, sql in statements:
                    cursor.execute(sql)
                if check is not None:
                    check(cursor)
            except BaseException:
                _discard_transaction(cursor, dbapi_connection)
                raise
            cursor.execute("COMMIT")
        finally:
            cursor.close()
    finally:
        restore()
        raw.close()


def apply_plan(
    engine: Engine,
    plan: MigrationPlan,
    metadata: MetaData | None = None,
    *,
    statements: Sequence[tuple[str, str]] | None = None,
) -> None:
    """把计划落到库里：建表与加字段在同一条显式事务里，失败即整体回滚。"""
    if not plan.has_changes:
        return
    metadata = metadata or load_metadata()
    backend = engine.dialect.name
    if backend not in SUPPORTED_SCHEMES:
        raise MigrationError(
            f"{UNSUPPORTED_BACKEND_MESSAGE}：apply_plan 只实现了 SQLite / PostgreSQL "
            f"的原子 DDL 路径，拿到的是「{backend}」。"
        )
    if statements is None:
        statements = migration_statements(plan, metadata, engine)
    if not statements:
        return
    run_in_transaction(
        engine,
        statements,
        check=lambda cursor: _verify_statements_applied(cursor, plan, backend),
    )
    _verify_committed(engine, plan)


def _verify_committed(engine: Engine, plan: MigrationPlan) -> None:
    """提交之后再看一眼（防御性）：列/表/索引必须真的落地了。"""
    present, actual_columns = _snapshot(engine)
    actual_indexes = _index_snapshot(engine)
    missing_tables = [name for name in plan.tables_to_create if name not in present]
    missing_columns = [
        addition.label
        for addition in plan.additions
        if addition.column not in actual_columns.get(addition.table, set())
    ]
    missing_indexes = [
        creation.label
        for creation in plan.indexes_to_create
        if creation.index not in actual_indexes.get(creation.table, {})
    ]
    if missing_tables or missing_columns or missing_indexes:
        raise MigrationError(
            "迁移提交后校验失败："
            + "、".join(missing_tables + missing_columns + missing_indexes)
            + " 仍然缺失，请检查库是否被别的进程回滚/覆盖"
            "（SQLite 是被并发写的库文件，PostgreSQL 是别的事务把你的提交盖掉了）。"
        )


# --------------------------------------------------------------------------- #
# 备份
# --------------------------------------------------------------------------- #


def _table_row_counts(connection: sqlite3.Connection, tables: Sequence[str]) -> dict[str, int]:
    """每张表的行数；表不在库里就跳过（不算错误，由调用方比较两侧）。"""
    counts: dict[str, int] = {}
    for name in tables:
        try:
            row = connection.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()
        except sqlite3.Error:
            continue
        if row is not None:
            counts[name] = int(row[0])
    return counts


def backup_database(
    source_path: Path, target_path: Path, tables: Sequence[str]
) -> Path:
    """用 SQLite 官方 backup API 备份并校验，返回备份路径。

    为什么不用 ``shutil.copy2``：WAL 模式下最近的写还在 ``-wal`` 文件里，
    只拷主文件会得到一个"少了最后几笔"的备份。``source.backup(destination)``
    走的是 SQLite 自己的页拷贝，读到的是完整快照。

    校验三件事：备份文件能打开、``integrity_check`` 为 ok、每张表的行数与
    源库一致。任一条不过就抛 ``MigrationError``，调用方随即中止、不动原库。
    """
    if not source_path.exists():
        raise MigrationError(f"要备份的库不存在：{source_path}")
    target_path.parent.mkdir(parents=True, exist_ok=True)

    source = sqlite3.connect(source_path)
    try:
        destination = sqlite3.connect(target_path)
        try:
            source.backup(destination)
            destination.commit()
            check = destination.execute("PRAGMA integrity_check").fetchone()
            if not check or check[0] != "ok":
                raise MigrationError(
                    f"备份校验失败：{target_path} 的 integrity_check 不是 ok（{check!r}）"
                )
            expected = _table_row_counts(source, tables)
            actual = _table_row_counts(destination, tables)
        finally:
            destination.close()
    finally:
        source.close()

    if target_path.stat().st_size <= 0:
        raise MigrationError(f"备份校验失败：{target_path} 是空文件")
    if expected != actual:
        differences = sorted(
            set(expected) | set(actual),
            key=lambda name: name,
        )
        detail = "、".join(
            f"{name}: {expected.get(name, '缺表')} -> {actual.get(name, '缺表')}"
            for name in differences
            if expected.get(name) != actual.get(name)
        )
        raise MigrationError(f"备份校验失败：行数不一致（源库 -> 备份）：{detail}")
    return target_path


# --------------------------------------------------------------------------- #
# 输出
# --------------------------------------------------------------------------- #


def _emit_plan(plan: MigrationPlan, *, dry_run: bool, out: Emit) -> None:
    backend = url_scheme(plan.database_url)
    out(f"{PREFIX} 数据库: {display_database_url(plan.database_url)}")
    if plan.database_path is not None:
        out(f"{PREFIX} 数据库文件: {plan.database_path}")
    out(f"{PREFIX} 模式: " + ("DRY-RUN（只打印计划，不做任何修改）" if dry_run else "执行"))
    if plan.is_fresh:
        out(f"{PREFIX} 库状态: 空库 / 无表（将按模型全量建表，不写任何种子数据）")
    else:
        out(f"{PREFIX} 库状态: 已有 {len(plan.existing_tables)} 张表，核心表齐全")

    if plan.backup_path is None:
        if backend == POSTGRESQL:
            # 不假装有备份、也不偷偷跳过不吭声：这句话是运维唯一能看到的交代。
            out(f"{PREFIX} 备份路径: 无 —— {POSTGRES_NO_BACKUP_MESSAGE}")
        elif plan.database_path is None:
            out(f"{PREFIX} 备份路径: 无（非 SQLite 文件库，不备份）")
        elif plan.has_changes:
            out(f"{PREFIX} 备份路径: 无（数据库文件还不存在，属于全新库）")
        else:
            out(f"{PREFIX} 备份路径: 无（没有改动就不备份）")
    else:
        out(f"{PREFIX} 备份路径: {plan.backup_path}")

    if not plan.has_changes:
        out(f"{PREFIX} 计划: 无（already up to date）")
        return

    if plan.tables_to_create:
        out(f"{PREFIX} 要新建的表（{len(plan.tables_to_create)} 张）:")
        for name in plan.tables_to_create:
            out(f"  - {name}")
    if plan.additions:
        out(f"{PREFIX} 要新增的字段（{len(plan.additions)} 个）:")
        for addition in plan.additions:
            out(f"  - {addition.label}: {addition.ddl}")
    else:
        out(f"{PREFIX} 要新增的字段（0 个）")
    if plan.indexes_to_create:
        out(f"{PREFIX} 要补建的索引（{len(plan.indexes_to_create)} 个）:")
        for creation in plan.indexes_to_create:
            out(f"  - {creation.label}: {creation.ddl}")
    else:
        out(f"{PREFIX} 要补建的索引（0 个）")


def migrate(
    database_url: str | None = None,
    *,
    dry_run: bool = False,
    out: Emit = print,
    metadata: MetaData | None = None,
) -> MigrationResult:
    """迁移主流程。``dry_run=True`` 时绝不改动数据库（也不新建文件/目录）。"""
    url = validate_database_url(resolve_database_url(database_url))
    metadata = metadata or load_metadata()
    engine = make_engine(url)
    try:
        path = sqlite_file_path(engine)
        # 全新库：先补目录，否则 SQLite 连接会报 unable to open database file。
        # dry-run 不建目录、不建文件——只看计划。
        if not dry_run and path is not None and not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)

        plan = build_plan(engine, database_url=url, metadata=metadata)
        _emit_plan(plan, dry_run=dry_run, out=out)

        if not plan.has_changes:
            out(f"{PREFIX} 数据库已是最新，无需迁移（already up to date）")
            return MigrationResult(plan=plan, dry_run=dry_run)

        if dry_run:
            out(f"{PREFIX} DRY-RUN：以上计划未执行，数据库没有任何改动。")
            return MigrationResult(plan=plan, dry_run=True)

        backup_created = None
        if plan.backup_path is not None and plan.database_path is not None:
            # 必须先备份再动结构：任何一条 ALTER 之后备份都失去意义。
            backup_database(plan.database_path, plan.backup_path, plan.existing_tables)
            backup_created = plan.backup_path
            out(f"{PREFIX} 已备份原库（backup API + 行数校验通过）→ {plan.backup_path}")
        elif url_scheme(url) == POSTGRESQL:
            # 这里本该是"动结构之前备份"的位置：PG 没有文件可备份，明说一句。
            out(f"{PREFIX} 备份: {POSTGRES_NO_BACKUP_MESSAGE}")

        apply_plan(engine, plan, metadata=metadata)

        for name in plan.tables_to_create:
            out(f"{PREFIX} 已建表: {name}")
        for addition in plan.additions:
            out(f"{PREFIX} 已加字段: {addition.label}")
        for creation in plan.indexes_to_create:
            out(f"{PREFIX} 已建索引: {creation.label}")
        out(
            f"{PREFIX} 迁移完成：新建 {len(plan.tables_to_create)} 张表，"
            f"新增 {len(plan.additions)} 个字段、{len(plan.indexes_to_create)} 个索引；"
            "未删除、未清空任何数据。"
        )
        return MigrationResult(
            plan=plan,
            dry_run=False,
            tables_created=plan.tables_to_create,
            columns_added=plan.additions,
            backup_created=backup_created,
            indexes_created=plan.indexes_to_create,
        )
    finally:
        engine.dispose()


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m app.migrate",
        description=(
            "对 huabu 的库做显式迁移：补缺失的表与字段（只加不删）。"
            "SQLite 动手前先把库文件备份成 <db>.bak-<UTC 时间戳> 并校验备份；"
            "PostgreSQL 整轮 DDL 在单条事务里，失败即整体回滚，不生成备份文件。"
        ),
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只打印计划（要加哪些字段、要建哪些表、备份到哪），不做任何修改",
    )
    parser.add_argument(
        "--database-url",
        default=None,
        metavar="URL",
        help=(
            "目标数据库 URL（支持 sqlite:///… 与 postgresql://…，"
            f"含 postgresql+psycopg://）；不传时读环境变量 {DATABASE_URL_ENV}，"
            f"再缺省用 {DEFAULT_DATABASE_URL}"
        ),
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    try:
        migrate(args.database_url, dry_run=args.dry_run)
    except MigrationError as exc:
        print(f"{PREFIX} 迁移中止（数据库未改动）：{exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001 - CLI 要给出可读原因，而不是一屏 traceback
        print(f"{PREFIX} 迁移失败（请检查库文件与权限）：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
