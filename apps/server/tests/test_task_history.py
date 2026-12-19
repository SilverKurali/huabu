"""用户任务中心（C）· Task 1：本人历史 API 与账本摘要。

契约来源：``docs/superpowers/specs/2026-10-31-task-history-design.md`` 与
``.superpowers/sdd/2026-10-31-task-history/task-1-brief.md``。

本文件只用**合成数据**：直接往测试内存库写 User/Project/Canvas/CanvasNode/Task/
Asset/Ledger，不读 ``apps/server/.env``、不碰业务数据库、不读用户素材。

覆盖：
1.  认证：未认证拒绝。
2.  身份隔离：普通用户与 admin 都只看本人；``user_id`` 之类的参数不能扩大范围。
3.  分页：空页、limit 默认 20 / 边界 1 与 100 / 0 与 101 拒绝 / 非数字拒绝；
    status 只接受四个真实状态；cursor 严格校验且不回显原输入。
4.  稳定性：相同 created_at 靠 UUID 稳定分页；翻页途中新增更晚任务不重复旧页。
5.  目标：项目/画布软删后历史仍在；节点移走或缺失不可定位；跨归属目标不披露名称。
6.  素材：本人且文件存在 → available；本人缺文件 → false；他人素材 → null。
7.  白名单：响应不含 params_json、供应商任务 ID/句柄/指纹、storage_key、账本 note、
    以及 error_message 原文（其中可能带假 token）。
8.  账本口径：paid 预扣 + adjust 补扣 + refund 退款；free 旧日期桶退款；只有失败没有
    退款行仍净扣；无行 has_records=false；他人同 ref 流水不混入；零金额行有记录；
    净额保留真实符号不 clamp。
9.  查询数量：1 项与 20 项的 SQL 条数相同（固定批量查询，不逐行查）。
10. 严格只读：请求前后余额/任务/流水/素材行完全一致。
"""

import base64
import json
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from app import storage
from app.models import Asset, Canvas, CanvasNode, Ledger, Project, Task, User
from app.security import create_token, hash_password

#: 所有用例的基准时间（UTC）。SQLite 存的是 naive，业务侧一律按 UTC 解释。
BASE = datetime(2026, 10, 30, 4, 0, 0)
PASSWORD = "secret123"

#: bcrypt 很慢；测试里同一口令只算一次哈希，账号之间复用。
_HASH_CACHE: dict[str, str] = {}

#: DTO 字段白名单（多一个字段就是泄露风险，少一个字段客户端就少一块数据）。
ITEM_KEYS = {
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
TARGET_KEYS = {
    "project_id",
    "project_name",
    "canvas_name",
    "canvas_available",
    "node_available",
}
RESULT_KEYS = {"asset_id", "kind", "available"}
CHARGES_KEYS = {"has_records", "entries"}
ENTRY_KEYS = {"wallet", "bucket", "debited", "refunded", "net"}


# --------------------------------------------------------------------------- #
# 合成数据助手：全部直接写库，不依赖默认 seed / 外部服务
# --------------------------------------------------------------------------- #


def _password_hash() -> str:
    if PASSWORD not in _HASH_CACHE:
        _HASH_CACHE[PASSWORD] = hash_password(PASSWORD)
    return _HASH_CACHE[PASSWORD]


def _mk_user(Session, account: str, role: str = "user", credits: int = 100) -> uuid.UUID:
    with Session() as session:
        user = User(
            id=uuid.uuid4(),
            account=account,
            password_hash=_password_hash(),
            role=role,
            credits=credits,
        )
        session.add(user)
        session.commit()
        return user.id


def _headers(user_id: uuid.UUID) -> dict[str, str]:
    return {"Authorization": f"Bearer {create_token(str(user_id))}"}


def _mk_project(Session, owner_id: uuid.UUID, name: str = "项目甲", deleted: bool = False) -> uuid.UUID:
    with Session() as session:
        project = Project(
            id=uuid.uuid4(),
            owner_id=owner_id,
            name=name,
            deleted_at=BASE if deleted else None,
        )
        session.add(project)
        session.commit()
        return project.id


def _mk_canvas(Session, project_id: uuid.UUID, name: str = "画布一", deleted: bool = False) -> uuid.UUID:
    with Session() as session:
        canvas = Canvas(
            id=uuid.uuid4(),
            project_id=project_id,
            name=name,
            deleted_at=BASE if deleted else None,
        )
        session.add(canvas)
        session.commit()
        return canvas.id


def _mk_node(Session, canvas_id: uuid.UUID, node_id: str = "image-1", kind: str = "image") -> None:
    with Session() as session:
        session.add(CanvasNode(id=node_id, canvas_id=canvas_id, kind=kind))
        session.commit()


def _mk_task(
    Session,
    *,
    user_id: uuid.UUID,
    canvas_id: uuid.UUID,
    node_id: str = "image-1",
    model_id: str = "flux-dev",
    status: str = "succeeded",
    phase: str = "queued",
    wallet: str = "paid",
    created_at: datetime = BASE,
    started_at: datetime | None = None,
    finished_at: datetime | None = None,
    error_code: str | None = None,
    error_message: str | None = None,
    asset_id: uuid.UUID | None = None,
    **extra,
) -> uuid.UUID:
    with Session() as session:
        task = Task(
            id=uuid.uuid4(),
            user_id=user_id,
            canvas_id=canvas_id,
            node_id=node_id,
            model_id=model_id,
            status=status,
            phase=phase,
            wallet=wallet,
            created_at=created_at,
            started_at=started_at,
            finished_at=finished_at,
            error_code=error_code,
            error_message=error_message,
            asset_id=asset_id,
        )
        for key, value in extra.items():
            setattr(task, key, value)
        session.add(task)
        session.commit()
        return task.id


def _mk_asset(
    Session, *, owner_id: uuid.UUID, storage_key: str = "asset.png", kind: str = "image"
) -> uuid.UUID:
    with Session() as session:
        asset = Asset(id=uuid.uuid4(), owner_id=owner_id, kind=kind, storage_key=storage_key)
        session.add(asset)
        session.commit()
        return asset.id


def _write_asset_file(storage_key: str) -> None:
    storage.ASSET_DIR.mkdir(parents=True, exist_ok=True)
    (storage.ASSET_DIR / storage_key).write_bytes(b"\x89PNG\r\n\x1a\n task-history-test")


def _mk_ledger(
    Session,
    *,
    user_id: uuid.UUID,
    ref_id: str,
    kind: str,
    amount: int,
    wallet: str = "paid",
    bucket: str | None = None,
    note: str | None = None,
) -> None:
    with Session() as session:
        session.add(
            Ledger(
                id=uuid.uuid4(),
                user_id=user_id,
                kind=kind,
                amount=amount,
                balance_after=0,
                ref_type="task",
                ref_id=ref_id,
                wallet=wallet,
                bucket=bucket,
                note=note,
            )
        )
        session.commit()


def _craft_cursor(payload) -> str:
    """按契约自己拼一个游标：``v1.`` + base64url(紧凑 JSON)。

    故意**不** import 被测实现，这样测试在实现缺失时仍能正常收集并为正确的
    行为（400 拒绝）失败，而不是整文件 ImportError。
    """
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return "v1." + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _get(client: TestClient, user_id: uuid.UUID, **params):
    return client.get("/api/tasks", params=params, headers=_headers(user_id))


def _items(response) -> list[dict]:
    return response.json()["items"]


def _by_id(items: list[dict]) -> dict[str, dict]:
    return {item["id"]: item for item in items}


def _entry(item: dict, wallet: str, bucket: str | None = None) -> dict:
    for entry in item["charges"]["entries"]:
        if entry["wallet"] == wallet and entry["bucket"] == bucket:
            return entry
    raise AssertionError(f"缺少 {wallet}/{bucket} 的账本条目：{item['charges']}")


@pytest.fixture()
def Session(session_factory):
    return session_factory


# --------------------------------------------------------------------------- #
# 1. 认证与身份隔离
# --------------------------------------------------------------------------- #


def test_requires_authentication(client):
    """未带 Bearer 一律 401，且不返回任何任务结构。"""
    response = client.get("/api/tasks")
    assert response.status_code == 401
    assert "items" not in response.text


def test_garbage_token_rejected(client, Session):
    response = client.get("/api/tasks", headers={"Authorization": "Bearer not-a-token"})
    assert response.status_code == 401


def test_plain_user_only_sees_own_tasks(client, Session):
    alice = _mk_user(Session, "alice")
    bob = _mk_user(Session, "bob")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas, "image-1")
    a_old = _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE)
    a_new = _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE + timedelta(hours=1))
    bob_project = _mk_project(Session, bob, name="鲍勃项目")
    bob_canvas = _mk_canvas(Session, bob_project, name="鲍勃画布")
    b_task = _mk_task(Session, user_id=bob, canvas_id=bob_canvas, created_at=BASE + timedelta(hours=2))

    response = _get(client, alice)
    assert response.status_code == 200
    ids = [item["id"] for item in _items(response)]
    assert ids == [str(a_new), str(a_old)]  # created_at DESC
    assert str(b_task) not in ids


def test_admin_also_only_sees_own_tasks(client, Session):
    admin = _mk_user(Session, "root-admin", role="admin")
    alice = _mk_user(Session, "alice")
    admin_project = _mk_project(Session, admin, name="管理员项目")
    admin_canvas = _mk_canvas(Session, admin_project)
    admin_task = _mk_task(Session, user_id=admin, canvas_id=admin_canvas)

    alice_project = _mk_project(Session, alice)
    alice_canvas = _mk_canvas(Session, alice_project)
    _mk_task(Session, user_id=alice, canvas_id=alice_canvas)

    response = _get(client, admin)
    assert response.status_code == 200
    assert [item["id"] for item in _items(response)] == [str(admin_task)]

    # 试图用参数把范围扩大到别人的任务：参数不允许扩大授权范围。
    for params in ({"user_id": str(alice)}, {"owner_id": str(alice)}, {"all": "1"}):
        scoped = client.get("/api/tasks", params=params, headers=_headers(admin))
        assert scoped.status_code == 200
        assert [item["id"] for item in _items(scoped)] == [str(admin_task)]


# --------------------------------------------------------------------------- #
# 2. 空页 / limit / status / cursor
# --------------------------------------------------------------------------- #


def test_empty_history(client, Session):
    alice = _mk_user(Session, "alice")
    response = _get(client, alice)
    assert response.status_code == 200
    assert response.json() == {"items": [], "next_cursor": None}


def test_limit_default_is_twenty(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    for index in range(21):
        _mk_task(
            Session,
            user_id=alice,
            canvas_id=canvas,
            created_at=BASE + timedelta(minutes=index),
        )

    response = _get(client, alice)
    assert response.status_code == 200
    body = response.json()
    assert len(body["items"]) == 20
    assert body["next_cursor"] is not None

    # 显式 limit=100 时同一个人只有 21 条：一页装完，没有下一页。
    full = _get(client, alice, limit=100)
    assert full.status_code == 200
    assert len(full.json()["items"]) == 21
    assert full.json()["next_cursor"] is None


@pytest.mark.parametrize("limit", [1, 100])
def test_limit_boundaries_accepted(client, Session, limit):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    for index in range(3):
        _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE + timedelta(minutes=index))

    response = _get(client, alice, limit=limit)
    assert response.status_code == 200
    assert len(_items(response)) == min(limit, 3)


@pytest.mark.parametrize("limit", [0, 101, -1, 1000])
def test_limit_out_of_range_rejected(client, Session, limit):
    alice = _mk_user(Session, "alice")
    response = _get(client, alice, limit=limit)
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "invalid_limit"
    assert "items" not in body


def test_non_numeric_limit_rejected_without_echo(client, Session):
    alice = _mk_user(Session, "alice")
    response = _get(client, alice, limit="abc")
    assert response.status_code == 422
    assert "abc" not in response.text  # 校验失败不能把原始值抄回响应体


def test_status_enum_is_strict(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    failed = _mk_task(Session, user_id=alice, canvas_id=canvas, status="failed")
    _mk_task(Session, user_id=alice, canvas_id=canvas, status="succeeded")

    ok = _get(client, alice, status="failed")
    assert ok.status_code == 200
    assert [item["id"] for item in _items(ok)] == [str(failed)]

    for status in ("cancelled", "SUCCEEDED", "", "pending,running"):
        response = _get(client, alice, status=status)
        assert response.status_code == 400, status
        assert response.json()["code"] == "invalid_status"


def test_cursor_validation_is_strict_and_silent(client, Session):
    alice = _mk_user(Session, "alice")
    task_id = uuid.uuid4()
    bad_cursors = [
        "not-a-cursor",
        "v1",
        "v1.",
        "v1.!!!not-base64!!!",
        _craft_cursor({"t": "not-a-time", "i": str(task_id)}),
        _craft_cursor({"t": "2026-10-30T04:00:00", "i": str(task_id)}),  # 缺时区
        _craft_cursor({"t": "2026-10-30T04:00:00+00:00", "i": "not-a-uuid"}),
        _craft_cursor({"t": 12345, "i": str(task_id)}),
        _craft_cursor(["2026-10-30T04:00:00+00:00", str(task_id)]),
        _craft_cursor({"t": "2026-10-30T04:00:00+00:00"}),
        "v1." + "A" * 400,  # 超长
    ]
    for cursor in bad_cursors:
        response = _get(client, alice, cursor=cursor)
        assert response.status_code == 400, cursor
        body = response.json()
        assert body["code"] == "invalid_cursor"
        assert cursor not in response.text  # 不回显原输入

    # 合法游标（按契约自己拼一份）不应被拒：即使它指向一个不存在的 id，也只是空页。
    good = _craft_cursor({"t": "2026-10-30T04:00:00+00:00", "i": str(task_id)})
    response = _get(client, alice, cursor=good)
    assert response.status_code == 200
    assert response.json() == {"items": [], "next_cursor": None}


@pytest.mark.parametrize(
    "stamp",
    [
        "0001-01-01T00:00:00+14:00",  # 换算到 UTC 越过 datetime 下界
        "9999-12-31T23:59:59-14:00",  # 换算到 UTC 越过 datetime 上界
    ],
)
def test_cursor_extreme_offsets_rejected_as_invalid(client, Session, stamp):
    """极端时区偏移能过 fromisoformat，但归一成 UTC 会溢出。

    这种游标必须和别的坏游标一样落在 **400 invalid_cursor**，不能变成 500
    （归一化一旦跑到 try 外面，astimezone 抛的 OverflowError 会直接冒成服务端错误）。
    """
    alice = _mk_user(Session, "alice")
    cursor = _craft_cursor({"t": stamp, "i": str(uuid.uuid4())})

    response = _get(client, alice, cursor=cursor)

    assert response.status_code == 400, response.text
    assert response.json()["code"] == "invalid_cursor"
    assert cursor not in response.text


# --------------------------------------------------------------------------- #
# 3. 稳定分页
# --------------------------------------------------------------------------- #


def test_same_created_at_pagination_is_stable(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    ids = [
        _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE) for _ in range(5)
    ]

    first = _get(client, alice, limit=2)
    assert first.status_code == 200
    page1 = first.json()
    cursor1 = page1["next_cursor"]
    assert cursor1 is not None

    second = client.get(
        "/api/tasks", params={"limit": 2, "cursor": cursor1}, headers=_headers(alice)
    )
    page2 = second.json()
    cursor2 = page2["next_cursor"]
    third = client.get(
        "/api/tasks", params={"limit": 2, "cursor": cursor2}, headers=_headers(alice)
    )
    page3 = third.json()

    collected = [item["id"] for item in page1["items"] + page2["items"] + page3["items"]]
    assert len(collected) == len(set(collected)) == 5
    assert set(collected) == {str(i) for i in ids}
    assert page3["next_cursor"] is None

    # 翻页途中新增一条更晚的记录：旧游标之后的内容不能变、不能重复。
    _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        created_at=BASE + timedelta(days=1),
    )
    replay = client.get(
        "/api/tasks", params={"limit": 2, "cursor": cursor1}, headers=_headers(alice)
    )
    assert replay.status_code == 200
    assert [item["id"] for item in replay.json()["items"]] == [
        item["id"] for item in page2["items"]
    ]

    # 重新从头读：新记录排在最前，且仍然没有重复。
    fresh = _get(client, alice, limit=100)
    fresh_ids = [item["id"] for item in _items(fresh)]
    assert len(fresh_ids) == len(set(fresh_ids)) == 6


def test_created_at_serialized_as_utc_iso(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE)

    item = _items(_get(client, alice))[0]
    parsed = datetime.fromisoformat(item["created_at"])
    assert parsed.tzinfo is not None
    assert parsed.astimezone(timezone.utc) == BASE.replace(tzinfo=timezone.utc)
    assert item["started_at"] is None and item["finished_at"] is None


# --------------------------------------------------------------------------- #
# 4. 目标可用性
# --------------------------------------------------------------------------- #


def test_target_availability_rules(client, Session):
    alice = _mk_user(Session, "alice")
    bob = _mk_user(Session, "bob")

    # (a) 一切正常
    project = _mk_project(Session, alice, name="项目甲")
    canvas = _mk_canvas(Session, project, name="画布一")
    _mk_node(Session, canvas, "image-ok")
    ok_task = _mk_task(Session, user_id=alice, canvas_id=canvas, node_id="image-ok")

    # (b) 项目软删（真实行为：旗下画布一并软删）
    dead_project = _mk_project(Session, alice, name="已删项目", deleted=True)
    dead_canvas = _mk_canvas(Session, dead_project, name="已删画布", deleted=True)
    _mk_node(Session, dead_canvas, "image-dead")
    project_deleted_task = _mk_task(
        Session, user_id=alice, canvas_id=dead_canvas, node_id="image-dead"
    )

    # (c) 只软删画布
    alive_project = _mk_project(Session, alice, name="项目乙")
    canvas_deleted = _mk_canvas(Session, alive_project, name="已删画布乙", deleted=True)
    _mk_node(Session, canvas_deleted, "image-gone")
    canvas_deleted_task = _mk_task(
        Session, user_id=alice, canvas_id=canvas_deleted, node_id="image-gone"
    )

    # (d) 节点被移到别的画布：画布在、节点在，但 canvas_id 不匹配
    other_project = _mk_project(Session, alice, name="项目丙")
    moved_from = _mk_canvas(Session, other_project, name="画布丙")
    moved_to = _mk_canvas(Session, other_project, name="画布丁")
    _mk_node(Session, moved_to, "image-moved")
    moved_task = _mk_task(Session, user_id=alice, canvas_id=moved_from, node_id="image-moved")

    # (e) 节点整行缺失
    missing_node_task = _mk_task(Session, user_id=alice, canvas_id=moved_from, node_id="image-nope")

    # (f) 目标画布属于别人：不能因此披露别人的项目/画布名
    bob_project = _mk_project(Session, bob, name="鲍勃私有项目")
    bob_canvas = _mk_canvas(Session, bob_project, name="鲍勃私有画布")
    _mk_node(Session, bob_canvas, "image-bob")
    foreign_task = _mk_task(Session, user_id=alice, canvas_id=bob_canvas, node_id="image-bob")

    response = _get(client, alice, limit=100)
    assert response.status_code == 200
    items = _by_id(_items(response))

    good = items[str(ok_task)]
    assert good["target"] == {
        "project_id": str(project),
        "project_name": "项目甲",
        "canvas_name": "画布一",
        "canvas_available": True,
        "node_available": True,
    }

    dead = items[str(project_deleted_task)]
    assert dead["target"]["canvas_available"] is False
    assert dead["target"]["node_available"] is False
    assert dead["target"]["project_id"] is None
    assert dead["target"]["project_name"] is None
    assert dead["target"]["canvas_name"] is None
    # 历史自己的 canvas_id / node_id 必须保留，不能因为目标没了就丢
    assert dead["canvas_id"] == str(dead_canvas)
    assert dead["node_id"] == "image-dead"

    only_canvas_dead = items[str(canvas_deleted_task)]
    assert only_canvas_dead["target"]["canvas_available"] is False
    assert only_canvas_dead["target"]["node_available"] is False
    assert only_canvas_dead["canvas_id"] == str(canvas_deleted)

    moved = items[str(moved_task)]
    assert moved["target"]["canvas_available"] is True
    assert moved["target"]["canvas_name"] == "画布丙"
    assert moved["target"]["node_available"] is False

    missing = items[str(missing_node_task)]
    assert missing["target"]["canvas_available"] is True
    assert missing["target"]["node_available"] is False

    foreign = items[str(foreign_task)]
    assert foreign["target"]["canvas_available"] is False
    assert foreign["target"]["project_id"] is None
    assert foreign["target"]["project_name"] is None
    assert foreign["target"]["canvas_name"] is None
    assert "鲍勃" not in json.dumps(foreign, ensure_ascii=False)


def test_node_availability_is_per_task_within_same_canvas(client, Session):
    """同一画布上的多个任务，节点可用性必须**逐任务**判定。

    曾经把 ``node_available`` 挂在“每画布一份”的 target 上：只要这页里**任何**
    一个任务指向的节点还在，整块画布的 target 就被置 True，于是同画布中节点已删/
    已移走的任务也会拿到“定位节点”，UI 会给出一个错误入口。这里把三种状态放在
    同一画布、同一页里对比。
    """
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice, name="项目甲")
    canvas = _mk_canvas(Session, project, name="画布一")
    elsewhere = _mk_canvas(Session, project, name="画布二")

    _mk_node(Session, canvas, "node-present")
    _mk_node(Session, elsewhere, "node-moved")  # 节点还在，但已经不在本画布

    present = _mk_task(
        Session, user_id=alice, canvas_id=canvas, node_id="node-present",
        created_at=BASE + timedelta(minutes=2),
    )
    moved = _mk_task(
        Session, user_id=alice, canvas_id=canvas, node_id="node-moved",
        created_at=BASE + timedelta(minutes=1),
    )
    deleted = _mk_task(
        Session, user_id=alice, canvas_id=canvas, node_id="node-deleted",
        created_at=BASE,
    )

    response = _get(client, alice, limit=100)
    assert response.status_code == 200
    items = _by_id(_items(response))

    assert items[str(present)]["target"] == {
        "project_id": str(project),
        "project_name": "项目甲",
        "canvas_name": "画布一",
        "canvas_available": True,
        "node_available": True,
    }
    # 同画布、同页：节点被移走的任务不能继承上一条的 True
    assert items[str(moved)]["target"]["canvas_available"] is True
    assert items[str(moved)]["target"]["node_available"] is False
    # 同画布、同页：节点已删除的任务同样不能继承 True
    assert items[str(deleted)]["target"]["canvas_available"] is True
    assert items[str(deleted)]["target"]["node_available"] is False


# --------------------------------------------------------------------------- #
# 5. 结果素材可用性
# --------------------------------------------------------------------------- #


def test_result_asset_availability(client, Session):
    alice = _mk_user(Session, "alice")
    bob = _mk_user(Session, "bob")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)

    present_key = f"{uuid.uuid4().hex}.png"
    _write_asset_file(present_key)
    present_asset = _mk_asset(Session, owner_id=alice, storage_key=present_key)

    missing_key = f"{uuid.uuid4().hex}.png"
    missing_asset = _mk_asset(Session, owner_id=alice, storage_key=missing_key)

    foreign_key = f"{uuid.uuid4().hex}.png"
    foreign_asset = _mk_asset(Session, owner_id=bob, storage_key=foreign_key)

    present_task = _mk_task(Session, user_id=alice, canvas_id=canvas, asset_id=present_asset)
    missing_task = _mk_task(Session, user_id=alice, canvas_id=canvas, asset_id=missing_asset)
    foreign_task = _mk_task(Session, user_id=alice, canvas_id=canvas, asset_id=foreign_asset)
    no_asset_task = _mk_task(Session, user_id=alice, canvas_id=canvas)

    items = _by_id(_items(_get(client, alice, limit=100)))

    assert items[str(present_task)]["result"] == {
        "asset_id": str(present_asset),
        "kind": "image",
        "available": True,
    }
    assert items[str(missing_task)]["result"] == {
        "asset_id": str(missing_asset),
        "kind": "image",
        "available": False,
    }
    # 他人素材：连 asset_id 都不披露
    assert items[str(foreign_task)]["result"] is None
    assert items[str(no_asset_task)]["result"] is None
    # 他人素材的 storage_key 也不能出现在响应里
    assert foreign_key not in json.dumps(_items(_get(client, alice, limit=100)), ensure_ascii=False)


# --------------------------------------------------------------------------- #
# 6. 响应白名单：无原始错误、无秘密字段
# --------------------------------------------------------------------------- #


def test_response_is_field_whitelist_without_secrets(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    key = f"{uuid.uuid4().hex}.png"
    _write_asset_file(key)
    asset = _mk_asset(Session, owner_id=alice, storage_key=key)

    task_id = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="failed",
        error_code="provider_error",
        error_message="upstream body: Bearer sk-live-TOKENMARKER123 provider said no",
        asset_id=asset,
        params_json='{"prompt":"PARAMS_MARKER","billing":{"secret":"BILLING_MARKER"}}',
        provider_task_id="PROVIDER_TASK_MARKER",
        provider_key_ref="KEY_REF_MARKER",
        provider_fingerprint="FINGERPRINT_MARKER",
    )
    _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="consume", amount=-10, note="LEDGER_NOTE_MARKER")

    raw = _get(client, alice).text
    for marker in (
        "PARAMS_MARKER",
        "BILLING_MARKER",
        "PROVIDER_TASK_MARKER",
        "KEY_REF_MARKER",
        "FINGERPRINT_MARKER",
        "LEDGER_NOTE_MARKER",
        "TOKENMARKER123",
        "sk-live",
        key,  # storage_key 本身
    ):
        assert marker not in raw, marker

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    assert set(item) == ITEM_KEYS
    assert set(item["target"]) == TARGET_KEYS
    assert set(item["result"]) == RESULT_KEYS
    assert set(item["charges"]) == CHARGES_KEYS
    assert set(item["charges"]["entries"][0]) == ENTRY_KEYS


# --------------------------------------------------------------------------- #
# 7. 错误映射：安全中文文案，不承诺退款
# --------------------------------------------------------------------------- #


def test_error_mapping_hides_raw_message(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)

    known = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="failed",
        phase="finalizing",
        error_code="provider_timeout",
        error_message="HTTPSConnectionPool: timeout, Authorization: Bearer sk-live-SECRET999",
        finished_at=BASE,
    )
    unknown = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="failed",
        error_code="Totally Not A Code!",
        error_message="raw upstream stacktrace RAW_MESSAGE_MARKER",
        finished_at=BASE,
    )
    pending = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="pending",
        phase="queued",
        error_code="provider_error",
        error_message="stale message must not surface",
    )
    succeeded = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="succeeded",
        phase="finalizing",
        error_code="provider_error",
        error_message="stale message must not surface",
        finished_at=BASE,
    )

    response = _get(client, alice, limit=100)
    assert response.status_code == 200
    raw = response.text
    for marker in ("SECRET999", "sk-live", "RAW_MESSAGE_MARKER", "stale message"):
        assert marker not in raw, marker
    assert "退款" not in raw and "退回" not in raw  # 历史 API 不能承诺已退款

    items = _by_id(_items(response))

    known_item = items[str(known)]
    assert known_item["error_code"] == "provider_timeout"
    assert known_item["error_message"]
    assert "超时" in known_item["error_message"]

    unknown_item = items[str(unknown)]
    assert unknown_item["error_code"] == "unknown_error"
    assert unknown_item["error_message"]

    assert items[str(pending)]["error_code"] is None
    assert items[str(pending)]["error_message"] is None
    assert items[str(succeeded)]["error_code"] is None
    assert items[str(succeeded)]["error_message"] is None


def test_error_code_safe_identifier_passthrough(client, Session):
    """匹配安全短标识规则的未知 code 原样返回（便于排查），不匹配的归一。"""
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    safe = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="failed",
        error_code="some_new_provider_code",
        error_message="x",
    )
    unsafe = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="failed",
        error_code="code with spaces & <script>",
        error_message="x",
    )

    items = _by_id(_items(_get(client, alice, limit=100)))
    assert items[str(safe)]["error_code"] == "some_new_provider_code"
    assert items[str(unsafe)]["error_code"] == "unknown_error"
    assert "<script>" not in _get(client, alice).text


# --------------------------------------------------------------------------- #
# 8. 账本口径
# --------------------------------------------------------------------------- #


def test_paid_charges_include_adjust_supplement(client, Session):
    """paid：consume -10 + adjust -7 + refund +3 → 扣 17 / 退 3 / 净 14。"""
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    task_id = _mk_task(Session, user_id=alice, canvas_id=canvas, status="succeeded")
    _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="consume", amount=-10)
    _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="adjust", amount=-7)
    _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="refund", amount=3)

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    assert item["charges"]["has_records"] is True
    assert len(item["charges"]["entries"]) == 1
    entry = _entry(item, "paid", None)
    assert (entry["debited"], entry["refunded"], entry["net"]) == (17, 3, 14)


def test_free_charges_keep_original_bucket(client, Session):
    """free：旧日期桶 free_consume -4 + free_refund +4 → 净 0，桶保留。"""
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    old_bucket = "2026-10-30"
    task_id = _mk_task(Session, user_id=alice, canvas_id=canvas, wallet="free", status="failed")
    _mk_ledger(
        Session,
        user_id=alice,
        ref_id=str(task_id),
        kind="free_consume",
        amount=-4,
        wallet="free",
        bucket=old_bucket,
    )
    _mk_ledger(
        Session,
        user_id=alice,
        ref_id=str(task_id),
        kind="free_refund",
        amount=4,
        wallet="free",
        bucket=old_bucket,
    )

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    entry = _entry(item, "free", old_bucket)
    assert (entry["debited"], entry["refunded"], entry["net"]) == (4, 4, 0)


def test_paid_and_free_are_not_merged(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    task_id = _mk_task(Session, user_id=alice, canvas_id=canvas, status="failed")
    _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="consume", amount=-2)
    _mk_ledger(
        Session,
        user_id=alice,
        ref_id=str(task_id),
        kind="free_consume",
        amount=-1,
        wallet="free",
        bucket="2026-10-29",
    )

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    assert len(item["charges"]["entries"]) == 2
    paid = _entry(item, "paid", None)
    free = _entry(item, "free", "2026-10-29")
    assert (paid["debited"], paid["net"]) == (2, 2)
    assert (free["debited"], free["net"]) == (1, 1)


def test_failed_task_without_refund_row_still_net_charged(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    task_id = _mk_task(
        Session,
        user_id=alice,
        canvas_id=canvas,
        status="failed",
        error_code="provider_error",
        error_message="x",
        credit_cost=5,
    )
    _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="consume", amount=-5)

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    entry = _entry(item, "paid", None)
    assert (entry["debited"], entry["refunded"], entry["net"]) == (5, 0, 5)
    assert "已退" not in json.dumps(item, ensure_ascii=False)


def test_no_ledger_rows_means_unknown(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    task_id = _mk_task(Session, user_id=alice, canvas_id=canvas, status="failed", credit_cost=9)

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    assert item["charges"] == {"has_records": False, "entries": []}


def test_other_users_ledger_with_same_ref_not_mixed(client, Session):
    alice = _mk_user(Session, "alice")
    bob = _mk_user(Session, "bob")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    task_id = _mk_task(Session, user_id=alice, canvas_id=canvas)
    _mk_ledger(Session, user_id=bob, ref_id=str(task_id), kind="consume", amount=-99)

    item = _by_id(_items(_get(client, alice)))[str(task_id)]
    assert item["charges"] == {"has_records": False, "entries": []}


def test_zero_amount_entry_counts_and_net_is_not_clamped(client, Session):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    zero_task = _mk_task(Session, user_id=alice, canvas_id=canvas)
    _mk_ledger(Session, user_id=alice, ref_id=str(zero_task), kind="adjust", amount=0)

    refund_only = _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE - timedelta(hours=1))
    _mk_ledger(Session, user_id=alice, ref_id=str(refund_only), kind="refund", amount=5)

    items = _by_id(_items(_get(client, alice, limit=100)))

    zero = items[str(zero_task)]["charges"]
    assert zero["has_records"] is True
    assert zero["entries"] == [
        {"wallet": "paid", "bucket": None, "debited": 0, "refunded": 0, "net": 0}
    ]

    negative = _entry(items[str(refund_only)], "paid", None)
    assert (negative["debited"], negative["refunded"], negative["net"]) == (0, 5, -5)


# --------------------------------------------------------------------------- #
# 9. 查询数量固定（不逐行查）
# --------------------------------------------------------------------------- #


def test_query_count_does_not_grow_with_page_size(client, Session, session_factory):
    alice = _mk_user(Session, "alice")
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    for index in range(20):
        _mk_task(Session, user_id=alice, canvas_id=canvas, created_at=BASE + timedelta(minutes=index))

    engine = session_factory.kw["bind"]

    def collect(params):
        statements: list[str] = []

        def listener(_conn, _cursor, statement, _parameters, _context, _many):
            statements.append(statement)

        event.listen(engine, "before_cursor_execute", listener)
        try:
            response = client.get("/api/tasks", params=params, headers=_headers(alice))
            assert response.status_code == 200
        finally:
            event.remove(engine, "before_cursor_execute", listener)
        return statements

    one = collect({"limit": 1})
    twenty = collect({"limit": 20})
    assert len(twenty) == len(one), (one, twenty)
    # 固定条数：认证 1 + 任务 1 + 画布/项目 1 + 节点 1 + 素材 1 + 账本 1
    assert len(one) <= 6, one
    assert sum("FROM ledgers" in sql for sql in one) == 1
    assert sum("FROM tasks" in sql for sql in one) == 1


# --------------------------------------------------------------------------- #
# 10. 严格只读
# --------------------------------------------------------------------------- #


def test_history_is_read_only(client, Session, session_factory):
    alice = _mk_user(Session, "alice", credits=37)
    project = _mk_project(Session, alice)
    canvas = _mk_canvas(Session, project)
    _mk_node(Session, canvas)
    _write_asset_file("ro.png")
    asset = _mk_asset(Session, owner_id=alice, storage_key="ro.png")
    for index in range(3):
        task_id = _mk_task(
            Session,
            user_id=alice,
            canvas_id=canvas,
            created_at=BASE + timedelta(minutes=index),
            asset_id=asset,
            status="failed",
            credit_cost=7,
        )
        _mk_ledger(Session, user_id=alice, ref_id=str(task_id), kind="consume", amount=-7)

    def snapshot():
        with session_factory() as session:
            users = [
                (str(row[0]), row[1])
                for row in session.execute(select(User.id, User.credits).order_by(User.id))
            ]
            tasks = [
                (str(row[0]), row[1], row[2], row[3], row[4])
                for row in session.execute(
                    select(
                        Task.id,
                        Task.status,
                        Task.phase,
                        Task.credit_cost,
                        Task.finished_at,
                    ).order_by(Task.id)
                )
            ]
            ledgers = [
                (str(row[0]), row[1], row[2], row[3], row[4])
                for row in session.execute(
                    select(
                        Ledger.id,
                        Ledger.kind,
                        Ledger.amount,
                        Ledger.balance_after,
                        Ledger.bucket,
                    ).order_by(Ledger.id)
                )
            ]
            assets = [
                (str(row[0]), row[1], row[2])
                for row in session.execute(
                    select(Asset.id, Asset.storage_key, Asset.bytes).order_by(Asset.id)
                )
            ]
        return SimpleNamespace(users=users, tasks=tasks, ledgers=ledgers, assets=assets)

    before = snapshot()
    first = _get(client, alice, limit=2)
    assert first.status_code == 200
    cursor = first.json()["next_cursor"]
    assert cursor
    client.get("/api/tasks", params={"limit": 2, "cursor": cursor}, headers=_headers(alice))
    _get(client, alice, limit=100, status="failed")
    after = snapshot()

    assert before == after


def test_canvas_visible_to_admin_and_collaborator(client, Session):
    """画布可见性必须与 canvas.py 的访问模型对齐：owner / admin / 协作者。

    实测事故：admin 账号在另一 admin 拥有的演示画布上生成，任务中心把每条
    任务都标成「目标画布已删除或不可访问」——load_targets 只认 owner_id。
    历史只显示本人任务，所以四个角色各造一条任务在同一块画布上。
    """
    owner = _mk_user(Session, "owner-user")
    admin = _mk_user(Session, "site-admin", role="admin")
    member = _mk_user(Session, "collab-user")
    stranger = _mk_user(Session, "stranger-user")

    project = _mk_project(Session, owner, name="演示项目")
    canvas = _mk_canvas(Session, project, name="演示画布")
    _mk_node(Session, canvas, "image-x")

    with Session() as session:
        from app.models import ProjectCollaborator as PC
        session.add(PC(project_id=project, user_id=member))
        session.commit()

    # 每人自己的任务，都挂在这块画布的同一节点上
    tasks = {
        user: _mk_task(Session, user_id=user, canvas_id=canvas, node_id="image-x")
        for user in (owner, admin, member, stranger)
    }

    def target_of(user_id):
        resp = _get(client, user_id, limit=100)
        assert resp.status_code == 200
        return _by_id(_items(resp))[str(tasks[user_id])]["target"]

    # owner / admin / 协作者：都能定位回画布
    assert target_of(owner)["canvas_available"] is True
    assert target_of(owner)["canvas_name"] == "演示画布"
    assert target_of(admin)["canvas_available"] is True
    assert target_of(member)["canvas_available"] is True
    # 无关用户的任务即使指到这块画布（脏数据），仍不可访问、不披露名字
    t = target_of(stranger)
    assert t["canvas_available"] is False
    assert t["project_name"] is None and t["canvas_name"] is None


# ---------------------------------------------------------------------------
# 11. 错误文案白名单：新码追加进白名单、老码文案一个字都不许变
#
# 起因：``providers/errors.py`` 新增了 6 个错误码（ffmpeg x2 / 通道余额不足 /
# 参数不支持 / 内容审核 / 远端任务失败）。它们能通过 ``_SAFE_CODE_RE`` 原样透出，
# 但 ``SAFE_ERROR_MESSAGES`` 不认得 → 文案降级成 ``GENERIC_ERROR_MESSAGE``，
# 等于这套分类白做了。修法是 ``{**SAFE_ERROR_MESSAGES, **SAFE_MESSAGES}``。
#
# **合并顺序是安全属性**：新表放后面覆盖，只能"追加"，不能改写老码。
# 写反了老码文案会被盖成通用话术——老码是现在真正在跑的那批，比"新码没文案"更糟。
# 下面第 1 组测试用**写死的期望字符串**（不是从被测表里读）守住这条线。
# ---------------------------------------------------------------------------

#: 合并前就存在的老码 → 当时写死的文案。取平时真在跑的几种。
_OLD_CODE_TEXT: dict[str, str] = {
    "provider_timeout": "生成超时，任务已停止等待",
    "provider_busy": "生成服务繁忙，请稍后再试",
    "provider_error": "生成服务未能完成该任务，请稍后重试",
    "provider_unreachable": "生成服务连接失败，请稍后重试",
    "insufficient_user_quota": "生成服务额度不足，请联系管理员",
    "video_queue_full": "视频任务排队已满，请稍后再试",
    "deadline_exceeded": "任务超过总时限，已停止等待",
    "settlement_error": "任务结算异常，请联系管理员",
}

#: 本轮新增的码 → 期望文案（与 ``providers.errors.SAFE_MESSAGES`` 一致，
#: 但这里同样写死，避免"拿被测常量当期望值"）。
_NEW_CODE_TEXT: dict[str, str] = {
    "ffmpeg_required": "服务端未安装 FFmpeg，无法处理该音视频任务",
    "ffmpeg_unavailable": "服务端未安装 FFmpeg，无法处理该音视频任务",
    "provider_insufficient_balance": "生成通道余额不足，请联系管理员充值",
    "param_unsupported": "该模型不支持当前参数组合，请调整后重试",
    "content_rejected": "内容未通过上游安全审核，请修改提示词后重试",
    "media_task_failed": "远端任务已失败，无法继续等待结果",
}


@pytest.mark.parametrize(("code", "expected"), sorted(_OLD_CODE_TEXT.items()))
def test_old_code_message_is_unchanged(code: str, expected: str) -> None:
    """老码文案保持原样：合并新表不许顺手改写正在跑的这批。"""
    from app.task_history import SAFE_ERROR_MESSAGES

    assert SAFE_ERROR_MESSAGES[code] == expected


@pytest.mark.parametrize(("code", "expected"), sorted(_NEW_CODE_TEXT.items()))
def test_new_provider_codes_have_specific_message(code: str, expected: str) -> None:
    """新码已并入白名单：文案是"具体原因"，不是通用话术。"""
    from app.task_history import GENERIC_ERROR_MESSAGE, SAFE_ERROR_MESSAGES

    assert code in SAFE_ERROR_MESSAGES
    assert SAFE_ERROR_MESSAGES[code] == expected
    assert SAFE_ERROR_MESSAGES[code] != GENERIC_ERROR_MESSAGE


def test_merge_follows_provider_errors_table() -> None:
    """白名单与 ``providers/errors.SAFE_MESSAGES`` 是超集关系，且语义相同。"""
    from app.providers.errors import SAFE_MESSAGES
    from app.task_history import SAFE_ERROR_MESSAGES

    assert set(SAFE_MESSAGES) <= set(SAFE_ERROR_MESSAGES)
    for code, text in SAFE_MESSAGES.items():
        assert SAFE_ERROR_MESSAGES[code] == text


def test_new_code_reaches_history_api_with_specific_message(client, Session) -> None:
    """端到端：新码在历史 API 里给出具体中文文案，且不回显上游原文（可能带密钥）。"""
    user = _mk_user(Session, "balance-user")
    project = _mk_project(Session, owner_id=user, name="余额项目")
    canvas = _mk_canvas(Session, project_id=project, name="余额画布")
    marker = "sk-live-TOKENMARKER999"
    task = _mk_task(
        Session,
        user_id=user,
        canvas_id=canvas,
        node_id="image-balance",
        status="failed",
        phase="failed",
        error_code="provider_insufficient_balance",
        error_message=f"402 Payment Required: {marker} balance not enough",
    )

    resp = _get(client, user, limit=100)
    assert resp.status_code == 200
    row = _by_id(_items(resp))[str(task)]
    assert row["error_code"] == "provider_insufficient_balance"
    assert row["error_message"] == "生成通道余额不足，请联系管理员充值"
    assert marker not in resp.text


def test_unknown_code_still_falls_back_to_generic(client, Session) -> None:
    """未登记 but 形状合法的码仍降级成通用文案（白名单是闭集，不能被误开）。"""
    from app.task_history import GENERIC_ERROR_MESSAGE

    user = _mk_user(Session, "unknown-code-user")
    project = _mk_project(Session, owner_id=user, name="未知码项目")
    canvas = _mk_canvas(Session, project_id=project, name="未知码画布")
    task = _mk_task(
        Session,
        user_id=user,
        canvas_id=canvas,
        node_id="image-unknown",
        status="failed",
        phase="failed",
        error_code="something_new_and_unmapped",
        error_message="raw upstream body",
    )

    resp = _get(client, user, limit=100)
    assert resp.status_code == 200
    row = _by_id(_items(resp))[str(task)]
    assert row["error_code"] == "something_new_and_unmapped"
    assert row["error_message"] == GENERIC_ERROR_MESSAGE
