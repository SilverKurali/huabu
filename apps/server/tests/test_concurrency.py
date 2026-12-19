"""并发与计费一致性回归。

全部使用临时 **文件** SQLite 库 + 独立连接 + 同步起跑，验证的是数据库层面的事实，
不是进程内互斥：多线程走真实 HTTP（uvicorn 跑在本进程的后台线程），
另有一条多进程用例直接压数据库，确保"进程内锁"不可能蒙混过关。

不接触真实库/素材/供应商：provider 全部是本地 mock。
"""

import multiprocessing
import socket
import threading
import time
import uuid
from types import SimpleNamespace

from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest
import uvicorn
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app.ledger import InsufficientCredits, consume, refund
from app.main import app
from app.models import Asset, Base, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.providers.base import GenResult
from app.security import create_token, hash_password

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 48


class CountingProvider:
    """可计数的离线 provider：记录被真正调用了几次，可选择阻塞或失败。"""

    name = "counting-mock"

    def __init__(self, *, fail: bool = False, gate: threading.Event | None = None):
        self.calls = 0
        self.lock = threading.Lock()
        self.fail = fail
        self.gate = gate

    def _count(self) -> None:
        with self.lock:
            self.calls += 1

    def generate_image(self, model, prompt, size="1024x1024", reference_images=None):
        self._count()
        if self.gate is not None:
            assert self.gate.wait(timeout=20), "测试闸门未放行"
        if self.fail:
            return GenResult(status="failed", error_code="mock_failure", error_message="模拟供应商失败")
        return GenResult(status="succeeded", image_bytes=PNG, mime="image/png")


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """临时文件库 + 被替换的引擎/会话/素材目录 + 永不联网的 provider。"""
    db_path = tmp_path / "db" / "huabu.db"
    db_path.parent.mkdir(parents=True)
    engine = create_engine(
        f"sqlite:///{db_path}",
        connect_args={"check_same_thread": False, "timeout": 15},
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    provider = CountingProvider()
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.worker.self_provider", lambda *a, **k: (provider, None, ""))
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    # 意外绕过 mock 时立刻失败，绝不联网（本机回环除外：测试要打真实 HTTP）
    real_create_connection = socket.create_connection

    def guard(address, *args, **kwargs):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host in ("127.0.0.1", "localhost", "::1"):
            return real_create_connection(address, *args, **kwargs)
        pytest.fail(f"测试禁止联网：{address}")

    monkeypatch.setattr("socket.create_connection", guard)
    yield SimpleNamespace(engine=engine, factory=factory, provider=provider, db_path=db_path, tmp_path=tmp_path)
    engine.dispose()


def provision(env, *, rate=10, credits=100, node_status="idle", node_id="image-1", extra_nodes=()):
    """建用户/模型/画布/节点，返回会话无关的 id 与 token。"""
    with env.factory() as session:
        user = User(account="alice", password_hash=hash_password("secret123"), credits=credits)
        session.add(user)
        session.flush()
        session.add(Model(id="mock-paid", provider="mock", display_name="付费模拟", kind="image",
                          credit_rate=rate, supports_reference=True))
        session.add(Model(id="mock-free", provider="mock", display_name="免费模拟", kind="image",
                          credit_rate=0, supports_reference=True))
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="画布 1")
        session.add(canvas)
        session.flush()
        session.add(CanvasNode(id=node_id, canvas_id=canvas.id, kind="image", title="主图", status=node_status))
        for extra in extra_nodes:
            session.add(CanvasNode(id=extra, canvas_id=canvas.id, kind="image", title=extra, status="idle"))
        session.commit()
        return SimpleNamespace(
            user_id=user.id, canvas_id=canvas.id,
            headers={"Authorization": f"Bearer {create_token(str(user.id))}"},
        )


def post(url: str, *, json=None, headers=None, timeout=30):
    """不读环境代理（本机跑着 socks 代理时会 502）的 POST。"""
    with httpx.Client(timeout=timeout, trust_env=False) as client:
        return client.post(url, json=json, headers=headers)


def give_image_asset(env, data, node_id: str, *, kind: str = "image", mime: str = "image/png",
                     payload: bytes = PNG, on_disk: bool = True) -> uuid.UUID:
    """给节点挂一份真实产物（默认同时把文件写到临时素材目录）。"""
    from app.storage import asset_path

    with env.factory() as session:
        asset = Asset(owner_id=data.user_id, kind=kind, storage_key=f"{uuid.uuid4().hex}.bin",
                      mime=mime, bytes=len(payload))
        session.add(asset)
        session.flush()
        node = session.get(CanvasNode, node_id)
        node.asset_id = asset.id
        node.status = "succeeded"
        session.commit()
        asset_id = asset.id
        storage_key = asset.storage_key
    if on_disk:
        path = asset_path(storage_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
    return asset_id


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture()
def server(env):
    """真实 HTTP：uvicorn 跑在本进程的后台线程，仍用被替换的临时库与 mock provider。"""
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", lifespan="on")
    running = uvicorn.Server(config)
    thread = threading.Thread(target=running.run, daemon=True)
    thread.start()
    deadline = time.time() + 20
    while time.time() < deadline and not running.started:
        time.sleep(0.05)
    if not running.started:
        raise RuntimeError("uvicorn 未能启动")
    yield SimpleNamespace(base=f"http://127.0.0.1:{port}")
    running.should_exit = True
    thread.join(timeout=15)


def counts(env) -> dict:
    with env.factory() as session:
        return {
            "tasks": session.scalar(select(func.count()).select_from(Task)),
            "consume": session.scalar(select(func.count()).select_from(Ledger).where(Ledger.kind == "consume")),
            "refund": session.scalar(select(func.count()).select_from(Ledger).where(Ledger.kind == "refund")),
            "credits": session.scalar(select(User.credits).where(User.account == "alice")),
            "node_status": session.scalar(select(CanvasNode.status).where(CanvasNode.id == "image-1")),
        }


def race(n, target, headers, payload=None):
    """n 个线程在同一条起跑线上打同一个接口。"""
    barrier = threading.Barrier(n)

    def one(_):
        barrier.wait(timeout=20)
        with httpx.Client(timeout=30, trust_env=False) as client:
            response = client.post(target, json=payload or {}, headers=headers)
            return response.status_code, response.json()

    with ThreadPoolExecutor(max_workers=n) as pool:
        return list(pool.map(one, range(n)))


@pytest.mark.real_queue
def test_concurrent_generate_accepts_exactly_one_task(env, server, queue_worker_thread):
    data = provision(env, rate=10, credits=100)
    gate = threading.Event()
    env.provider.gate = gate
    body = {"model_id": "mock-paid", "prompt": "画个苹果"}
    results = race(8, f"{server.base}/api/nodes/image-1/generate", data.headers, body)
    gate.set()

    accepted = [r for r in results if r[0] == 200]
    conflicts = [r for r in results if r[0] == 409]
    assert len(accepted) == 1, results
    assert len(conflicts) == 7, results
    assert {c[1]["code"] for c in conflicts} == {"task_in_progress"}
    assert conflicts[0][1].get("task_id") == accepted[0][1]["task_id"]

    # 只落一个任务、只扣一次费、只调度一次 worker
    deadline = time.time() + 15
    while time.time() < deadline and env.provider.calls < 1:
        time.sleep(0.05)
    time.sleep(0.3)
    assert env.provider.calls == 1
    snapshot = counts(env)
    assert snapshot["tasks"] == 1
    assert snapshot["consume"] == 1
    assert snapshot["credits"] == 90


@pytest.mark.real_queue
def test_generate_and_operate_cannot_both_claim_same_node(env, server, queue_worker_thread):
    data = provision(env, rate=10, credits=100, extra_nodes=("image-2",))
    with env.factory() as session:
        session.add(Model(id="gemini-2.5-flash-image", provider="mock", display_name="图生图",
                          kind="image", credit_rate=10, supports_reference=True))
        session.commit()
    # 源节点要有一份真实存在、属于本人的图片产物，operate 才是"合法竞态"而不是校验失败
    give_image_asset(env, data, "image-2")
    gate = threading.Event()
    env.provider.gate = gate
    barrier = threading.Barrier(2)

    def do_generate():
        barrier.wait(timeout=20)
        with httpx.Client(timeout=30, trust_env=False) as client:
            return client.post(f"{server.base}/api/nodes/image-1/generate", headers=data.headers,
                               json={"model_id": "mock-paid", "prompt": "画图"}).status_code

    def do_operate():
        barrier.wait(timeout=20)
        with httpx.Client(timeout=30, trust_env=False) as client:
            return client.post(f"{server.base}/api/nodes/image-1/operate", headers=data.headers,
                               json={"operation": "upscale", "source_node_id": "image-2"}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(do_generate), pool.submit(do_operate)]
        statuses = sorted(f.result() for f in futures)
    gate.set()
    assert statuses.count(200) == 1, statuses
    assert 409 in statuses, statuses
    assert counts(env)["tasks"] == 1


def test_stale_queued_node_without_active_task_can_run(env, server):
    """客户端残留的 queued 不是权威：没有活动任务就该能提交。"""
    data = provision(env, node_status="queued")
    response = post(f"{server.base}/api/nodes/image-1/generate", headers=data.headers,
                          json={"model_id": "mock-free", "prompt": "画图"}, timeout=30)
    assert response.status_code == 200, response.text


def test_terminal_task_allows_a_new_generation(env, server):
    data = provision(env)
    first = post(f"{server.base}/api/nodes/image-1/generate", headers=data.headers,
                       json={"model_id": "mock-free", "prompt": "第一次"}, timeout=30)
    assert first.status_code == 200
    deadline = time.time() + 15
    while time.time() < deadline:
        with env.factory() as session:
            if session.scalar(select(Task.status)) == "succeeded":
                break
        time.sleep(0.05)
    second = post(f"{server.base}/api/nodes/image-1/generate", headers=data.headers,
                        json={"model_id": "mock-free", "prompt": "第二次"}, timeout=30)
    assert second.status_code == 200
    assert counts(env)["tasks"] == 2


def test_two_nodes_share_one_user_http_charges_both(env, server):
    """同一个用户同时往两个节点提交：余额够，就必须两笔都收上，且一分不多扣。"""
    data = provision(env, rate=40, credits=100, extra_nodes=("image-2",))
    barrier = threading.Barrier(2)
    results: list[int] = []

    def submit(node_id):
        barrier.wait(timeout=20)
        results.append(post(f"{server.base}/api/nodes/{node_id}/generate", headers=data.headers,
                            json={"model_id": "mock-paid", "prompt": "画图"}).status_code)

    threads = [threading.Thread(target=submit, args=(node,)) for node in ("image-1", "image-2")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert results == [200, 200]
    snapshot = counts(env)
    assert snapshot["tasks"] == 2
    assert snapshot["consume"] == 2
    assert snapshot["credits"] == 20


def test_two_nodes_share_one_user_insufficient_combined_balance(env, server):
    """余额只够一笔：并发两次提交最多接受一次，绝不透支、绝不多建任务/流水。"""
    data = provision(env, rate=40, credits=50, extra_nodes=("image-2",))
    barrier = threading.Barrier(2)
    results: list[tuple[int, dict]] = []
    lock = threading.Lock()

    def submit(node_id):
        barrier.wait(timeout=20)
        response = post(f"{server.base}/api/nodes/{node_id}/generate", headers=data.headers,
                        json={"model_id": "mock-paid", "prompt": "画图"})
        with lock:
            results.append((response.status_code, response.json()))

    threads = [threading.Thread(target=submit, args=(node,)) for node in ("image-1", "image-2")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    codes = sorted(code for code, _ in results)
    assert codes.count(200) == 1, results
    rejected = [body for code, body in results if code != 200]
    assert rejected and rejected[0]["code"] in ("insufficient_credits", "task_in_progress"), results
    snapshot = counts(env)
    assert snapshot["tasks"] == 1
    assert snapshot["consume"] == 1
    assert snapshot["credits"] == 10
    assert snapshot["credits"] >= 0


def test_attached_stale_user_objects_still_both_charge(env):
    """真实请求的写法：会话里挂着同一个 User（未被 expire），各自扣 15 都必须生效。"""
    data = provision(env, credits=100)
    barrier = threading.Barrier(2)
    balances: list[int] = []

    def charge():
        with env.factory() as session:
            user = session.scalar(select(User).where(User.id == data.user_id))
            assert user.credits == 100          # 请求开始时的视图
            session.commit()                     # expire_on_commit=False：对象仍 attach 且保留旧值
            assert user.credits == 100           # 确实是陈旧的已附加对象
            barrier.wait(timeout=20)
            entry = consume(session, user, 15, "task", f"t-{uuid.uuid4()}")
            session.commit()
            balances.append(entry.balance_after)

    threads = [threading.Thread(target=charge) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert sorted(balances) == [70, 85]
    snapshot = counts(env)
    assert snapshot["consume"] == 2
    assert snapshot["credits"] == 70


@pytest.mark.real_queue
def test_paid_submission_that_cannot_be_paid_leaves_nothing_behind(
    env, server, queue_worker_thread
):
    """余额只够一次：并发的两次提交最多接受一次，另一次不留任务/流水/占位。"""
    data = provision(env, rate=40, credits=50)
    gate = threading.Event()
    env.provider.gate = gate
    results = race(2, f"{server.base}/api/nodes/image-1/generate", data.headers,
                   {"model_id": "mock-paid", "prompt": "画图"})
    gate.set()
    accepted = [r for r in results if r[0] == 200]
    rejected = [r for r in results if r[0] != 200]
    assert len(accepted) == 1, results
    assert rejected and rejected[0][0] in (402, 409), results
    snapshot = counts(env)
    assert snapshot["tasks"] == 1
    assert snapshot["consume"] == 1
    assert snapshot["credits"] == 10
    assert snapshot["credits"] >= 0


def test_two_nodes_charge_atomically_from_separate_sessions(env):
    """两个陈旧用户对象各扣一次：都不能丢账，也不能扣穿。"""
    data = provision(env, credits=100)
    barrier = threading.Barrier(2)
    balances: list[int] = []

    def charge():
        with env.factory() as session:
            user = session.scalar(select(User).where(User.id == data.user_id))
            stale = user.credits          # 先看到 100，随后释放事务，模拟"缓存住的用户对象"
            session.commit()
            session.expunge(user)
            barrier.wait(timeout=20)
            entry = consume(session, user, 30, "task", f"t-{uuid.uuid4()}")
            session.commit()
            balances.append(entry.balance_after)
            assert stale == 100

    threads = [threading.Thread(target=charge) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert sorted(balances) == [40, 70]
    assert counts(env)["credits"] == 40


def test_insufficient_combined_balance_never_goes_negative(env):
    data = provision(env, credits=50)
    barrier = threading.Barrier(2)
    outcomes: list[str] = []

    def charge():
        with env.factory() as session:
            user = session.scalar(select(User).where(User.id == data.user_id))
            session.commit()
            session.expunge(user)
            barrier.wait(timeout=20)
            try:
                consume(session, user, 40, "task", f"t-{uuid.uuid4()}")
                session.commit()
                outcomes.append("ok")
            except InsufficientCredits:
                session.rollback()
                outcomes.append("insufficient")

    threads = [threading.Thread(target=charge) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert sorted(outcomes) == ["insufficient", "ok"]
    snapshot = counts(env)
    assert snapshot["credits"] == 10
    assert snapshot["consume"] == 1


def test_duplicate_worker_invocation_calls_provider_once(env):
    from app.worker import run_generation_task

    data = provision(env)
    with env.factory() as session:
        task = Task(node_id="image-1", canvas_id=data.canvas_id, user_id=data.user_id,
                    model_id="mock-free", provider="mock", status="pending", credit_cost=0,
                    params_json='{"prompt": "画图", "size": "1024x1024"}')
        session.add(task)
        session.commit()
        task_id = str(task.id)

    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def work():
        try:
            barrier.wait(timeout=20)
            run_generation_task(task_id)
        except BaseException as exc:  # noqa: BLE001 - 线程里的异常要带回主线程
            errors.append(exc)

    threads = [threading.Thread(target=work) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not errors, errors
    assert env.provider.calls == 1
    with env.factory() as session:
        assert session.get(Task, uuid.UUID(task_id)).status == "succeeded"


def test_failed_task_refunds_exactly_once_under_duplicate_workers(env):
    from app.worker import run_generation_task

    data = provision(env, rate=10, credits=100)
    env.provider.fail = True
    with env.factory() as session:
        task = Task(node_id="image-1", canvas_id=data.canvas_id, user_id=data.user_id,
                    model_id="mock-paid", provider="mock", status="pending", credit_cost=10,
                    params_json='{"prompt": "画图", "size": "1024x1024"}')
        session.add(task)
        session.flush()
        user = session.get(User, data.user_id)
        consume(session, user, 10, "task", str(task.id))
        session.commit()
        task_id = str(task.id)

    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def work():
        try:
            barrier.wait(timeout=20)
            run_generation_task(task_id)
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=work) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not errors, errors
    snapshot = counts(env)
    assert snapshot["refund"] == 1
    assert snapshot["credits"] == 100
    assert env.provider.calls == 1


def test_recovery_twice_refunds_once(env):
    """两个回收并发扫到同一条**旧版遗留 running**（旧实现跑过、没有 checkpoint）：
    只有一个能接管，退款恰好一次。

    注意语义已经变了：回收**不再**把"所有 pending/running 一脚判死"。只有
    `status=running + phase=queued + started_at` 这种"旧实现在 Web 进程里跑过、
    但没有远端 checkpoint"的行才会明确失败退款；还没开始的 pending 任务原地不动。
    """
    from datetime import datetime, timezone

    from app.worker import recover_orphan_tasks

    data = provision(env, rate=10, credits=100)
    with env.factory() as session:
        task = Task(node_id="image-1", canvas_id=data.canvas_id, user_id=data.user_id,
                    model_id="mock-paid", provider="mock", status="running", credit_cost=10,
                    params_json="{}",
                    # 旧实现领取时一定会写 started_at；新队列领取会把 phase 改成 claimed
                    started_at=datetime.now(timezone.utc))
        session.add(task)
        session.flush()
        consume(session, session.get(User, data.user_id), 10, "task", str(task.id))
        # 对照组：一个还没被任何 worker 领过的排队任务，回收不许碰它
        queued = Task(node_id="image-2", canvas_id=data.canvas_id, user_id=data.user_id,
                      model_id="mock-paid", provider="mock", status="pending", credit_cost=10,
                      params_json="{}")
        session.add(queued)
        session.flush()
        consume(session, session.get(User, data.user_id), 10, "task", str(queued.id))
        session.commit()
        legacy_id, queued_id = task.id, queued.id

    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def work():
        try:
            barrier.wait(timeout=20)
            recover_orphan_tasks()
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=work) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not errors, errors
    assert counts(env)["refund"] == 1
    # 100 - 10（遗留任务的预扣，已退回）- 10（仍在排队的对照组）= 90
    assert counts(env)["credits"] == 90
    with env.factory() as session:
        assert session.get(Task, legacy_id).status == "failed"
        survivor = session.get(Task, queued_id)
        assert survivor.status == "pending", "回收不得误杀还没开始的排队任务"
        assert survivor.finished_at is None


def test_refund_is_idempotent_for_the_same_task(env):
    data = provision(env, credits=100)
    with env.factory() as session:
        user = session.get(User, data.user_id)
        first = refund(session, user, 10, "task", "same-ref")
        second = refund(session, user, 10, "task", "same-ref")
        session.commit()
        assert first.amount == second.amount == 10
    assert counts(env)["credits"] == 110
    assert counts(env)["refund"] == 1


def test_operate_requires_ownership_and_valid_source(env, server):
    data = provision(env, extra_nodes=("image-2",))
    with env.factory() as session:
        session.add(Model(id="gemini-2.5-flash-image", provider="mock", display_name="图生图",
                          kind="image", credit_rate=10, supports_reference=True))
        # 别人的画布与源节点
        bob = User(account="bob", password_hash=hash_password("secret123"), credits=100)
        session.add(bob)
        session.flush()
        project = Project(owner_id=bob.id, name="B")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="B1")
        session.add(canvas)
        session.flush()
        asset = Asset(owner_id=bob.id, kind="image", storage_key="bob.png", mime="image/png", bytes=1)
        session.add(asset)
        session.flush()
        session.add(CanvasNode(id="bob-image", canvas_id=canvas.id, kind="image", title="B",
                               status="succeeded", asset_id=asset.id))
        session.commit()
        bob_headers = {"Authorization": f"Bearer {create_token(str(bob.id))}"}

    # 1) 别人的目标节点：不能操作，不能扣费
    response = post(f"{server.base}/api/nodes/image-1/operate", headers=bob_headers,
                          json={"operation": "upscale", "source_node_id": "image-1"}, timeout=30)
    assert response.status_code in (403, 404), response.text
    assert counts(env)["tasks"] == 0

    # 2) 用别人的画布里的节点当源：即便目标是自己画的，也要拒绝
    response = post(f"{server.base}/api/nodes/image-2/operate", headers=data.headers,
                          json={"operation": "upscale", "source_node_id": "bob-image"}, timeout=30)
    assert response.status_code in (403, 404), response.text
    assert counts(env)["tasks"] == 0

    # 3) 源节点没有产物：拒绝且不扣费
    response = post(f"{server.base}/api/nodes/image-2/operate", headers=data.headers,
                          json={"operation": "upscale", "source_node_id": "image-1"}, timeout=30)
    assert response.status_code == 400
    assert response.json()["code"] in ("no_source", "missing_asset", "unsupported_input")
    assert counts(env)["tasks"] == 0
    assert counts(env)["credits"] == 100


def test_operate_rejects_asset_that_is_not_an_image(env, server):
    data = provision(env, extra_nodes=("image-2",))
    with env.factory() as session:
        session.add(Model(id="gemini-2.5-flash-image", provider="mock", display_name="图生图",
                          kind="image", credit_rate=10, supports_reference=True))
        asset = Asset(owner_id=data.user_id, kind="audio", storage_key="voice.mp3",
                      mime="audio/mpeg", bytes=3)
        session.add(asset)
        session.flush()
        session.get(CanvasNode, "image-1").asset_id = asset.id
        session.get(CanvasNode, "image-1").status = "succeeded"
        session.commit()

    response = post(f"{server.base}/api/nodes/image-2/operate", headers=data.headers,
                          json={"operation": "upscale", "source_node_id": "image-1"}, timeout=30)
    assert response.status_code == 400
    assert response.json()["code"] == "unsupported_input"
    assert counts(env)["tasks"] == 0


def _claim_in_child(args):
    """子进程：独立连接上抢占同一个节点的提交槽位。"""
    db_url, barrier, node_id, canvas_id, user_id, queue = args
    from app import tx
    from app.models import CanvasNode, Task

    engine = create_engine(db_url, connect_args={"check_same_thread": False, "timeout": 15})
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    try:
        with factory() as session:
            node = session.get(CanvasNode, node_id)
            barrier.wait(timeout=20)
            task = tx.claim_submission(
                session, node=node, user_id=user_id, model_id="mock-free", model_uid=None,
                provider="mock", credit_cost=0, params={"prompt": "x"},
            )
            if task is not None:
                session.commit()
                queue.put("claimed")
            else:
                session.rollback()
                queue.put("rejected")
    finally:
        engine.dispose()


def test_same_ref_consume_with_exact_balance_is_idempotent(env):
    """余额恰好等于金额、同一个 ref 并发扣款：只能扣一次，且两边都算成功。"""
    data = provision(env, credits=15)
    ref = "same-ref-consume"
    barrier = threading.Barrier(2)
    results: list[tuple[str, int | None]] = []
    lock = threading.Lock()

    def charge():
        with env.factory() as session:
            user = session.scalar(select(User).where(User.id == data.user_id))
            session.commit()
            assert user.credits == 15      # 已附加的陈旧对象
            barrier.wait(timeout=20)
            try:
                entry = consume(session, user, 15, "task", ref)
                session.commit()
                with lock:
                    results.append(("ok", entry.amount))
            except InsufficientCredits:
                session.rollback()
                with lock:
                    results.append(("insufficient", None))

    threads = [threading.Thread(target=charge) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert [state for state, _ in results] == ["ok", "ok"], results
    snapshot = counts(env)
    assert snapshot["consume"] == 1
    assert snapshot["credits"] == 0
    assert snapshot["credits"] >= 0


def test_repeated_negative_adjust_for_same_ref_is_idempotent(env):
    """同一个 ref 的负数调整只能生效一次，重复调用返回同一笔流水而不是"积分不足"。"""
    from app.ledger import adjust

    data = provision(env, credits=15)
    with env.factory() as session:
        user = session.scalar(select(User).where(User.id == data.user_id))
        first = adjust(session, user, -10, "manual", "same-ref-adjust")
        session.commit()
    with env.factory() as session:
        stale = session.scalar(select(User).where(User.id == data.user_id))
        assert stale.credits == 5
        second = adjust(session, stale, -10, "manual", "same-ref-adjust")
        session.commit()
        assert second.id == first.id
        assert stale.credits == 5      # 重复调用没有再次扣钱，也没有留着陈旧值

    snapshot = counts(env)
    assert snapshot["credits"] == 5
    with env.factory() as session:
        assert session.scalar(select(func.count()).select_from(Ledger).where(Ledger.kind == "adjust")) == 1


def test_idempotent_path_resyncs_stale_caller_balance(env):
    """幂等命中时也要把调用方手里的陈旧余额刷新成库里的真实值。"""
    data = provision(env, credits=100)
    with env.factory() as session:
        user = session.scalar(select(User).where(User.id == data.user_id))
        consume(session, user, 30, "task", "sync-ref")
        session.commit()

    with env.factory() as session:
        stale = session.scalar(select(User).where(User.id == data.user_id))
        session.commit()
        # 另一个连接又把余额改了
        with env.factory() as other:
            other_user = other.scalar(select(User).where(User.id == data.user_id))
            consume(other, other_user, 20, "task", "sync-ref-2")
            other.commit()
        assert stale.credits == 70      # 读的时候是 70
        entry = consume(session, stale, 30, "task", "sync-ref")   # 同一 ref：幂等返回
        assert entry.amount == -30
        assert stale.credits == 50      # 而不是停在 70


def test_rollback_undoes_consume_on_attached_user(env):
    """路由失败回滚的场景：扣款与流水必须一起消失（savepoint 不能自己提交）。"""
    data = provision(env, credits=100)
    with env.factory() as session:
        user = session.scalar(select(User).where(User.id == data.user_id))
        assert user.credits == 100
        consume(session, user, 15, "task", "rollback-consume")
        session.rollback()
    with env.factory() as session:
        assert session.scalar(select(User.credits).where(User.id == data.user_id)) == 100
        assert session.scalar(select(func.count()).select_from(Ledger)) == 0


def test_rollback_undoes_refund_and_adjust(env):
    from app.ledger import adjust

    data = provision(env, credits=100)
    with env.factory() as session:
        user = session.scalar(select(User).where(User.id == data.user_id))
        refund(session, user, 25, "task", "rollback-refund")
        adjust(session, user, -40, "manual", "rollback-adjust")
        session.rollback()
    with env.factory() as session:
        assert session.scalar(select(User.credits).where(User.id == data.user_id)) == 100
        assert session.scalar(select(func.count()).select_from(Ledger)) == 0


def test_rollback_undoes_ledger_together_with_caller_writes(env):
    """调用方自己写的任务行也必须和扣款一起回滚，不能出现"有扣费没任务"。"""
    data = provision(env, credits=100)
    with env.factory() as session:
        user = session.scalar(select(User).where(User.id == data.user_id))
        task = Task(node_id="image-1", canvas_id=data.canvas_id, user_id=data.user_id,
                    model_id="mock-paid", provider="mock", status="pending", credit_cost=15,
                    params_json="{}")
        session.add(task)
        session.flush()
        consume(session, user, 15, "task", str(task.id))
        session.flush()
        assert session.scalar(select(func.count()).select_from(Ledger)) == 1
        session.rollback()
    with env.factory() as session:
        assert session.scalar(select(func.count()).select_from(Task)) == 0
        assert session.scalar(select(func.count()).select_from(Ledger)) == 0
        assert session.scalar(select(User.credits).where(User.id == data.user_id)) == 100


def test_commit_still_persists_ledger(env):
    """加了显式 BEGIN 之后，正常提交路径不能被弄坏。"""
    data = provision(env, credits=100)
    with env.factory() as session:
        user = session.scalar(select(User).where(User.id == data.user_id))
        consume(session, user, 15, "task", "commit-consume")
        session.commit()
    with env.factory() as session:
        assert session.scalar(select(User.credits).where(User.id == data.user_id)) == 85
        assert session.scalar(select(func.count()).select_from(Ledger)) == 1


def test_operate_requires_an_image_target(env, server):
    data = provision(env)
    with env.factory() as session:
        session.add(Model(id="gemini-2.5-flash-image", provider="mock", display_name="图生图",
                          kind="image", credit_rate=10, supports_reference=True))
        session.add(CanvasNode(id="text-1", canvas_id=data.canvas_id, kind="text", title="文本", status="idle"))
        session.commit()
    give_image_asset(env, data, "image-1")

    response = post(f"{server.base}/api/nodes/text-1/operate", headers=data.headers,
                    json={"operation": "upscale", "source_node_id": "image-1"}, timeout=30)
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "unsupported_input"
    assert counts(env)["tasks"] == 0
    assert counts(env)["credits"] == 100


def test_operate_ignores_a_preferred_model_of_the_wrong_kind(env, server):
    """目录里 gemini-2.5-flash-image 被错配成非图片模型时，不能拿它去跑算子。"""
    data = provision(env, extra_nodes=("image-2",))
    with env.factory() as session:
        session.add(Model(id="gemini-2.5-flash-image", provider="mock", display_name="错的类型",
                          kind="text", credit_rate=10, supports_reference=True))
        session.add(Model(id="mock-image-ref", provider="mock", display_name="正确图生图",
                          kind="image", credit_rate=10, supports_reference=True))
        session.commit()
    give_image_asset(env, data, "image-1")

    response = post(f"{server.base}/api/nodes/image-2/operate", headers=data.headers,
                    json={"operation": "upscale", "source_node_id": "image-1"}, timeout=30)
    assert response.status_code == 200, response.text
    with env.factory() as session:
        task = session.scalar(select(Task).order_by(Task.created_at.desc()))
        # 绝不能落到被错配成 text 的那个模型上；实际用的是某个真正的图片模型
        assert task.model_id != "gemini-2.5-flash-image"
        picked = session.scalar(select(Model).where(Model.id == task.model_id))
        assert picked.kind == "image" and picked.supports_reference


@pytest.mark.real_queue
def test_conflict_message_does_not_promise_cancel(env, server, queue_worker_thread):
    data = provision(env)
    gate = threading.Event()
    env.provider.gate = gate
    first = post(f"{server.base}/api/nodes/image-1/generate", headers=data.headers,
                 json={"model_id": "mock-free", "prompt": "画图"})
    assert first.status_code == 200
    second = post(f"{server.base}/api/nodes/image-1/generate", headers=data.headers,
                  json={"model_id": "mock-free", "prompt": "画图"})
    gate.set()
    assert second.status_code == 409
    body = second.json()
    assert body["code"] == "task_in_progress"
    assert body.get("task_id") == first.json()["task_id"]
    for forbidden in ("停止", "取消"):
        assert forbidden not in body["message"]


def test_multiprocess_claim_is_serialized_by_the_database(env):
    """两个进程各自连库抢同一个节点：必须只有一个拿到槽位（进程内锁在这里无效）。"""
    pytest.importorskip("app.tx")
    data = provision(env, credits=100)
    ctx = multiprocessing.get_context("spawn")
    barrier = ctx.Barrier(2)
    queue = ctx.Queue()
    db_url = f"sqlite:///{env.db_path}"
    processes = [
        ctx.Process(target=_claim_in_child,
                    args=((db_url, barrier, "image-1", data.canvas_id, data.user_id, queue),))
        for _ in range(2)
    ]
    for process in processes:
        process.start()
    outcomes = [queue.get(timeout=30) for _ in processes]
    for process in processes:
        process.join(timeout=30)
        assert process.exitcode == 0

    assert sorted(outcomes) == ["claimed", "rejected"]
    with env.factory() as session:
        assert session.scalar(select(func.count()).select_from(Task)) == 1
