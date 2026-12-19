"""Provider「提交 / 轮询」两段式契约测试。

覆盖契约第 3 节（docs/specs/2026-10-31-work5-queue-contract.md）：

- ``submit_task`` 只发一次创建请求就返回远端 ID，**绝不 sleep、绝不轮询**；
- ``poll_task`` 单次调用只发一次查询，"仍在进行中"用 ``GenResult(status="pending")`` 表达；
- 旧 ``generate_image`` / ``generate_video`` 仍是 submit + deadline 轮询的同步兼容路径，
  错误码、超时值与改造前一致；
- 拿不到远端 ID 时 ``submit_task`` 必须 ``status="failed"``，绝不能报 submitted。

全程不联网、不读真实 Key：``httpx.Client`` 被替换成只记录调用的假客户端，
``time`` 被替换成假时钟（"绝不允许 sleep"的用例里 sleep 一被调用就 fail）。
"""

from __future__ import annotations

import base64

import httpx
import pytest

from app.providers import agnes as agnes_mod
from app.providers import dashscope as dashscope_mod
from app.providers import minimax as minimax_mod
from app.providers import volcengine as volcengine_mod
from app.providers.agnes import AgnesProvider
from app.providers.base import (
    PollRequest,
    SubmitRequest,
    is_pending,
    is_resumable,
    supports_two_phase,
)
from app.providers.dashscope import DashScopeProvider
from app.providers.laozhang import LaozhangProvider
from app.providers.minimax import MinimaxProvider
from app.providers.volcengine import VolcengineProvider

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16
MP4 = b"\x00\x00\x00\x18ftypmp42" + b"1" * 16


# ---------- 测试基础设施 ----------


class Recorder:
    """假 ``httpx.Client``：记录每次调用，响应由 ``responder`` 决定。"""

    def __init__(self, responder):
        self.responder = responder
        self.calls: list[tuple[str, str, dict]] = []

    def install(self, monkeypatch) -> "Recorder":
        rec = self

        class _FakeClient:
            def __init__(self, *args, **kwargs):
                self.timeout = kwargs.get("timeout")

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def post(self, url, **kwargs):
                rec.calls.append(("POST", str(url), kwargs))
                return rec.responder("POST", str(url), kwargs)

            def get(self, url, **kwargs):
                rec.calls.append(("GET", str(url), kwargs))
                return rec.responder("GET", str(url), kwargs)

        monkeypatch.setattr(httpx, "Client", _FakeClient)
        return self

    @property
    def methods(self) -> list[str]:
        return [method for method, _url, _kw in self.calls]

    def only(self) -> tuple[str, str, dict]:
        assert len(self.calls) == 1, f"期望只有一次请求，实际 {self.methods}"
        return self.calls[0]


class NoSleepClock:
    """submit_task / poll_task 内部一旦 sleep 就立刻失败。"""

    def __init__(self) -> None:
        self.sleeps = 0

    def time(self) -> float:
        return 0.0

    def sleep(self, seconds) -> None:
        self.sleeps += 1
        raise AssertionError("两段式接口内部不允许 sleep")


class FakeClock:
    """把 ``time.time()`` / ``time.sleep()`` 换成不留真实等待的假时钟。"""

    def __init__(self, step: float = 5.0) -> None:
        self.now = 0.0
        self.step = step
        self.sleeps = 0

    def time(self) -> float:
        return self.now

    def sleep(self, seconds) -> None:
        self.sleeps += 1
        self.now += self.step


def json_response(body: dict, status_code: int = 200) -> httpx.Response:
    return httpx.Response(status_code, json=body)


def bytes_response(raw: bytes, mime: str = "application/octet-stream") -> httpx.Response:
    return httpx.Response(200, content=raw, headers={"content-type": mime})


def minimax() -> MinimaxProvider:
    return MinimaxProvider(base_url="https://mm.test/v1", api_key="test-key")


def dashscope() -> DashScopeProvider:
    return DashScopeProvider(base_url="https://dash.test/compatible-mode/v1", api_key="test-key")


def volcengine() -> VolcengineProvider:
    return VolcengineProvider(base_url="https://ark.test/api/v3", api_key="test-key")


def agnes() -> AgnesProvider:
    return AgnesProvider(base_url="https://agnes.test/v1", api_key="test-key")


# ---------- MiniMax：视频异步任务 ----------


def test_minimax_submit_task_only_creates_once(monkeypatch):
    clock = NoSleepClock()
    monkeypatch.setattr(minimax_mod, "time", clock)
    rec = Recorder(lambda m, u, kw: json_response({"task_id": "mm-1"})).install(monkeypatch)

    outcome = minimax().submit_task(
        SubmitRequest(kind="video", model="minimax-video-01", prompt="p")
    )

    assert outcome.status == "submitted"
    assert outcome.provider_task_id == "mm-1"
    assert outcome.error_code is None and outcome.result is None
    method, url, kwargs = rec.only()
    assert method == "POST"
    assert url == "https://mm.test/v1/video_generation"
    assert kwargs["json"] == {"model": "minimax-video-01", "prompt": "p"}
    assert clock.sleeps == 0


def test_minimax_poll_task_single_query_pending(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({"status": "processing"})).install(monkeypatch)

    result = minimax().poll_task(
        PollRequest(kind="video", model="minimax-video-01", provider_task_id="mm-1")
    )

    assert is_pending(result) is True
    assert result.status == "pending"
    assert result.image_bytes is None and result.error_code is None
    method, url, kwargs = rec.only()
    assert method == "GET"
    assert url == "https://mm.test/v1/query/video_generation"
    assert kwargs["params"] == {"task_id": "mm-1"}


def test_minimax_poll_task_completed_downloads_video(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())

    def responder(method, url, kwargs):
        if url.endswith("/query/video_generation"):
            return json_response({"status": "success", "file_id": "https://cdn.test/v.mp4"})
        return bytes_response(MP4, "video/mp4")

    rec = Recorder(responder).install(monkeypatch)

    result = minimax().poll_task(
        PollRequest(kind="video", model="minimax-video-01", provider_task_id="mm-1")
    )

    assert result.status == "succeeded"
    assert result.mime == "video/mp4"
    assert result.image_bytes == MP4
    assert rec.methods == ["GET", "GET"]
    assert rec.calls[1][1] == "https://cdn.test/v.mp4"


def test_minimax_poll_task_failed_maps_video_failed(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({"status": "failed", "message": "boom"})).install(
        monkeypatch
    )

    result = minimax().poll_task(
        PollRequest(kind="video", model="minimax-video-01", provider_task_id="mm-1")
    )

    assert result.status == "failed"
    assert result.error_code == "provider_video_failed"
    assert "boom" in result.error_message


def test_minimax_poll_task_file_id_needs_file_api(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({"status": "success", "file_id": "1024"})).install(
        monkeypatch
    )

    result = minimax().poll_task(
        PollRequest(kind="video", model="minimax-video-01", provider_task_id="mm-1")
    )

    assert result.status == "failed"
    assert result.error_code == "provider_need_file_api"


def test_minimax_submit_task_without_id_is_failed(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({})).install(monkeypatch)

    outcome = minimax().submit_task(SubmitRequest(kind="video", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.status != "submitted"
    assert outcome.error_code == "provider_empty"
    assert outcome.provider_task_id is None


def test_minimax_submit_task_unsupported_kind(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({"task_id": "x"})).install(monkeypatch)

    outcome = minimax().submit_task(SubmitRequest(kind="image", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "unsupported_kind"
    assert rec.calls == []


def test_minimax_submit_task_unreachable(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())

    def responder(method, url, kwargs):
        raise httpx.ConnectError("no route")

    Recorder(responder).install(monkeypatch)

    outcome = minimax().submit_task(SubmitRequest(kind="video", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "provider_unreachable"


def test_minimax_generate_video_legacy_end_to_end(monkeypatch):
    clock = FakeClock(step=5)
    monkeypatch.setattr(minimax_mod, "time", clock)
    state = {"polls": 0}

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"task_id": "mm-1"})
        if url.endswith("/query/video_generation"):
            state["polls"] += 1
            if state["polls"] == 1:
                return json_response({"status": "running"})
            return json_response({"status": "success", "url": "https://cdn.test/v.mp4"})
        return bytes_response(MP4, "video/mp4")

    rec = Recorder(responder).install(monkeypatch)

    result = minimax().generate_video(model="m", prompt="p")

    assert result.status == "succeeded"
    assert result.image_bytes == MP4
    assert result.mime == "video/mp4"
    assert rec.methods == ["POST", "GET", "GET", "GET"]
    assert clock.sleeps == 2  # 两次轮询各等一次，行为与改造前一致


def test_minimax_generate_video_legacy_timeout_error_code(monkeypatch):
    clock = FakeClock(step=1000)
    monkeypatch.setattr(minimax_mod, "time", clock)

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"task_id": "mm-1"})
        return json_response({"status": "running"})

    Recorder(responder).install(monkeypatch)

    result = minimax().generate_video(model="m", prompt="p")

    assert result.status == "failed"
    assert result.error_code == "provider_timeout"
    assert "超时" in result.error_message


def test_minimax_generate_video_legacy_missing_key(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({"task_id": "x"})).install(monkeypatch)
    provider = minimax()
    provider.api_key = ""

    result = provider.generate_video(model="m", prompt="p")

    assert result.status == "failed"
    assert result.error_code == "provider_not_configured"
    assert rec.calls == []


# ---------- DashScope：图片 + 视频 ----------


def test_dashscope_submit_task_image_creates_once(monkeypatch):
    clock = NoSleepClock()
    monkeypatch.setattr(dashscope_mod, "time", clock)
    rec = Recorder(lambda m, u, kw: json_response({"output": {"task_id": "ds-1"}})).install(
        monkeypatch
    )

    outcome = dashscope().submit_task(
        SubmitRequest(kind="image", model="wanx-v1", prompt="cat", size="1024x768")
    )

    assert outcome.status == "submitted"
    assert outcome.provider_task_id == "ds-1"
    method, url, kwargs = rec.only()
    assert method == "POST"
    assert url == "https://dash.test/api/v1/services/aigc/text2image/image-synthesis"
    assert kwargs["json"]["parameters"]["size"] == "1024*768"
    assert kwargs["json"]["input"] == {"prompt": "cat"}
    assert kwargs["headers"]["X-DashScope-Async"] == "enable"
    assert clock.sleeps == 0


def test_dashscope_submit_task_video_creates_once(monkeypatch):
    clock = NoSleepClock()
    monkeypatch.setattr(dashscope_mod, "time", clock)
    rec = Recorder(lambda m, u, kw: json_response({"output": {"task_id": "ds-v1"}})).install(
        monkeypatch
    )

    outcome = dashscope().submit_task(
        SubmitRequest(kind="video", model="wanx-t2v", prompt="sea", size="1280x720")
    )

    assert outcome.status == "submitted"
    assert outcome.provider_task_id == "ds-v1"
    _method, url, kwargs = rec.only()
    assert url == "https://dash.test/api/v1/services/aigc/video-generation/video-synthesis"
    assert kwargs["json"]["input"] == {"prompt": "sea"}
    assert kwargs["json"]["parameters"]["size"] == "1280*720"


def test_dashscope_poll_task_pending_and_completed(monkeypatch):
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())
    state = {"polls": 0}

    def responder(method, url, kwargs):
        if url.endswith("/tasks/ds-1"):
            state["polls"] += 1
            if state["polls"] == 1:
                return json_response({"output": {"task_status": "RUNNING"}})
            return json_response(
                {
                    "output": {
                        "task_status": "SUCCEEDED",
                        "results": [{"url": "https://cdn.test/i.png"}],
                    }
                }
            )
        return bytes_response(PNG, "image/png")

    rec = Recorder(responder).install(monkeypatch)
    provider = dashscope()
    req = PollRequest(kind="image", model="wanx-v1", provider_task_id="ds-1")

    pending = provider.poll_task(req)
    assert pending.status == "pending"

    done = provider.poll_task(req)
    assert done.status == "succeeded"
    assert done.image_bytes == PNG
    assert done.mime == "image/png"
    # 两次 poll → 两次查询 + 一次下载，每次 poll 只发一次查询
    assert rec.methods == ["GET", "GET", "GET"]
    assert rec.calls[0][1] == "https://dash.test/api/v1/tasks/ds-1"
    assert rec.calls[1][1] == "https://dash.test/api/v1/tasks/ds-1"
    assert rec.calls[2][1] == "https://cdn.test/i.png"


def test_dashscope_poll_task_video_mime(monkeypatch):
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())

    def responder(method, url, kwargs):
        if url.endswith("/tasks/ds-v1"):
            return json_response(
                {"output": {"task_status": "SUCCESS", "video_url": "https://cdn.test/v.mp4"}}
            )
        return bytes_response(MP4, "video/mp4")

    Recorder(responder).install(monkeypatch)

    result = dashscope().poll_task(
        PollRequest(kind="video", model="wanx-t2v", provider_task_id="ds-v1")
    )

    assert result.status == "succeeded"
    assert result.mime == "video/mp4"
    assert result.image_bytes == MP4


def test_dashscope_poll_task_failed(monkeypatch):
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())
    Recorder(
        lambda m, u, kw: json_response({"output": {"task_status": "FAILED", "message": "bad"}})
    ).install(monkeypatch)

    result = dashscope().poll_task(
        PollRequest(kind="image", model="wanx-v1", provider_task_id="ds-1")
    )

    assert result.status == "failed"
    assert result.error_code == "provider_error"
    assert "bad" in result.error_message


def test_dashscope_submit_task_without_id_is_failed(monkeypatch):
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({"output": {}})).install(monkeypatch)

    outcome = dashscope().submit_task(SubmitRequest(kind="image", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "provider_empty"


def test_dashscope_submit_task_unsupported_kind(monkeypatch):
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({})).install(monkeypatch)

    outcome = dashscope().submit_task(SubmitRequest(kind="text", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "unsupported_kind"
    assert rec.calls == []


def test_dashscope_generate_image_legacy_end_to_end(monkeypatch):
    clock = FakeClock(step=4)
    monkeypatch.setattr(dashscope_mod, "time", clock)
    state = {"polls": 0}

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"output": {"task_id": "ds-1"}})
        if url.endswith("/tasks/ds-1"):
            state["polls"] += 1
            if state["polls"] == 1:
                return json_response({"output": {"task_status": "PENDING"}})
            return json_response(
                {
                    "output": {
                        "task_status": "SUCCEEDED",
                        "results": [{"url": "https://cdn.test/i.png"}],
                    }
                }
            )
        return bytes_response(PNG, "image/png")

    rec = Recorder(responder).install(monkeypatch)

    result = dashscope().generate_image(model="wanx-v1", prompt="cat", size="1024x1024")

    assert result.status == "succeeded"
    assert result.image_bytes == PNG
    assert rec.methods[0] == "POST"
    assert clock.sleeps == 2


def test_dashscope_generate_image_legacy_timeout_error_code(monkeypatch):
    clock = FakeClock(step=1000)
    monkeypatch.setattr(dashscope_mod, "time", clock)

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"output": {"task_id": "ds-1"}})
        return json_response({"output": {"task_status": "RUNNING"}})

    Recorder(responder).install(monkeypatch)

    result = dashscope().generate_image(model="wanx-v1", prompt="cat")

    assert result.status == "failed"
    assert result.error_code == "provider_timeout"


# ---------- 火山方舟：视频异步任务 ----------


def test_volcengine_submit_task_only_creates_once(monkeypatch):
    clock = NoSleepClock()
    monkeypatch.setattr(volcengine_mod, "time", clock)
    rec = Recorder(lambda m, u, kw: json_response({"id": "vc-1"})).install(monkeypatch)

    outcome = volcengine().submit_task(SubmitRequest(kind="video", model="seedance", prompt="p"))

    assert outcome.status == "submitted"
    assert outcome.provider_task_id == "vc-1"
    method, url, kwargs = rec.only()
    assert method == "POST"
    assert url == "https://ark.test/api/v3/contents/generations/tasks"
    assert kwargs["json"] == {"model": "seedance", "content": [{"type": "text", "text": "p"}]}
    assert clock.sleeps == 0


def test_volcengine_submit_task_busy_maps_429(monkeypatch):
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    Recorder(
        lambda m, u, kw: json_response({"error": {"message": "rate limit"}}, status_code=429)
    ).install(monkeypatch)

    outcome = volcengine().submit_task(SubmitRequest(kind="video", model="seedance", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "provider_busy"


def test_volcengine_two_images_are_first_and_last_frame(monkeypatch):
    """两张参考图必须标成「首帧 + 尾帧」。

    原先两张都标 ``first_frame``：用户传首尾帧时，生成的视频会从错误状态开始，
    而且**没有任何用户可见的报错**——只有这条断言能守住它不再回来。
    """
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({"id": "vc-2"})).install(monkeypatch)

    volcengine().submit_task(
        SubmitRequest(kind="video", model="seedance", prompt="p", reference_images=[PNG, MP4])
    )

    _method, _url, kwargs = rec.only()
    frames = [item for item in kwargs["json"]["content"] if item.get("type") == "image_url"]
    assert [item["role"] for item in frames] == ["first_frame", "last_frame"]
    # 改 role 不许顺手改图：顺序与 base64 编码都要原样
    assert frames[0]["image_url"]["url"].endswith(base64.b64encode(PNG).decode())
    assert frames[1]["image_url"]["url"].endswith(base64.b64encode(MP4).decode())


def test_volcengine_poll_task_pending_then_completed(monkeypatch):
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    state = {"polls": 0}

    def responder(method, url, kwargs):
        if url.endswith("/contents/generations/tasks/vc-1"):
            state["polls"] += 1
            if state["polls"] == 1:
                return json_response({"status": "running"})
            return json_response(
                {"status": "succeeded", "content": {"video_url": "https://cdn.test/v.mp4"}}
            )
        return bytes_response(MP4, "video/mp4")

    rec = Recorder(responder).install(monkeypatch)
    provider = volcengine()
    req = PollRequest(kind="video", model="seedance", provider_task_id="vc-1")

    assert provider.poll_task(req).status == "pending"
    done = provider.poll_task(req)
    assert done.status == "succeeded"
    assert done.image_bytes == MP4
    assert done.mime == "video/mp4"
    assert rec.calls[0][1] == "https://ark.test/api/v3/contents/generations/tasks/vc-1"


def test_volcengine_poll_task_failed(monkeypatch):
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({"status": "failed", "error": "nope"})).install(
        monkeypatch
    )

    result = volcengine().poll_task(
        PollRequest(kind="video", model="seedance", provider_task_id="vc-1")
    )

    assert result.status == "failed"
    assert result.error_code == "provider_video_failed"


def test_volcengine_submit_task_without_id_is_failed(monkeypatch):
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({})).install(monkeypatch)

    outcome = volcengine().submit_task(SubmitRequest(kind="video", model="seedance", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "provider_empty"


def test_volcengine_submit_task_unsupported_kind(monkeypatch):
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({"id": "x"})).install(monkeypatch)

    outcome = volcengine().submit_task(SubmitRequest(kind="image", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "unsupported_kind"
    assert rec.calls == []


def test_volcengine_generate_video_legacy_end_to_end(monkeypatch):
    clock = FakeClock(step=5)
    monkeypatch.setattr(volcengine_mod, "time", clock)
    state = {"polls": 0}

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"id": "vc-1"})
        if url.endswith("/contents/generations/tasks/vc-1"):
            state["polls"] += 1
            if state["polls"] == 1:
                return json_response({"status": "queued"})
            return json_response({"status": "succeeded", "video_url": "https://cdn.test/v.mp4"})
        return bytes_response(MP4, "video/mp4")

    rec = Recorder(responder).install(monkeypatch)

    result = volcengine().generate_video(model="seedance", prompt="p")

    assert result.status == "succeeded"
    assert result.image_bytes == MP4
    assert rec.methods == ["POST", "GET", "GET", "GET"]
    assert clock.sleeps == 2


def test_volcengine_generate_video_legacy_timeout_error_code(monkeypatch):
    clock = FakeClock(step=1000)
    monkeypatch.setattr(volcengine_mod, "time", clock)

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"id": "vc-1"})
        return json_response({"status": "running"})

    Recorder(responder).install(monkeypatch)

    result = volcengine().generate_video(model="seedance", prompt="p")

    assert result.status == "failed"
    assert result.error_code == "provider_timeout"


# ---------- Agnes / Sapiens：视频异步任务 ----------


def test_agnes_submit_task_only_creates_once(monkeypatch):
    clock = NoSleepClock()
    monkeypatch.setattr(agnes_mod, "time", clock)
    rec = Recorder(lambda m, u, kw: json_response({"video_id": "ag-1"})).install(monkeypatch)

    outcome = agnes().submit_task(
        SubmitRequest(kind="video", model="agnes-video-25-flash", prompt="p")
    )

    assert outcome.status == "submitted"
    assert outcome.provider_task_id == "ag-1"
    method, url, kwargs = rec.only()
    assert method == "POST"
    assert url == "https://agnes.test/v1/videos"
    assert kwargs["json"]["mode"] == "text"
    assert kwargs["json"]["size"] == "720P"
    assert clock.sleeps == 0


def test_agnes_submit_task_queue_full_does_not_wait(monkeypatch):
    """队列满只回错误码，绝不自己 sleep 排队（排队交给 worker 的退避）。"""
    clock = NoSleepClock()
    monkeypatch.setattr(agnes_mod, "time", clock)
    Recorder(
        lambda m, u, kw: json_response(
            {"code": "video_queue_full", "message": "queue is full"}, status_code=429
        )
    ).install(monkeypatch)

    outcome = agnes().submit_task(
        SubmitRequest(kind="video", model="agnes-video-25-flash", prompt="p")
    )

    assert outcome.status == "failed"
    assert outcome.error_code == "video_queue_full"
    assert clock.sleeps == 0


def test_agnes_poll_task_pending_reports_progress(monkeypatch):
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())
    def responder(method, url, kwargs):
        return json_response({"status": "processing", "progress": 40})

    rec = Recorder(responder).install(monkeypatch)

    result = agnes().poll_task(
        PollRequest(kind="video", model="agnes-video-25-flash", provider_task_id="ag-1")
    )

    assert result.status == "pending"
    assert result.usage == {"progress": 40}
    method, url, _kwargs = rec.only()
    assert method == "GET"
    assert url == "https://agnes.test/agnesapi?video_id=ag-1&model_name=agnes-video-25-flash"


def test_agnes_poll_task_completed_downloads_video(monkeypatch):
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())

    def responder(method, url, kwargs):
        if url.startswith("https://agnes.test/agnesapi"):
            return json_response({"status": "completed", "url": "https://cdn.test/v.mp4"})
        return bytes_response(MP4, "video/mp4")

    Recorder(responder).install(monkeypatch)

    result = agnes().poll_task(
        PollRequest(kind="video", model="agnes-video-25-flash", provider_task_id="ag-1")
    )

    assert result.status == "succeeded"
    assert result.image_bytes == MP4
    assert result.mime == "video/mp4"


def test_agnes_poll_task_failed(monkeypatch):
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({"status": "failed", "message": "nope"})).install(
        monkeypatch
    )

    result = agnes().poll_task(
        PollRequest(kind="video", model="agnes-video-25-flash", provider_task_id="ag-1")
    )

    assert result.status == "failed"
    assert result.error_code == "provider_video_failed"


def test_agnes_submit_task_without_id_is_failed(monkeypatch):
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({})).install(monkeypatch)

    outcome = agnes().submit_task(
        SubmitRequest(kind="video", model="agnes-video-25-flash", prompt="p")
    )

    assert outcome.status == "failed"
    assert outcome.error_code == "provider_empty"


def test_agnes_submit_task_unsupported_kind(monkeypatch):
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())
    rec = Recorder(lambda m, u, kw: json_response({"video_id": "x"})).install(monkeypatch)

    outcome = agnes().submit_task(SubmitRequest(kind="text", model="m", prompt="p"))

    assert outcome.status == "failed"
    assert outcome.error_code == "unsupported_kind"
    assert rec.calls == []


def test_agnes_generate_video_legacy_keeps_queue_retry(monkeypatch):
    """同步兼容路径保留「队列满就排队等待」的旧行为。"""
    clock = FakeClock(step=30)
    monkeypatch.setattr(agnes_mod, "time", clock)
    state = {"creates": 0}

    def responder(method, url, kwargs):
        if method == "POST":
            state["creates"] += 1
            if state["creates"] == 1:
                return json_response(
                    {"code": "video_queue_full", "message": "queue is full"}, status_code=429
                )
            return json_response({"video_id": "ag-1"})
        if url.startswith("https://agnes.test/agnesapi"):
            return json_response({"status": "completed", "url": "https://cdn.test/v.mp4"})
        return bytes_response(MP4, "video/mp4")

    rec = Recorder(responder).install(monkeypatch)

    result = agnes().generate_video(model="agnes-video-25-flash", prompt="p")

    assert result.status == "succeeded"
    assert result.mime == "video/mp4"
    assert result.image_bytes == MP4
    assert rec.methods == ["POST", "POST", "GET", "GET"]
    assert clock.sleeps == 2  # 一次排队等待 + 一次轮询间隔（与改造前一致）


def test_agnes_generate_video_legacy_timeout_mentions_progress(monkeypatch):
    clock = FakeClock(step=1000)
    monkeypatch.setattr(agnes_mod, "time", clock)

    def responder(method, url, kwargs):
        if method == "POST":
            return json_response({"video_id": "ag-1"})
        return json_response({"status": "processing", "progress": 15})

    Recorder(responder).install(monkeypatch)

    result = agnes().generate_video(model="agnes-video-25-flash", prompt="p")

    assert result.status == "failed"
    assert result.error_code == "provider_timeout"
    assert "15%" in result.error_message


# ---------- 契约形状 ----------


def test_is_resumable_flags(monkeypatch):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    assert is_resumable(minimax()) is True
    assert is_resumable(dashscope()) is True
    assert is_resumable(volcengine()) is True
    assert is_resumable(agnes()) is True
    assert is_resumable(LaozhangProvider(base_url="https://x.test/v1", api_key="k")) is False
    assert is_resumable(object()) is False


def test_supports_two_phase_is_kind_aware():
    """异步接口只覆盖部分 kind：图片在 MiniMax/火山上仍走同步 generate_image。"""
    assert supports_two_phase(minimax(), "video") is True
    assert supports_two_phase(minimax(), "image") is False
    assert supports_two_phase(dashscope(), "image") is True
    assert supports_two_phase(dashscope(), "video") is True
    assert supports_two_phase(volcengine(), "video") is True
    assert supports_two_phase(volcengine(), "image") is False
    assert supports_two_phase(agnes(), "video") is True
    assert supports_two_phase(agnes(), "text") is False
    sync_only = LaozhangProvider(base_url="https://x.test/v1", api_key="k")
    assert supports_two_phase(sync_only, "image") is False


@pytest.mark.parametrize(
    ("factory", "kind"),
    [
        (minimax, "video"),
        (dashscope, "image"),
        (volcengine, "video"),
        (agnes, "video"),
    ],
)
def test_submit_task_never_claims_submitted_without_id(monkeypatch, factory, kind):
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())
    Recorder(lambda m, u, kw: json_response({})).install(monkeypatch)

    outcome = factory().submit_task(SubmitRequest(kind=kind, model="m", prompt="p"))

    assert outcome.status != "submitted"
    assert outcome.provider_task_id is None
    assert outcome.error_code


@pytest.mark.parametrize(
    ("factory", "kind", "task_id"),
    [
        (minimax, "video", "mm-1"),
        (dashscope, "image", "ds-1"),
        (dashscope, "video", "ds-v1"),
        (volcengine, "video", "vc-1"),
        (agnes, "video", "ag-1"),
    ],
)
def test_poll_task_transport_error_stays_pending(monkeypatch, factory, kind, task_id):
    """单次查询遇到网络错误只表示"还没结果"，退避与总截止由 worker 管。"""
    monkeypatch.setattr(minimax_mod, "time", NoSleepClock())
    monkeypatch.setattr(dashscope_mod, "time", NoSleepClock())
    monkeypatch.setattr(volcengine_mod, "time", NoSleepClock())
    monkeypatch.setattr(agnes_mod, "time", NoSleepClock())

    def responder(method, url, kwargs):
        raise httpx.ConnectError("no route")

    rec = Recorder(responder).install(monkeypatch)

    result = factory().poll_task(PollRequest(kind=kind, model="m", provider_task_id=task_id))

    assert result.status == "pending"
    assert len(rec.calls) == 1
