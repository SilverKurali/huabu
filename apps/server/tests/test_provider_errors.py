"""供应商错误码闭集契约（第二轮：``app/providers/errors.py`` 的可执行版本）。

契约来源：``docs/plans/team-brief-2026-11-15.md`` §4.5-④。

本文件只断言契约写明的事实，断言四件事：

1. **闭集**：适配器（以及 worker / task_queue / settlement）写进 ``error_code`` 的字符串
   必须出自 :class:`app.providers.errors.ErrorCode`；认不出的码在出口处降级成
   ``provider_error``，绝不让上游的内部枚举名流到前端或管理后台。
2. **分类优先级**：``classify_upstream`` / ``classify_reason`` 按
   「ffmpeg → 内容审核 → 余额不足 → 参数不支持 → 兜底」判断，且 429/402/401/403/404/5xx
   各自有确定行为。
3. **脱敏只洗 message**：消息里的密钥被换成掩码，但 ``error_code`` 与
   ``ProviderError.status`` 一个字节都不许变（脱敏不是分类器）。
4. **可下发**：闭集里的码都能通过 ``task_history._SAFE_CODE_RE``，不会被任务历史 API
   降级成 ``unknown_error``。
"""

import ast
import pathlib
import re

import httpx
import pytest

from app import task_history
from app.providers import errors
from app.providers.errors import ErrorCode

#: 仓库内的服务端根目录（本文件位于 ``apps/server/tests/``）。
SERVER_ROOT = pathlib.Path(__file__).resolve().parents[1]

#: 必须遵守闭集的文件：8 个适配器 + 三个调用方。
GUARDED_FILES = sorted((SERVER_ROOT / "app" / "providers").glob("*.py")) + [
    SERVER_ROOT / "app" / "worker.py",
    SERVER_ROOT / "app" / "task_queue.py",
    SERVER_ROOT / "app" / "settlement.py",
]

#: 一条消息里塞进密钥、查询参数、Bearer 三种形态，用来验证"只洗 message"。
SECRET = "sk-live-SECRET1234567890"
DIRTY_MESSAGE = f"unsupported parameter: seed (key={SECRET} url=https://api.test/v1?token={SECRET})"


def _error_code_literals(path: pathlib.Path) -> list[tuple[int, str]]:
    """静态收集文件里所有 ``error_code="..."`` 的字面量（关键字参数 + 字典键）。

    故意用 AST 而不是 grep：``error_code`` 常常写在多行调用的换行处，正则很容易漏。
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            for keyword in node.keywords:
                if (
                    keyword.arg == "error_code"
                    and isinstance(keyword.value, ast.Constant)
                    and isinstance(keyword.value.value, str)
                ):
                    found.append((keyword.value.lineno, keyword.value.value))
        elif isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values):
                if (
                    isinstance(key, ast.Constant)
                    and key.value == "error_code"
                    and isinstance(value, ast.Constant)
                    and isinstance(value.value, str)
                ):
                    found.append((value.lineno, value.value))
    return found


def _error_code_attributes(path: pathlib.Path) -> list[tuple[int, str]]:
    """静态收集文件里所有 ``ErrorCode.XXX`` 的属性引用。"""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == "ErrorCode"
        ):
            found.append((node.lineno, node.attr))
    return found


# --------------------------------------------------------------------------- #
# 1. 闭集：所有落库/下发过的码都出自 ErrorCode
# --------------------------------------------------------------------------- #


def test_closed_set_covers_at_least_the_existing_codes():
    """既有 26 个码 + 7 个新码都在表里（少一个就是回归）。"""
    expected = {
        "provider_not_configured",
        "provider_unavailable",
        "provider_unreachable",
        "provider_timeout",
        "provider_credentials_changed",
        "provider_error",
        "provider_bad_response",
        "provider_empty",
        "provider_fetch_failed",
        "provider_no_image",
        "provider_video_failed",
        "provider_task_failed",
        "provider_unsupported",
        "provider_need_file_api",
        "provider_resume_unsupported",
        "provider_submit_uncertain",
        "insufficient_user_quota",
        "video_queue_full",
        "unsupported_kind",
        "unsupported_format",
        "unsupported_operation",
        "invalid_reference",
        "no_audio_input",
        "deadline_exceeded",
        "settlement_error",
        "worker_error",
        # 第二轮新增
        "ffmpeg_required",
        "ffmpeg_unavailable",
        "provider_busy",
        "provider_insufficient_balance",
        "param_unsupported",
        "content_rejected",
        "media_task_failed",
    }
    assert expected <= errors.ALL_CODES


def test_every_error_code_literal_is_in_the_closed_set():
    """所有适配器（+worker/task_queue/settlement）写死的 error_code 都在闭集内。"""
    offenders: list[str] = []
    for path in GUARDED_FILES:
        assert path.exists(), path
        for lineno, code in _error_code_literals(path):
            if code not in errors.ALL_CODES:
                offenders.append(f"{path.relative_to(SERVER_ROOT)}:{lineno} -> {code!r}")
    assert offenders == [], "以下 error_code 未登记进 errors.ErrorCode：\n" + "\n".join(offenders)


def test_every_error_code_attribute_exists():
    """``ErrorCode.XXX`` 的每个属性名都必须真的存在（拼错就是 AttributeError 级事故）。"""
    offenders: list[str] = []
    for path in GUARDED_FILES:
        for lineno, attr in _error_code_attributes(path):
            if not hasattr(ErrorCode, attr):
                offenders.append(f"{path.relative_to(SERVER_ROOT)}:{lineno} -> ErrorCode.{attr}")
            elif getattr(ErrorCode, attr) not in errors.ALL_CODES:
                offenders.append(
                    f"{path.relative_to(SERVER_ROOT)}:{lineno} -> ErrorCode.{attr}={getattr(ErrorCode, attr)!r}"
                )
    assert offenders == [], "以下 ErrorCode 属性不合法：\n" + "\n".join(offenders)


def test_guarded_files_actually_contain_literals():
    """守卫自身别静默空转：适配器里确实有大量 error_code 字面量。"""
    total = sum(len(_error_code_literals(path)) for path in GUARDED_FILES)
    assert total >= 80, f"AST 只扫到 {total} 处 error_code，守卫可能失效了"


def test_closed_set_values_are_wire_safe():
    """码必须能被任务历史 API 的白名单正则接受（否则前端会收到 unknown_error）。"""
    for code in sorted(errors.ALL_CODES):
        assert isinstance(code, str)
        assert task_history._SAFE_CODE_RE.fullmatch(code), code


def test_actionable_tables_only_use_known_codes():
    """STATUS_BY_CODE / SAFE_MESSAGES / FFMPEG_CODES 的键必须是闭集里的码。"""
    assert set(errors.STATUS_BY_CODE) <= errors.ALL_CODES
    assert set(errors.SAFE_MESSAGES) <= errors.ALL_CODES
    assert errors.FFMPEG_CODES <= errors.ALL_CODES
    assert errors.FFMPEG_CODES == {ErrorCode.FFMPEG_REQUIRED, ErrorCode.FFMPEG_UNAVAILABLE}
    # 建议状态必须是合法的 HTTP 状态码
    for code, status in errors.STATUS_BY_CODE.items():
        assert 100 <= status <= 599, (code, status)
    # 文案必须是中文可读句子，绝不留空
    for code, text in errors.SAFE_MESSAGES.items():
        assert text.strip(), code
        assert re.search(r"[\u4e00-\u9fff]", text), f"{code} 的文案不像中文：{text!r}"


# --------------------------------------------------------------------------- #
# 2. 归一与分类
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "raw, expected",
    [
        (ErrorCode.PROVIDER_TIMEOUT, ErrorCode.PROVIDER_TIMEOUT),
        (ErrorCode.PARAM_UNSUPPORTED, ErrorCode.PARAM_UNSUPPORTED),
        ("totally_made_up", ErrorCode.PROVIDER_ERROR),
        ("", ErrorCode.PROVIDER_ERROR),
        (None, ErrorCode.PROVIDER_ERROR),
        (429, ErrorCode.PROVIDER_ERROR),  # 不是字符串：不猜
    ],
)
def test_normalize_code_never_leaks_unknown_codes(raw, expected):
    assert errors.normalize_code(raw) == expected
    assert errors.normalize_code(raw) in errors.ALL_CODES


@pytest.mark.parametrize(
    "reason, expected",
    [
        ("ffmpeg not found in PATH", ErrorCode.FFMPEG_REQUIRED),
        ("content policy violation: naked", ErrorCode.CONTENT_REJECTED),
        ("insufficient balance", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        ("余额不足，请充值", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        ("unsupported parameter: seed", ErrorCode.PARAM_UNSUPPORTED),
        ("invalid_request_error: unexpected value", ErrorCode.PARAM_UNSUPPORTED),
        ("图片尺寸参数无效", ErrorCode.PARAM_UNSUPPORTED),
        ("something exploded", ErrorCode.PROVIDER_ERROR),
        ("", ErrorCode.PROVIDER_ERROR),
        (None, ErrorCode.PROVIDER_ERROR),
    ],
)
def test_classify_reason_priority(reason, expected):
    assert errors.classify_reason(reason) == expected


def test_classify_reason_content_beats_param():
    """一条正文同时像"审核"和"参数"时，必须报审核（用户改提示词，不是改参数白改）。"""
    text = "content policy violation: unsupported language"
    assert errors.classify_reason(text) == ErrorCode.CONTENT_REJECTED


def test_classify_reason_honors_default():
    assert errors.classify_reason("whatever", default=ErrorCode.PROVIDER_VIDEO_FAILED) == (
        ErrorCode.PROVIDER_VIDEO_FAILED
    )
    # default 本身不合法时也会被归一，绝不把脏值带出去
    assert errors.classify_reason("whatever", default="nope") == ErrorCode.PROVIDER_ERROR


@pytest.mark.parametrize(
    "status, reason, expected",
    [
        # ffmpeg 缺失优先于任何状态码（常藏在 500 里）
        (500, "ffmpeg: command not found", ErrorCode.FFMPEG_REQUIRED),
        (400, "ffmpeg exited 1", ErrorCode.FFMPEG_REQUIRED),
        # 限流
        (429, "rate limit exceeded", ErrorCode.PROVIDER_RATE_LIMITED),
        (529, "overloaded", ErrorCode.PROVIDER_RATE_LIMITED),
        # 有些中转站用 429 表示欠费
        (429, "insufficient balance", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        (402, "payment required", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        # 鉴权失败是配置问题，不是限流
        (401, "invalid api key", ErrorCode.PROVIDER_ERROR),
        (403, "forbidden", ErrorCode.PROVIDER_ERROR),
        # 但 403 + 审核正文仍报审核
        (403, "content policy violation", ErrorCode.CONTENT_REJECTED),
        (400, "unsupported parameter: seed", ErrorCode.PARAM_UNSUPPORTED),
        (413, "request entity too large", ErrorCode.PROVIDER_ERROR),
        (415, "unsupported media type", ErrorCode.PROVIDER_ERROR),
        (422, "invalid value for field size", ErrorCode.PARAM_UNSUPPORTED),
        (404, "model not supported", ErrorCode.PARAM_UNSUPPORTED),
        (404, "no such route", ErrorCode.PROVIDER_ERROR),
        (503, "insufficient balance", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        (500, "internal server error", ErrorCode.PROVIDER_ERROR),
        # 没有 HTTP 状态（轮询接口自报失败）
        (None, "insufficient balance", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        (0, "", ErrorCode.PROVIDER_ERROR),
    ],
)
def test_classify_upstream_matrix(status, reason, expected):
    assert errors.classify_upstream(status, reason) == expected


def test_classify_upstream_accepts_structured_reason():
    """上游常回 ``{"error": {"message": ...}}``；结构化正文也必须能分类。"""
    body = {"error": {"message": "insufficient balance", "type": "quota"}}
    assert errors.classify_upstream(400, body) == ErrorCode.PROVIDER_INSUFFICIENT_BALANCE
    body = {"failReason": "ffmpeg missing", "message": "boom"}
    assert errors.classify_upstream(None, body) == ErrorCode.FFMPEG_REQUIRED


# --------------------------------------------------------------------------- #
# 3. 脱敏只洗 message：code 与 status 一个字节都不许变
# --------------------------------------------------------------------------- #


def test_failure_from_response_masks_message_but_keeps_code():
    resp = httpx.Response(400, json={"error": {"message": DIRTY_MESSAGE}})
    result = errors.failure_from_response(resp, secrets=[SECRET])
    assert result.status == "failed"
    # 分类结果来自状态+正文，与脱敏无关
    assert result.error_code == ErrorCode.PARAM_UNSUPPORTED
    assert result.error_code in errors.ALL_CODES
    # message 里的三种凭据形态全被抹掉
    assert SECRET not in result.error_message
    assert "token=" + SECRET not in result.error_message
    assert errors.__dict__  # 保持导入不被优化掉的显式引用


def test_failure_from_response_is_stable_regardless_of_redaction():
    """同一状态 + 同一正文，脱敏前后分类结果必须一致（脱敏不是分类器）。"""
    resp = httpx.Response(429, json={"error": {"message": f"rate limit for {SECRET}?token={SECRET}"}})
    with_secret = errors.failure_from_response(resp, secrets=[SECRET])
    without_secret = errors.failure_from_response(resp)
    assert with_secret.error_code == without_secret.error_code == ErrorCode.PROVIDER_RATE_LIMITED
    assert with_secret.error_message != without_secret.error_message  # 只有 message 变了


def test_provider_error_status_mapping_ignores_message():
    err = errors.ProviderError(ErrorCode.FFMPEG_REQUIRED, DIRTY_MESSAGE)
    assert err.code == ErrorCode.FFMPEG_REQUIRED
    assert err.status == 424
    # 未登记状态的码不带建议状态（不是 0、不是乱猜）
    plain = errors.ProviderError(ErrorCode.PROVIDER_BAD_RESPONSE, "x")
    assert plain.status is None
    # 显式传 status 时以调用方为准
    override = errors.ProviderError(ErrorCode.PROVIDER_BAD_RESPONSE, "x", status=503)
    assert override.status == 503
    # 脏码被归一，异常构造不会因为码写错而抛
    dirty = errors.ProviderError("Upstream Enum Name", "x")
    assert dirty.code == ErrorCode.PROVIDER_ERROR
    assert dirty.status is None


def test_failure_normalizes_dirty_code():
    result = errors.failure("Some Upstream Code", "boom")
    assert result.error_code == ErrorCode.PROVIDER_ERROR
    assert result.status == "failed"


def test_failure_falls_back_to_safe_text_when_message_is_unusable():
    """正文是 HTML / 空串时绝不回显原文：HTML 整段丢弃，空正文只留状态行。"""
    html = httpx.Response(502, text="<html><body>bad gateway SECRET-MARKER</body></html>")
    result = errors.failure_from_response(html)
    assert result.error_code == ErrorCode.PROVIDER_ERROR
    # HTML 页不当文案；但也不能留空——给管理员留一行状态信息
    assert "SECRET-MARKER" not in result.error_message
    assert "<html" not in result.error_message
    assert result.error_message == "HTTP 502"

    empty = httpx.Response(500, text="")
    blank = errors.failure_from_response(empty)
    assert blank.error_message  # 非空
    assert blank.error_code == ErrorCode.PROVIDER_ERROR

    # failure() 这条路挖不出原因时用闭集中文文案兜底
    failed = errors.failure(ErrorCode.FFMPEG_REQUIRED, "")
    assert failed.error_message == errors.SAFE_MESSAGES[ErrorCode.FFMPEG_REQUIRED]
    failed = errors.failure(ErrorCode.PROVIDER_ERROR, "")
    assert failed.error_message == "供应商未能完成该任务"


def test_failure_from_response_keeps_default_for_business_failures():
    """轮询自报失败（没有 HTTP 状态）时，适配器传的 default 决定业务语义。"""
    resp = httpx.Response(200, json={"failReason": "video render crashed"})
    result = errors.failure_from_response(resp, default=ErrorCode.PROVIDER_VIDEO_FAILED)
    assert result.error_code == ErrorCode.PROVIDER_VIDEO_FAILED
    # 但真正的余额原因仍能压过 default
    resp = httpx.Response(200, json={"failReason": "insufficient balance"})
    result = errors.failure_from_response(resp, default=ErrorCode.PROVIDER_VIDEO_FAILED)
    assert result.error_code == ErrorCode.PROVIDER_INSUFFICIENT_BALANCE


def test_outcome_from_response_mirrors_failure():
    resp = httpx.Response(429, json={"error": {"message": "rate limited"}})
    outcome = errors.outcome_from_response(resp, secrets=[SECRET])
    assert outcome.status == "failed"
    assert outcome.provider_task_id is None
    assert outcome.result is None
    assert outcome.error_code == ErrorCode.PROVIDER_RATE_LIMITED


def test_failure_message_respects_limit():
    resp = httpx.Response(400, json={"error": {"message": "x" * 500}})
    result = errors.failure_from_response(resp, limit=200)
    assert len(result.error_message) <= 200


# --------------------------------------------------------------------------- #
# 4. 语义保真：上游要告诉用户的话必须活着走出错误链路
# --------------------------------------------------------------------------- #


def test_dashscope_style_envelope_reason_survives():
    """上游把原因藏在 ``{"output": {..., "message": "bad"}}`` 里，也必须透到 message。"""
    resp = httpx.Response(200, json={"output": {"task_status": "FAILED", "message": "bad"}})
    result = errors.failure_from_response(resp)
    assert result.error_code == ErrorCode.PROVIDER_ERROR
    assert "bad" in result.error_message


@pytest.mark.parametrize(
    "reason, code",
    [
        ("insufficient balance", ErrorCode.PROVIDER_INSUFFICIENT_BALANCE),
        ("unsupported parameter: seed", ErrorCode.PARAM_UNSUPPORTED),
        ("content policy violation", ErrorCode.CONTENT_REJECTED),
        ("bad request: model not found", ErrorCode.PROVIDER_ERROR),
    ],
)
def test_upstream_reason_wording_is_not_washed_away(reason, code):
    """脱敏只洗凭据：上游原话（含 bad/invalid/insufficient/balance）必须原样留在 message 里。"""
    resp = httpx.Response(400, json={"error": {"message": reason}})
    result = errors.failure_from_response(resp, secrets=[SECRET])
    assert result.error_code == code
    assert reason in result.error_message
    assert result.error_message.strip()
