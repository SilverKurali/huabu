"""管理 Agent：自然语言 → 白名单提案 → 人工确认 → 服务端原子执行 → 审计。

**与画布助手（``routers/agent.py``）的差别是刻意的**：

| | 画布助手 | 管理 Agent |
|---|---|---|
| 执行位置 | 服务端出 operations，**浏览器**执行 | **服务端**执行 |
| 是否写业务配置 | 不写（只改画布） | 改价格/公告 |
| 扣谁的积分 | 创作钱包 | **不扣任何钱包**（管理动作不是创作消耗） |
| 审计 | 无 | 每条必落 `admin_action_audits` |

如果照搬"模型出操作、客户端执行"，等于把改价格的权限交给浏览器——
所以这里连"返回可执行操作"的形状都不提供，只提供"提案 + 一次性确认口令"。
"""

import json
import logging
import queue
import threading
import uuid
from datetime import datetime, timezone

from sqlalchemy import select

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..admin_actions import (
    ProposalError,
    build_prompt,
    confirm_proposal,
    create_proposal,
    current_notice,
    parse_llm_json,
    proposal_view,
    sanitized_catalog,
)
from ..admin_control_models import AdminAgentMessage, AdminAgentSession
from ..db import get_session
from ..deps import get_current_user
from ..keypool import pick_key
from ..model_lookup import resolve_model
from ..models import Model, Provider, User
from ..providers.base import build_provider

router = APIRouter(prefix="/api/admin/agent", tags=["admin-agent"])

logger = logging.getLogger(__name__)

#: 一次对话最多把多少条历史拼进 prompt（与画布助手一致，够用且各家兼容）
MAX_HISTORY = 6

#: 可以原样透给前端的上游错误码——都是本项目适配器自己产出的稳定字符串。
#: 不在表里的一律归成 agent_upstream_error：适配器的 error_code 有时直接来自供应商响应体，
#: 不能当作可信枚举用。
SAFE_UPSTREAM_CODES = frozenset(
    {
        "timeout",
        "rate_limited",
        "quota_exceeded",
        "auth_failed",
        "provider_error",
        "invalid_response",
        "content_filtered",
        "network_error",
    }
)

#: 上游失败给运营看的唯一文案。**绝不拼接 result.error_message**：
#: 各家适配器会把响应原文塞进去，里面可能有请求头回显、上游 URL 甚至密钥片段。
UPSTREAM_FAILED_MESSAGE = "管理助手调用模型失败，请稍后重试；若连续失败请检查所选供应商是否可用。"


def require_admin(user: User = Depends(get_current_user)) -> User:
    """见 ``routers/admin_console.require_admin`` 的同名说明。"""
    if user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "需要管理员权限"}
        )
    return user


class HistoryItem(BaseModel):
    role: str = "user"
    content: str = ""


class ChatIn(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    model_id: str = Field(min_length=1, max_length=128)
    history: list[HistoryItem] = Field(default_factory=list)
    #: R92：会话 id；空 = 开新会话。history 字段保留兼容（老前端），
    #: 但服务端有会话时以库里的消息为准——前端传回的上下文不可信。
    session_id: str | None = None


class ConfirmIn(BaseModel):
    confirm_token: str = ""


def _provider_for(session: Session, model: Model):
    """按模型所属供应商构造适配器（复用 Key 池轮换）。

    测试通过替换本模块的 ``_provider_for`` 注入假模型；生产路径与画布助手一致。
    """
    provider_row = session.get(Provider, model.provider_id) if model.provider_id else None
    if provider_row is None or not provider_row.enabled:
        raise HTTPException(
            status_code=400,
            detail={"code": "provider_unavailable", "message": "该模型的供应商未启用"},
        )
    key = pick_key(session, provider_row)
    return build_provider(provider_row.adapter, provider_row.base_url, key)


def _safe_upstream_detail(result) -> dict:
    """把上游失败翻译成"稳定码 + 固定文案"，不透传任何上游原文。"""
    code = getattr(result, "error_code", None)
    if not isinstance(code, str) or code not in SAFE_UPSTREAM_CODES:
        code = "agent_upstream_error"
    return {"code": code, "message": UPSTREAM_FAILED_MESSAGE}


def _resolve_text_model(session: Session, model_id: str) -> Model:
    """管理员选的必须是**已启用的文本模型**。

    这里用 ``resolve_model``（与既有后台一致，支持 uid 或 model_id）；
    目标是"选模型"而不是"改模型"，歧义时挑第一条可接受。
    真正改配置的目标必须在提案里用精确 uid 指定，那一层不接受歧义。
    """
    model = resolve_model(session, model_id)
    if model is None or not model.enabled:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "model_unavailable",
                "message": "所选模型不可用，请先在「模型与定价」里上架并启用一个文本模型",
            },
        )
    if model.kind != "text":
        raise HTTPException(
            status_code=400,
            detail={"code": "not_text_model", "message": "管理助手需要文本模型"},
        )
    return model


#: 一次 chat 里最多重入几次模型。查询协议是"模型说查什么 → 服务端查 →
#: 带数据再问一次"，1 次重入够覆盖"先查后答/先查后提案"；再多就是模型在
#: 兜圈子，直接把已有数据交给人，不让运营等一个死循环。
MAX_QUERY_ROUNDS = 2


def _format_query_result(data: dict) -> str:
    """查询结果 → 模型可读的紧凑文本。行数被 run_query 钳过，这里直接拼。"""
    lines = [" | ".join(str(c) for c in data["columns"])]
    for row in data["rows"]:
        lines.append(" | ".join("" if v is None else str(v) for v in row))
    if len(data["rows"]) == 0:
        lines.append("（查询结果为空）")
    head = f"查询 {data['name']} 的结果："
    if data.get("note"):
        head += f"（{data['note']}）"
    return head + "\n" + "\n".join(lines[: 1 + 60])


# ---------- R92 会话 ----------


def _own_session(session: Session, actor: User, session_id: str) -> AdminAgentSession:
    """按 id 取**本人**会话；不存在/别人的都按不存在处理（不泄漏存在性）。"""
    try:
        sid = uuid.UUID(session_id)
    except (TypeError, ValueError):
        raise HTTPException(404, detail={"code": "not_found", "message": "会话不存在"})
    row = session.get(AdminAgentSession, sid)
    if row is None or row.actor_id != actor.id:
        raise HTTPException(404, detail={"code": "not_found", "message": "会话不存在"})
    return row


def _session_history(session: Session, sid: uuid.UUID, limit: int = MAX_HISTORY) -> list[dict]:
    rows = list(
        session.scalars(
            select(AdminAgentMessage)
            .where(AdminAgentMessage.session_id == sid)
            .order_by(AdminAgentMessage.created_at.desc(), AdminAgentMessage.id.desc())
            .limit(limit)
        )
    )
    rows.reverse()  # 取尾部 limit 条后恢复时间正序
    return [{"role": r.role, "content": r.content} for r in rows]


def _record_messages(
    session: Session,
    sid: uuid.UUID,
    *,
    user_text: str,
    reply: str,
    data: dict | None,
) -> None:
    """一次对话落两条消息；查询表格存进 data_json，回看时表格不丢。"""
    session.add_all(
        [
            AdminAgentMessage(session_id=sid, role="user", content=user_text[:4000]),
            AdminAgentMessage(
                session_id=sid,
                role="assistant",
                content=reply,
                data_json=json.dumps(data, ensure_ascii=False) if data else None,
            ),
        ]
    )


def _touch_session(session: Session, sid: uuid.UUID) -> None:
    row = session.get(AdminAgentSession, sid)
    if row is not None:
        row.updated_at = datetime.now(timezone.utc)


@router.get("/sessions")
def list_sessions(
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> list[dict]:
    """当前管理员的会话列表（最近更新在前，只回概要不回消息体）。"""
    rows = list(
        session.scalars(
            select(AdminAgentSession)
            .where(AdminAgentSession.actor_id == admin.id)
            .order_by(AdminAgentSession.updated_at.desc())
            .limit(100)
        )
    )
    return [
        {
            "id": str(r.id),
            "title": r.title,
            "created_at": r.created_at.isoformat(),
            "updated_at": r.updated_at.isoformat(),
        }
        for r in rows
    ]


@router.get("/sessions/{session_id}/messages")
def session_messages(
    session_id: str,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    row = _own_session(session, admin, session_id)
    msgs = list(
        session.scalars(
            select(AdminAgentMessage)
            .where(AdminAgentMessage.session_id == row.id)
            .order_by(AdminAgentMessage.created_at, AdminAgentMessage.id)
        )
    )
    return {
        "id": str(row.id),
        "title": row.title,
        "messages": [
            {
                "role": m.role,
                "content": m.content,
                "data": json.loads(m.data_json) if m.data_json else None,
                "created_at": m.created_at.isoformat(),
            }
            for m in msgs
        ],
    }


@router.delete("/sessions/{session_id}", status_code=204)
def delete_session(
    session_id: str,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> None:
    """删除会话（连同消息）。提案/审计是独立留痕，不受影响。"""
    row = _own_session(session, admin, session_id)
    session.query(AdminAgentMessage).filter(
        AdminAgentMessage.session_id == row.id
    ).delete(synchronize_session=False)
    session.delete(row)
    session.commit()


def _sse(event: str, payload: dict) -> str:
    """一帧 SSE。``ensure_ascii=False``：中文原样进流，不膨胀成 \\uXXXX。"""
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _round_stream(provider, model_id: str, prompt: str):
    """把适配器「回调式增量」转成事件流；返回值是本轮最终的 ``GenResult``。

    ``stream_text`` 在回调里推增量，而回调里不能 yield，所以上游跑在 daemon 线程、
    增量进队列，本生成器边排队边发。上层保持「普通同步生成器」，不用把整条
    业务链改成 async —— 事务边界、会话落库都还是原来的顺序代码。
    """
    q: queue.Queue = queue.Queue()
    box: dict = {}

    def worker() -> None:
        try:
            box["result"] = provider.stream_text(
                model_id, prompt, lambda piece: q.put(("delta", piece))
            )
        except BaseException as exc:  # noqa: BLE001 —— 交回主线程再抛，保留原始栈
            box["error"] = exc
        finally:
            q.put(("end", None))

    thread = threading.Thread(target=worker, name="admin-agent-stream", daemon=True)
    thread.start()
    while True:
        kind, payload = q.get()
        if kind == "end":
            break
        yield "delta", {"text": payload}
    thread.join()
    if "error" in box:
        raise box["error"]
    return box["result"]


def _chat_events(session: Session, admin: User, body: ChatIn):
    """一次管理对话的事件流：session / round_start / delta / tool / round_end / done。

    **这是唯一的业务实现**：非流式 ``POST /chat`` 只是把这里抽干后取 ``done``，
    所以两条入口的权限、事务边界、查询轮次、提案逻辑不可能走偏。

    事件约定：
    - ``session``：会话 id 一建好就发，前端可以立刻挂历史
    - ``round_start`` / ``delta`` / ``round_end``：一轮模型调用的开始、增量、结束；
      ``round_end.kind == "tool"`` 表示这一轮的文本是模型内部的查询 JSON，
      **不是给人看的**，前端必须丢弃本轮已显示的增量
    - ``tool``：服务端执行了一条白名单查询（ok=False 表示查询失败、已让模型重试）
    - ``done``：与非流式响应同形的最终结果，之后流结束
    """
    model = _resolve_text_model(session, body.model_id)

    # R92 会话：带 session_id 就续聊（history 以库里的为准，前端传的不算数）；
    # 不带就开新会话，首条消息截断当标题。会话行在第一个事务里建好，
    # 后面网络调用期间不持有它的事务。
    convo: AdminAgentSession | None = None
    if body.session_id:
        convo = _own_session(session, admin, body.session_id)
    else:
        convo = AdminAgentSession(
            actor_id=admin.id,
            title=body.message.strip().replace("\n", " ")[:60] or "新对话",
        )
        session.add(convo)
        session.flush()
    convo_id = convo.id

    catalog = sanitized_catalog(session)
    notice = current_notice(session)
    history = _session_history(session, convo_id) or [
        h.model_dump() for h in body.history[-MAX_HISTORY:]
    ]

    provider = _provider_for(session, model)

    # 到这里为止要读的东西（模型、供应商、Key、目录、公告）全部读完了。
    # 先结束当前事务再去打网络：否则一个动辄十几秒的上游调用会一直挂着一个读事务
    # （PG 上就是一条 open transaction，压住 vacuum 并让后续写入排队）。
    # 与 worker.py "短事务、网络调用期间不持锁" 的做法保持一致。
    session.commit()

    yield "session", {"session_id": str(convo_id), "streamed": _can_stream(provider)}

    prompt = build_prompt(body.message, history, catalog, notice)
    data: dict | None = None
    parsed: dict | None = None
    last_text = ""

    for round_no in range(MAX_QUERY_ROUNDS + 1):
        yield "round_start", {"round": round_no}
        # 适配器支持流式就边收边发；不支持就整段当一帧发，前端只有一条路径。
        if _can_stream(provider):
            result = yield from _round_stream(provider, model.id, prompt)
            if result.status != "succeeded" and result.error_code in {
                "provider_empty",
                "provider_bad_response",
            }:
                # 有些网关无视 stream:true，只回一段完整 JSON（解析不出增量）。
                # 退回非流式再问一次：用户最多觉得"这次没逐字出"，而不是直接失败。
                result = provider.generate_text(model=model.id, prompt=prompt)
                if result.status == "succeeded" and result.text:
                    yield "delta", {"text": result.text}
        else:
            result = provider.generate_text(model=model.id, prompt=prompt)
            if result.status == "succeeded" and result.text:
                yield "delta", {"text": result.text}
        if result.status != "succeeded" or not result.text:
            # 上游失败：若这是本次新建的会话则撤掉，否则列表里会留下
            # 一个永远没有回复的空会话（实测抓到过）。
            if not body.session_id:
                session.query(AdminAgentMessage).filter(
                    AdminAgentMessage.session_id == convo_id
                ).delete(synchronize_session=False)
                session.delete(convo)
                session.commit()
            raise HTTPException(status_code=502, detail=_safe_upstream_detail(result))
        last_text = result.text
        parsed = parse_llm_json(result.text)
        if parsed is None:
            yield "round_end", {"round": round_no, "kind": "answer"}
            break
        tool = str(parsed.get("tool") or "")
        if not tool.startswith("query."):
            yield "round_end", {"round": round_no, "kind": "answer"}
            break
        # 这一轮的文本是内部查询 JSON：告诉前端把刚刚流出去的增量扔掉。
        yield "round_end", {"round": round_no, "kind": "tool"}

        # 查询：执行 → 数据拼回 prompt → 下一轮让模型基于真实数据回答
        from ..admin_queries import QueryError, run_query

        try:
            data = run_query(session, tool[len("query.") :], parsed.get("args") or {})
        except QueryError as exc:
            data = None
            yield "tool", {"tool": tool, "ok": False}
            prompt = (
                prompt
                + f"\n\n你要求的查询 {tool} 失败：{exc.message}。"
                + "请改用列表里的查询名与参数重试，或用 tool=none 向运营说明查不到。\n"
            )
            continue
        session.commit()  # 释放查询开的事务，再去打网络
        yield "tool", {"tool": tool, "ok": True}
        prompt = prompt + "\n\n" + _format_query_result(data) + (
            "\n请基于上面的真实数据回答运营的问题"
            "（如果数据已足够支撑一个修改提案，现在就输出对应修改工具）。\n"
        )

    if parsed is None:
        # 解析失败也把模型原话给人看，但不生成提案
        _record_messages(
            session, convo_id, user_text=body.message, reply=last_text.strip()[:4000], data=data
        )
        _touch_session(session, convo_id)
        session.commit()
        yield "done", {
            "session_id": str(convo_id),
            "reply": last_text.strip()[:800],
            "proposal": None,
            "data": data,
            "rejected": {"code": "unparsable", "message": "模型的回答不是可执行的结构，未做任何修改"},
        }
        return

    reply = str(parsed.get("reply") or "").strip()[:800] or "已收到。"
    try:
        proposal = create_proposal(
            session,
            actor=admin,
            request_text=body.message,
            model_id=model.id,
            tool_output=parsed,
        )
    except ProposalError as exc:
        session.rollback()
        _record_messages(session, convo_id, user_text=body.message, reply=reply, data=data)
        _touch_session(session, convo_id)
        session.commit()
        yield "done", {
            "session_id": str(convo_id),
            "reply": reply,
            "proposal": None,
            "data": data,
            "rejected": {"code": exc.code, "message": exc.message},
        }
        return

    if proposal is None:
        _record_messages(session, convo_id, user_text=body.message, reply=reply, data=data)
        _touch_session(session, convo_id)
        session.commit()  # 只落会话消息；没有业务写
        yield "done", {
            "session_id": str(convo_id),
            "reply": reply,
            "proposal": None,
            "data": data,
        }
        return

    payload = {
        "id": str(proposal.id),
        "confirm_token": proposal.confirm_token,
        "expires_at": proposal.expires_at.isoformat(),
        "summary": proposal.summary,
        "changes": json.loads(proposal.changes_json),
    }
    _record_messages(session, convo_id, user_text=body.message, reply=reply, data=data)
    _touch_session(session, convo_id)
    session.commit()
    yield "done", {
        "session_id": str(convo_id),
        "reply": reply,
        "proposal": payload,
        "data": data,
    }


def _can_stream(provider) -> bool:
    """适配器有没有流式文本能力。没有不是错，只是慢慢出字。"""
    return callable(getattr(provider, "stream_text", None))


@router.post("/chat")
def chat(
    body: ChatIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """只产出提案与查询结果，**不写任何业务配置**。

    响应形状：``{reply, proposal, data}``。``proposal`` 为 null 表示这句话不改东西；
    ``data`` 是查询工具带回的表格（前端渲染成表格给运营看原文）。

    查询协议（R91）：模型第一轮输出 ``{"tool":"query.xxx"}`` → 服务端执行白名单
    查询 → 把真实数据拼回 prompt 再调一次模型，让它基于数据说话/出提案。
    上限 MAX_QUERY_ROUNDS 轮，超了就把已有数据直接交给人。

    实现上就是 ``_chat_events`` 抽干取 ``done``：流式与非流式**同一套逻辑**，
    区别只在要不要把中间事件发出去。
    """
    for event, payload in _chat_events(session, admin, body):
        if event == "done":
            return payload
    # 生成器保证最后一个事件是 done；走到这里说明代码被改坏了，别静默返回空对象。
    raise HTTPException(
        status_code=500, detail={"code": "agent_error", "message": "对话没有产出结果"}
    )


@router.post("/chat/stream")
def chat_stream(
    body: ChatIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """与 ``POST /chat`` 完全同逻辑，只是把过程发成 SSE：首字早，长回答不用干等。

    鉴权/参数错误照常在**响应头之前**失败（401/403/422 普通 JSON）；
    一旦开始推流，中途出错只能用 ``event: error`` 告诉前端，HTTP 状态留在 200。
    """

    def gen():
        try:
            for event, payload in _chat_events(session, admin, body):
                yield _sse(event, payload)
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            yield _sse(
                "error",
                {
                    "code": str(detail.get("code") or "agent_error"),
                    "message": str(detail.get("message") or "管理助手调用失败，请稍后重试。"),
                },
            )
        except Exception:  # noqa: BLE001 —— 流已开始，只能把错误发进流里
            logger.exception("admin agent stream failed")
            yield _sse(
                "error",
                {"code": "agent_error", "message": "服务端处理失败，请重试。"},
            )

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            # 前面若有 nginx，让它别攒满缓冲再吐（否则"流式"变一次性）
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/proposals/{proposal_id}/confirm")
def confirm(
    proposal_id: uuid.UUID,
    body: ConfirmIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    try:
        return confirm_proposal(
            session,
            actor=admin,
            proposal_id=proposal_id,
            confirm_token=body.confirm_token,
        )
    except ProposalError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": exc.message}
        )


@router.get("/proposals/{proposal_id}")
def get_proposal(
    proposal_id: uuid.UUID,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    try:
        return proposal_view(session, admin, proposal_id)
    except ProposalError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": exc.message}
        )
