"""R81 迁移（仅开发用）：站内私信 messages 表。

为什么不是 alembic：本项目的 schema 引导是 ``schema_init.ensure_schema``（空库建表 +
旧库只校验不迁移）。新表由 ``Base.metadata.create_all`` 幂等补齐，保持与
scripts_migrate_r78.py 同类的开发脚本风格。可重复运行。
"""
from app.db import engine
from app.models import Base


def main() -> None:
    Base.metadata.create_all(engine)
    print("R81 迁移完成：messages")


if __name__ == "__main__":
    main()
