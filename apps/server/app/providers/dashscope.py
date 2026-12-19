"""阿里云百炼（DashScope / 通义）适配器。

差异点：
- 文本：走 OpenAI 兼容端点 /compatible-mode/v1/chat/completions（复用通用实现）
- 图片：DashScope 原生异步接口
    POST /api/v1/services/aigc/text2image/image-synthesis   (X-DashScope-Async: enable)
    GET  /api/v1/tasks/{task_id}                            轮询 task_status
  参数 size 用 "宽*高"（星号），不是 "宽x高"
- 视频：通义万相视频同为异步任务，路径 /api/v1/services/aigc/video-generation/video-synthesis

注意：base_url 若填的是 /compatible-mode/v1，会自动推导到 /api/v1。
"""

import time

import httpx

from ..config import settings
from . import redact, recovery
from .base import POLL_PENDING, GenResult, PollRequest, SubmitOutcome, SubmitRequest
from .errors import ErrorCode, classify_reason, outcome_from_response
from .laozhang import _UA, LaozhangProvider
from .timeouts import http_timeout

_SUBMIT_PATHS = {
    "image": "/services/aigc/text2image/image-synthesis",
    "video": "/services/aigc/video-generation/video-synthesis",
}


class DashScopeProvider(LaozhangProvider):
    name = "dashscope"
    supported_kinds = ("image", "video")
    # 图片/视频都是异步任务：提交拿 task_id，之后可用 poll_task 跨进程恢复
    supports_resume = True

    def _api_root(self) -> str:
        base = self.base_url.rstrip("/")
        if "/compatible-mode/" in base:
            return base.split("/compatible-mode/")[0] + "/api/v1"
        if base.endswith("/api/v1"):
            return base
        return base + "/api/v1"

    # ---------- 两段式：提交 / 轮询 ----------

    def submit_task(self, req: SubmitRequest) -> SubmitOutcome:
        """只创建远端任务，拿到 task_id 立刻返回；不 sleep、不轮询。"""
        if req.kind not in _SUBMIT_PATHS:
            return SubmitOutcome(
                status="failed",
                error_code="unsupported_kind",
                error_message=f"DashScope 适配器不支持 {req.kind} 的异步任务",
            )
        if not self.api_key:
            return SubmitOutcome(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 DashScope Key",
            )
        # R90：SubmitRequest.size 默认改为空串（未指定）后，这里要兜住图片默认档
        wh = (req.size or "1024x1024").replace("x", "*").replace("X", "*")
        payload = {
            "model": req.model,
            "input": {"prompt": req.prompt},
            "parameters": {"size": wh, "n": 1},
        }
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "X-DashScope-Async": "enable",
            "Content-Type": "application/json",
            "User-Agent": _UA,
        }
        try:
            with httpx.Client(timeout=http_timeout(90)) as client:
                resp = client.post(
                    f"{self._api_root()}{_SUBMIT_PATHS[req.kind]}",
                    json=payload,
                    headers=headers,
                )
        except httpx.HTTPError as exc:
            return SubmitOutcome(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )

        if resp.status_code != 200:
            return outcome_from_response(resp, secrets=[self.api_key])
        try:
            body = resp.json()
            task_id = (body.get("output") or {}).get("task_id") or body.get("task_id")
        except ValueError:
            return SubmitOutcome(
                status="failed", error_code="provider_bad_response", error_message="返回格式异常"
            )
        if not task_id:
            return SubmitOutcome(
                status="failed", error_code="provider_empty", error_message="未返回 task_id"
            )
        # Toonflow saveTaskData：接单即落恢复数据（与 provider_task_id 同一笔事务）。
        recovery.save_task_data(
            {"task_id": str(task_id), "kind": req.kind, "model": req.model},
            secrets=[self.api_key],
        )
        return SubmitOutcome(status="submitted", provider_task_id=str(task_id))

    def poll_task(self, req: PollRequest) -> GenResult:
        """只查询一次：终态 GenResult，或 GenResult(status="pending")。"""
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 DashScope Key",
            )
        headers = {"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA}
        try:
            with httpx.Client(timeout=http_timeout(60)) as client:
                resp = client.get(
                    f"{self._api_root()}/tasks/{req.provider_task_id}", headers=headers
                )
        except httpx.HTTPError:
            return GenResult(status=POLL_PENDING)  # 瞬时故障：交给 worker 退避重试
        if resp.status_code != 200:
            return GenResult(status=POLL_PENDING)
        try:
            body = resp.json()
        except ValueError:
            return GenResult(status=POLL_PENDING)
        out = body.get("output") or {}
        status = str(out.get("task_status") or "").upper()
        if status in ("SUCCEEDED", "SUCCESS"):
            results = out.get("results") or []
            url = None
            for item in results:
                url = item.get("url") or item.get("video_url")
                if url:
                    break
            if not url:
                url = out.get("video_url") or out.get("url")
            if not url:
                return GenResult(
                    status="failed", error_code="provider_empty", error_message="任务完成但没有产物地址"
                )
            fetched = self._fetch_url(url)
            if fetched.status == "succeeded" and req.kind == "video":
                fetched.mime = "video/mp4"
            return fetched
        if status in ("FAILED", "CANCELED", "UNKNOWN"):
            # DashScope 把可读原因放在 ``output.message`` 里，外层只有 ``output`` 这一个键，
            # 直接拿 body 去 extract_reason 会挖不到东西（它只认 failReason/message 等固定键）。
            # 所以先看 output，再退回整包。
            reason = redact.extract_reason(out) or redact.extract_reason(body)
            # 兜底保持 provider_error（tests/test_provider_submit_poll.py 的既有断言），
            # 正文若明确指向审核/余额/参数/ffmpeg 才升级成更具体的码。
            return GenResult(
                status="failed",
                error_code=classify_reason(reason, default=ErrorCode.PROVIDER_ERROR),
                error_message=redact.redact(reason, secrets=[self.api_key], limit=200) or "任务失败",
            )
        return GenResult(status=POLL_PENDING)

    # ---------- 同步兼容路径 ----------

    def generate_image(
        self,
        model: str,
        prompt: str,
        size: str = "1024x1024",
        reference_images: list[bytes] | None = None,
    ) -> GenResult:
        """同步入口 = submit_task + deadline 内循环 poll_task（行为与改造前一致）。"""
        outcome = self.submit_task(
            SubmitRequest(
                kind="image",
                model=model,
                prompt=prompt,
                size=size,
                reference_images=reference_images,
            )
        )
        if outcome.status == "succeeded" and outcome.result is not None:
            return outcome.result
        if outcome.status != "submitted" or not outcome.provider_task_id:
            return GenResult(
                status="failed",
                error_code=outcome.error_code or "provider_error",
                error_message=outcome.error_message or "任务提交失败",
            )
        return self._poll_task(outcome.provider_task_id, kind="image")

    def _poll_task(self, task_id: str, kind: str = "image") -> GenResult:
        deadline = time.time() + (900 if kind == "video" else 300)
        while time.time() < deadline:
            time.sleep(4)
            result = self.poll_task(
                PollRequest(kind=kind, model="", provider_task_id=task_id)
            )
            if result.status != POLL_PENDING:
                return result
        return GenResult(status="failed", error_code="provider_timeout", error_message="任务轮询超时")

    def _detail(self, resp) -> str:
        """非 200 响应的可读原因（**已脱敏**）。保留给历史调用点。"""
        return redact.error_message(resp, secrets=[self.api_key], limit=180)
