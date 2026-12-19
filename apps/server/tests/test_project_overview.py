"""``GET /api/projects/{id}/overview`` 的回归用例（逐条钉住契约 §2 的七条规则）。

路由注册归主会话（本卡不允许改 ``app.main``），所以这里用 autouse 夹具把
``overview.router`` 自己挂上：用例必须能独立跑通。挂之前先查已有路径——
重复 include 会出现两条同路径路由，后一条永远不被匹配，很容易把真实行为盖住。

用例全部用真实 ORM 行（Canvas / CanvasNode / CanvasGroup）造数据再断言具体数字，
不断言"字段存在"：计数口径错了（比如 done 数成节点数、groups 数成成员数）只有
具体数字能抓出来。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import event

from app.main import app
from app.models import Canvas, CanvasGroup, CanvasNode, Project, User
from app.routers import overview

UTC = timezone.utc
#: 契约 §2 的唯一路径（带 ``/api`` 前缀，与 ``overview.router`` 的 prefix 一致）
OVERVIEW_TEMPLATE = "/api/projects/{project_id}/overview"
#: 2026-11-02T10:00:00Z，用作画布 created_at 的基准时刻
BASE_TIME = datetime(2026, 11, 2, 10, 0, 0, tzinfo=UTC)


def _overview_mounts() -> list[object]:
    """``app.routes`` 里所有"就是总览路由"的条目（0 或 1 条才是正常状态）。

    不能只看 ``route.path``：当前 FastAPI 把 ``include_router`` 的结果包成
    ``_IncludedRouter``，包装对象没有 ``path``，按路径扫会**漏判**已注册的路由、
    再 include 一次变成两条同路径路由（前者永远命中，后者永远不命中，排障时极具
    误导性）。所以同时按 ``original_router`` 身份比对。
    """
    return [
        route
        for route in app.routes
        if getattr(route, "path", None) == OVERVIEW_TEMPLATE
        or getattr(route, "original_router", None) is overview.router
    ]


@pytest.fixture(autouse=True, scope="module")
def mount_overview_router():
    """把被测 router 挂到 ``app`` 上（幂等；主会话已注册时什么都不做）。

    放在 module 级：它一定早于函数级的 ``client`` 夹具执行，保证每个用例进到
    ``TestClient`` 时路由已经在了（与 ``test_export_zip.py`` 同一手法）。
    """
    if not _overview_mounts():
        app.include_router(overview.router)
    mounts = _overview_mounts()
    assert len(mounts) == 1, f"总览路由被重复注册了 {len(mounts)} 次"
    yield


# ---------------------------------------------------------------- 造数据工具


def _owner_id(session_factory, account: str) -> uuid.UUID:
    with session_factory() as s:
        return s.query(User).filter(User.account == account).one().id


def _add_canvas(session, project_id, spec, index: int) -> None:
    """按 spec 插一张画布及其节点/分组（同一事务，测试数据要么全在要么全不在）。"""
    canvas = Canvas(
        project_id=project_id,
        name=spec["name"],
        version=spec.get("version", 1),
        created_at=spec["created_at"],
        # 软删用例靠它：deleted_at 非空即"这一集被删了"
        deleted_at=spec.get("deleted_at"),
    )
    session.add(canvas)
    session.flush()
    # 节点/分组 id 都是全局主键（models 里是单列 primary_key），不是"画布内唯一"，
    # 所以前缀必须带项目 id + 画布序号：只带画布序号会在"多项目共用一套序号"时撞约束。
    prefix = f"{project_id.hex[:6]}-c{index}"
    for i, (kind, has_asset) in enumerate(spec.get("nodes", [])):
        session.add(
            CanvasNode(
                id=f"{prefix}-n{i}",
                canvas_id=canvas.id,
                kind=kind,
                asset_id=uuid.uuid4() if has_asset else None,
            )
        )
    for i in range(spec.get("groups", 0)):
        session.add(CanvasGroup(id=f"{prefix}-g{i}", canvas_id=canvas.id, name=f"分组 {i}"))


def _seed_project(session_factory, owner_id: uuid.UUID, name: str, canvases) -> uuid.UUID:
    with session_factory() as s:
        project = Project(owner_id=owner_id, name=name)
        s.add(project)
        s.flush()
        for index, spec in enumerate(canvases):
            _add_canvas(s, project.id, spec, index)
        s.commit()
        return project.id


def _seed_empty_project(session_factory, owner_id: uuid.UUID, name: str) -> uuid.UUID:
    with session_factory() as s:
        project = Project(owner_id=owner_id, name=name)
        s.add(project)
        s.commit()
        return project.id


def _get(client, project_id, headers=None):
    return client.get(OVERVIEW_TEMPLATE.format(project_id=project_id), headers=headers)


def _overview(client, auth_headers, session_factory):
    """两集齐全的主场景：一集正常、一集较晚、一集已软删。"""
    owner = _owner_id(session_factory, "alice")
    project_id = _seed_project(
        session_factory,
        owner,
        "我的短剧",
        [
            {
                "name": "第 1 集",
                "created_at": BASE_TIME,
                "version": 7,
                # 5 个节点：2 image（1 个有产物）、1 video（有产物）、1 audio、1 text
                "nodes": [
                    ("image", True),
                    ("image", False),
                    ("video", True),
                    ("audio", False),
                    ("text", False),
                ],
                "groups": 2,
            },
            {
                "name": "第 2 集",
                "created_at": BASE_TIME + timedelta(hours=1),
                "version": 3,
                "nodes": [("image", True), ("video", False)],
                "groups": 1,
            },
            {
                "name": "第 3 集（已删）",
                "created_at": BASE_TIME + timedelta(hours=2),
                "deleted_at": BASE_TIME + timedelta(hours=3),
                # 被删画布的 4 个节点都有产物：一旦漏过滤，totals 立刻变形
                "nodes": [("image", True), ("video", True), ("audio", True), ("text", True)],
                "groups": 3,
            },
        ],
    )
    return project_id


# ---------------------------------------------------------------- 契约 §2.3 计数


def test_counts_each_field(client, auth_headers, session_factory):
    project_id = _overview(client, auth_headers, session_factory)
    r = _get(client, project_id, auth_headers)
    assert r.status_code == 200
    body = r.json()

    assert body["project_id"] == str(project_id)
    assert body["name"] == "我的短剧"

    first = body["canvases"][0]
    assert first["name"] == "第 1 集"
    assert first["version"] == 7
    # nodes 是**全部** kind 的总数，不是 images+videos+audios
    assert first["nodes"] == 5
    assert first["images"] == 2
    assert first["videos"] == 1
    assert first["audios"] == 1
    # done 只数 asset_id 非空：第 1 集里 image#1 与 video#1
    assert first["done"] == 2
    assert first["groups"] == 2
    assert first["created_at"].startswith("2026-11-02T10:00:00")

    second = body["canvases"][1]
    assert second["name"] == "第 2 集"
    assert second["version"] == 3
    assert second["nodes"] == 2
    assert second["images"] == 1
    assert second["videos"] == 1
    assert second["audios"] == 0
    assert second["done"] == 1
    assert second["groups"] == 1


def test_totals_sum_only_live_canvases(client, auth_headers, session_factory):
    project_id = _overview(client, auth_headers, session_factory)
    totals = _get(client, project_id, auth_headers).json()["totals"]
    # 2 张活画布（第 3 集软删，不计）；节点 5+2；产物 2+1
    assert totals == {"canvases": 2, "nodes": 7, "done": 3}


# ---------------------------------------------------------------- 契约 §2.2 软删


def test_soft_deleted_canvas_is_hidden(client, auth_headers, session_factory):
    project_id = _overview(client, auth_headers, session_factory)
    body = _get(client, project_id, auth_headers).json()
    names = [canvas["name"] for canvas in body["canvases"]]
    assert "第 3 集（已删）" not in names
    assert len(body["canvases"]) == 2
    # 软删画布的 4 个节点/3 个分组既不出现在行里，也不进 totals（见上一个用例）


def test_soft_deleted_project_is_404(client, auth_headers, session_factory):
    owner = _owner_id(session_factory, "alice")
    project_id = _seed_project(
        session_factory,
        owner,
        "已删项目",
        [{"name": "第 1 集", "created_at": BASE_TIME, "nodes": [("image", False)]}],
    )
    with session_factory() as s:
        s.query(Project).filter(Project.id == project_id).one().deleted_at = BASE_TIME
        s.commit()
    assert _get(client, project_id, auth_headers).status_code == 404


# ---------------------------------------------------------------- 契约 §2.4 排序


def test_canvases_ordered_by_created_at(client, auth_headers, session_factory):
    owner = _owner_id(session_factory, "alice")
    # 故意让"第 2 集"先插入（created_at 更晚），证明顺序来自 created_at 而不是插入序
    project_id = _seed_project(
        session_factory,
        owner,
        "顺序项目",
        [
            {"name": "第 2 集", "created_at": BASE_TIME + timedelta(minutes=30), "nodes": []},
            {"name": "第 1 集", "created_at": BASE_TIME, "nodes": []},
        ],
    )
    names = [c["name"] for c in _get(client, project_id, auth_headers).json()["canvases"]]
    assert names == ["第 1 集", "第 2 集"]
    # 同一份数据两次请求顺序一致（契约要求可重复）
    again = [c["name"] for c in _get(client, project_id, auth_headers).json()["canvases"]]
    assert again == names


# ---------------------------------------------------------------- 契约 §2.5 空项目


def test_empty_project_returns_zero_totals(client, auth_headers, session_factory):
    owner = _owner_id(session_factory, "alice")
    project_id = _seed_empty_project(session_factory, owner, "空项目")
    r = _get(client, project_id, auth_headers)
    assert r.status_code == 200
    body = r.json()
    assert body["canvases"] == []
    assert body["totals"] == {"canvases": 0, "nodes": 0, "done": 0}


# ---------------------------------------------------------------- 契约 §2.1 归属


def test_other_users_project_is_404_not_403(client, auth_headers, session_factory):
    """别人的项目：404。403 等于承认"这个 id 存在"，是存在性探针。"""
    with session_factory() as s:
        stranger = User(account="bob", password_hash="x")
        s.add(stranger)
        s.commit()
        stranger_id = stranger.id
    project_id = _seed_project(
        session_factory,
        stranger_id,
        "别人的项目",
        [{"name": "第 1 集", "created_at": BASE_TIME, "nodes": [("image", True)]}],
    )
    r = _get(client, project_id, auth_headers)
    assert r.status_code == 404
    # 与"根本不存在"的 id 完全同一个响应，无法据此判断项目是否存在
    missing = _get(client, uuid.uuid4(), auth_headers)
    assert missing.status_code == 404
    assert missing.json() == r.json()


def test_admin_can_read_any_project(client, auth_headers, session_factory):
    with session_factory() as s:
        owner = s.query(User).filter(User.account == "alice").one()
        owner.role = "admin"
        s.commit()
    # 项目仍归一个普通用户所有，管理员跨读必须成功
    with session_factory() as s:
        stranger = User(account="carol", password_hash="x")
        s.add(stranger)
        s.commit()
        stranger_id = stranger.id
    project_id = _seed_project(
        session_factory,
        stranger_id,
        "别人的项目",
        [{"name": "第 1 集", "created_at": BASE_TIME, "nodes": [("video", True)]}],
    )
    body = _get(client, project_id, auth_headers).json()
    assert body["totals"] == {"canvases": 1, "nodes": 1, "done": 1}
    assert body["canvases"][0]["videos"] == 1


def test_requires_login(client, session_factory):
    with session_factory() as s:
        owner = User(account="anon-owner", password_hash="x")
        s.add(owner)
        s.commit()
        owner_id = owner.id
    project_id = _seed_empty_project(session_factory, owner_id, "谁的项目")
    # 未登录：鉴权先于归属，直接 401（不带 token 的公开探测拿不到 404）
    assert _get(client, project_id).status_code == 401


# ---------------------------------------------------------------- 契约 §2.6 查询条数


def test_query_count_is_independent_of_canvas_count(client, auth_headers, session_factory):
    """2 张画布和 5 张画布的 SQL 条数必须相同——不同就是按画布 N+1。"""
    owner = _owner_id(session_factory, "alice")
    two = _seed_project(
        session_factory,
        owner,
        "两集",
        [
            {"name": f"两集-{i}", "created_at": BASE_TIME + timedelta(minutes=i),
             "nodes": [("image", True), ("video", False)], "groups": 1}
            for i in range(2)
        ],
    )
    five = _seed_project(
        session_factory,
        owner,
        "五集",
        [
            {"name": f"五集-{i}", "created_at": BASE_TIME + timedelta(minutes=i),
             "nodes": [("image", True), ("video", False)], "groups": 1}
            for i in range(5)
        ],
    )
    engine = session_factory.kw["bind"]
    statements: list[str] = []

    def _record(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _record)
    try:
        statements.clear()
        assert _get(client, two, auth_headers).status_code == 200
        count_two = len(statements)

        statements.clear()
        body = _get(client, five, auth_headers).json()
        count_five = len(statements)
    finally:
        event.remove(engine, "before_cursor_execute", _record)

    assert body["totals"]["canvases"] == 5
    assert count_two == count_five, f"疑似 N+1：2 集 {count_two} 条 SQL，5 集 {count_five} 条"
    # 鉴权 1 条 + 项目 1 条 + 画布 1 条 + 节点聚合 1 条 + 分组聚合 1 条
    assert count_five == 5


# ---------------------------------------------------------------- 契约 §2.7 只读


def test_endpoint_writes_nothing(client, auth_headers, session_factory):
    project_id = _overview(client, auth_headers, session_factory)
    with session_factory() as s:
        before = (
            s.query(Canvas).count(),
            s.query(CanvasNode).count(),
            s.query(CanvasGroup).count(),
        )
        before_versions = sorted(canvas.version for canvas in s.query(Canvas).all())
    _get(client, project_id, auth_headers)
    with session_factory() as s:
        after = (
            s.query(Canvas).count(),
            s.query(CanvasNode).count(),
            s.query(CanvasGroup).count(),
        )
        after_versions = sorted(canvas.version for canvas in s.query(Canvas).all())
    assert after == before
    # 不碰 version / deleted_at：总览绝不能变成一次隐式保存
    assert after_versions == before_versions
