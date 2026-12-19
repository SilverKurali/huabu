"""错误码文案的完整性护栏。

为什么需要这条测试
------------------
``app/providers/errors.py`` 的 ``ALL_CODES`` 是**服务端闭集**（33 个），
``app/task_history.py`` 的 ``SAFE_ERROR_MESSAGES`` 是任务历史 API 的白名单。
白名单里没有的码会被降级成 ``GENERIC_ERROR_MESSAGE`` —— 不泄漏，但运营只看到
「任务失败」四个字，既不知道该找供应商还是找用户，也没法写进对外话术。

历史上就漏过：``provider_task_failed`` 与 ``unsupported_operation`` 两个码
一直没有文案，直到客户端把码表补到 33/33 时才发现。所以这里把「服务端每个码
都有具体文案」变成一条断言，而不是靠人记得。

客户端那一半在 ``apps/client/src/canvas/upstreamErrors.codes.test.ts``，
它反过来解析服务端源码里新增的码，服务端加码而客户端漏译就会红。
两条测试合起来才闭环：**这边管服务端自己有文案，那边管客户端认得**。
"""

from __future__ import annotations

import re

from app.providers.errors import ALL_CODES, SAFE_MESSAGES
from app.task_history import GENERIC_ERROR_MESSAGE, SAFE_ERROR_MESSAGES

#: 文案里唯一允许出现的拉丁字母：产品名 FFmpeg（没有中文等价说法）。
LATIN_WHITELIST = ("FFmpeg",)


def test_every_closed_set_code_has_safe_message() -> None:
    """``ALL_CODES`` 里每个码都必须能在安全文案表里查到。"""
    missing = sorted(ALL_CODES - set(SAFE_ERROR_MESSAGES))
    assert missing == [], f"这些码没有安全文案，会降级成通用文案：{missing}"


def test_safe_messages_are_specific_not_generic() -> None:
    """有文案不等于文案有用：不许拿通用文案充数。"""
    generic = [code for code in ALL_CODES if SAFE_ERROR_MESSAGES[code] == GENERIC_ERROR_MESSAGE]
    assert generic == [], f"这些码的文案等于通用兜底，等于没有：{generic}"


def test_safe_messages_are_chinese_only() -> None:
    """面向用户的第一行句子不该混英文标识符（FFmpeg 除外）。"""
    offenders: list[tuple[str, str]] = []
    for code in sorted(ALL_CODES):
        text = SAFE_ERROR_MESSAGES[code]
        stripped = text
        for allowed in LATIN_WHITELIST:
            stripped = stripped.replace(allowed, "")
        if re.search(r"[A-Za-z]", stripped):
            offenders.append((code, text))
    assert offenders == [], f"文案里出现英文标识符：{offenders}"


def test_safe_messages_do_not_leak_the_code() -> None:
    """文案不许把 wire 码本身写进去（``provider_xxx`` 对用户毫无意义）。"""
    offenders = [code for code in ALL_CODES if code in SAFE_ERROR_MESSAGES[code]]
    assert offenders == [], f"文案里泄漏了错误码：{offenders}"


def test_safe_messages_stay_short() -> None:
    """一行提示，太长会被前端截断成看不懂的半句。"""
    long_ones = [(code, len(SAFE_ERROR_MESSAGES[code])) for code in ALL_CODES if len(SAFE_ERROR_MESSAGES[code]) > 40]
    assert long_ones == [], f"这些文案超过 40 字：{long_ones}"


def test_only_cancelled_by_user_promises_a_refund() -> None:
    """**只有**用户主动取消那一条可以承诺退款。

    ``cancelled_by_user`` 由 ``routers.generate.cancel_task`` 唯一写入，那条路径
    必定全额退款；别的码走的是「可能失败也可能成功」的路径，写「已退回」就会骗人。
    这条断言故意对着**整张表**做，而不是只对 ``ALL_CODES``，因为
    ``cancelled_by_user`` 不在闭集里。
    """
    promising = {code for code, text in SAFE_ERROR_MESSAGES.items() if "退回" in text or "退款" in text}
    assert promising == {"cancelled_by_user"}, f"这些码承诺了退款，但它们的写入路径不保证退款：{promising}"


def test_provider_safe_messages_are_all_merged_in() -> None:
    """``errors.SAFE_MESSAGES`` 是逐条追加进来的，别漏掉任何一条。"""
    missing = sorted(set(SAFE_MESSAGES) - set(SAFE_ERROR_MESSAGES))
    assert missing == [], f"这些新码没并进白名单：{missing}"
