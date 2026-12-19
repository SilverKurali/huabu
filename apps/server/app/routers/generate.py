import json
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..ledger import InsufficientCredits, consume
from ..models import Asset, Canvas, CanvasNode, Model, Project, ProjectCollaborator, Task, User
from ..node_kinds import model_channel
from ..operators import OPERATORS, get_operator
from ..schemas import CancelOut, GenerateIn, GenerateOut, ModelOut, TaskOut, TextAssetIn
from ..storage import asset_path, discard_key, save_asset
from .. import settlement, task_cancel, task_queue, wallet as freewallet
from ..tx import AccountInDebt, TargetGone, active_task, assert_not_in_debt, claim_submission
from .canvas import _owned_canvas

router = APIRouter(prefix="/api", tags=["generate"])


def _dispatch(task_id: str) -> None:
    """把"有新任务了"这件事抛给独立 worker。

    **生产实现是空操作**：worker（``python -m app.queue_worker``）轮询 SQL 队列，
    自己会领走这条任务。这里没有任何内联执行分支——没有 BackgroundTasks、
    没有线程池、没有"顺手在本进程跑一下"的隐藏路径。

    抽成模块级函数只为一件事：让测试能**显式**把它替换成"同步跑一次 worker"。
    测试必须显式接管，不允许靠生产代码里的兼容开关混过去。
    """
    return None


def _target_gone_detail(exc: TargetGone) -> dict:
    """目标没了：404（被删）/409（被移走或替换）。此时没有任何扣费与任务行。"""
    return {"code": exc.code, "message": exc.message}


def _debt_detail(exc: AccountInDebt) -> dict:
    return {
        "code": "account_in_debt",
        "message": (
            f"账户欠 {abs(exc.balance)} 积分，充值后可继续生成；"
            "已有作品可查看，已开始的任务会继续结算"
        ),
    }


def _free_quota_detail(exc: "freewallet.FreeQuotaUnavailable") -> dict:
    # 发放小时是**后台可配的策略**（free_grant_policy.grant_hour），
    # 所以文案里的时间不能写死 07:00，否则运营改了时间用户看到的还是旧时间。
    hour = freewallet.grant_hour()
    return {
        "code": "free_quota_unavailable",
        "message": (
            f"每日免费额度在早上 {hour:02d}:00 发放、次日 00:00 失效；"
            f"现在还没有可用额度，请 {hour:02d}:00 后再试"
            "（额度发放后用完后，会自动按原免费单价的 0.5 倍扣付费积分）"
        ),
    }


def _params_with_submission(raw: str | None, *, prompt: str, size: str, duration: int = 0) -> dict:
    """节点原有参数上**只覆盖**本次提交的 prompt/size/duration。

    为什么不能整块替换：``node.params_json`` 是节点自己的参数（``model_id``、
    手动参考 ``ref_asset_ids``、``voice``，以及本版本还不认识的字段）。生成入队时
    把它换成 ``{prompt, size}`` 会让紧接着的 GET canvas 立刻丢掉这些字段 ——
    客户端不重新保存一次，模型/引用/音色就没了。

    本次请求的 ``reference_asset_ids``（可能包含上游产物）也**不写进来**：
    那是这一次提交的输入，不是用户手动挑的参考图。

    老数据可能是 ``[]`` / ``null`` / 坏 JSON：解析失败按空 dict 处理，
    绝不让一次生成因此 500。
    """
    try:
        parsed = json.loads(raw or "{}")
    except (TypeError, ValueError):
        parsed = {}
    params = dict(parsed) if isinstance(parsed, dict) else {}
    params["prompt"] = prompt
    params["size"] = size
    # duration=0 表示"未指定"，写 0 而不是删键：重放/结算读参数时结构稳定
    params["duration"] = duration
    return params


def _in_progress_detail(session: Session, node_id: str) -> dict:
    """409 的响应体：明确告诉客户端"这个节点已经有一个任务在跑"，并带上任务 id。"""
    existing = active_task(session, node_id)
    detail: dict = {
        "code": "task_in_progress",
        "message": "该节点已有生成任务在运行，请等待它结束或刷新画布后再试",
    }
    if existing is not None:
        detail["task_id"] = str(existing.id)
    return detail


@router.get("/models", response_model=list[ModelOut])
def list_models(
    _: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> list[ModelOut]:
    """客户端可见的模型。同名模型在多个供应商下都有时会各返回一条，用 uid 区分。"""
    from ..models import Provider
    from ..voices import voices_for

    names = {str(p.id): p.name for p in session.scalars(select(Provider))}
    rows = session.scalars(
        select(Model)
        .where(Model.enabled.is_(True), Model.media_operation.is_(None))
        .order_by(Model.sort, Model.id)
    )
    return [
        ModelOut(
            uid=m.uid,
            id=m.id,
            provider=str(m.provider_id or m.provider),
            provider_name=names.get(str(m.provider_id), m.provider),
            display_name=m.display_name,
            kind=m.kind,
            credit_rate=m.credit_rate,
            supports_reference=m.supports_reference,
            supports_image_input=m.supports_image_input,
            voices=voices_for(m.id),
            cost_input=m.cost_input,
            cost_output=m.cost_output,
            cost_unit=m.cost_unit,
            margin=m.margin,
            is_free=m.is_free,
            free_credit_rate=int(m.free_credit_rate or 1),
            enabled=m.enabled,
        )
        for m in rows
    ]


@router.get("/operators")
def list_operators(_: User = Depends(get_current_user)) -> list[dict]:
    """服务端算子目录与单源报价（与执行扣费共用 app.operators.OPERATORS）。"""
    return [
        {"key": key, "label": spec["label"], "credit_rate": int(spec["credit_rate"])}
        for key, spec in OPERATORS.items()
    ]


@router.post("/nodes/{node_id}/generate", response_model=GenerateOut)
def generate(
    node_id: str,
    body: GenerateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> GenerateOut:
    node = session.get(CanvasNode, node_id)
    if node is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "节点不存在"})
    _owned_canvas(session, user, node.canvas_id)
    # 先把当日免费额度物化；这里显式提交（短写事务），后面的余额展示才是真实值
    freewallet.materialize_today(session, user.id)
    session.commit()

    from ..model_lookup import resolve_model

    model = resolve_model(session, body.model_id)
    if model is None or not model.enabled:
        raise HTTPException(status_code=400, detail={"code": "model_unavailable", "message": "模型不可用"})
    # script 节点没有自己的模型品类，它借用 text 模型（见 node_kinds.MODEL_CHANNEL）：
    # 校验按"生成通道"比，而不是直接比节点品类，否则剧本节点永远生成不了。
    node_channel = model_channel(node.kind)
    if model.kind != node_channel:
        raise HTTPException(status_code=400, detail={"code": "model_kind_mismatch", "message": "所选模型与节点类型不匹配"})

    # 输入校验发生在建任务/扣费之前；绝不能静默截断、跳过丢失素材或把视频当图片。
    accepted = {"text": {"text", "image"}, "image": {"text", "image"},
                "edit": {"text", "image"},
                "video": {"text", "image"}, "audio": {"text"}, "transcribe": {"audio"}}
    # 白名单的键仍是模型品类（白名单语义不变），节点能力按通道取：
    # script 节点（通道 text）能引用的素材与 text 节点完全一致，不多也不少。
    for ref_id in body.reference_asset_ids:
        try:
            asset = session.get(Asset, uuid.UUID(ref_id))
        except (ValueError, TypeError):
            asset = None
        if asset is None:
            raise HTTPException(status_code=400, detail={"code": "invalid_reference", "message": "引用素材不存在，请重新选择或生成上游"})
        if asset.owner_id != user.id and user.role != "admin":
            raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权引用此素材"})
        if not asset_path(asset.storage_key).is_file():
            raise HTTPException(status_code=400, detail={"code": "missing_asset", "message": "引用素材文件已丢失，请重新生成上游"})
        if asset.kind not in accepted.get(node_channel, set()):
            raise HTTPException(status_code=400, detail={"code": "unsupported_input", "message": "此节点不支持引用这种素材"})
        if asset.kind == "image" and (
            (model.kind in ("image", "edit") and not model.supports_reference)
            or (model.kind == "text" and not model.supports_image_input)
        ):
            raise HTTPException(status_code=400, detail={"code": "model_input_unsupported", "message": "此模型不支持图片输入，请更换模型"})
    if model.kind == "transcribe" and len(body.reference_asset_ids) != 1:
        raise HTTPException(status_code=400, detail={"code": "no_audio_input", "message": "语音识别需要且只能选择一份音频"})

    # 允许空提示词（连了上游文本节点时吃上游文字），但两者都为空的请求没意义
    if not body.prompt.strip() and not body.reference_asset_ids:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "empty_input",
                "message": "请填写提示词，或从上游接一个节点过来",
            },
        )

    # 通道：is_free 决定走免费额度（固定按次扣免费积分）还是付费钱包
    channel = freewallet.WALLET_FREE if model.is_free else freewallet.WALLET_PAID
    # R90：size 的 schema 默认值 "1024x1024" 是图片档；视频模型把它当"未指定"，
    # 不把图片默认塞给上游（视频档是 720P/1080P 这类，由客户端显式选）。
    if model.kind == "video" and body.size == "1024x1024":
        effective_size = ""
    else:
        effective_size = body.size
    prepaid = (
        max(1, int(getattr(model, "free_credit_rate", 1) or 1))
        if channel == freewallet.WALLET_FREE
        else int(model.credit_rate or 0)
    )

    # 同一节点只允许一个未完成任务：这条 INSERT 在数据库里原子判定，
    # 并发/多进程都只有一个能成功，其余立刻拿到 409（不建任务、不扣费）。
    try:
        task = claim_submission(
            session,
            node=node,
            user_id=user.id,
            model_id=model.id,
            model_uid=model.uid,
            provider=str(model.provider_id or model.provider),
            credit_cost=prepaid,
            wallet=channel,
            params={
                "prompt": body.prompt,
                "size": effective_size,
                # R90：视频时长（秒）；图片模型忽略
                "duration": body.duration,
                "reference_asset_ids": body.reference_asset_ids,
                "voice": body.voice,
                # 提交时冻结"钱包 + 日期桶 + 价格"：之后改模型通道也不能换池扣款/退款。
                "billing": (
                    settlement.free_billing_snapshot(model)
                    if channel == freewallet.WALLET_FREE
                    else settlement.billing_snapshot(model)
                    if model.kind == "text"
                    else None
                ),
            },
        )
    except AccountInDebt as exc:
        # 付费欠款只阻付费通道；免费通道由免费额度决定（不在这里拦）
        session.rollback()
        raise HTTPException(status_code=402, detail=_debt_detail(exc))
    except TargetGone as exc:
        # 归属检查之后目标被删/被移走：拒绝且零副作用（不建任务、不扣款）
        session.rollback()
        raise HTTPException(status_code=exc.status_code, detail=_target_gone_detail(exc))
    if task is None:
        session.rollback()
        raise HTTPException(status_code=409, detail=_in_progress_detail(session, node.id))

    # 扣费与任务创建在同一个事务里：扣不动就整体回滚，不留占位任务。
    # 免费额度耗尽时不再直接失败：改用付费钱包，单价 = 原免费单价 × 0.5（至少 1 分）。
    try:
        if channel == freewallet.WALLET_FREE:
            try:
                freewallet.charge_free(session, user.id, prepaid, "task", str(task.id))
            except freewallet.InsufficientFreeCredits:
                # 免费额度用尽：同一事务内把任务改成「付费兜底」，再扣付费积分。
                # 任务还没 commit，改 wallet / 计费快照就是最终事实（退款也会退到 paid）。
                fallback = freewallet.free_fallback_cost(prepaid)
                try:
                    assert_not_in_debt(session, user.id)
                except AccountInDebt as exc:
                    session.rollback()
                    raise HTTPException(status_code=402, detail=_debt_detail(exc)) from exc
                try:
                    consume(session, user, fallback, "task", str(task.id))
                except InsufficientCredits as exc:
                    session.rollback()
                    raise HTTPException(
                        status_code=402,
                        detail={
                            "code": "insufficient_credits",
                            "message": (
                                f"今日免费额度已用完，付费积分兜底需要 {fallback} 积分"
                                f"（原免费 {prepaid} 的 0.5 倍），当前 {exc.balance}"
                            ),
                        },
                    ) from exc
                task.wallet = freewallet.WALLET_PAID
                task.credit_cost = fallback
                params = settlement.load_task_params(task)
                params["billing"] = settlement.free_fallback_snapshot(model, fallback)
                task.params_json = json.dumps(params, ensure_ascii=False)
                channel = freewallet.WALLET_PAID
                prepaid = fallback
        elif prepaid > 0:
            consume(session, user, prepaid, "task", str(task.id))
    except freewallet.FreeQuotaUnavailable as exc:
        session.rollback()
        raise HTTPException(status_code=402, detail=_free_quota_detail(exc))
    except InsufficientCredits as exc:
        session.rollback()
        raise HTTPException(
            status_code=402,
            detail={"code": "insufficient_credits", "message": f"积分不足，需要 {exc.required}，当前 {exc.balance}"},
        )

    node.status = "queued"
    # 只更新本次提交的 prompt/size：模型、手动参考、音色和未知字段都是节点自己的参数，
    # 整块替换会让紧接着的 GET canvas 丢字段（客户端不补保存就永久丢失）。
    # 本次请求的 reference_asset_ids 是"这一单的输入"，不写成手动参考图。
    node.params_json = json.dumps(
        _params_with_submission(
            node.params_json, prompt=body.prompt, size=effective_size, duration=body.duration
        ),
        ensure_ascii=False,
    )
    # 入队与预扣在**同一个事务**里提交：扣不动就整体回滚，
    # 绝不会留下"扣了积分却没有排队任务"的半截状态。
    task_queue.enqueue(session, task)
    session.commit()

    # 响应必须在"派发"之前定型：它对外的语义是「预扣已生效、任务刚入队」，
    # 不能因为 worker（测试里是进程内同步执行）已经跑完、甚至已经退款，
    # 就让返回的余额变成"任务结束之后"的快照。
    credits_left = freewallet.paid_balance(session, user.id)
    free_credits_left = freewallet.user_free_credits(session, user.id)
    session.commit()  # 结束只读事务，把连接让给即将领任务的 worker
    _dispatch(str(task.id))
    return GenerateOut(
        task_id=task.id,
        wallet=channel,
        credit_cost=prepaid,
        credits_left=credits_left,
        free_credits_left=free_credits_left,
    )


class OperateIn(BaseModel):
    operation: str
    source_node_id: str


@router.post("/nodes/{node_id}/operate", response_model=GenerateOut)
def operate(
    node_id: str,
    body: OperateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> GenerateOut:
    # 在目标节点上执行一次算子，参考图取自 source_node 的产物。
    # 授权与输入校验必须全部发生在建任务/扣费之前：operate 是 generate 之外的
    # 第二个提交入口，不能成为绕过所有权检查、素材校验和能力检查的后门。
    target = session.get(CanvasNode, node_id)
    if target is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "节点不存在"})
    _owned_canvas(session, user, target.canvas_id)
    if target.kind != "image":
        raise HTTPException(
            status_code=400,
            detail={"code": "unsupported_input", "message": "此算子只能作用于图片节点"},
        )

    op = get_operator(body.operation)
    if op is None:
        raise HTTPException(status_code=400, detail={"code": "unknown_operator", "message": "未知操作"})

    source = session.get(CanvasNode, body.source_node_id)
    if source is None:
        raise HTTPException(
            status_code=400, detail={"code": "no_source", "message": "源节点还没有可用产物"}
        )
    # 源节点可能在别人的画布里：同样要过所有权，不能用别人的产物喂自己的节点
    _owned_canvas(session, user, source.canvas_id)
    if source.asset_id is None:
        raise HTTPException(
            status_code=400, detail={"code": "no_source", "message": "源节点还没有可用产物"}
        )
    source_asset = session.get(Asset, source.asset_id)
    if source_asset is None:
        raise HTTPException(
            status_code=400, detail={"code": "invalid_reference", "message": "源节点产物不存在，请重新生成"}
        )
    if source_asset.owner_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权引用此素材"})
    if source_asset.kind != "image":
        raise HTTPException(
            status_code=400,
            detail={"code": "unsupported_input", "message": "此算子只能以图片产物作为参考"},
        )
    if not asset_path(source_asset.storage_key).is_file():
        raise HTTPException(
            status_code=400,
            detail={"code": "missing_asset", "message": "源节点产物文件已丢失，请重新生成上游"},
        )

    from ..model_lookup import resolve_model

    # 首选模型也必须真的是"能读参考图的图片模型"：目录被改成别的类型时不能照用
    # 算子是**付费**服务：只选付费的图生图模型。
    # 免费模型只扣免费钱包，不能被算子借用过来扣付费积分。
    model = resolve_model(session, "gemini-2.5-flash-image")
    if (
        model is None
        or not model.enabled
        or model.kind != "image"
        or model.is_free
        or not model.supports_reference
    ):
        model = session.scalar(
            select(Model).where(
                Model.kind == "image", Model.enabled.is_(True),
                Model.is_free.is_(False), Model.supports_reference.is_(True),
            )
        )
    if model is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "model_unavailable",
                "message": "没有可用的付费图生图模型（免费模型不参与付费算子）",
            },
        )
    if model.kind != "image":
        raise HTTPException(
            status_code=400,
            detail={"code": "model_kind_mismatch", "message": "所选模型与节点类型不匹配"},
        )
    if not model.supports_reference:
        raise HTTPException(
            status_code=400,
            detail={"code": "model_input_unsupported", "message": "此模型不支持图片输入，请更换模型"},
        )
    if model.is_free:
        raise HTTPException(
            status_code=400,
            detail={"code": "model_unavailable", "message": "免费模型不能用于付费算子"},
        )

    cost = int(op["credit_rate"])
    # 与 generate 共用同一个原子占位：generate 与 operate 抢同一个节点时只有一个能进
    try:
        task = claim_submission(
            session,
            node=target,
            user_id=user.id,
            model_id=model.id,
            model_uid=model.uid,
            provider=str(model.provider_id or model.provider),
            credit_cost=cost,
            params={
                "prompt": op["prompt"],
                "size": "1024x1024",
                "reference_asset_ids": [str(source_asset.id)],
                "operation": body.operation,
            },
        )
    except AccountInDebt as exc:
        session.rollback()
        raise HTTPException(status_code=402, detail=_debt_detail(exc))
    except TargetGone as exc:
        # 算子与生成共用同一个占槽：目标消失同样拒绝且零副作用
        session.rollback()
        raise HTTPException(status_code=exc.status_code, detail=_target_gone_detail(exc))
    if task is None:
        session.rollback()
        raise HTTPException(status_code=409, detail=_in_progress_detail(session, target.id))

    if cost > 0:
        try:
            consume(session, user, cost, "task", str(task.id))
        except InsufficientCredits as exc:
            session.rollback()
            raise HTTPException(
                status_code=402,
                detail={"code": "insufficient_credits", "message": f"积分不足，需要 {exc.required}，当前 {exc.balance}"},
            )

    target.status = "queued"
    task_queue.enqueue(session, task)
    session.commit()

    credits_left = freewallet.paid_balance(session, user.id)
    free_credits_left = freewallet.user_free_credits(session, user.id)
    session.commit()
    _dispatch(str(task.id))
    return GenerateOut(
        task_id=task.id,
        wallet=freewallet.WALLET_PAID,   # 算子按既有付费定价，不走免费额度
        credit_cost=cost,
        credits_left=credits_left,
        free_credits_left=free_credits_left,
    )


@router.get("/tasks/{task_id}", response_model=TaskOut)
def get_task(
    task_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> Task:
    task = session.get(Task, task_id)
    if task is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "任务不存在"})
    if task.user_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权查看该任务"})
    return TaskOut(
        id=task.id,
        status=task.status,
        error_code=task.error_code,
        error_message=task.error_message,
        asset_id=task.asset_id,
        credit_cost=task.credit_cost,
        wallet=task.wallet or freewallet.WALLET_PAID,
        billing=settlement.describe_task(task),
    )


@router.post("/tasks/{task_id}/cancel", response_model=CancelOut)
def cancel_task(
    task_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CancelOut:
    """取消一个**还没交给上游**的任务，并把预扣积分原路退回。

    分流（不虚构 ``cancelled`` 状态，取消记成 ``failed`` + ``cancelled_by_user``）：

    - 不存在 / 不是本人的任务 → **404**（不用 403，避免泄漏存在性）；
    - 已终态（含重复取消）→ **409 task_not_cancellable**，一分钱不退；
    - 已提交给上游（有 ``provider_task_id``，或阶段已到 submitted/finalizing）
      → **409 task_already_submitted**，一分钱不退，任务会正常结算；
    - 其余（pending/queued、running/claimed、running/submitting 且没有远端 ID）
      → 改 failed + 全额退款，**200**。

    并发：行锁 + 条件更新，双击只会有一次 200，另一次 409，绝不会二次退款。
    """
    result = task_cancel.cancel_task(session, task_id=task_id, user_id=user.id)
    if result.kind == task_cancel.NOT_FOUND:
        session.rollback()
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "任务不存在"})
    if result.kind == task_cancel.TASK_ALREADY_SUBMITTED:
        session.rollback()
        raise HTTPException(
            status_code=409,
            detail={
                "code": "task_already_submitted",
                "message": "任务已提交给上游，无法取消；它会正常结算",
            },
        )
    if result.kind == task_cancel.TASK_NOT_CANCELLABLE:
        session.rollback()
        raise HTTPException(
            status_code=409,
            detail={"code": "task_not_cancellable", "message": "任务已结束，无法取消"},
        )
    session.commit()
    return CancelOut(
        ok=True,
        task_id=task_id,
        status=task_queue.STATUS_FAILED,
        error_code=task_cancel.CANCEL_ERROR_CODE,
        refunded=result.refunded,
    )


@router.get("/assets/{asset_id}")
def get_asset(
    asset_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> FileResponse:
    asset = session.get(Asset, asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材不存在"})
    if asset.owner_id != user.id and user.role != "admin":
        collaborated_projects = select(ProjectCollaborator.project_id).where(
            ProjectCollaborator.user_id == user.id
        )
        shared = session.scalar(
            select(CanvasNode.id)
            .join(Canvas, Canvas.id == CanvasNode.canvas_id)
            .join(Project, Project.id == Canvas.project_id)
            .where(
                CanvasNode.asset_id == asset.id,
                Canvas.deleted_at.is_(None),
                Project.deleted_at.is_(None),
                (Project.owner_id == user.id) | (Project.id.in_(collaborated_projects)),
            )
            .limit(1)
        )
        if shared is None:
            raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权访问该素材"})
    path = asset_path(asset.storage_key)
    if not path.exists():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材文件已丢失"})
    return FileResponse(path, media_type=asset.mime)


#: 客户端产出的文本素材（浏览器端语音识别的转写结果）单条字节上限。
#:
#: 为什么是 256 KiB：这个端点接受**调用方给的任意字符串**，而保存路径
#: （``storage.save_asset``）既不收费、也不记配额、也不进存储账本——上限就是
#: 唯一的成本闸门。按真实转写量估算：1 小时中文语音约 1.5 万字，UTF-8 汉字
#: 3 字节/字符 ≈ 45 KB；3 小时整场访谈 ≈ 150 KB；emoji 最多 4 字节/字符
#: 也仍在余量里。再往上就不是"一段转写"，而是把素材库当免费网盘用。
#:
#: 注意这是**端点级**上限，不是"文本素材一律 256 KiB"：同轮另有一个文档上传
#: 端点（5 MB 档）同样落 ``kind="text"``，两种量级会合法共存。
MAX_TEXT_ASSET_BYTES = 256 * 1024

#: 与 ``worker._persist_output`` 写的文本素材保持同一个 MIME：客户端
#: ``api/useAsset.ts`` 靠 ``content-type`` 以 ``text/`` 开头来判断"读成字符串"。
TEXT_ASSET_MIME = "text/plain; charset=utf-8"


def _text_too_large_detail(size: int) -> dict:
    """超限的统一形状：照上传端点的 ``too_large``，带机器可读的 limit_bytes。"""
    return {
        "code": "too_large",
        "message": f"转写内容不能超过 {MAX_TEXT_ASSET_BYTES // 1024}KB（当前 {size} 字节）",
        "limit_bytes": MAX_TEXT_ASSET_BYTES,
    }


@router.post("/assets/text", status_code=201)
def create_text_asset(
    body: TextAssetIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """把客户端手里的字符串存成**文本素材**，返回素材 id 供画布节点当 ``assetId`` 用。

    为什么需要这个端点
    ------------------
    画布上"内容"的唯一指针是 ``assetId``：``canvas/inputs.ts`` 只把上游节点的
    ``data.assetId`` 收进 ``referenceIds``，``worker._load_references`` 再按 id 读
    素材字节。``CanvasNodeData`` 没有 ``text`` 字段，客户端也没有任何建素材的能力
    （所有 ``save_asset`` 调用点都在服务端）。于是浏览器端语音识别出来的转写
    内容**无处可去**：既存不下来，也不能喂给下游节点。这个端点补上这一环。

    与 ``worker._persist_output`` 的一致性
    --------------------------------------
    同样的 ``kind="text"``、同样的 ``text/plain; charset=utf-8``、同样把
    ``text.encode("utf-8")`` 交给 ``save_asset(data, "txt")``。下游
    ``_load_references`` 里 ``if ref_asset.kind == "text"`` 的分支因此原样可用。

    归属与可见性
    ------------
    ``owner_id`` 只能来自 ``get_current_user``，请求体里没有、也不许有 owner
    字段。读取仍走 ``GET /api/assets/{asset_id}`` 那条既有权限判据
    （``asset.owner_id != user.id and user.role != "admin"`` → 403），本端点不
    重新实现一套。写出来的素材是 ``kind="text"``，``LIBRARY_KINDS`` 不含 text，
    所以不会出现在素材库墙上。
    """
    # 空白内容不建行、不落文件：一个 0 字节的"素材"在下游只会变成空参考，
    # 排查时比直接 400 更难看清。注意这里只判"有没有内容"，存下去的是原串
    # （不 strip）——首尾空白是转写的一部分，不能因为校验而改动产物。
    if not body.text.strip():
        raise HTTPException(
            status_code=400,
            detail={"code": "empty_text", "message": "转写内容为空，没有可保存的文本"},
        )

    # 显式 UTF-8：这就是落盘的字节。字符数不等于字节数（汉字 3、emoji 4），
    # 所以上限必须在这一步按字节判，不能靠 pydantic 的 max_length。
    raw = body.text.encode("utf-8")
    if len(raw) > MAX_TEXT_ASSET_BYTES:
        raise HTTPException(status_code=400, detail=_text_too_large_detail(len(raw)))

    key, size = save_asset(raw, "txt")
    asset = Asset(
        owner_id=user.id,
        kind="text",
        storage_key=key,
        mime=TEXT_ASSET_MIME,
        bytes=size,
    )
    session.add(asset)
    try:
        session.commit()
    except Exception:
        # 提交失败：文件已经落盘，必须回滚文件系统，不许留孤儿产物
        # （与上传端点 ``_store`` 同一条纪律）。
        session.rollback()
        discard_key(key)
        raise
    session.refresh(asset)
    return {
        "asset_id": str(asset.id),
        "kind": "text",
        "mime": asset.mime,
        "bytes": asset.bytes,
    }
