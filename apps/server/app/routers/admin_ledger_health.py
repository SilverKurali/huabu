"""账本体检：把"账对不上"的 8 种形态一次性扫出来，并给出可点进去的明细。

为什么需要它：``GET /api/admin/console/ledger`` 只回答"这一笔是什么"。
真正的对账问题（余额跳变、用户余额与流水最后一行不一致、免费桶串日、
重复发放、扣了钱没退款……）要靠运营肉眼翻几万行流水，等于没有。
这里把每条规则写成一个**可执行的查询**，接口返回「命中多少 + 几条样本 id」，
点进去就是命中明细。

八条规则（``RULES``）：

========================  ==========================================================
``balance_gap``           同用户同钱包的 ``balance_after`` ≠ 上一行 + ``amount``（跳账）
``user_drift``            ``users.credits`` ≠ 该用户付费钱包最后一行的 ``balance_after``
``bucket_cross_day``      ``wallet='free'`` 但 ``bucket`` ≠ ``created_at`` 的上海日期
``free_without_bucket``   免费钱包没有桶；或任务流水用错了钱包
``zero_or_huge``          ``amount = 0`` 或 ``|amount| > 10000``
``adjust_no_operator``    人工调整流水没有操作人（审计断链）
``task_unbalanced``       任务扣了钱，既没结算也没退款，且任务本身没成功
``dup_grant``             同一用户同一日期桶出现 >1 条 ``free_grant``
========================  ==========================================================

三条实现约束，改了就会出错：

1. **口径以 ``app/wallet.py`` / ``app/ledger.py`` 的常量为准** —— 这里不自己编 kind。
   特别注意：全仓**没有** ``kind='settle'``（付费任务成功且实际等于预扣时只留一行
   ``consume``，见 ``app/settlement.py``），所以 ``task_unbalanced`` 不能写成
   "有 consume 就必须有 settle"，否则每个正常完成的任务都会被判成异常；
   正确口径是"扣了钱、没有退款/补扣、任务也没成功"。
2. **行数必须有上限**：每条规则都吃同一个时间窗（默认近 7 天），
   计数走"数到 100001 就停"的有上限估算，明细分页用 ``app.admin_listing``
   的游标；``task_unbalanced`` 要按 ref_id 反查任务状态，取候选行时有扫描上限。
3. **sqlite 与 PostgreSQL 都要成立**：SQL 里只出现两者都支持的语法
   （窗口函数、CTE、``NOT EXISTS``）；唯一的方言差异是"时间戳 → 上海日期"，
   由 ``_shanghai_date_expr()`` 按方言生成，参数一律走 ``:name`` 绑定。
"""

from __future__ import annotations

import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from .. import admin_listing
from ..db import get_session
from ..deps import get_current_user
from ..models import Ledger, Task, User

router = APIRouter(prefix="/api/admin/ledger", tags=["admin-ledger-health"])

#: 明细一页最多 200 条（与列表接口同一个上限口径）。
MAX_PAGE_SIZE = 200
DEFAULT_PAGE_SIZE = 50

#: ``amount`` 的异常阈值：单笔超过 1 万积分基本只可能是算错/写错（不是正常客单价）。
HUGE_AMOUNT = 10_000

#: ``task_unbalanced`` 的宽限期：预扣与结算/退款是两次独立事务，
#: 正常链路里隔几毫秒到几秒；15 分钟还只有"预扣"，就是漏了。
TASK_GRACE = timedelta(minutes=15)

#: 需要按 ref_id 反查任务状态的那条规则，一次最多看多少行候选（有上限估算）。
PY_SCAN_LIMIT = 20_000

#: 体检页每条规则带出来的样本条数（运营点卡片前先瞄一眼）。
SAMPLE_SIZE = 5

SEVERITY_HIGH = "high"
SEVERITY_MEDIUM = "medium"
SEVERITY_LOW = "low"


def require_admin(user: User = Depends(get_current_user)) -> User:
    """与 ``admin_console.require_admin`` 同义（那边由另一个会话维护，不跨文件依赖）。"""
    if user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "需要管理员权限"}
        )
    return user


# --------------------------------------------------------------------------- #
# 方言处理
# --------------------------------------------------------------------------- #


def _dialect(session: Session) -> str:
    try:
        return session.get_bind().dialect.name
    except Exception:  # noqa: BLE001 - 拿不到就按 sqlite 处理（本地开发默认）
        return "sqlite"


def _shanghai_date_expr(column: str, dialect: str) -> str:
    """``created_at`` → 该时刻在 Asia/Shanghai 的日历日（``YYYY-MM-DD`` 文本）。

    - sqlite：``created_at`` 是 naive UTC 文本，``date(x,'+8 hours')`` 就是上海日期
      （上海当前无夏令时，固定 +08:00，与 ``app/wallet.py`` 的 ``date(timestamp,'+8 hours')`` 同式）；
    - PostgreSQL：``timestamptz AT TIME ZONE 'Asia/Shanghai'`` 转本地时间再取日期。

    片段只在编译期拼接固定字符串，参数一律走 ``:name`` 绑定。
    """
    if dialect == "postgresql":
        return f"(({column} AT TIME ZONE 'Asia/Shanghai')::date)::text"
    return f"date({column}, '+8 hours')"


# --------------------------------------------------------------------------- #
# 规则定义
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class LedgerRule:
    rule: str
    title: str
    severity: str
    hint: str
    #: dialect → 返回命中行的 SQL；必须能作为子查询用（含单列 ``id``）
    sql: Callable[[str], str]
    #: 需要 Python 侧收尾的规则（按 ref_id 反查任务状态）
    python_filter: str | None = None

    def build(self, dialect: str) -> str:
        """按方言生成命中行的 SQL（参数固定 :start / :end / :grace_before / :huge）。"""
        return self.sql(dialect)


def _window_clause(alias: str = "l") -> str:
    return f"{alias}.created_at >= :start AND {alias}.created_at < :end"


def _sql_balance_gap(dialect: str) -> str:
    # 免费钱包按日期桶重置，所以桶必须进 PARTITION：跨桶那一行的"上一行"
    # 在语义上不存在（新桶从发放额重新开始），拿它算差值全是假命中。
    return f"""
        SELECT t.id AS id FROM (
            SELECT l.id AS id,
                   l.amount AS amount,
                   l.balance_after AS balance_after,
                   LAG(l.balance_after) OVER (
                       PARTITION BY l.user_id, l.wallet, COALESCE(l.bucket, '')
                       ORDER BY l.created_at, l.id
                   ) AS prev_balance
            FROM ledgers l
            WHERE {_window_clause()}
        ) t
        WHERE t.prev_balance IS NOT NULL
          AND t.balance_after <> t.prev_balance + t.amount
    """


def _sql_user_drift(dialect: str) -> str:
    # 命中的 id 是"该用户最后一条付费流水"的 id —— 明细表要能直接看到证据行。
    return f"""
        SELECT p.id AS id FROM (
            SELECT l.id AS id,
                   l.user_id AS user_id,
                   l.balance_after AS balance_after,
                   l.created_at AS created_at,
                   ROW_NUMBER() OVER (
                       PARTITION BY l.user_id ORDER BY l.created_at DESC, l.id DESC
                   ) AS rn
            FROM ledgers l
            WHERE l.wallet = 'paid' AND l.created_at < :end
        ) p
        JOIN users u ON u.id = p.user_id
        WHERE p.rn = 1
          AND p.created_at >= :start
          AND u.credits <> p.balance_after
          AND NOT EXISTS (
              SELECT 1 FROM ledgers n
              WHERE n.user_id = p.user_id
                AND n.wallet = 'paid'
                AND n.created_at >= :end
          )
    """


def _sql_bucket_cross_day(dialect: str) -> str:
    return f"""
        SELECT l.id AS id FROM ledgers l
        WHERE {_window_clause()}
          AND l.wallet = 'free'
          AND l.bucket IS NOT NULL
          AND l.bucket <> {_shanghai_date_expr('l.created_at', dialect)}
    """


def _sql_free_without_bucket(dialect: str) -> str:
    # 两个形态：免费流水没有桶（无法对账）；任务消费/结算写进了免费钱包
    # （正常应写 free_consume / free_refund，写 consume 就是把付费语义套到免费桶上）。
    return f"""
        SELECT l.id AS id FROM ledgers l
        WHERE {_window_clause()}
          AND (
              (l.wallet = 'free' AND l.bucket IS NULL)
              OR (l.ref_type = 'task' AND l.wallet = 'free' AND l.kind IN ('consume', 'settle'))
          )
    """


def _sql_zero_or_huge(dialect: str) -> str:
    return f"""
        SELECT l.id AS id FROM ledgers l
        WHERE {_window_clause()}
          AND (l.amount = 0 OR l.amount > :huge OR l.amount < -:huge)
    """


def _sql_adjust_no_operator(dialect: str) -> str:
    # 人工调整 = kind∈{adjust, free_adjust} 且不在"任务/Agent 自动结算"这条链上；
    # 自动链的 adjust 本来就没有操作人（``charge_task_supplement`` 是系统写的）。
    return f"""
        SELECT l.id AS id FROM ledgers l
        WHERE {_window_clause()}
          AND l.kind IN ('adjust', 'free_adjust')
          AND l.operator_id IS NULL
          AND (l.ref_type IS NULL OR l.ref_type NOT IN ('task', 'agent'))
    """


def _sql_task_unbalanced(dialect: str) -> str:
    # 候选：有预扣（consume）、已过宽限期、没有任何收口行（退款/结算/补扣）。
    # 任务状态在 Python 侧再核（ref_id 是字符串、tasks.id 是 uuid，见 _scan_task_unbalanced）。
    return f"""
        SELECT l.id AS id, l.ref_id AS ref_id FROM ledgers l
        WHERE {_window_clause()}
          AND l.ref_type = 'task'
          AND l.kind = 'consume'
          AND l.created_at < :grace_before
          AND NOT EXISTS (
              SELECT 1 FROM ledgers r
              WHERE r.ref_type = 'task'
                AND r.ref_id = l.ref_id
                AND r.kind IN ('refund', 'settle', 'free_refund', 'adjust')
          )
        LIMIT {PY_SCAN_LIMIT}
    """


def _sql_dup_grant(dialect: str) -> str:
    return f"""
        SELECT l.id AS id FROM ledgers l
        JOIN (
            SELECT g.user_id AS user_id, g.bucket AS bucket
            FROM ledgers g
            WHERE {_window_clause('g')}
              AND g.kind = 'free_grant'
              AND g.bucket IS NOT NULL
            GROUP BY g.user_id, g.bucket
            HAVING count(*) > 1
        ) d ON d.user_id = l.user_id AND d.bucket = l.bucket
        WHERE l.kind = 'free_grant'
    """


RULES: tuple[LedgerRule, ...] = (
    LedgerRule(
        rule="balance_gap",
        title="余额跳变（结余 ≠ 上一行 + 金额）",
        severity=SEVERITY_HIGH,
        hint="同一用户同一钱包里上一行结余加本行金额对不上：并发丢更新、手改余额或重复扣款。",
        sql=_sql_balance_gap,
    ),
    LedgerRule(
        rule="user_drift",
        title="用户余额与流水最后一行不一致",
        severity=SEVERITY_HIGH,
        hint="users.credits 与最后一条付费流水的结余不同：存在绕过账本的余额写入（直接改 credits）。",
        sql=_sql_user_drift,
    ),
    LedgerRule(
        rule="bucket_cross_day",
        title="免费流水写错了日期桶",
        severity=SEVERITY_MEDIUM,
        hint="bucket 与流水的上海日期不一致：跨日窗口/时区切错会把额度记到别的天。",
        sql=_sql_bucket_cross_day,
    ),
    LedgerRule(
        rule="free_without_bucket",
        title="免费流水缺日期桶 / 任务流水用错钱包",
        severity=SEVERITY_MEDIUM,
        hint="免费钱包必须带 bucket 才能对账；任务消费应写 free_consume，写 consume 会算进付费口径。",
        sql=_sql_free_without_bucket,
    ),
    LedgerRule(
        rule="zero_or_huge",
        title="金额为 0 或异常巨大",
        severity=SEVERITY_MEDIUM,
        hint="0 金额流水说明写入逻辑自己算错了；单笔超过 1 万积分基本是算错或写错。",
        sql=_sql_zero_or_huge,
    ),
    LedgerRule(
        rule="adjust_no_operator",
        title="人工调整没有操作人",
        severity=SEVERITY_HIGH,
        hint="人工加减积分必须留 operator_id，否则审计追不到人（任务/Agent 自动结算链除外）。",
        sql=_sql_adjust_no_operator,
    ),
    LedgerRule(
        rule="task_unbalanced",
        title="任务扣了钱但既没结算也没退款",
        severity=SEVERITY_HIGH,
        hint="预扣之后 15 分钟内应出现结算、退款或补扣；任务也没成功，就是钱扣了活没干。",
        sql=_sql_task_unbalanced,
        python_filter="task_status",
    ),
    LedgerRule(
        rule="dup_grant",
        title="同一天重复发放免费额度",
        severity=SEVERITY_HIGH,
        hint="同用户同 bucket 出现多条 free_grant：每日发放的幂等锁失效，额度被放大。",
        sql=_sql_dup_grant,
    ),
)

RULES_BY_NAME: dict[str, LedgerRule] = {rule.rule: rule for rule in RULES}


# --------------------------------------------------------------------------- #
# 执行
# --------------------------------------------------------------------------- #


def _params(session: Session, window: admin_listing.TimeWindow) -> dict:
    """规则 SQL 的公共参数（sqlite 绑 naive UTC，PostgreSQL 绑 aware UTC）。"""
    now = admin_listing.shanghai_now()
    start = window.start or datetime(1970, 1, 1, tzinfo=timezone.utc)
    end = window.end or (now + timedelta(minutes=1))
    return {
        "start": admin_listing.to_db_datetime(session, start),
        "end": admin_listing.to_db_datetime(session, end),
        "grace_before": admin_listing.to_db_datetime(session, now - TASK_GRACE),
        "huge": HUGE_AMOUNT,
    }


def _norm_id(value) -> str:
    """命中 id 统一成"带连字符的 uuid 文本"。

    原生 SQL 在 sqlite 上吐出的是库里的 32 位十六进制形态，而接口给前端看的
    一律是标准 uuid（和 ``GET /api/admin/console/ledger`` 的 ``id`` 字段同形），
    否则前端拿 sample_ids 去比对明细时会永远对不上。
    """
    if isinstance(value, uuid.UUID):
        return str(value)
    try:
        return str(uuid.UUID(str(value)))
    except (TypeError, ValueError):
        return str(value)


def _capped_count_sql(rule_sql: str) -> str:
    """与列表接口同一口径的有上限估算：数到 100001 就停。"""
    return (
        "SELECT count(*) FROM ("
        f"SELECT 1 AS x FROM ({rule_sql}) AS hits LIMIT {admin_listing.TOTAL_CAP + 1}"
        ") AS probe"
    )


def _scan_task_unbalanced(
    session: Session, rule: LedgerRule, window: admin_listing.TimeWindow
) -> tuple[list[str], bool]:
    """``task_unbalanced`` 的 Python 收尾：按 ref_id 反查任务状态。

    为什么不在 SQL 里 join ``tasks``：``ledgers.ref_id`` 是字符串，``tasks.id`` 是
    UUID —— sqlite 里存成 32 位十六进制（没有连字符），PG 里是 uuid 类型；
    要写就得按方言分别 ``replace(...,'-','')`` / ``::uuid``，而后者遇到脏 ref_id
    会直接抛错把整个体检页打挂。这里批量取状态，脏 id 当作"任务不存在"
    （扣了钱却查不到任务，本身就是异常）。
    """
    sql = rule.build(_dialect(session))
    rows = list(session.execute(text(sql), _params(session, window)))
    capped = len(rows) >= PY_SCAN_LIMIT
    ref_to_ids: dict[str, list[str]] = {}
    for ledger_id, ref_id in rows:
        ref_to_ids.setdefault(str(ref_id), []).append(_norm_id(ledger_id))

    wanted: list[uuid.UUID] = []
    for ref_id in ref_to_ids:
        try:
            wanted.append(uuid.UUID(ref_id))
        except (TypeError, ValueError):
            continue  # 脏 ref_id：下面按"任务不存在"处理

    statuses: dict[uuid.UUID, str] = {}
    if wanted:
        for task_id, status in session.execute(
            select(Task.id, Task.status).where(Task.id.in_(wanted))
        ):
            statuses[task_id] = status

    matched: list[str] = []
    for ref_id, ledger_ids in ref_to_ids.items():
        try:
            status = statuses.get(uuid.UUID(ref_id))
        except (TypeError, ValueError):
            status = None
        # 任务成功 → 预扣即终态（成功且实际等于预扣时只留一行 consume），不是漏账
        if status == "succeeded":
            continue
        matched.extend(ledger_ids)
    return matched, capped


def run_rule(
    session: Session, rule: LedgerRule, window: admin_listing.TimeWindow
) -> tuple[int, bool, list[str]]:
    """跑一条规则：返回 ``(count, capped, sample_ids)``。"""
    if rule.python_filter == "task_status":
        matched, capped = _scan_task_unbalanced(session, rule, window)
        if capped:
            return admin_listing.TOTAL_CAP, True, matched[:SAMPLE_SIZE]
        return len(matched), False, matched[:SAMPLE_SIZE]

    sql = rule.build(_dialect(session))
    found = int(
        session.execute(text(_capped_count_sql(sql)), _params(session, window)).scalar() or 0
    )
    capped = found > admin_listing.TOTAL_CAP
    sample = [
        _norm_id(value)
        for (value,) in session.execute(
            text(f"SELECT id FROM ({sql}) AS hits LIMIT {SAMPLE_SIZE}" ),
            _params(session, window),
        )
    ]
    if capped:
        # 明细里的 total 同样报"≥上限"，与列表接口的 total_capped 口径一致
        return admin_listing.TOTAL_CAP, True, sample
    return found, False, sample


# --------------------------------------------------------------------------- #
# 明细
# --------------------------------------------------------------------------- #


def _window(
    window: str | None, date_from: str | None, date_to: str | None
) -> admin_listing.TimeWindow:
    return admin_listing.resolve_window(
        window=window, date_from=date_from, date_to=date_to
    )


def _ledger_rows(session: Session, ids: Sequence) -> list[dict]:
    """按传入顺序返回流水行（与列表接口同一形状，前端可以复用同一套表格列）。

    ``ids`` 可能是 uuid，也可能是原生 SQL 查询吐出来的 32 位十六进制字符串，
    这里统一转成 ``uuid.UUID`` 再查（``Uuid`` 列的绑定处理器只认 uuid 对象）。
    """
    if not ids:
        return []
    wanted: list[uuid.UUID] = []
    for value in ids:
        try:
            wanted.append(value if isinstance(value, uuid.UUID) else uuid.UUID(str(value)))
        except (TypeError, ValueError):
            continue
    if not wanted:
        return []
    rows = list(session.scalars(select(Ledger).where(Ledger.id.in_(wanted))))
    order = {str(value): index for index, value in enumerate(wanted)}
    rows.sort(key=lambda row: order.get(str(row.id), 0))
    accounts = {
        user.id: user.account
        for user in session.scalars(
            select(User).where(User.id.in_({row.user_id for row in rows}))
        )
    }
    return [
        {
            "id": str(r.id),
            "user_id": str(r.user_id),
            "account": accounts.get(r.user_id, "(已删除)"),
            "wallet": getattr(r, "wallet", "paid") or "paid",
            "bucket": getattr(r, "bucket", None),
            "kind": r.kind,
            "amount": int(r.amount),
            "balance_after": int(r.balance_after),
            "ref_type": r.ref_type,
            "ref_id": r.ref_id,
            "operator_id": str(r.operator_id) if r.operator_id else None,
            "note": r.note,
            "created_at": admin_listing.iso_utc(r.created_at),
        }
        for r in rows
    ]


def _python_page(
    session: Session, ids: Sequence[str], cursor: str | None, size: int
) -> tuple[list[uuid.UUID], str | None]:
    """给"Python 侧收尾"的规则翻页：``(created_at, id)`` 逆序 + 游标。"""
    if not ids:
        return [], None
    parsed: list[uuid.UUID] = []
    for value in ids:
        try:
            parsed.append(uuid.UUID(str(value)))
        except (TypeError, ValueError):
            continue
    rows: list[tuple[datetime, str, uuid.UUID]] = []
    for row in session.scalars(select(Ledger).where(Ledger.id.in_(parsed))):
        stamp = row.created_at
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        rows.append((stamp, str(row.id), row.id))
    rows.sort(key=lambda item: (item[0], item[1]), reverse=True)

    decoded = admin_listing.decode_cursor(cursor)
    if decoded is not None:
        rows = [item for item in rows if (item[0], item[1]) < (decoded[0], decoded[1])]

    window_rows = rows[:size]
    next_cursor = (
        admin_listing.encode_cursor(window_rows[-1][0], window_rows[-1][1])
        if len(rows) > size and window_rows
        else None
    )
    return [item[2] for item in window_rows], next_cursor


# --------------------------------------------------------------------------- #
# 接口
# --------------------------------------------------------------------------- #


@router.get("/health")
def ledger_health(
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """八条规则各跑一次：命中数（有上限估算）+ 几条样本 id + 严重度。"""
    effective = _window(window, date_from, date_to)
    rules = []
    for rule in RULES:
        count, capped, sample = run_rule(session, rule, effective)
        rules.append(
            {
                "rule": rule.rule,
                "title": rule.title,
                "severity": rule.severity,
                "hint": rule.hint,
                "count": count,
                "count_capped": capped,
                "sample_ids": sample,
            }
        )
    # 窗口内一共多少条流水：给页面拼一句"扫了多少行、几条规则、几处异常"的汇总，
    # 没有这个数就只能写"扫了一遍"，用户无法判断扫描范围是否合理。
    window_total, window_total_capped = admin_listing.capped_count(
        session, Ledger, admin_listing.window_conditions(session, Ledger.created_at, effective)
    )
    return {
        "rules": rules,
        "total_hits": sum(item["count"] for item in rules),
        "clean": all(item["count"] == 0 for item in rules),
        "window_total": window_total,
        "window_total_capped": window_total_capped,
        **effective.payload(),
    }


@router.get("/health/{rule}")
def ledger_health_detail(
    rule: str,
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    cursor: str | None = None,
    size: int = Query(DEFAULT_PAGE_SIZE),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """某条规则的命中明细（游标分页，与列表接口同款 ``next_cursor``）。"""
    definition = RULES_BY_NAME.get(rule)
    if definition is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "unknown_rule",
                "message": f"没有这条规则：{rule}",
                "rules": [item.rule for item in RULES],
            },
        )
    effective = _window(window, date_from, date_to)
    size = admin_listing.page_size(size, default=DEFAULT_PAGE_SIZE, maximum=MAX_PAGE_SIZE)
    count, capped, sample = run_rule(session, definition, effective)

    if definition.python_filter == "task_status":
        matched, _scan_capped = _scan_task_unbalanced(session, definition, effective)
        ids, next_cursor = _python_page(session, matched, cursor, size)
        items = _ledger_rows(session, ids)
    else:
        sql = definition.build(_dialect(session))
        params = _params(session, effective)
        cond_sql = ""
        decoded = admin_listing.decode_cursor(cursor)
        if decoded is not None:
            cond_sql = (
                " AND (l.created_at < :cur_ts"
                " OR (l.created_at = :cur_ts AND l.id < :cur_id))"
            )
            params = {
                **params,
                "cur_ts": admin_listing.to_db_datetime(session, decoded[0]),
                # 原生 SQL 里没有列类型：id 必须换成方言能绑的值（sqlite 是 32 位 hex）
                "cur_id": admin_listing.id_bind_value(session, decoded[1]),
            }
        rows = list(
            session.execute(
                text(
                    "SELECT l.id AS id, l.created_at AS created_at FROM ledgers l "
                    f"WHERE l.id IN (SELECT id FROM ({sql}) AS hits){cond_sql} "
                    "ORDER BY l.created_at DESC, l.id DESC LIMIT :limit"
                ),
                {**params, "limit": size},
            )
        )
        ids = [row[0] for row in rows]
        next_cursor = (
            admin_listing.encode_cursor(
                admin_listing.coerce_datetime(rows[-1][1]), _norm_id(rows[-1][0])
            )
            if len(rows) == size
            else None
        )
        items = _ledger_rows(session, ids)

    return {
        "rule": definition.rule,
        "title": definition.title,
        "severity": definition.severity,
        "hint": definition.hint,
        "items": items,
        "total": count,
        "total_capped": capped,
        "next_cursor": next_cursor,
        "sample_ids": sample,
        "size": size,
        **effective.payload(),
    }


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except (TypeError, ValueError):
        return False
    return True


# --------------------------------------------------------------------------- #
# 兼容别名：契约里的列表路径是 ``/api/admin/ledger``
# --------------------------------------------------------------------------- #


@router.get("", include_in_schema=False)
def ledger_list_alias(
    q: str | None = None,
    wallet: str | None = None,
    kind: str | None = None,
    user_id: str | None = None,
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    cursor: str | None = None,
    page: int = Query(1),
    size: int = Query(20),
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """``GET /api/admin/ledger`` → 与 ``GET /api/admin/console/ledger`` 同一份实现。

    老路径（``/console/ledger``）不动；这个别名只是让"账本"这一族接口
    （``/api/admin/ledger``、``/api/admin/ledger/health``）挂在同一个前缀下，
    免得前端要在两个前缀之间来回记。
    """
    from .admin_console import list_ledger as _list_ledger

    return _list_ledger(
        q=q,
        wallet=wallet,
        kind=kind,
        user_id=user_id,
        window=window,
        date_from=date_from,
        date_to=date_to,
        cursor=cursor,
        page=page,
        size=size,
        _=admin,
        session=session,
    )
