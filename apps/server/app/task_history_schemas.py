"""用户任务中心历史 API 的 DTO（**字段白名单**）。

字段集合由 ``docs/superpowers/specs/2026-10-31-task-history-design.md`` 冻结：
客户端 ``TaskHistoryPage`` / ``TaskHistoryItem`` 与这里一一对应。

为什么单独建文件而不是塞进 ``schemas.py``：这份 DTO 只服务只读历史端点，
和生成/画布/后台那批模型没有共享字段。放在一起会让"历史 API 能不能顺手多返
一个字段"变成一次随手改动；独立文件让白名单在 review 时是显式的。

**这里永远不出现**：``params_json``、``provider_task_id``、``provider_key_ref``、
``provider_fingerprint``、``storage_key``、素材本机路径、账本 ``note``、
供应商原始 ``error_message``（历史 API 只给按 ``error_code`` 映射的安全文案）。
"""

from pydantic import BaseModel, Field


class TaskHistoryTarget(BaseModel):
    """任务指向的项目/画布/节点当前是否还在、还属于本人。

    ``project_id``/``project_name``/``canvas_name`` 只在目标**仍属于本人且未软删**时
    才有值；目标没了就返回 null，但任务自己的 ``canvas_id``/``node_id`` 仍然保留在
    条目上（历史不能因为目标消失而丢）。
    """

    project_id: str | None = None
    project_name: str | None = None
    canvas_name: str | None = None
    canvas_available: bool = False
    node_available: bool = False


class TaskHistoryResult(BaseModel):
    """结果素材。只披露本人的素材；文件不存在时 ``available=False``。"""

    asset_id: str
    kind: str
    available: bool


class TaskHistoryChargeEntry(BaseModel):
    """按 wallet/bucket 聚合的一条账本摘要。

    ``net = debited - refunded``，保留真实符号（退款多于扣款时为负，不 clamp）。
    免费额度按日期桶分行，付费行 ``bucket`` 为 null：两者数字不合并。
    """

    wallet: str
    bucket: str | None = None
    debited: int = 0
    refunded: int = 0
    net: int = 0


class TaskHistoryCharges(BaseModel):
    """任务账本摘要。``has_records=False`` 表示**没有账本行**，不是"扣了 0"。"""

    has_records: bool = False
    entries: list[TaskHistoryChargeEntry] = Field(default_factory=list)


class TaskHistoryItem(BaseModel):
    id: str
    model_id: str
    wallet: str
    status: str
    phase: str
    created_at: str
    started_at: str | None = None
    finished_at: str | None = None
    canvas_id: str
    node_id: str
    error_code: str | None = None
    error_message: str | None = None
    target: TaskHistoryTarget
    result: TaskHistoryResult | None = None
    charges: TaskHistoryCharges


class TaskHistoryPage(BaseModel):
    items: list[TaskHistoryItem] = Field(default_factory=list)
    next_cursor: str | None = None
