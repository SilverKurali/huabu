"""R79 迁移（仅开发用）：给现有 users 表补 avatar_key 字段。

为什么不是 alembic：本项目的 schema 引导是 ``schema_init.ensure_schema``（空库建表 +
旧库只校验不迁移）。加新字段后旧库会报"表结构过旧"，所以这里显式补字段，
保持与 scripts_migrate_r73.py 同类的开发脚本风格。幂等：可重复运行。
"""
from sqlalchemy import inspect, text

from app.db import engine
from app.models import Base


def main() -> None:
    # 1. 建缺失的表（本轮没有新表，保持与 R73 相同的结构以复用流程）
    Base.metadata.create_all(engine)

    inspector = inspect(engine)
    users_cols = {c["name"] for c in inspector.get_columns("users")}

    with engine.begin() as conn:
        if "avatar_key" not in users_cols:
            conn.execute(text("ALTER TABLE users ADD COLUMN avatar_key VARCHAR(64)"))
            print("users.avatar_key 已添加")
    print("R79 迁移完成：users.avatar_key")


if __name__ == "__main__":
    main()
