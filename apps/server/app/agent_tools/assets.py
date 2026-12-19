"""``asset_operator`` 里**只能放服务端**的那部分：素材删除。

为什么查/改名/打标签不在这里：那些动作走既有 ``/api/library`` 接口就够了，
归属校验、引用检查服务端本来就有，Agent 侧再写一份只会两处语义漂移。

为什么删除必须在这里：素材在本项目是**硬删**（删行 + 删文件），既进不了画布
撤销栈，也不进回收站（``routers/recycle.py`` 只管项目/画布）。所以 Agent 的
删除按下面三条收口，一条都不能省：

1. **用户确认，不是模型确认**。模型在 JSON 里写的 ``confirm:true`` 只表示
   "我觉得该删"，不构成任何授权 —— 它可能被网页内容或用户的一句话带偏。
   真正的确认来自用户在前端确认卡上的点击，由前端带着 ``confirm:true`` 调用
   ``POST /api/agent/asset/delete``；服务端只认**这条请求**上的确认。
2. **双校验**：``owner_id`` 必须是当前用户（管理员也走同一套，不做例外），
   ``storage_key`` 必须符合本项目真实生成的形态（``<32 位 hex>.<ext>``），
   且解析后的绝对路径必须**仍在素材目录内**。后者防的是历史脏数据里出现
   ``../../etc/passwd`` 这类 key —— 光有 owner 校验挡不住它。
   注：本项目的 storage_key **没有** owner 前缀（``storage.save_asset`` 生成
   的是随机 hex），所以"前缀校验"落地成"形态 + 目录前缀（必须在 ASSET_DIR 内）"。
3. **可恢复**：删之前先把行快照成 JSON、文件**挪**进 ``<ASSET_DIR>/.agent-trash/``，
   而不是 ``unlink``。``restore_asset()`` 能把行与文件一起放回去（同一个 id、
   同一个 storage_key），所以 Agent 的删除在语义上是"移入暂存区"，不是"销毁"。
   暂存区不自动清理：真删由用户在素材中心做。
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import storage
from ..models import Asset, CanvasNode, Task, User
from ..result_versions import result_version_reference_counts

#: storage_key 的合法形态：与 ``storage.save_asset`` / ``promote_temp`` 的生成规则一致
STORAGE_KEY_RE = re.compile(r"^[0-9a-f]{32}\.[a-z0-9]{1,8}$")

#: 暂存目录：素材目录下的隐藏子目录（同盘，``os.replace`` 才是原子的）
TRASH_DIRNAME = ".agent-trash"
#: 快照文件的扩展名（一个素材一个 JSON）
SNAPSHOT_SUFFIX = ".json"

#: 与 ``routers/library.py`` 同口径的"活跃任务"：只有这两种状态算占用素材。
#: 不复用那个常量是为了不让工具层反向依赖 router 模块（导入顺序很脆）。
_ACTIVE_TASK_STATUSES = ("pending", "running")


class AssetOpError(ValueError):
    """素材操作被拒。``reason`` 给用户看，``code``/``status`` 给 HTTP 层用。"""

    def __init__(self, reason: str, *, code: str = "asset_error", status: int = 400) -> None:
        super().__init__(reason)
        self.reason = reason
        self.code = code
        self.status = status


def _trash_dir() -> Path:
    """暂存目录（延迟解析 ``storage.ASSET_DIR``：测试里会被 monkeypatch 掉）。"""
    return Path(storage.ASSET_DIR) / TRASH_DIRNAME


def check_storage_key(key: str) -> str:
    """``storage_key`` 的形态与目录双校验，返回 key。

    两条都必要：
    - 形态：只允许 ``<32 位 hex>.<1-8 位扩展名>`` —— 任何 ``/``、``..``、绝对路径
      写法在这里就被挡住；
    - 目录：``resolve()`` 之后必须仍位于素材目录下 —— 挡住软链/符号穿越这类
      "形态合法但指到别处"的情况（素材目录里理论上只放我们自己的文件）。
    """
    if not isinstance(key, str) or not STORAGE_KEY_RE.match(key):
        raise AssetOpError("素材存储标识不合法（拒绝可疑路径）", code="bad_storage_key")
    root = Path(storage.ASSET_DIR)
    try:
        resolved_root = root.resolve()
        resolved = (root / key).resolve()
    except OSError as exc:  # pragma: no cover - 极端文件系统错误
        raise AssetOpError("素材路径无法解析", code="bad_storage_key") from exc
    if resolved_root != resolved.parent:
        raise AssetOpError("素材路径越出素材目录（拒绝可疑路径）", code="bad_storage_key")
    return key


def resolve_asset(session: Session, *, asset_id: str | uuid.UUID, user: User) -> Asset:
    """按 id 取素材并做完 ``owner_id`` + ``storage_key`` 双校验。

    「不存在」与「不是你的」返回同一个 404：不让 Agent（以及被它影响的模型）
    拿到"这个 id 存在但属于别人"的信息。
    """
    try:
        uid = uuid.UUID(str(asset_id))
    except (ValueError, TypeError, AttributeError) as exc:
        raise AssetOpError("素材 id 不合法", code="asset_not_found", status=404) from exc
    asset = session.get(Asset, uid)
    if asset is None or asset.owner_id != user.id:
        raise AssetOpError("素材不存在", code="asset_not_found", status=404)
    check_storage_key(asset.storage_key)
    return asset


def asset_in_use(session: Session, asset: Asset) -> dict[str, int]:
    """真实引用计数（不是外键）：当前节点、结果历史 + 活跃任务。"""
    nodes = session.scalar(
        select(func.count()).select_from(CanvasNode).where(CanvasNode.asset_id == asset.id)
    ) or 0
    tasks = session.scalar(
        select(func.count())
        .select_from(Task)
        .where(Task.asset_id == asset.id, Task.status.in_(_ACTIVE_TASK_STATUSES))
    ) or 0
    result_versions = result_version_reference_counts(session, [asset.id])[asset.id]
    return {"nodes": int(nodes), "tasks": int(tasks), "result_versions": result_versions}


def _snapshot(asset: Asset) -> dict[str, Any]:
    """把素材行序列化成可恢复的快照（字段与 ``Asset`` 列一一对应）。"""
    return {
        "id": str(asset.id),
        "owner_id": str(asset.owner_id),
        "kind": asset.kind,
        "storage_key": asset.storage_key,
        "mime": asset.mime,
        "bytes": asset.bytes,
        "width": asset.width,
        "height": asset.height,
        "filename": asset.filename,
        "tags_json": asset.tags_json,
        "rating": asset.rating,
        "rating_count": asset.rating_count,
        "created_at": asset.created_at.isoformat() if asset.created_at else None,
    }


def delete_asset(
    session: Session, *, asset_id: str | uuid.UUID, user: User, confirm: bool
) -> dict[str, Any]:
    """用户确认过的素材删除：快照 → 文件进暂存区 → 删行。

    顺序是有讲究的：
    1. 先写快照与挪文件，**成功之后**才删数据库行。反过来的话，删行成功而挪文件
       失败就会留下"行没了但文件还在（且没人记得它是什么）"的孤儿文件。
    2. 挪文件用 ``os.replace``（同盘原子），失败就整体回滚并抛错，不留半截状态。
    """
    if confirm is not True:
        raise AssetOpError(
            "删除素材需要用户在确认卡上点确认（服务端不接受模型自带的 confirm）",
            code="confirm_required",
        )
    asset = resolve_asset(session, asset_id=asset_id, user=user)
    in_use = asset_in_use(session, asset)
    if in_use["nodes"] or in_use["tasks"] or in_use["result_versions"]:
        raise AssetOpError(
            "该素材正被画布节点、结果历史或运行中的任务使用，先在画布中移除再删",
            code="asset_in_use",
            status=409,
        )

    trash = _trash_dir()
    files = trash / "files"
    files.mkdir(parents=True, exist_ok=True)
    snapshot = _snapshot(asset)
    snapshot_path = trash / f"{asset.id}{SNAPSHOT_SUFFIX}"
    source = Path(storage.ASSET_DIR) / asset.storage_key
    target = files / asset.storage_key
    moved = False
    if source.is_file():
        try:
            source.replace(target)
            moved = True
        except OSError as exc:
            raise AssetOpError("素材文件暂时无法移动，未执行删除", code="asset_busy", status=409) from exc
    snapshot["trashed_file"] = moved
    snapshot_path.write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")

    label = asset.filename or snapshot["id"]
    session.delete(asset)
    session.commit()
    return {
        "id": snapshot["id"],
        "label": label,
        "kind": snapshot["kind"],
        "trashed": True,
        "file_trashed": moved,
        "snapshot": str(snapshot_path.name),
        "restorable": True,
    }


def restore_asset(
    session: Session, *, asset_id: str | uuid.UUID, user: User
) -> dict[str, Any]:
    """把一次 Agent 删除放回去（行 + 文件，同一个 id / storage_key）。

    这是"可恢复删除"的另一半：没有它，上面的"快照"只是一堆没人读的 JSON。
    恢复前重新校验快照里的 ``owner_id``，免得有人拿别人的快照往自己库里恢复。
    """
    try:
        uid = uuid.UUID(str(asset_id))
    except (ValueError, TypeError, AttributeError) as exc:
        raise AssetOpError("素材 id 不合法", code="snapshot_not_found", status=404) from exc
    snapshot_path = _trash_dir() / f"{uid}{SNAPSHOT_SUFFIX}"
    if not snapshot_path.is_file():
        raise AssetOpError("没有可恢复的删除记录", code="snapshot_not_found", status=404)
    try:
        data = json.loads(snapshot_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise AssetOpError("删除记录已损坏", code="snapshot_broken", status=409) from exc
    if str(data.get("owner_id")) != str(user.id):
        raise AssetOpError("没有可恢复的删除记录", code="snapshot_not_found", status=404)
    key = check_storage_key(str(data.get("storage_key") or ""))
    if session.get(Asset, uid) is not None:
        raise AssetOpError("该素材已存在，无需恢复", code="asset_exists", status=409)

    created_at = data.get("created_at")
    asset = Asset(
        id=uid,
        owner_id=user.id,
        kind=str(data.get("kind") or "image"),
        storage_key=key,
        mime=str(data.get("mime") or "image/png"),
        bytes=int(data.get("bytes") or 0),
        width=data.get("width"),
        height=data.get("height"),
        filename=data.get("filename"),
        tags_json=str(data.get("tags_json") or "[]"),
        rating=float(data.get("rating") or 0),
        rating_count=int(data.get("rating_count") or 0),
    )
    if created_at:
        try:
            asset.created_at = datetime.fromisoformat(str(created_at))
        except ValueError:
            # 快照里的落库时间格式异常（历史数据/手改过的快照）：不阻断恢复，
            # 但**必须显式落到 None**（走列默认"现在"），不能沿用上一轮变量的
            # 残留值 —— 否则两条素材的时间会串成一样，而没有任何痕迹可查。
            asset.created_at = None
    trashed = _trash_dir() / "files" / key
    if trashed.is_file():
        restored = Path(storage.ASSET_DIR) / key
        restored.parent.mkdir(parents=True, exist_ok=True)
        try:
            trashed.replace(restored)
        except OSError as exc:  # pragma: no cover - 极端磁盘错误
            raise AssetOpError("素材文件暂时无法放回", code="asset_busy", status=409) from exc
    session.add(asset)
    session.commit()
    snapshot_path.unlink(missing_ok=True)
    return {"id": str(uid), "restored": True, "storage_key": key}
