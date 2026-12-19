"""R80 迁移（仅开发用）：论坛点赞数 + 点赞/收藏两张表。

为什么不是 alembic：本项目的 schema 引导是 ``schema_init.ensure_schema``（空库建表 +
旧库只校验不迁移）。加新字段后旧库会报"表结构过旧"，所以这里显式补结构，
保持与 scripts_migrate_r79.py 同类的开发脚本风格。幂等：可重复运行。
"""
from sqlalchemy import inspect, text

from app.db import engine
from app.models import Base


def main() -> None:
    # 1. 建缺失的表：forum_topic_likes / forum_topic_favorites
    Base.metadata.create_all(engine)

    inspector = inspect(engine)
    topic_cols = {c["name"] for c in inspector.get_columns("forum_topics")}

    with engine.begin() as conn:
        if "like_count" not in topic_cols:
            conn.execute(text("ALTER TABLE forum_topics ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0"))
            print("forum_topics.like_count 已添加")
    print("R80 迁移完成：forum_topic_likes / forum_topic_favorites / forum_topics.like_count")


if __name__ == "__main__":
    main()
