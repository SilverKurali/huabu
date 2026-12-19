"""R77 迁移（仅开发用）：建 announcements / announcement_reads 表。

新表走 create_all（幂等）。与 R73/R76 脚本同类。
"""
from app.db import engine
from app.models import Base


def main() -> None:
    Base.metadata.create_all(engine)
    print("R77 迁移完成：announcements / announcement_reads 表已就绪")


if __name__ == "__main__":
    main()
