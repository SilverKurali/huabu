"""欠款（负余额）规则：补扣全额入账、欠款期间暂停新服务、充值抵债。

全部临时库/临时素材 + mock provider。真实 HTTP 路由 + 真实 worker。
"""

import socket
import threading
import time
import uuid

import httpx
import pytest
import uvicorn
from sqlalchemy import func, select, update

from app.ledger import InsufficientCredits, adjust, charge_task_supplement, consume, refund
from app.models import Asset, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.providers.base import GenResult
from app.security import create_token, hash_password

TEXT = "【模拟文案】暮色四合，远山如黛。"
#: 8334 tokens × 1.0 元/百万 × 1.2 毛利 ÷ 0.01 汇率 → 2 积分
ACTUAL_2 = {"prompt_tokens": 0, "completion_tokens": 8334}
#: 166666 tokens → 20 积分
ACTUAL_20 = {"prompt_tokens": 0, "completion_tokens": 166666}


class Provider:
    name = "debt-mock"

    def __init__(self, usage=None, gate: threading.Event | None = None):
        self.usage = usage
        self.gate = gate
        self.calls = 0
        self.lock = threading.Lock()

    def generate_text(self, model, prompt, reference_images=None):
        with self.lock:
            self.calls += 1
        if self.gate is not None:
            assert self.gate.wait(timeout=20), "测试闸门未放行"
        return GenResult(status="succeeded", text=TEXT, usage=self.usage)

    def generate_image(self, model, prompt, size="1024x1024", reference_images=None):
        with self.lock:
            self.calls += 1
        return GenResult(status="succeeded", image_bytes=b"\x89PNG\r\n\x1a\n" + b"0" * 16,
                         mime="image/png")


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """临时**文件**库 + 临时素材 + mock provider：真实 HTTP 与独立连接都能跑。"""
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.models import Base

    db_path = tmp_path / "db" / "huabu.db"
    db_path.parent.mkdir(parents=True)
    engine = create_engine(f"sqlite:///{db_path}",
                           connect_args={"check_same_thread": False, "timeout": 15})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    provider = Provider()
    import app.wallet as _freewallet
    from datetime import datetime as _clock_dt
    from zoneinfo import ZoneInfo as _clock_tz

    monkeypatch.setattr(_freewallet, "local_now",
                        lambda now=None: _clock_dt(2026, 10, 31, 9, 0, tzinfo=_clock_tz("Asia/Shanghai")))
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.worker.self_provider", lambda *_: (provider, None, ""))
    monkeypatch.setattr("app.routers.agent._provider_for", lambda session, model: provider)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    # 意外绕过 mock 时立即失败，绝不联网（本机回环除外：测试要打真实 HTTP）
    real_create_connection = socket.create_connection

    def guard(address, *args, **kwargs):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host in ("127.0.0.1", "localhost", "::1"):
            return real_create_connection(address, *args, **kwargs)
        pytest.fail(f"测试禁止联网：{address}")

    monkeypatch.setattr("socket.create_connection", guard)

    with factory() as session:
        user = User(account="alice", password_hash=hash_password("secret123"), credits=0)
        session.add(user)
        session.flush()
        session.add(Model(id="metered-text", provider="mock", display_name="按量文本", kind="text",
                          credit_rate=5, cost_unit="per_1m_token", cost_output=1.0, margin=1.2))
        session.add(Model(id="free-text", provider="mock", display_name="免费文本", kind="text",
                          credit_rate=0, is_free=True, cost_unit="per_1m_token",
                          cost_output=1.0, margin=1.2))
        session.add(Model(id="image-ref", provider="mock", display_name="图生图", kind="image",
                          credit_rate=5, supports_reference=True))
        project = Project(owner_id=user.id, name="欠款")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="画布 1")
        session.add(canvas)
        session.flush()
        for node_id in ("t1", "t2"):
            session.add(CanvasNode(id=node_id, canvas_id=canvas.id, kind="text",
                                   title=node_id, status="idle"))
        session.add(CanvasNode(id="img1", canvas_id=canvas.id, kind="image",
                               title="图", status="idle"))
        session.commit()
        user_id, canvas_id = user.id, canvas.id
    yield type("Env", (), dict(
        provider=provider, session_factory=factory, canvas_id=canvas_id, tmp_path=tmp_path,
        engine=engine, user_id=user_id,
        headers={"Authorization": f"Bearer {create_token(str(user_id))}"},
    ))()
    engine.dispose()


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture()
def server(env):
    """真实 HTTP：uvicorn 跑本进程后台线程，仍用临时库与 mock provider。"""
    from app.main import app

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
    env.base = f"http://127.0.0.1:{port}"
    yield env
    running.should_exit = True
    thread.join(timeout=15)


def post(url: str, *, json=None, headers=None, timeout=30):
    """不读环境代理（本机有 socks 代理）的 POST。"""
    with httpx.Client(timeout=timeout, trust_env=False) as client:
        return client.post(url, json=json, headers=headers)


def get(url: str, *, headers=None, timeout=30):
    with httpx.Client(timeout=timeout, trust_env=False) as client:
        return client.get(url, headers=headers)


def run_threads(targets: list, timeout: float = 40) -> list[BaseException]:
    """并发起跑并回收：任何线程异常都要带回主线程，且必须真的结束。"""
    errors: list[BaseException] = []
    barrier = threading.Barrier(len(targets))

    def wrap(fn):
        def inner():
            try:
                barrier.wait(timeout=20)
                fn()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)
        return inner

    threads = [threading.Thread(target=wrap(fn)) for fn in targets]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=timeout)
        assert not thread.is_alive(), "线程没有按时结束"
    return errors


def wait_until(predicate, timeout: float = 20) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("条件未在超时前满足")


def set_credits(env, value: int) -> None:
    with env.session_factory() as session:
        session.execute(update(User).values(credits=value).where(User.account == "alice"))
        session.commit()


def credits(env) -> int:
    with env.session_factory() as session:
        return session.scalar(select(User.credits).where(User.account == "alice"))


def ledger_rows(env) -> list[tuple[str, int]]:
    """只列付费钱包流水：免费额度是另一套账，不参与这些断言。"""
    with env.session_factory() as session:
        return [(row.kind, row.amount) for row in
                session.scalars(select(Ledger).where(Ledger.wallet == "paid")
                                .order_by(Ledger.created_at, Ledger.id))]


def tasks(env) -> int:
    with env.session_factory() as session:
        return session.scalar(select(func.count()).select_from(Task))


def task_of(env, task_id) -> dict:
    response = get(f"{env.base}/api/tasks/{task_id}", headers=env.headers)
    assert response.status_code == 200, response.text
    return response.json()


def wait_task(env, task_id, timeout: float = 30) -> dict:
    """等任务进入终态（真实 HTTP 下背景 worker 在响应之后才跑）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        task = task_of(env, task_id)
        if task["status"] in ("succeeded", "failed"):
            return task
        time.sleep(0.02)
    raise AssertionError(f"任务未在 {timeout}s 内进入终态：{task}")


def generate(env, node="t1", model="metered-text", expect=200):
    response = post(f"{env.base}/api/nodes/{node}/generate", headers=env.headers,
                    json={"model_id": model, "prompt": "写一句"})
    assert response.status_code == expect, response.text
    return response


# ---------- 1. 补扣全额入账，余额可以为负 ----------


def test_supplement_charges_in_full_and_output_survives(env, server):
    """预扣 5、初始 5、实际 20 → 余额 -15、账本 -20、产物可读。"""
    set_credits(env, 5)
    env.provider.usage = ACTUAL_20
    task = wait_task(env, generate(env).json()["task_id"])

    assert task["status"] == "succeeded"
    assert task["credit_cost"] == 20                       # 实际全额
    assert credits(env) == -15
    assert ledger_rows(env) == [("consume", -5), ("adjust", -15)]   # 账本 -20
    billing = task["billing"]
    assert billing["settlement"] == "charged_extra"
    assert (billing["actual"], billing["charged"], billing["uncollected"]) == (20, 20, 0)
    assert "欠 15" in billing["warning"] or "欠15" in billing["warning"]
    assert get(f"{env.base}/api/assets/{task['asset_id']}", headers=env.headers).text == TEXT


def test_replay_and_worker_repeat_do_not_double_charge(env, server):
    from app.settlement import settle_task
    from app.worker import run_generation_task

    set_credits(env, 5)
    env.provider.usage = ACTUAL_20
    payload = generate(env).json()
    wait_task(env, payload["task_id"])
    before = (credits(env), ledger_rows(env))

    run_generation_task(payload["task_id"])          # 非 pending：直接返回
    with env.session_factory() as session:
        task = session.get(Task, uuid.UUID(payload["task_id"]))
        replay = settle_task(session, task, usage=ACTUAL_20)
        session.commit()

    assert replay["charged"] == 20
    assert (credits(env), ledger_rows(env)) == before == (-15, [("consume", -5), ("adjust", -15)])


# ---------- 2. 欠款时服务端全面拒绝新请求 ----------


def test_debt_blocks_paid_free_operate_and_agent(env, server):
    set_credits(env, -15)
    set_credits(env, -15)
    with env.session_factory() as session:
        asset = Asset(owner_id=session.scalar(select(User.id)), kind="image",
                      storage_key="src.png", mime="image/png", bytes=3)
        session.add(asset)
        session.flush()
        from app.storage import asset_path

        asset_path("src.png").parent.mkdir(parents=True, exist_ok=True)
        asset_path("src.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 8)
        session.get(CanvasNode, "img1").asset_id = asset.id
        session.get(CanvasNode, "img1").status = "succeeded"
        session.commit()

    paid = post(f"{env.base}/api/nodes/t1/generate", headers=env.headers,
                json={"model_id": "metered-text", "prompt": "x"})
    free = post(f"{env.base}/api/nodes/t2/generate", headers=env.headers,
                json={"model_id": "free-text", "prompt": "x"})
    operate = post(f"{env.base}/api/nodes/img1/operate", headers=env.headers,
                   json={"operation": "upscale", "source_node_id": "img1"})
    agent = post(f"{env.base}/api/agent/chat", headers=env.headers,
                 json={"message": "帮我搭一条流程", "model_id": "metered-text"})

    # 付费欠款只挡付费通道；免费额度有 40 时免费模型/免费助手仍可用（新规则）
    assert free.status_code == 200, free.text
    for response in (paid, operate, agent):
        assert response.status_code == 402, response.text
        assert response.json()["code"] == "account_in_debt", response.text
    assert tasks(env) == 1                       # 只有免费那一次被接受
    assert credits(env) == -15                   # 付费余额没被动过


def test_zero_balance_is_not_debt_for_free_models(env, server):
    set_credits(env, 0)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 10}
    task = wait_task(env, generate(env, model="free-text").json()["task_id"])
    assert task["status"] == "succeeded"
    assert credits(env) == 0
    assert ledger_rows(env) == []


def test_queued_task_is_cancelled_before_provider_when_in_debt(env, monkeypatch, server):
    """已接受但还没跑的任务：账户欠款时在调 provider 前失败并退预扣。"""
    from app.worker import run_generation_task

    set_credits(env, 10)
    env.provider.usage = ACTUAL_2
    dispatched: list[str] = []
    # 只拦截"派发"：API 只入队，执行由 worker（或本用例显式调用）负责
    monkeypatch.setattr("app.routers.generate._dispatch", lambda tid: dispatched.append(tid))
    payload = generate(env).json()
    assert credits(env) == 5          # 预扣 5

    set_credits(env, -3)              # 另一条并发任务把它扣成欠款
    run_generation_task(payload["task_id"])

    task = task_of(env, payload["task_id"])
    assert task["status"] == "failed"
    assert task["error_code"] == "account_in_debt"
    assert task["credit_cost"] == 0
    assert env.provider.calls == 0
    assert credits(env) == 2          # 预扣 5 已退回（-3 + 5）
    assert ledger_rows(env) == [("consume", -5), ("refund", 5)]


# ---------- 3. 充值/后台加分抵债 ----------


@pytest.fixture()
def admin(env):
    with env.session_factory() as session:
        user = User(account="root", password_hash=hash_password("secret123"), role="admin", credits=0)
        session.add(user)
        session.commit()
        token = create_token(str(user.id))
    return {"Authorization": f"Bearer {token}"}


def _alice_id(env) -> str:
    with env.session_factory() as session:
        return str(session.scalar(select(User.id).where(User.account == "alice")))


def test_topups_offset_debt_progressively(env, admin, server):
    set_credits(env, -20)

    def grant(amount: int) -> int:
        response = post(f"{env.base}/api/admin/users/{_alice_id(env)}/credits",
                        headers=admin, json={"amount": amount, "reason": "还款"})
        assert response.status_code == 200, response.text
        return response.json()["credits"]

    assert grant(400) == 380
    set_credits(env, -20)
    assert grant(10) == -10
    # 欠债只挡付费通道：免费额度还有，免费模型照常可用（新规则）
    free_ok = post(f"{env.base}/api/nodes/t1/generate", headers=env.headers,
                   json={"model_id": "free-text", "prompt": "x"})
    assert free_ok.status_code == 200, free_ok.text
    set_credits(env, -20)
    assert grant(20) == 0
    # 归零后免费服务恢复；付费任务仍需足额预扣
    ok = post(f"{env.base}/api/nodes/t2/generate", headers=env.headers,
              json={"model_id": "free-text", "prompt": "x"})
    assert ok.status_code == 200, ok.text
    paid = post(f"{env.base}/api/nodes/t1/generate", headers=env.headers,
                json={"model_id": "metered-text", "prompt": "x"})
    assert paid.status_code == 402 and paid.json()["code"] == "insufficient_credits"


def test_recharge_approval_offsets_debt_and_is_idempotent(env, admin, server):
    set_credits(env, -20)
    alice = _alice_id(env)
    created = post(f"{env.base}/api/billing/recharge", headers=env.headers,
                   json={"amount_cny": 4, "credits": 400})
    assert created.status_code in (200, 201), created.text
    with env.session_factory() as session:
        request_id = str(session.scalar(select(func.max(Ledger.id))) and "")

    from app.models import RechargeRequest

    with env.session_factory() as session:
        req = session.scalar(select(RechargeRequest).order_by(RechargeRequest.created_at.desc()))
        request_id = str(req.id)

    first = post(f"{env.base}/api/admin/recharge-requests/{request_id}/approve", headers=admin)
    assert first.status_code == 200, first.text
    assert credits(env) == 380
    second = post(f"{env.base}/api/admin/recharge-requests/{request_id}/approve", headers=admin)
    assert second.status_code == 400                  # 已处理，不会重复加分
    assert credits(env) == 380
    with env.session_factory() as session:
        recharge_rows = [
            (row.kind, row.amount, row.ref_type)
            for row in session.scalars(select(Ledger).where(Ledger.ref_type == "recharge"))
        ]
    assert recharge_rows == [("adjust", 400, "recharge")]


def test_concurrent_recharge_and_supplement_keep_both(env, server):
    """一笔充值 + 一笔真实任务补扣并发：两边都不能丢账。"""
    set_credits(env, 5)
    with env.session_factory() as session:
        user_id = session.scalar(select(User.id).where(User.account == "alice"))

    def topup():
        with env.session_factory() as session:
            user = session.get(User, user_id)
            adjust(session, user, 100, "recharge", "recharge-1")
            session.commit()

    def supplement():
        with env.session_factory() as session:
            user = session.get(User, user_id)
            charge_task_supplement(session, user, 15, "task", "task-supplement-1")
            session.commit()

    errors = run_threads([topup, supplement])
    assert errors == []
    assert credits(env) == 5 - 15 + 100 == 90
    assert sorted(ledger_rows(env)) == [("adjust", -15), ("adjust", 100)]


# ---------- 4. 并发与陈旧对象 ----------


@pytest.mark.real_queue
def test_two_inflight_supplements_both_land_in_debt(env, server, queue_worker_thread):
    """两个任务都已在供应商里跑（都已被接受）后才结算：两笔全额补扣都要落账。"""
    set_credits(env, 10)
    gate = threading.Event()
    env.provider.gate = gate
    env.provider.usage = ACTUAL_20
    results: dict[str, httpx.Response] = {}

    def submit(node: str):
        def run():
            results[node] = post(f"{server.base}/api/nodes/{node}/generate", headers=env.headers,
                                 json={"model_id": "metered-text", "prompt": "写一句"})
        return run

    targets = [submit("t1"), submit("t2")]
    errors: list[BaseException] = []

    def wrap(fn):
        def inner():
            try:
                fn()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)
        return inner

    threads = [threading.Thread(target=wrap(fn)) for fn in targets]
    try:
        for thread in threads:
            thread.start()
        # 两个请求都被接受、且两个 worker 都已进到 provider（此时都还没结算）
        wait_until(lambda: env.provider.calls == 2 and len(results) == 2)
        assert credits(env) == 0, "两个任务都应已预扣 5"
    finally:
        gate.set()
        for thread in threads:
            thread.join(timeout=40)
            assert not thread.is_alive(), "线程没有按时结束"
    assert errors == []
    assert {r.status_code for r in results.values()} == {200}

    ids = [r.json()["task_id"] for r in results.values()]
    for task_id in ids:
        assert wait_task(env, task_id)["credit_cost"] == 20
    # 10 - 5 - 5 - 15 - 15 = -30
    assert credits(env) == -30
    assert sorted(ledger_rows(env)) == [("adjust", -15), ("adjust", -15),
                                        ("consume", -5), ("consume", -5)]


def test_debt_during_rpm_wait_cancels_before_provider(env, monkeypatch, server):
    """限流可能等几分钟：这期间欠款了，就必须在 provider 之前取消并退预扣。"""
    from app.worker import run_generation_task

    set_credits(env, 10)
    env.provider.usage = ACTUAL_2

    class Row:
        id = "provider-row"
        rpm_limit = 10
        name = "mock-provider"

    monkeypatch.setattr("app.worker.self_provider", lambda *_: (env.provider, Row(), ""))
    monkeypatch.setattr("app.worker.pick_key", lambda session, row: "k")

    def slow_acquire(provider_id, limit):
        # 模拟排队期间另一条任务把余额扣成欠款
        set_credits(env, -8)
        return 120.0

    monkeypatch.setattr("app.worker.rpm_acquire", slow_acquire)

    dispatched: list[str] = []
    # 只拦截"派发"：API 只入队，执行由 worker（或本用例显式调用）负责
    monkeypatch.setattr("app.routers.generate._dispatch", lambda tid: dispatched.append(tid))
    payload = generate(env).json()
    assert credits(env) == 5

    run_generation_task(payload["task_id"])
    task = task_of(env, payload["task_id"])
    assert task["status"] == "failed"
    assert task["error_code"] == "account_in_debt"
    assert env.provider.calls == 0
    assert credits(env) == -3          # -8 + 退预扣 5
    assert ledger_rows(env) == [("consume", -5), ("refund", 5)]


def test_gate_uses_database_balance_not_stale_orm(env, server):
    """服务端负数保护不能依赖旧 user 对象。"""
    from app import tx

    with env.session_factory() as session:
        stale = session.scalar(select(User).where(User.account == "alice"))
        assert stale.credits == 0
        node = session.get(CanvasNode, "t1")
        # 另一个连接把余额改成欠款
        set_credits(env, -5)
        with pytest.raises(tx.AccountInDebt):
            tx.claim_submission(
                session, node=node, user_id=stale.id, model_id="free-text", model_uid=None,
                provider="mock", credit_cost=0, params={"prompt": "x"},
            )


@pytest.mark.real_queue
def test_retry_after_topup_is_allowed_again(env, server, queue_worker_thread):
    """欠款只挡付费通道；充值后**付费调用**必须真的恢复。

    因果顺序固定，不再靠"响应回来就等于任务结束"的假设：
    gate 把首任务钉在 provider 里 → 放行 → 等它进入终态 → 再提交下一个。
    旧写法在同一节点上连发两次却不 wait_task，首任务还在跑时服务端正确返回 409
    （`task_in_progress`），测试却把 200 当期望——这是测试竞态，不是接口问题。
    最后一条也从「再发一次 free-text」改成「充值后提交 metered-text 并跑完」，
    否则免费通道本来就不受限，证明不了付费恢复。
    """
    gate = threading.Event()
    env.provider.gate = gate
    env.provider.usage = ACTUAL_2          # 预扣 5、实际 2 积分 → 结算退 3
    set_credits(env, -15)                  # 欠款 15

    # 1) 欠款期间付费通道 402，且绝不进 provider（不产生任何临时花费）
    paid_blocked = post(f"{env.base}/api/nodes/t1/generate", headers=env.headers,
                        json={"model_id": "metered-text", "prompt": "x"})
    assert paid_blocked.status_code == 402, paid_blocked.text
    assert paid_blocked.json()["code"] == "account_in_debt"
    assert env.provider.calls == 0

    # 2) 免费通道不受欠款影响：提交 → 等 worker 真进 provider → 放行 → 等终态
    free_resp = post(f"{env.base}/api/nodes/t1/generate", headers=env.headers,
                     json={"model_id": "free-text", "prompt": "x"})
    assert free_resp.status_code == 200, free_resp.text
    free_task_id = free_resp.json()["task_id"]
    wait_until(lambda: env.provider.calls == 1, timeout=20)
    gate.set()
    free_task = wait_task(env, free_task_id)
    assert free_task["status"] == "succeeded", free_task
    assert free_task["wallet"] == "free"
    # 免费任务只动免费钱包：付费余额仍是欠款 15
    assert credits(env) == -15

    # 3) 充值到 5（正好够预扣）：同一节点现在已空闲，付费调用恢复并跑完
    set_credits(env, 5)
    paid_ok = post(f"{env.base}/api/nodes/t1/generate", headers=env.headers,
                   json={"model_id": "metered-text", "prompt": "x"})
    assert paid_ok.status_code == 200, paid_ok.text
    paid_task = wait_task(env, paid_ok.json()["task_id"])
    assert paid_task["status"] == "succeeded", paid_task
    assert paid_task["wallet"] == "paid"
    assert paid_task["credit_cost"] == 2, paid_task   # 预扣 5、按实际用量 2 结算
    assert credits(env) == 3


def test_adjust_cannot_be_used_to_overdraft(env, server):
    """通用后台调整与通用消费都不许透支（欠款是任务补扣专用原语）。"""
    set_credits(env, 5)
    with env.session_factory() as session:
        user = session.scalar(select(User).where(User.account == "alice"))
        with pytest.raises(InsufficientCredits):
            adjust(session, user, -50, "manual", "manual-1")
        session.rollback()
        with pytest.raises(InsufficientCredits):
            consume(session, user, 50, "task", "consume-1")
        session.rollback()
    assert credits(env) == 5
    assert ledger_rows(env) == []
