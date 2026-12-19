"""「删除先赢 / 提交先赢」：占槽必须在同一写事务里权威复核目标。

真文件库 + 两个独立连接，确定性交错（不是"跑两次碰运气"）：

- 删除先赢：归属检查通过之后、``claim_submission`` 之前，另一个连接把项目/画布
  删掉（软删）。此时提交必须**明确 404**、不建任务、不扣付费积分、不产生付费流水。
- 节点被移走/替换：同一 id 换了画布或类型 → **409**，同样零副作用。
- 提交先赢：任务已入队后删除 → 删除按"有活动任务"409，任务与扣费各自只有一次。

历史缺陷（root 独立复现）：``claim_submission`` 只查"该节点有没有活跃任务"，
不验证目标是否还存在，所以删除之后仍会建任务扣款（paid_balance 100 → 99、tasks=1）。
"""

import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, func, select, update
from sqlalchemy.orm import sessionmaker

from app import tx
from app.db import configure_sqlite_engine
from app.models import Base, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.routers import canvas as canvas_router
from app.routers import generate as generate_router
from app.schemas import GenerateIn
from app.security import hash_password

CREDITS = 100


@pytest.fixture()
def disk(tmp_path, monkeypatch):
    """真实文件库 + foreign_keys=ON；不复用 conftest 的内存库。"""
    engine = configure_sqlite_engine(
        create_engine(
            f"sqlite:///{tmp_path / 'race.db'}",
            connect_args={"check_same_thread": False, "timeout": 30},
        )
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", Session)
    yield SimpleNamespace(engine=engine, Session=Session, tmp_path=tmp_path)
    engine.dispose()


@pytest.fixture()
def scene(disk):
    """一个项目 + 两块画布 + 一个 text 节点 + 一个可用的 text 模型。"""
    with disk.Session() as session:
        user = User(account="race", password_hash=hash_password("race-pass"), credits=CREDITS)
        session.add(user)
        session.flush()
        project = Project(owner_id=user.id, name="synthetic")
        session.add(project)
        session.flush()
        first = Canvas(project_id=project.id, name="c1")
        second = Canvas(project_id=project.id, name="c2")
        session.add_all([first, second])
        session.flush()
        node = CanvasNode(id="race-node", canvas_id=first.id, kind="text", title="synthetic")
        model = Model(id="synthetic-text", display_name="synthetic", kind="text", credit_rate=1)
        session.add_all([node, model])
        session.commit()
        return SimpleNamespace(
            user_id=user.id,
            project_id=project.id,
            canvas_id=first.id,
            other_canvas_id=second.id,
            model_uid=str(model.uid),
        )


def _side_effects(disk, user_id) -> tuple[int, int, int]:
    """(任务数, 付费流水数, 付费余额) —— 拒绝路径必须三个都不变。"""
    with disk.Session() as session:
        return (
            session.scalar(select(func.count()).select_from(Task)),
            session.scalar(
                select(func.count()).select_from(Ledger).where(Ledger.wallet == "paid")
            ),
            session.get(User, user_id).credits,
        )


def _generate(disk, scene, monkeypatch, *, interleave) -> None:
    """走真实的 generate 路由函数；在 claim 之前执行 interleave（另一个连接）。"""
    real_claim = generate_router.claim_submission

    def wrapped(*args, **kwargs):
        with disk.Session() as other:  # 独立连接，独立事务
            interleave(other)
            other.commit()
        return real_claim(*args, **kwargs)

    monkeypatch.setattr(generate_router, "claim_submission", wrapped)
    with disk.Session() as session:
        generate_router.generate(
            "race-node",
            GenerateIn(model_id=scene.model_uid, prompt="synthetic"),
            session.get(User, scene.user_id),
            session,
        )


# ---------------- 1. 删除先赢 ----------------


def test_delete_project_between_check_and_claim_rejects_without_side_effects(
    disk, scene, monkeypatch
):
    before = _side_effects(disk, scene.user_id)

    def delete_project(other):
        canvas_router.delete_project(scene.project_id, other.get(User, scene.user_id), other)

    with pytest.raises(HTTPException) as excinfo:
        _generate(disk, scene, monkeypatch, interleave=delete_project)

    assert excinfo.value.status_code == 404
    assert excinfo.value.detail["code"] == "not_found"
    assert _side_effects(disk, scene.user_id) == before, "拒绝必须是零副作用"
    with disk.Session() as session:
        assert session.get(Project, scene.project_id).deleted_at is not None


def test_delete_canvas_between_check_and_claim_rejects_without_side_effects(
    disk, scene, monkeypatch
):
    before = _side_effects(disk, scene.user_id)

    def delete_canvas(other):
        canvas_router.delete_canvas(scene.canvas_id, other.get(User, scene.user_id), other)

    with pytest.raises(HTTPException) as excinfo:
        _generate(disk, scene, monkeypatch, interleave=delete_canvas)

    assert excinfo.value.status_code == 404
    assert _side_effects(disk, scene.user_id) == before
    with disk.Session() as session:
        assert session.get(Canvas, scene.canvas_id).deleted_at is not None


# ---------------- 2. 节点被移走 / 替换 ----------------


def test_node_moved_between_check_and_claim_is_409(disk, scene, monkeypatch):
    before = _side_effects(disk, scene.user_id)

    def move_node(other):
        other.execute(
            update(CanvasNode)
            .where(CanvasNode.id == "race-node")
            .values(canvas_id=scene.other_canvas_id)
        )

    with pytest.raises(HTTPException) as excinfo:
        _generate(disk, scene, monkeypatch, interleave=move_node)

    assert excinfo.value.status_code == 409
    assert excinfo.value.detail["code"] == "target_moved"
    assert _side_effects(disk, scene.user_id) == before


def test_node_kind_replaced_between_check_and_claim_is_409(disk, scene, monkeypatch):
    before = _side_effects(disk, scene.user_id)

    def replace_kind(other):
        other.execute(
            update(CanvasNode).where(CanvasNode.id == "race-node").values(kind="image")
        )

    with pytest.raises(HTTPException) as excinfo:
        _generate(disk, scene, monkeypatch, interleave=replace_kind)

    assert excinfo.value.status_code == 409
    assert excinfo.value.detail["code"] == "target_changed"
    assert _side_effects(disk, scene.user_id) == before


# ---------------- 3. 提交先赢：删除按活动任务 409 ----------------


def test_submit_wins_then_delete_is_blocked_by_active_task(disk, scene, monkeypatch):
    _generate(disk, scene, monkeypatch, interleave=lambda _other: None)

    tasks, paid_rows, credits = _side_effects(disk, scene.user_id)
    assert tasks == 1
    assert credits == CREDITS - 1
    assert paid_rows == 1

    with disk.Session() as session:
        with pytest.raises(HTTPException) as excinfo:
            canvas_router.delete_project(scene.project_id, session.get(User, scene.user_id), session)
        session.rollback()
    assert excinfo.value.status_code == 409
    assert excinfo.value.detail["code"] == "task_in_progress"

    # 删除被拒：任务/流水/余额/项目状态一律不变
    assert _side_effects(disk, scene.user_id) == (1, 1, CREDITS - 1)
    with disk.Session() as session:
        assert session.get(Project, scene.project_id).deleted_at is None


# ---------------- 4. 直接占槽：目标已软删时必须抛 TargetGone ----------------


def test_claim_submission_rejects_soft_deleted_canvas_directly(disk, scene):
    with disk.Session() as session:
        project = session.get(Project, scene.project_id)
        project.deleted_at = datetime.now(timezone.utc)
        for canvas in session.scalars(
            select(Canvas).where(Canvas.project_id == project.id)
        ):
            canvas.deleted_at = project.deleted_at
        session.commit()

    before = _side_effects(disk, scene.user_id)
    with disk.Session() as session:
        with pytest.raises(tx.TargetGone) as excinfo:
            tx.claim_submission(
                session,
                node=session.get(CanvasNode, "race-node"),
                user_id=scene.user_id,
                model_id="synthetic-text",
                model_uid=uuid.UUID(scene.model_uid),
                provider="synthetic",
                credit_cost=1,
                params={"prompt": "synthetic"},
            )
        session.rollback()
    assert excinfo.value.status_code == 404
    assert _side_effects(disk, scene.user_id) == before


def test_claim_submission_still_reports_active_task_not_missing_target(disk, scene):
    """已有活跃任务时仍是 409 task_in_progress，不能被误报成"目标不存在"。"""
    with disk.Session() as session:
        session.add(
            Task(
                node_id="race-node",
                canvas_id=scene.canvas_id,
                user_id=scene.user_id,
                model_id="synthetic-text",
                status="pending",
            )
        )
        session.commit()
    with disk.Session() as session:
        claimed = tx.claim_submission(
            session,
            node=session.get(CanvasNode, "race-node"),
            user_id=scene.user_id,
            model_id="synthetic-text",
            model_uid=uuid.UUID(scene.model_uid),
            provider="synthetic",
            credit_cost=1,
            params={"prompt": "synthetic"},
        )
        session.rollback()
    assert claimed is None
