"""R73 迁移（仅开发用）：给现有 users 表补 email/phone 字段 + 建 email_codes/mailboxes 表。

为什么不是 alembic：本项目的 schema 引导是 ``schema_init.ensure_schema``（空库建表 +
旧库只校验不迁移）。加新字段后旧库会报"表结构过旧"，所以这里显式补字段/建表，
保持与 scripts_init.py 同类的开发脚本风格。幂等：可重复运行。
"""
from sqlalchemy import inspect, text

from app.db import engine
from app.models import Base


def main() -> None:
    # 1. 建缺失的表（email_codes / mailboxes），不改已有表
    Base.metadata.create_all(engine)

    inspector = inspect(engine)
    users_cols = {c["name"] for c in inspector.get_columns("users")}

    with engine.begin() as conn:
        if "email" not in users_cols:
            conn.execute(text("ALTER TABLE users ADD COLUMN email VARCHAR(255)"))
            print("users.email 已添加")
        if "phone" not in users_cols:
            conn.execute(text("ALTER TABLE users ADD COLUMN phone VARCHAR(32)"))
            print("users.phone 已添加")
        # 唯一索引等价于 models 里 User.email 的 unique=True + index=True
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_users_email ON users (email)"))
    print("R73 迁移完成：users.email/phone + email_codes/mailboxes 表")


if __name__ == "__main__":
    main()
