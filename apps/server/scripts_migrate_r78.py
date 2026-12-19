"""R78 迁移（仅开发用）：建 forum_categories / forum_topics / forum_posts 表。

新表走 create_all（幂等）。与 R73/R76/R77 脚本同类。
"""
from app.db import engine
from app.models import Base


def main() -> None:
    Base.metadata.create_all(engine)
    print("R78 迁移完成：forum_categories / forum_topics / forum_posts 表已就绪")


if __name__ == "__main__":
    main()
