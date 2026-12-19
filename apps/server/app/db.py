from collections.abc import Iterator

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from .config import settings

_is_sqlite = settings.database_url.startswith("sqlite")
engine = create_engine(
    settings.database_url,
    pool_pre_ping=True,
    # SQLite 的文件锁等待：Web 进程与独立 worker 同时写同一个库时必须排队而不是
    # 立刻抛 "database is locked"。30 秒足够覆盖一次短写事务的排队。
    connect_args=(
        {"check_same_thread": False, "timeout": 30} if _is_sqlite else {}
    ),
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def configure_sqlite_engine(target: Engine) -> Engine:
    """给 SQLite 引擎装上多进程友好设置：WAL + busy_timeout + 外键。

    为什么必须在连接层做：``app.db.engine`` 是模块级单例，但测试会 monkeypatch
    成自己的引擎，所以这里导出成函数，测试和 worker 入口可以对任意引擎复用。

    - ``journal_mode=WAL``：读不阻塞写，Web 读任务状态时不会被 worker 的短写卡住。
      内存库/只读文件系统会失败，此时安静跳过（功能不受影响，只是退化成默认模式）。
    - ``busy_timeout``：DDL/DML 抢写锁时等待而不是立刻返回 locked。
    - ``foreign_keys=ON``：pysqlite 默认不开，跨进程写更要保证约束真的生效。
    """
    if target.dialect.name != "sqlite":
        return target

    @event.listens_for(target, "connect")
    def _on_connect(dbapi_connection, _record):  # noqa: ANN001 - SQLAlchemy 回调签名
        try:
            cursor = dbapi_connection.cursor()
        except Exception:  # noqa: BLE001 - 连接对象不配合就放弃设置，不影响主流程
            return
        try:
            try:
                cursor.execute("PRAGMA journal_mode=WAL")
            except Exception:  # noqa: BLE001 - 内存库/只读库不支持 WAL
                pass
            try:
                cursor.execute("PRAGMA busy_timeout=30000")
                cursor.execute("PRAGMA foreign_keys=ON")
            except Exception:  # noqa: BLE001
                pass
        finally:
            try:
                cursor.close()
            except Exception:  # noqa: BLE001
                pass

    return target


configure_sqlite_engine(engine)


def get_session() -> Iterator[Session]:
    with SessionLocal() as session:
        yield session
