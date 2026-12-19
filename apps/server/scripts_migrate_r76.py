"""R76 迁移（仅开发用）：建 feedbacks 表。

新表走 create_all（幂等）。与 R73 脚本同类：schema 引导是 schema_init.ensure_schema，
新表不进旧库自动迁移，所以这里显式建表。
"""
from app.db import engine
from app.models import Base


def main() -> None:
    Base.metadata.create_all(engine)
    print("R76 迁移完成：feedbacks 表已就绪")


if __name__ == "__main__":
    main()
