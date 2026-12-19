"""画布 Agent：用对话的方式让 AI 帮你搭节点流程。

设计取舍：不用 function calling，而是让模型输出一段严格 JSON。
原因是我们支持十几家供应商（OpenAI 兼容 / Anthropic / Sapiens 等），
各家工具调用的格式都不一样，而"输出 JSON"是所有模型都能做到的。
"""

import json
import re
import uuid
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..agent_tools import (
    DETAIL_GROUPS,
    OP_CATALOG,
    AssetOpError,
    WebFetchError,
    clean_ops,
    delete_asset,
    fetch_url,
    restore_asset,
    select_detail_groups,
)
from ..db import get_session
from ..keypool import pick_key
from ..model_lookup import resolve_model
from ..models import Ledger, Model, Provider, User
from ..providers.base import build_provider
from ..storyboard_split import (
    FAILED_MESSAGES as SPLIT_FAILED_MESSAGES,
    StoryboardSplitIn,
    StoryboardSplitOut,
    SplitOutputError,
    build_prompt as build_split_prompt,
    parse_shots,
)
from .. import settlement, tx, wallet as freewallet
from ..ledger import InsufficientCredits, charge_task_supplement, consume, refund
from ..tx import AccountInDebt, assert_not_in_debt
from ..voices import voices_for
from .auth import get_current_user

router = APIRouter(prefix="/api/agent", tags=["agent"])

# 允许 Agent 做的操作
OP_SCHEMA = """{
  "reply": "给用户看的中文说明，1-3 句，说清你搭了什么",
  "operations": [
    {"op": "add_node", "id": "t1", "kind": "text", "title": "广告脚本", "prompt": "写一段 15 秒口播文案", "x": 100, "y": 100, "model_id": "可选"},
    {"op": "add_node", "id": "i1", "kind": "image", "title": "主视觉", "prompt": "产品特写，暖光", "x": 600, "y": 100, "model_id": "可选"},
    {"op": "connect", "source": "t1", "target": "i1"},
    {"op": "set_prompt", "id": "t1", "prompt": "新的提示词"},
    {"op": "set_model", "id": "i1", "model_id": "模型uid"},
    {"op": "run", "ids": ["t1", "i1"]}
  ]
}"""

SYSTEM_RULES = """你是一个 AI 画布助手，帮用户把想法变成可执行的节点流程。

规则：
1. 只输出 JSON，不要 markdown 代码块，不要解释文字。
2. 节点类型只有这九种，不要发明：text 文本(写文案/脚本)、image 图片(文生图，连上游图＝图生图)、
   video 视频、audio 配音、transcribe 音频转文字、edit 智能剪辑(剪拼上游视频)、
   script 剧本正文、director 导演台(按剧本拆镜头)、character 角色卡(只有设定，不产出内容)
3. 连线上游 → 下游：图片连文本＝看图写文案；文本连图片＝文字当提示词参考。
4. 每个节点要有 prompt（transcribe 除外）和 model_id。
5. 布局：同列 x 相同、y 间隔 480；按流程从左到右，x 间隔 450。
6. 优先用免费模型（倍率 0），除非用户明确要求更高质量。
7. 一次别建超过 8 个节点，先搭最小可跑通的链路。
8. 只提问不动画布时，operations 返回空数组。"""


class HistoryItem(BaseModel):
    role: str  # user / assistant
    content: str


class CanvasNodeBrief(BaseModel):
    id: str
    kind: str
    title: str
    prompt: str | None = None


class AgentIn(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    model_id: str
    history: list[HistoryItem] = Field(default_factory=list, max_length=20)
    nodes: list[CanvasNodeBrief] = Field(default_factory=list, max_length=100)
    # 用户用 @ 明确点名的节点，提示词里标出来让模型重点参考
    referenced_ids: list[str] = Field(default_factory=list, max_length=20)
    # 用户附上的图片（素材库 asset id），让 Agent 真的能看到图
    image_asset_ids: list[str] = Field(default_factory=list, max_length=4)
    #: 上一轮工具 op 的执行结果（前端执行画布/素材、服务端执行 web_fetch）
    tool_results: list[dict[str, Any]] = Field(default_factory=list, max_length=8)
    #: 已经用掉几轮工具（0 开始）。到上限后服务端丢弃工具类 op，防无限自问自答
    tool_round: int = Field(default=0, ge=0, le=2)
    #: 已经连续追问几轮（0 开始）。第 4 次 ask_user 会被丢弃，用户不答也要能继续
    ask_round: int = Field(default=0, ge=0, le=3)


class AgentOut(BaseModel):
    reply: str
    operations: list[dict[str, Any]] = []
    raw: str | None = None
    #: 本次对话走的钱包（paid/free）与扣费摘要
    wallet: str = "paid"
    paid_credits_left: int = 0
    free_credits_left: int = 0
    credit_cost: int = 0
    billing: dict[str, Any] | None = None
    #: 服务端已执行的工具结果（目前只有 web_fetch）；前端要把自己的结果一起回灌
    tool_results: list[dict[str, Any]] = []
    #: 被拒的操作及原因（模型想干但越界/不合法），前端要展示出来
    dropped_ops: list[dict[str, str]] = []
    #: 本轮结束后前端应带上 tool_round+1 再发一次（=0 表示没有工具 op，不必再发）
    next_tool_round: int = 0


def _available_models(session: Session) -> list[dict]:
    """给 Agent 看的模型清单。

    提示词里塞几十个模型会让推理模型想很久（实测 3 分钟跑不完），
    所以只给免费的和最便宜的几个，够它选就行。
    """
    out = []
    per_kind: dict[str, int] = {}
    rows = session.scalars(
        select(Model)
        .where(Model.enabled.is_(True))
        .order_by(Model.is_free.desc(), Model.credit_rate, Model.kind)
    )
    for m in rows:
        # 每类最多 6 个，避免提示词过长
        if per_kind.get(m.kind, 0) >= 6:
            continue
        per_kind[m.kind] = per_kind.get(m.kind, 0) + 1
        out.append(
            {
                "uid": str(m.uid),
                "id": m.id,
                "name": m.display_name,
                "kind": m.kind,
                "credits": m.credit_rate,
                "free": bool(m.is_free or m.credit_rate == 0),
                "can_read_image": bool(m.supports_image_input),
                "can_use_reference": bool(m.supports_reference),
                "voices": [v["id"] for v in voices_for(m.id)],
            }
        )
    return out


def _build_prompt(body: AgentIn, models: list[dict], image_count: int = 0) -> str:
    ref = set(body.referenced_ids)
    lines = []
    for n in body.nodes:
        mark = " ★用户点名" if n.id in ref else ""
        prompt = f"：{(n.prompt or '')[:40]}" if n.prompt else ""
        lines.append(f"- {n.id} [{n.kind}] {n.title}{prompt}{mark}")
    canvas = "\n".join(lines) or "（空画布）"

    if ref:
        canvas += (
            "\n\n用户用 @ 点名了上面标 ★ 的节点，"
            "如果需求涉及这些节点，优先修改它们，不要另建重复节点。"
        )
    model_lines = "\n".join(
        f"- {m['uid']} | {m['kind']} | {m['name']} | {m['credits']}积分"
        + ("（免费）" if m["free"] else "")
        + (" | 可读图" if m["can_read_image"] else "")
        + (" | 可用参考图" if m["can_use_reference"] else "")
        for m in models
    )
    img_note = (
        f"\n\n用户附上了 {image_count} 张图片，请先看清图片内容再规划；"
        "如果用户让你参考图片风格，在节点提示词里把看到的具体风格写进去。"
        if image_count
        else ""
    )
    # 新增能力：目录常驻（约 690 字符），参数细节按用户消息分组追加。
    # 实测见 `ops.py` 的 `MAX_DETAIL_GROUPS`：典型需求常驻 687 + 一组 150 上下，
    # 约 1140 tokens（老提示词同画布 754）——所以最多只追加 1 组。
    # 读组永远注入 —— 实测「帮我把第二镜改一下」这类话一个关键词都不含，
    # 而 Agent 看不见画布就什么也做不了。
    detail = "\n\n".join(DETAIL_GROUPS[g] for g in select_detail_groups(body.message))
    tool_note = _tool_results_note(body.tool_results)
    return f"""{SYSTEM_RULES}{img_note}

当前画布节点：
{canvas}

可用模型（格式：uid | 类型 | 名称 | 积分）：
{model_lines}

输出格式必须是：
{OP_SCHEMA}

还可以用这些 op（参数名用下划线，带 ? 的可选）：
{OP_CATALOG}

{detail}{tool_note}

用户说：{body.message}"""


#: 回灌给模型的单条工具结果上限（字符）：一轮 8 条 × 2000 也才 1.6 万字符
MAX_TOOL_RESULT_CHARS = 2000


def _tool_results_note(results: list[dict[str, Any]]) -> str:
    """把上一轮的工具结果拼成提示词片段。

    工具结果由**前端**（画布/素材）或**服务端**（web_fetch）执行后随下一次请求回灌，
    所以这里是纯文本注入 —— 仍然没有任何 function calling。
    """
    if not results:
        return ""
    lines: list[str] = []
    for item in results[:8]:
        if not isinstance(item, dict):
            continue
        tool = str(item.get("tool") or "?")[:32]
        ok = bool(item.get("ok"))
        summary = str(item.get("summary") or "")[:MAX_TOOL_RESULT_CHARS]
        lines.append(f"- {tool} {'成功' if ok else '失败'}：{summary}")
    if not lines:
        return ""
    return (
        "\n\n上一轮操作的结果（真实数据，直接据此回答，不要重复调用同样的操作）：\n"
        + "\n".join(lines)
    )


def _extract_json(text: str) -> dict | None:
    """模型经常裹一层 ```json，或前后带解释，这里尽量抠出 JSON。"""
    t = text.strip()
    # 去掉 markdown 代码块
    t = re.sub(r"^```(?:json)?\s*", "", t)
    t = re.sub(r"\s*```$", "", t)
    try:
        return json.loads(t)
    except ValueError:
        pass
    # 退而求其次：找第一个 { 到最后一个 }
    start, end = t.find("{"), t.rfind("}")
    if start >= 0 and end > start:
        try:
            return json.loads(t[start : end + 1])
        except ValueError:
            return None
    return None


def _provider_for(session: Session, model: Model):
    """按模型所属供应商构造适配器（复用 Key 池轮换）。"""
    provider_row = session.get(Provider, model.provider_id) if model.provider_id else None
    if provider_row is None or not provider_row.enabled:
        raise HTTPException(
            status_code=400,
            detail={"code": "provider_unavailable", "message": "该模型的供应商未启用"},
        )
    key = pick_key(session, provider_row)
    return build_provider(provider_row.adapter, provider_row.base_url, key)


def _settle_agent(session, user_id, snapshot, channel, ref_id, prepaid, usage) -> tuple[dict | None, int]:
    """付费 token 模型按冻结快照结算（多退少补，补扣可为负）；免费/固定价不动。"""
    if channel != freewallet.WALLET_PAID or snapshot is None or snapshot.get("mode") != "metered":
        return None, prepaid
    parsed = settlement.parse_usage(usage)
    if parsed is None:
        return {"settlement": "usage_unavailable", "prepaid": prepaid, "charged": prepaid,
                "warning": "供应商没有返回可用的 token 用量，按预扣结算"}, prepaid

    actual = settlement.price_from_snapshot(snapshot, parsed)
    user = session.get(User, user_id)
    if actual == prepaid:
        return {"settlement": "settled", "prepaid": prepaid, "actual": actual, "charged": prepaid}, prepaid
    if actual < prepaid:
        refund(session, user, prepaid - actual, "agent", ref_id)
        session.commit()
        return {"settlement": "refunded", "prepaid": prepaid, "actual": actual,
                "charged": actual, "refunded": prepaid - actual}, actual

    charge_task_supplement(session, user, actual - prepaid, "agent", ref_id)
    session.commit()
    balance = freewallet.paid_balance(session, user_id)
    warning = None
    if balance < 0:
        warning = (f"本次按实际用量结算 {actual} 积分（预扣 {prepaid}），"
                   f"本次结算后余额 {balance}，欠 {-balance} 积分；充值后恢复生成。")
    return {"settlement": "charged_extra", "prepaid": prepaid, "actual": actual,
            "charged": actual, "extra_charged": actual - prepaid, "warning": warning}, actual


@dataclass
class _Charge:
    """一次 Agent 文本调用已经落地的预扣（含退款所需的原钱包/原日期桶）。

    只由 `_begin_agent_charge` 构造；`refund_original()` 是**唯一**的失败退款路径，
    免费通道只回原日期桶，付费通道按原 ref 幂等退款。
    """

    session: Session
    user_id: uuid.UUID
    model: Model
    channel: str
    ref_id: str
    prepaid: int
    snapshot: dict | None
    free_bucket: str | None

    def refund_original(self) -> None:
        """失败/异常：退回到本次扣费的原钱包（免费只回原日期桶）。"""
        if self.prepaid <= 0:
            return
        if self.channel == freewallet.WALLET_FREE:
            freewallet.refund_free(
                self.session, self.user_id, self.prepaid, "agent", self.ref_id, self.free_bucket
            )
        else:
            refund(
                self.session,
                self.session.get(User, self.user_id),
                self.prepaid,
                "agent",
                self.ref_id,
            )
        self.session.commit()


def _begin_agent_charge(session: Session, user: User, model: Model) -> _Charge:
    """校验通过后的预扣：免费走日期桶、付费走可欠款钱包（欠款拒付）。

    与旧 /chat 完全同一套顺序与错误码；新接口只是复用，不另建一套账务。
    """
    freewallet.materialize_today(session, user.id)
    session.commit()
    channel = freewallet.WALLET_FREE if model.is_free else freewallet.WALLET_PAID
    ref_id = uuid.uuid4().hex
    snapshot = settlement.billing_snapshot(model) if model.kind == "text" else {"mode": "fixed"}
    free_bucket: str | None = None
    prepaid = 0
    if channel == freewallet.WALLET_FREE:
        day = freewallet.active_day()
        if day is None:
            raise HTTPException(
                status_code=402,
                detail={
                    "code": "free_quota_unavailable",
                    "message": (
                        f"每日免费额度在早上 {freewallet.grant_hour():02d}:00 发放、次日 00:00 失效；"
                        "现在还没有可用额度"
                    ),
                },
            )
        free_bucket = day.isoformat()
        prepaid = max(1, int(getattr(model, "free_credit_rate", 1) or 1))
        snapshot = settlement.free_billing_snapshot(model)
        try:
            freewallet.charge_free(session, user.id, prepaid, "agent", ref_id)
        except freewallet.FreeQuotaUnavailable:
            session.rollback()
            raise HTTPException(status_code=402, detail={
                "code": "free_quota_unavailable",
                "message": (
                    f"每日免费额度在早上 {freewallet.grant_hour():02d}:00 发放、次日 00:00 失效；"
                    "现在还没有可用额度"
                ),
            })
        except freewallet.InsufficientFreeCredits:
            # 免费额度用尽：改用付费钱包，单价 = 原免费单价 × 0.5（至少 1 分）。
            # 失败退款会按 channel=paid 退到付费钱包（见 _Charge.refund_original）。
            fallback = freewallet.free_fallback_cost(prepaid)
            try:
                assert_not_in_debt(session, user.id)
            except AccountInDebt as exc:
                session.rollback()
                raise HTTPException(status_code=402, detail={
                    "code": "account_in_debt",
                    "message": f"账户欠 {abs(exc.balance)} 积分，充值后可继续使用画布助手",
                }) from exc
            try:
                consume(session, user, fallback, "agent", ref_id)
            except InsufficientCredits as exc:
                session.rollback()
                raise HTTPException(status_code=402, detail={
                    "code": "insufficient_credits",
                    "message": (
                        f"今日免费额度已用完，付费积分兜底需要 {fallback} 积分"
                        f"（原免费 {prepaid} 的 0.5 倍），当前 {exc.balance}"
                    ),
                }) from exc
            channel = freewallet.WALLET_PAID
            prepaid = fallback
            snapshot = settlement.free_fallback_snapshot(model, fallback)
            free_bucket = None
    else:
        # 付费通道：欠款拒付；预扣在短写事务里完成，随后释放锁再联网
        try:
            tx.ensure_write_transaction(session)
            assert_not_in_debt(session, user.id)
        except AccountInDebt as exc:
            session.rollback()
            raise HTTPException(status_code=402, detail={
                "code": "account_in_debt",
                "message": f"账户欠 {abs(exc.balance)} 积分，充值后可继续使用画布助手",
            })
        prepaid = int(model.credit_rate or 0)
        if prepaid > 0:
            try:
                consume(session, user, prepaid, "agent", ref_id)
            except InsufficientCredits as exc:
                session.rollback()
                raise HTTPException(status_code=402, detail={
                    "code": "insufficient_credits",
                    "message": f"积分不足，需要 {exc.required}，当前 {exc.balance}",
                })
    session.commit()
    return _Charge(
        session=session,
        user_id=user.id,
        model=model,
        channel=channel,
        ref_id=ref_id,
        prepaid=prepaid,
        snapshot=snapshot,
        free_bucket=free_bucket,
    )


def _call_text(charge: _Charge, prompt: str, images: list[bytes], *, safe_error: bool = False):
    """调用一次文本模型（绝不自动重试）；任何失败都先退回本次预扣再抛错。

    `safe_error=True` 时对外文案固定：供应商异常里可能带 URL/密钥，绝不透传。
    """
    try:
        provider = _provider_for(charge.session, charge.model)
        result = provider.generate_text(
            model=charge.model.id, prompt=prompt, reference_images=images or None
        )
    except HTTPException:
        charge.refund_original()  # 供应商未配置等已知失败：退款后原样抛出
        raise
    except Exception as exc:
        charge.refund_original()
        message = (
            "模型调用失败，本次调用未计费（预扣已退回）；可以换一个文本模型再试"
            if safe_error
            else f"模型调用失败：{str(exc)[:120]}"
        )
        raise HTTPException(
            status_code=502,
            detail={"code": "provider_error", "message": message},
        ) from exc
    if result.status != "succeeded" or not result.text:
        charge.refund_original()
        raise HTTPException(
            status_code=502,
            detail=(
                {"code": "agent_failed", "message": "模型没有返回可用内容，本次调用未计费（预扣已退回）"}
                if safe_error
                else {
                    "code": result.error_code or "agent_failed",
                    "message": result.error_message or "模型没有返回内容",
                }
            ),
        )
    return result


def _settle_with_recovery(charge: _Charge, usage) -> tuple[dict | None, int]:
    """按用量结算；结算写库异常以**账本**为准，绝不重复退款/覆盖已入账结果。"""
    try:
        return _settle_agent(
            charge.session,
            charge.user_id,
            charge.snapshot,
            charge.channel,
            charge.ref_id,
            charge.prepaid,
            usage,
        )
    except Exception:
        # 结算写库失败分两种：真的没写进去（回滚后退预扣），
        # 或者"已提交但确认丢了"（库里有本次 ref 的结算流水）。
        session = charge.session
        session.rollback()
        rows = session.scalars(
            select(Ledger).where(Ledger.ref_type == "agent", Ledger.ref_id == charge.ref_id)
        ).all()
        settled = [r for r in rows if r.kind in ("adjust", "refund")]
        if settled:
            net = -sum(r.amount for r in rows if r.kind in ("consume", "adjust", "refund"))
            return (
                {"settlement": "charged", "prepaid": charge.prepaid, "charged": net,
                 "warning": "结算确认丢失，已按账本实际入账处理"},
                net,
            )
        charge.refund_original()
        return (
            {"settlement": "settlement_failed", "prepaid": charge.prepaid, "charged": 0,
             "warning": "结算失败，本次费用已退回"},
            0,
        )


def _agent_out(
    session,
    user_id,
    channel,
    prepaid,
    charged,
    billing,
    *,
    reply,
    operations,
    raw,
    tool_results: list[dict[str, Any]] | None = None,
    dropped_ops: list[dict[str, str]] | None = None,
    next_tool_round: int = 0,
) -> AgentOut:
    return AgentOut(
        reply=reply,
        operations=operations,
        raw=raw,
        wallet=channel,
        paid_credits_left=freewallet.paid_balance(session, user_id),
        free_credits_left=freewallet.user_free_credits(session, user_id),
        credit_cost=int(charged or 0),
        billing=billing,
        tool_results=tool_results or [],
        dropped_ops=dropped_ops or [],
        next_tool_round=next_tool_round,
    )


def _exec_server_tools(ops: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """执行**服务端**负责的工具 op（目前只有 ``web_fetch``）。

    画布类、素材类、ask_user 由前端执行后随下一次请求回灌；这里只做必须放在
    服务端的部分：联网。失败不抛 500 —— 失败也是一种工具结果，让模型知道
    "这个网址抓不到"，它才能换个办法或直接告诉用户。
    """
    results: list[dict[str, Any]] = []
    for op in ops:
        if op.get("op") != "web_fetch":
            continue
        url = str(op.get("url") or "")
        try:
            fetched = fetch_url(url)
        except WebFetchError as exc:
            results.append(
                {"tool": "web_fetch", "op_id": op.get("op_id"), "ok": False,
                 "summary": exc.reason, "url": url}
            )
            continue
        except Exception:  # 兜底：任何意外都不该让整轮对话失败
            results.append(
                {"tool": "web_fetch", "op_id": op.get("op_id"), "ok": False,
                 "summary": "抓取失败，请换一个网址或改用用户提供的资料", "url": url}
            )
            continue
        head = f"《{fetched.title}》\n" if fetched.title else ""
        results.append(
            {
                "tool": "web_fetch",
                "op_id": op.get("op_id"),
                "ok": True,
                "url": url,
                "final_url": fetched.final_url,
                "summary": (head + fetched.text)[:MAX_TOOL_RESULT_CHARS],
                "truncated": fetched.truncated,
            }
        )
    return results


@router.post("/chat", response_model=AgentOut)
def chat(
    body: AgentIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> AgentOut:
    model = resolve_model(session, body.model_id)
    if model is None or not model.enabled:
        raise HTTPException(status_code=400, detail={"code": "model_unavailable", "message": "模型不可用"})
    if model.kind != "text":
        raise HTTPException(
            status_code=400,
            detail={"code": "need_text_model", "message": "画布助手需要文本模型"},
        )

    # 先做完所有输入校验（模型能力、图片归属/存在），校验失败绝不扣费
    images: list[bytes] = []
    if body.image_asset_ids:
        if not model.supports_image_input:
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "need_vision_model",
                    "message": f"{model.display_name} 不支持读图，请换一个多模态模型",
                },
            )
        from ..models import Asset
        from ..storage import asset_path

        for aid in body.image_asset_ids[:4]:
            try:
                asset = session.get(Asset, uuid.UUID(aid))
            except (ValueError, TypeError):
                continue
            if asset is None or (asset.owner_id != user.id and user.role != "admin"):
                raise HTTPException(
                    status_code=403,
                    detail={"code": "forbidden", "message": "无权引用该图片"},
                )
            path = asset_path(asset.storage_key)
            if not path.is_file():
                raise HTTPException(
                    status_code=400,
                    detail={"code": "missing_asset", "message": "引用图片已丢失，请重新选择"},
                )
            images.append(path.read_bytes())

    charge = _begin_agent_charge(session, user, model)
    prompt = _build_prompt(body, _available_models(session), len(images))

    # 把历史拼进 prompt（简单拼接，够用且各家兼容）
    if body.history:
        hist = "\n".join(f"{h.role}：{h.content[:300]}" for h in body.history[-6:])
        prompt = f"之前的对话：\n{hist}\n\n{prompt}"

    result = _call_text(charge, prompt, images)
    billing, charged = _settle_with_recovery(charge, result.usage)

    parsed = _extract_json(result.text)
    if not isinstance(parsed, dict):
        # 合法但不是对象（[] / 42 / true）：按"只回了文本"处理，不崩、不丢内容
        # 解析失败也把原文给前端，用户至少能看到模型说了什么
        return _agent_out(session, user.id, charge.channel, charge.prepaid, charged, billing,
                          reply=result.text.strip()[:800], operations=[], raw=result.text)

    ops = parsed.get("operations")
    if not isinstance(ops, list):
        ops = []
    # 只放行已知操作：老 5 个原样透传（行为不变），新 op 逐字段校验边界，
    # 越界/不合法的丢弃并记原因回给前端展示（绝不静默吞掉）。
    clean, dropped = clean_ops(ops, tool_round=body.tool_round, ask_round=body.ask_round)
    tool_results = _exec_server_tools(clean)
    has_tool_op = any(o.get("op") in ("web_fetch", "asset_operator", "ask_user") for o in clean)
    next_round = body.tool_round + 1 if has_tool_op else 0

    return _agent_out(
        session, user.id, charge.channel, charge.prepaid, charged, billing,
        reply=str(parsed.get("reply") or "已按你的要求调整画布").strip()[:800],
        operations=clean,
        raw=result.text,
        tool_results=tool_results,
        dropped_ops=dropped,
        next_tool_round=next_round,
    )


def _text_model_by_uid(session: Session, ref: str) -> Model:
    """新接口只认 models.uid（UUID），绝不退回"同 id 的另一条挂载"。

    旧 /chat 仍走 `resolve_model`（兼容非 uid 的历史客户端）；这里更严：
    同一模型 id 可能挂在多个供应商下，价格/通道都不同，选错就是错的钱包。
    """
    try:
        uid = uuid.UUID(ref)
    except (ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_model_id", "message": "模型标识必须是模型目录里的 uid（UUID）"},
        ) from exc
    model = session.get(Model, uid)
    if model is None or not model.enabled:
        raise HTTPException(
            status_code=400, detail={"code": "model_unavailable", "message": "模型不可用"}
        )
    if model.kind != "text":
        raise HTTPException(
            status_code=400,
            detail={"code": "need_text_model", "message": "AI 自动拆镜需要文本模型"},
        )
    return model


# ---------- 素材删除（Agent 唯一会动用户文件的地方） ----------

#: Agent 请求删素材的入参。
#:
#: ``confirm`` **必须是用户点出来的**：前端在确认卡上点击后才发这条请求。
#: 模型自己在 JSON 里写的 ``confirm:true`` 不会走到这里 —— ``asset_operator``
#: 的 delete 只产出一张待确认卡（见 ``AgentPanel``），服务端不认模型的话。
class AssetDeleteIn(BaseModel):
    asset_id: str = Field(min_length=1, max_length=64)
    confirm: bool = False


class AssetDeleteOut(BaseModel):
    ok: bool
    id: str
    label: str
    file_trashed: bool
    restorable: bool


class AssetRestoreIn(BaseModel):
    asset_id: str = Field(min_length=1, max_length=64)


class AssetRestoreOut(BaseModel):
    ok: bool
    id: str


@router.post("/asset/delete", response_model=AssetDeleteOut)
def agent_asset_delete(
    body: AssetDeleteIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> AssetDeleteOut:
    """删除一个素材（快照 + 挪进暂存区，可 restore 回来）。

    这条路由不收费：它不调用模型，只是把用户在确认卡上点下的那一下落到磁盘。
    """
    try:
        out = delete_asset(session, asset_id=body.asset_id, user=user, confirm=body.confirm)
    except AssetOpError as exc:
        raise HTTPException(
            status_code=exc.status, detail={"code": exc.code, "message": exc.reason}
        ) from exc
    return AssetDeleteOut(
        ok=True,
        id=out["id"],
        label=out["label"],
        file_trashed=bool(out["file_trashed"]),
        restorable=bool(out["restorable"]),
    )


@router.post("/asset/restore", response_model=AssetRestoreOut)
def agent_asset_restore(
    body: AssetRestoreIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> AssetRestoreOut:
    """撤销一次 Agent 删除（"删错了"的回路，不给就得靠用户手动重传）。"""
    try:
        out = restore_asset(session, asset_id=body.asset_id, user=user)
    except AssetOpError as exc:
        raise HTTPException(
            status_code=exc.status, detail={"code": exc.code, "message": exc.reason}
        ) from exc
    return AssetRestoreOut(ok=True, id=out["id"])


@router.post("/storyboard", response_model=StoryboardSplitOut)
def storyboard_split(
    body: StoryboardSplitIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> StoryboardSplitOut:
    """AI 自动拆剧本：读一遍脚本 + 统一设定，返回 1-12 个镜头（不建图、不建任务）。

    计费与 /chat 共用同一套预扣/退款/结算；但**先严格校验模型输出，再结算**：
    模型给的东西不合契约就整批作废并退回预扣（免费回原日期桶），不会出现
    "收钱给了半批脏数据"。只调用一次供应商，没有自动修复/自动重试/自动收费。
    """
    model = _text_model_by_uid(session, body.model_id)
    charge = _begin_agent_charge(session, user, model)
    prompt = build_split_prompt(body.script, body.context)
    result = _call_text(charge, prompt, [], safe_error=True)

    try:
        shots = parse_shots(result.text)
    except SplitOutputError as exc:
        charge.refund_original()
        raise HTTPException(
            status_code=502,
            detail={"code": exc.code, "message": SPLIT_FAILED_MESSAGES[exc.code]},
        ) from exc

    billing, charged = _settle_with_recovery(charge, result.usage)
    return StoryboardSplitOut(
        shots=shots,
        wallet=charge.channel,
        paid_credits_left=freewallet.paid_balance(session, user.id),
        free_credits_left=freewallet.user_free_credits(session, user.id),
        credit_cost=int(charged or 0),
        billing=billing,
    )
