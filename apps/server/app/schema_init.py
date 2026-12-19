"""schema 引导（bootstrap）：空库建表，旧库**自动迁移**。

职责分成两段：

1. **空库**：``create_all`` 全量建表（首次安装）。
2. **旧库**：发现缺表或缺字段时，不再拒绝启动，而是复用 ``app.migrate`` 的
   迁移机器自动升级 —— 它带 **fail-closed 校验**（核心表缺失、v1 基线字段缺失、
   未知字段差异都拒绝）、**迁移前备份**、**原子 DDL**、**幂等**。所以自动迁移
   只会对"模型新增表 + ``V_NEXT_COLUMNS`` 里的已知新列"动手，坏库/无关库照样
   拒绝启动，不会静默改坏数据。

并发：server 与 worker 两个进程可能同时启动，都会走到这里，必须串行化——
后到者在锁内重新快照，发现已经是最新就跳过。两条路径：
SQLite 用 ``<db>.migrate.lock`` 文件锁（POSIX ``fcntl``）；PostgreSQL 没有"库文件"
可以用 flock，改用会话级 advisory lock（``pg_advisory_lock(<稳定常量>)`` /
``pg_advisory_unlock``）。advisory lock 的作用域就是当前这个数据库实例，
同一实例上的 server 与 worker 拿的是同一把锁。

严禁在这里 seed 演示账号、积分、供应商或模型（那是 scripts_init.py 的开发用途）。
"""

import logging
from pathlib import Path

try:  # pragma: no cover - 非 POSIX（Windows）开发环境没有 fcntl
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

from sqlalchemy import inspect, text
from sqlalchemy.engine import Engine

from .models import Base

#: PostgreSQL 会话级 advisory lock 的键。
#:
#: 必须是**稳定常量**：换值等于换锁，两个进程用不同键就会同时迁移。取值是 "huabu"
#: 的五个 ASCII 字节按大端拼成的整数（0x6875616275 = 448645915253），落在
#: ``bigint`` 范围内，也足够避开 1/2/3 这类别的工具常用的键。
MIGRATE_ADVISORY_LOCK_KEY = 448645915253

# 管理端新增的模型（另一会话维护）与核心表共用同一个 Base：
# 空库建表/迁移都要能看见它们，所以在快照 Base.metadata 之前先尝试注册。
try:  # pragma: no cover - 模块由管理端会话提供，缺失时不影响核心建表
    from . import admin_control_models as _admin_control_models  # noqa: F401
except Exception:  # noqa: BLE001 - 缺模块/依赖问题都不该挡住服务启动
    _admin_control_models = None

log = logging.getLogger("huabu.schema")

REQUIRED_TABLES: frozenset[str] = frozenset(Base.metadata.tables)

CREATED = "created"
EXISTING = "existing"
MIGRATED = "migrated"


def _ensure_sqlite_directory(engine: Engine) -> None:
    """SQLite 文件库所在的目录不存在时，连接会直接报 unable to open database file。"""
    if engine.url.get_backend_name() != "sqlite":
        return
    database = engine.url.database
    if not database or database == ":memory:":
        return
    Path(database).expanduser().parent.mkdir(parents=True, exist_ok=True)


def ensure_schema(bind: Engine | None = None) -> str:
    """保证库里有全套表与字段；返回 ``created`` / ``existing`` / ``migrated``。

    空库建表；旧库缺表/缺字段时自动迁移（备份 + fail-closed + 原子 DDL + 幂等）。
    幂等：重复调用不会重复建表，也不会改动已有数据。
    """
    if bind is None:
        from . import db as _db

        bind = _db.engine

    _ensure_sqlite_directory(bind)
    present = set(inspect(bind).get_table_names())
    if not present:
        Base.metadata.create_all(bind)
        log.info("空库初始化完成：已创建 %d 张表", len(REQUIRED_TABLES))
        return CREATED

    if not _out_of_date(bind):
        log.info("数据库已就绪（%d 张表，字段齐全），跳过迁移", len(present))
        return EXISTING

    _auto_migrate(bind)
    log.info("数据库已就绪（旧库自动迁移完成）")
    return MIGRATED


def _out_of_date(bind: Engine) -> bool:
    """缺表、缺字段、**缺索引**都算过旧；走自动迁移。

    索引单独一档是必须的：``migrate.py`` 原先只比较表/列，于是"列都齐了、
    只是没建索引"的老库永远不会被判定为"待升级"，账本/任务列表就一直全表排序。
    """
    present = set(inspect(bind).get_table_names())
    if REQUIRED_TABLES - present:
        return True
    if _out_of_date_columns(bind):
        return True
    return bool(_out_of_date_indexes(bind))


def _out_of_date_columns(bind: Engine) -> list[str]:
    """比较当前模型需要的列与库里实际的列，返回形如 ``tasks(error_message…)`` 的问题列表。"""
    inspector = inspect(bind)
    problems: list[str] = []
    for name in sorted(REQUIRED_TABLES):
        expected = {column.name for column in Base.metadata.tables[name].columns}
        actual = {column["name"] for column in inspector.get_columns(name)}
        missing = sorted(expected - actual)
        if not missing:
            continue
        shown = "、".join(missing[:3]) + ("…" if len(missing) > 3 else "")
        problems.append(f"{name}({shown})")
    return problems


def _out_of_date_indexes(bind: Engine) -> list[str]:
    """比对 ``migrate.V_NEXT_INDEXES`` 白名单里的索引，返回形如 ``ledgers.ix_…`` 的问题列表。

    只认白名单：模型里其它索引（``user_id`` 这类单列索引）缺失不在这里判死，
    交给 ``build_plan`` 的 fail-closed 分支报错，避免"顺手重建一堆索引"。
    """
    from . import migrate as _migrate

    inspector = inspect(bind)
    present = set(inspector.get_table_names())
    problems: list[str] = []
    for table, allowlist in sorted(_migrate.V_NEXT_INDEXES.items()):
        if table not in present:
            continue
        actual = {
            info.get("name")
            for info in inspector.get_indexes(table)
            if info.get("name")
        }
        problems.extend(
            f"{table}.{index}" for index in sorted(allowlist) if index not in actual
        )
    return problems


def _migrate_lock_path(bind: Engine) -> Path | None:
    """SQLite 文件库的迁移锁路径；内存库返回 ``None``（单进程，无需锁）。

    PostgreSQL 不走文件锁，见 ``_auto_migrate`` 的 advisory lock 分支，
    这里对非 SQLite 仍然返回 ``None``。
    """
    if fcntl is None or bind.url.get_backend_name() != "sqlite":
        return None
    database = bind.url.database
    if not database or database == ":memory:" or database.startswith("file:"):
        return None
    db_path = Path(database).expanduser()
    return db_path.with_name(f"{db_path.name}.migrate.lock")


def _auto_migrate(bind: Engine) -> None:
    """在进程间串行化地跑一次迁移（server 与 worker 可能同时启动）。

    后端分支：
    - PostgreSQL：会话级 advisory lock（``pg_advisory_lock`` 阻塞式等待）；
    - SQLite 文件库：``fcntl.flock`` 文件锁（路径见 ``_migrate_lock_path``）；
    - SQLite 内存库 / 拿不到文件锁的平台：本进程内直接迁移。
    三条路径都遵循同一句铁律：**进锁之后重新 build_plan**，先到者已经迁完的话
    后到者看到"已是最新"就直接返回，不会再跑一遍 DDL。
    """
    if bind.url.get_backend_name() == "postgresql":
        _auto_migrate_under_advisory_lock(bind)
        return
    lock_path = _migrate_lock_path(bind)
    if lock_path is None:
        _do_migrate(bind)
        return
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "a") as lockf:
        fcntl.flock(lockf.fileno(), fcntl.LOCK_EX)
        try:
            # 在锁内重建计划：若另一个进程刚迁移完，这里会看到"已是最新"并跳过。
            _do_migrate(bind)
        finally:
            fcntl.flock(lockf.fileno(), fcntl.LOCK_UN)


def _auto_migrate_under_advisory_lock(bind: Engine) -> None:
    """PostgreSQL：会话级 advisory lock + 锁内重建计划（同 SQLite 的语义）。

    锁与迁移本身用两条连接：advisory lock 是"会话级"的，必须由同一会话持有到
    迁移结束，而迁移自己会开/关连接开事务。所以这里先占一条连接拿锁，再在锁内
    调 ``_do_migrate``（它自己去连）。

    解锁失败时直接 ``invalidate()`` 这条连接：宁可丢一条池里的连接，也不要让一个
    会话级锁跟着连接回到池里、把下一次迁移挡在门外。
    """
    key = MIGRATE_ADVISORY_LOCK_KEY
    with bind.connect() as conn:
        conn.execute(text("SELECT pg_advisory_lock(:key)"), {"key": key})
        log.info("已取得 PostgreSQL 迁移 advisory lock（键 %s）", key)
        try:
            _do_migrate(bind)
        finally:
            try:
                conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": key})
                conn.commit()
            except Exception:  # noqa: BLE001 - 解锁失败不该盖住迁移本身的异常
                log.warning(
                    "释放 PostgreSQL 迁移 advisory lock 失败（键 %s），丢弃该连接", key,
                    exc_info=True,
                )
                conn.invalidate()


def _do_migrate(bind: Engine) -> None:
    """复用 ``app.migrate``：fail-closed 校验 + 备份 + 原子 DDL + 幂等。"""
    from . import migrate as _migrate

    plan = _migrate.build_plan(bind)
    if not plan.has_changes:
        return
    if plan.backup_path is not None and plan.database_path is not None:
        _migrate.backup_database(plan.database_path, plan.backup_path, plan.existing_tables)
        log.info("旧库自动迁移前已备份 → %s", plan.backup_path)
    else:
        # PG：没有文件可备份，整轮 DDL 在单条事务里。把这件事写进日志，别让人以为"忘了备份"。
        log.info("%s", _migrate.POSTGRES_NO_BACKUP_MESSAGE)
    _migrate.apply_plan(bind, plan)
    log.info(
        "旧库已自动迁移：新建 %d 张表，新增 %d 个字段、%d 个索引",
        len(plan.tables_to_create),
        len(plan.additions),
        len(plan.indexes_to_create),
    )
