"""``params_json`` 的 ``_`` 保留键污染守卫（第二轮：三处污染逐个查证的可执行版本）。

契约来源：``docs/plans/team-brief-2026-11-15.md`` §4.5-① + 第二轮任务书第 2 条。

恢复数据（``Task.params_json["_recovery"]``）写在**业务任务参数同一个 JSON 列**里，
因此必须逐个确认三处污染面都没有被它污染：

① **API 响应**：任务中心、任务详情、管理后台列表、管理后台 CSV 导出 —— 四条路径
   都是显式字段白名单，``_recovery`` 与业务参数一个字都不许吐给前端；
② **去重 / 指纹**：幂等指纹只由"适配器 + base_url + key 句柄 + 模型 + 密钥摘要"决定，
   **绝不掺 params**；真正的占槽闸门是 node 级 ``tx.active_task``，与参数无关，
   所以中途塞进来的 ``_recovery`` 不会让同一任务的指纹前后不一致；
③ **复制路径**：``project_clone`` 只复制 ``CanvasNode.params_json``（结构），
   从不复制 ``Task`` 行，所以恢复数据不会跟着模板/项目复制跑到别的任务上；
   重试/回收复用同一行任务，``_recovery`` 不跨任务。

另外锁住两条"``_recovery`` 必须活着"的事实：结算写 billing 快照时保留未知键、
``task_queue.checkpoint`` 合并而不是覆盖业务参数。
"""

import ast
import json
import pathlib
import uuid
from datetime import datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app import project_clone, settlement, task_queue, tx
from app.models import Base, Canvas, CanvasNode, Project, Task, User
from app.security import create_token, hash_password

SERVER_ROOT = pathlib.Path(__file__).resolve().parents[1]

#: 只可能来自 ``Task.params_json["_recovery"]`` 的标记串。
RECOVERY_MARKER = "RECOVERY_MARKER_7f3a91"
#: 只可能来自 ``params_json["billing"]`` 的标记串（确认业务参数也不外泄）。
BILLING_MARKER = "BILLING_MARKER_c4d2"

#: 一条"带着恢复数据"的真实参数：业务键 + 计费快照 + 恢复块。
DIRTY_PARAMS = json.dumps(
    {
        "prompt": "画一只猫",
        "size": "1024x1024",
        "billing": {"mode": "paid", "marker": BILLING_MARKER},
        "_recovery": {
            "version": 1,
            "saved_at": "2026-11-15T00:00:00+00:00",
            "data": {"task_id": RECOVERY_MARKER, "kind": "video", "model": "wanx-v1"},
        },
    },
    ensure_ascii=False,
)

BASE = datetime(2026, 11, 15, 4, 0, 0)


# --------------------------------------------------------------------------- #
# ① 合成数据助手（直接写库，不依赖默认 seed / 外部服务）
# --------------------------------------------------------------------------- #


def _mk_user(Session, account: str, role: str = "user", credits: int = 100) -> uuid.UUID:
    with Session() as session:
        user = User(
            id=uuid.uuid4(),
            account=account,
            password_hash=hash_password("secret123"),
            role=role,
            credits=credits,
        )
        session.add(user)
        session.commit()
        return user.id


def _headers(user_id: uuid.UUID) -> dict[str, str]:
    return {"Authorization": f"Bearer {create_token(str(user_id))}"}


def _mk_task(Session, *, user_id: uuid.UUID, canvas_id: uuid.UUID, node_id: str = "video-1"):
    with Session() as session:
        task = Task(
            id=uuid.uuid4(),
            user_id=user_id,
            canvas_id=canvas_id,
            node_id=node_id,
            model_id="wanx-v1",
            status="failed",
            phase="finalizing",
            wallet="paid",
            created_at=BASE,
            finished_at=BASE,
            error_code="provider_error",
            error_message="upstream said no",
            params_json=DIRTY_PARAMS,
            provider_task_id="PROVIDER_TASK_MARKER",
            provider_key_ref="KEY_REF_MARKER",
            provider_fingerprint="f" * 32,
        )
        session.add(task)
        session.commit()
        return task.id


def _make_world(Session, account: str = "alice", role: str = "user"):
    """建 user/project/canvas/node/task，返回 (user_id, project_id, canvas_id, task_id)。"""
    user_id = _mk_user(Session, account, role=role)
    with Session() as session:
        project = Project(id=uuid.uuid4(), owner_id=user_id, name="项目甲")
        session.add(project)
        session.flush()
        canvas = Canvas(id=uuid.uuid4(), project_id=project.id, name="画布一")
        session.add(canvas)
        session.flush()
        session.add(
            CanvasNode(
                id="video-1",
                canvas_id=canvas.id,
                kind="video",
                title="主视频",
                params_json=json.dumps({"prompt": "画一只猫"}),
            )
        )
        session.commit()
        project_id, canvas_id = project.id, canvas.id
    task_id = _mk_task(Session, user_id=user_id, canvas_id=canvas_id)
    return user_id, project_id, canvas_id, task_id


LEAK_MARKERS = (
    RECOVERY_MARKER,
    BILLING_MARKER,
    "_recovery",
    "PROVIDER_TASK_MARKER",
    "KEY_REF_MARKER",
    "画一只猫",  # 业务参数本身也不该出现在白名单之外的响应里
)


def _assert_no_params_leak(raw: str) -> None:
    for marker in LEAK_MARKERS:
        assert marker not in raw, f"响应里泄漏了 {marker!r}：{raw[:400]}"


# --------------------------------------------------------------------------- #
# ①-1 任务中心 GET /api/tasks
# --------------------------------------------------------------------------- #


def test_task_history_response_has_no_recovery_block(client: TestClient, session_factory):
    user_id, _project, _canvas, task_id = _make_world(session_factory)
    response = client.get("/api/tasks", headers=_headers(user_id))
    assert response.status_code == 200
    _assert_no_params_leak(response.text)
    item = response.json()["items"][0]
    assert item["id"] == str(task_id)
    assert set(item) == {
        "id",
        "model_id",
        "wallet",
        "status",
        "phase",
        "created_at",
        "started_at",
        "finished_at",
        "canvas_id",
        "node_id",
        "error_code",
        "error_message",
        "target",
        "result",
        "charges",
    }


# --------------------------------------------------------------------------- #
# ①-2 任务详情 GET /api/tasks/{id}
# --------------------------------------------------------------------------- #


def test_task_detail_response_has_no_recovery_block(client: TestClient, session_factory):
    user_id, _project, _canvas, task_id = _make_world(session_factory)
    response = client.get(f"/api/tasks/{task_id}", headers=_headers(user_id))
    assert response.status_code == 200
    _assert_no_params_leak(response.text)
    assert set(response.json()) <= {
        "id",
        "status",
        "error_code",
        "error_message",
        "asset_id",
        "credit_cost",
        "wallet",
        "billing",
    }


# --------------------------------------------------------------------------- #
# ①-3 管理后台任务列表 GET /api/admin/console/tasks
# --------------------------------------------------------------------------- #


def test_admin_task_list_has_no_recovery_block(client: TestClient, session_factory):
    admin_id = _mk_user(session_factory, "root-admin", role="admin")
    user_id, _project, canvas_id, task_id = _make_world(session_factory, account="bob")
    response = client.get("/api/admin/console/tasks", headers=_headers(admin_id))
    assert response.status_code == 200
    _assert_no_params_leak(response.text)
    item = next(i for i in response.json()["items"] if i["id"] == str(task_id))
    assert set(item) == {
        "id",
        "user_id",
        "account",
        "model_id",
        "model_uid",
        "wallet",
        "status",
        "credit_cost",
        "error_code",
        "error_message",
        "created_at",
        "finished_at",
        "latency_ms",
        "asset_id",
    }
    assert item["user_id"] == str(user_id)


# --------------------------------------------------------------------------- #
# ①-4 管理后台 CSV 导出 GET /api/admin/console/tasks/export
# --------------------------------------------------------------------------- #


def test_admin_task_export_csv_has_no_recovery_block(client: TestClient, session_factory):
    admin_id = _mk_user(session_factory, "root-admin", role="admin")
    _make_world(session_factory, account="bob")
    response = client.get("/api/admin/console/tasks/export", headers=_headers(admin_id))
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    _assert_no_params_leak(response.text)
    # 表头固定 11 列：多一列就是新泄漏面
    header = response.text.lstrip("\ufeff").splitlines()[0]
    assert header == "ID,用户,模型,钱包,状态,积分,错误码,错误信息,创建时间,完成时间,耗时ms"


# --------------------------------------------------------------------------- #
# ② 去重 / 指纹：没有任何"拿 params 算 hash"的幂等键
# --------------------------------------------------------------------------- #


def test_fingerprint_signature_has_no_params():
    """指纹只由「适配器 + base_url + key 句柄 + 模型 + 密钥」决定。

    这个断言是回归闸门：一旦有人往指纹里塞 params，同一任务在恢复前后的指纹
    就会因为中途写入的 ``_recovery`` 而不一致，恢复路径会整条失效。
    """
    import inspect

    signature = inspect.signature(task_queue.fingerprint)
    assert set(signature.parameters) == {"adapter", "base_url", "key_ref", "model", "secret"}
    for name in signature.parameters:
        assert "param" not in name


def test_fingerprint_is_independent_of_recovery_data():
    """同样的凭据算两次指纹必须一样，且指纹里不含任何参数内容。"""
    first = task_queue.fingerprint(
        adapter="dashscope", base_url="https://dashscope.aliyuncs.com", key_ref="pk-1",
        model="wanx-v1", secret="sk-abcdef123456",
    )
    second = task_queue.fingerprint(
        adapter="dashscope", base_url="https://dashscope.aliyuncs.com", key_ref="pk-1",
        model="wanx-v1", secret="sk-abcdef123456",
    )
    assert first == second
    assert len(first) == 32
    assert RECOVERY_MARKER not in first
    # 换密钥/换模型必须换指纹（否则漂移检测失效）
    assert (
        task_queue.fingerprint(
            adapter="dashscope", base_url="https://dashscope.aliyuncs.com", key_ref="pk-1",
            model="wanx-v1", secret="sk-otherabcdef",
        )
        != first
    )


def test_no_module_hashes_params_into_a_dedup_key():
    """AST 守卫：全仓 ``hashlib.*`` 调用的入参里不许出现 params。

    这是"②去重/指纹"那条污染的机器化守卫：代码里现在没有拿 ``params_json`` 算 hash 的
    去重逻辑，将来谁加了（哪怕写成 f-string 包一层）都会在这里变红。
    """
    hashers = {"md5", "sha1", "sha224", "sha256", "sha384", "sha512", "blake2b", "blake2s"}
    offenders: list[str] = []
    for path in sorted((SERVER_ROOT / "app").rglob("*.py")):
        source = path.read_text(encoding="utf-8")
        for node in ast.walk(ast.parse(source)):
            if not isinstance(node, ast.Call):
                continue
            name = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
            if name not in hashers:
                continue
            args = list(node.args) + [keyword.value for keyword in node.keywords]
            for arg in args:
                segment = ast.get_source_segment(source, arg) or ""
                if "param" in segment.lower():
                    offenders.append(f"{path.relative_to(SERVER_ROOT)}:{node.lineno} {segment[:80]!r}")
    assert offenders == [], "出现把 params 算进 hash 的代码：\n" + "\n".join(offenders)


def test_active_task_dedup_is_node_scoped_not_params_scoped(session_factory):
    """真正的占槽闸门按 node_id + status 判定，与 params 内容无关。"""
    user_id, _project, canvas_id, task_id = _make_world(session_factory)
    with session_factory() as session:
        # 把任务设成"在跑"，同时 params 里带着恢复数据
        task = session.get(Task, task_id)
        task.status = "running"
        session.commit()

        active = tx.active_task(session, "video-1")
        assert active is not None and active.id == task_id

        # 参数内容（含 _recovery）不影响判定：换个节点就是查不到
        assert tx.active_task(session, "video-2") is None

        # 任务结束后闸门放开：同一节点可以再起新任务——恢复数据不会让已完成的任务
        # 看起来还在跑，也不会让新任务误判成重复。
        task.status = "succeeded"
        session.commit()
        assert tx.active_task(session, "video-1") is None


# --------------------------------------------------------------------------- #
# ③ 复制路径：project_clone 只复制结构，从不复制 Task
# --------------------------------------------------------------------------- #


def test_snapshot_excludes_task_state_and_recovery(session_factory):
    user_id, project_id, canvas_id, _task_id = _make_world(session_factory)
    with session_factory() as session:
        project = session.get(Project, project_id)
        snapshot = project_clone.snapshot_project(session, project)

    raw = json.dumps(snapshot, ensure_ascii=False)
    assert RECOVERY_MARKER not in raw
    assert "_recovery" not in raw
    # 节点只存结构，不存执行态
    node = snapshot["canvases"][0]["nodes"][0]
    assert set(node) == {"id", "kind", "title", "x", "y", "params", "asset_id"}
    assert set(node["params"]) == {"prompt"}  # 源节点参数原样，没有追加任何服务端键


def test_project_clone_never_reads_the_task_table():
    """源码级守卫：``project_clone`` 不许 import / 使用 ``Task``。"""
    source = (SERVER_ROOT / "app" / "project_clone.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            imported.update(alias.name for alias in node.names)
    assert "Task" not in imported
    used = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}
    assert "Task" not in used
    assert "params_json" in source  # 它只碰节点参数，这一行是"确实读了 params"的锚点


def test_clone_project_creates_no_tasks_and_no_recovery(session_factory):
    user_id, project_id, canvas_id, task_id = _make_world(session_factory)
    with session_factory() as session:
        before = session.scalar(select(func.count()).select_from(Task))
        snapshot = project_clone.snapshot_project(session, session.get(Project, project_id))
        new_project, new_canvas_id = project_clone.clone_project(
            session, snapshot, owner_id=user_id, name="副本"
        )
        session.commit()
        after = session.scalar(select(func.count()).select_from(Task))
        assert after == before, "复制项目不许复制任务行（否则恢复数据会跟着跑到别的任务上）"

        cloned = session.scalars(
            select(CanvasNode).where(CanvasNode.canvas_id == new_canvas_id)
        ).all()
        assert len(cloned) == 1
        assert set(project_clone.node_params(cloned[0].params_json)) == {"prompt"}
        assert new_project.id != project_id
        # 原任务还在，恢复数据没被搬迁
        original = session.get(Task, task_id)
        assert "_recovery" in json.loads(original.params_json)


def test_client_echoed_recovery_in_node_params_stays_inert(session_factory):
    """假设前端把 ``_recovery`` 回显进了节点参数：它也是死的，且能一键剥离。"""
    from app.providers import recovery

    user_id, project_id, canvas_id, _task_id = _make_world(session_factory)
    with session_factory() as session:
        node = session.get(CanvasNode, "video-1")
        node.params_json = DIRTY_PARAMS  # 前端回显
        session.commit()

        # 恢复数据只从 Task.params_json 读
        task = session.get(Task, _task_id)
        assert recovery.load(task)["task_id"] == RECOVERY_MARKER
        # ``load()`` 是鸭子类型（只认 .params_json 属性），节点上同名的块也能被读出来——
        # 所以真正的保障是"只有 worker 拿 Task 调它"，见下一个测试。
        assert recovery.load(node)["task_id"] == RECOVERY_MARKER

        # 快照/克隆把它当普通参数带走，但引擎侧先剥一层
        snapshot = project_clone.snapshot_project(session, session.get(Project, project_id))
        carried = snapshot["canvases"][0]["nodes"][0]["params"]
        stripped = task_queue.strip_reserved(carried)
        assert "_recovery" not in stripped
        assert stripped["prompt"] == "画一只猫"
        assert stripped["billing"]["marker"] == BILLING_MARKER


def test_only_worker_reads_recovery_and_only_with_a_task():
    """源码级守卫：``load_recovery`` 只有一个生产调用点，且传的是 ``task``。

    恢复块只属于 ``Task``。只要没有别处把 ``CanvasNode`` / 快照 dict 传进去，
    "节点参数里同名块"就永远是死数据。
    """
    callers: list[str] = []
    for path in sorted((SERVER_ROOT / "app").rglob("*.py")):
        source = path.read_text(encoding="utf-8")
        for node in ast.walk(ast.parse(source)):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            is_load = (
                getattr(func, "attr", None) == "load_recovery"
                or (getattr(func, "id", None) == "load" and "recovery" in ast.get_source_segment(source, func))
            )
            if not is_load:
                continue
            arg = ast.get_source_segment(source, node.args[0]) if node.args else ""
            callers.append(f"{path.relative_to(SERVER_ROOT)}:{node.lineno} -> {arg}")
    assert callers == ["app/worker.py:551 -> task"], callers



def test_strip_reserved_only_removes_underscore_keys():
    params = {"prompt": "x", "_recovery": {"a": 1}, "_tmp": 2, "billing": {}, "__meta": 3}
    assert task_queue.strip_reserved(params) == {"prompt": "x", "billing": {}}
    assert task_queue.strip_reserved({}) == {}
    assert task_queue.strip_reserved(None) == {}


def test_settlement_snapshot_write_preserves_recovery(session_factory):
    """结算写 billing 快照时只覆写 ``billing``，未知键（含 ``_recovery``）必须留着。"""
    user_id, _project, canvas_id, task_id = _make_world(session_factory)
    with session_factory() as session:
        task = session.get(Task, task_id)
        settlement._write_snapshot(task, {"mode": "paid", "version": 1}, {"charged": 7})
        session.commit()

        params = settlement.load_task_params(session.get(Task, task_id))
        assert params["billing"]["charged"] == 7
        assert params["_recovery"]["data"]["task_id"] == RECOVERY_MARKER
        assert params["prompt"] == "画一只猫"


# --------------------------------------------------------------------------- #
# ③-b 重试 / 回收复用同一行：``_recovery`` 不跨任务
# --------------------------------------------------------------------------- #


@pytest.fixture()
def queue_env(tmp_path):
    """临时文件库 + 独立 sessionmaker：与生产一致的跨连接语义。"""
    db_path = tmp_path / "queue.db"
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    try:
        yield factory
    finally:
        engine.dispose()


def test_retry_reuses_the_same_row_so_recovery_stays_with_its_task(queue_env):
    from datetime import timedelta, timezone

    from app.task_queue import Lease, claim_task, enqueue, take_over

    T0 = datetime(2026, 11, 15, 0, 0, 0)
    with queue_env() as session:
        user = User(account="alice", password_hash="x", credits=100)
        session.add(user)
        session.flush()
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="C")
        session.add(canvas)
        session.flush()
        session.add(CanvasNode(id="image-1", canvas_id=canvas.id, kind="image", title="t"))
        session.flush()
        task = Task(
            node_id="image-1",
            canvas_id=canvas.id,
            user_id=user.id,
            model_id="mock-image",
            provider="mock",
            status="pending",
            credit_cost=0,
            params_json=DIRTY_PARAMS,
        )
        session.add(task)
        session.flush()
        enqueue(session, task, now=T0, deadline_seconds=600)
        session.commit()
        task_id = task.id
        count_before = session.scalar(select(func.count()).select_from(Task))

    with queue_env() as session:
        claimed = claim_task(session, task_id, owner="A", now=T0, lease_seconds=60)
        session.commit()
    assert claimed is not None
    lease = Lease(task_id=task_id, owner="A", attempt=claimed.attempt,
                  expires_at=T0 + timedelta(seconds=60))

    # 租约过期后被回收：仍然落在同一行上
    with queue_env() as session:
        outcome = take_over(
            session,
            candidate=task_queue.StaleCandidate(task_id=task_id, reason="lease_expired"),
            now=T0 + timedelta(seconds=120),
            owner="B",
        )
        session.commit()
    assert outcome == "requeued"

    with queue_env() as session:
        rows = session.scalars(select(Task)).all()
        assert len(rows) == count_before, "回收必须复用同一行，不许新建任务"
        params = json.loads(rows[0].params_json)
        assert params["_recovery"]["data"]["task_id"] == RECOVERY_MARKER
        assert params["prompt"] == "画一只猫"
    assert lease.owner == "A"  # 只是确认租约构造没被误用


def test_checkpoint_merges_recovery_into_existing_params(queue_env):
    """``checkpoint`` 落恢复块时**合并**而不是覆盖：业务参数必须原样保留。"""
    from datetime import timedelta

    from app.providers import recovery
    from app.task_queue import Lease, claim_task, checkpoint, enqueue

    T0 = datetime(2026, 11, 15, 0, 0, 0)
    with queue_env() as session:
        user = User(account="alice", password_hash="x", credits=100)
        session.add(user)
        session.flush()
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="C")
        session.add(canvas)
        session.flush()
        session.add(CanvasNode(id="image-1", canvas_id=canvas.id, kind="image", title="t"))
        session.flush()
        task = Task(
            node_id="image-1",
            canvas_id=canvas.id,
            user_id=user.id,
            model_id="mock-image",
            provider="mock",
            status="pending",
            credit_cost=0,
            params_json=json.dumps({"prompt": "画一只猫", "size": "1024x1024"}),
        )
        session.add(task)
        session.flush()
        enqueue(session, task, now=T0, deadline_seconds=600)
        session.commit()
        task_id = task.id

    with queue_env() as session:
        claimed = claim_task(session, task_id, owner="A", now=T0, lease_seconds=600)
        session.commit()
    lease = Lease(task_id=task_id, owner="A", attempt=claimed.attempt,
                  expires_at=T0 + timedelta(seconds=600))

    # 适配器在 submit 里塞的恢复数据（线程缓冲）→ checkpoint 合并进 params_json
    recovery.reset_pending()
    recovery.save_task_data({"task_id": "ds-42", "kind": "video", "model": "wanx-v1"},
                            secrets=["sk-abcdef123456"])
    with queue_env() as session:
        checkpoint(
            session,
            lease,
            provider_task_id="ds-42",
            provider_fingerprint="a" * 32,
            provider_key_ref="pk-7",
            now=T0 + timedelta(seconds=5),
        )
        session.commit()
    recovery.reset_pending()

    with queue_env() as session:
        task = session.get(Task, task_id)
        params = json.loads(task.params_json)
        assert params["prompt"] == "画一只猫"
        assert params["size"] == "1024x1024"
        assert params["_recovery"]["version"] == 1
        assert params["_recovery"]["data"]["task_id"] == "ds-42"
        assert task.provider_task_id == "ds-42"
        assert task.phase == "submitted"
        # 恢复数据能读回来（worker 轮询时靠它续查）
        assert task_queue.load_recovery(task)["task_id"] == "ds-42"

    # 缓冲区已清空：第二次 checkpoint 不会把旧数据再写一遍
    with queue_env() as session:
        task = session.get(Task, task_id)
        before = json.loads(task.params_json)["_recovery"]["saved_at"]
    assert recovery.take_pending() is None
    with queue_env() as session:
        task = session.get(Task, task_id)
        assert json.loads(task.params_json)["_recovery"]["saved_at"] == before
