"""火山方舟（字节）适配器。

与通用 OpenAI 兼容的差异只在视频：
- 图片：POST /api/v3/images/generations（与 OpenAI /images/generations 一致）
- 视频：POST /api/v3/contents/generations/tasks 创建任务，
        GET  /api/v3/contents/generations/tasks/{id} 轮询
- 文本：POST /api/v3/chat/completions

注意：视频参数以官方文档为准（content 数组、ratio、duration 等字段名可能调整），
当前实现按 2026-10 文档结构编写，首次接入请用真实 Key 验证。
"""

import base64
import time

import httpx

from ..config import settings
from . import redact, recovery
from .base import POLL_PENDING, GenResult, PollRequest, SubmitOutcome, SubmitRequest, size_to_ratio
from .errors import ErrorCode, classify_reason, outcome_from_response
from .laozhang import _UA, LaozhangProvider
from .timeouts import http_timeout


class VolcengineProvider(LaozhangProvider):
    """复用 chat / images / audio 的 OpenAI 兼容实现，只覆写视频。"""

    name = "volcengine"
    supported_kinds = ("video",)
    # 视频是异步任务：提交拿任务 ID，之后可用 poll_task 跨进程恢复
    supports_resume = True

    def __init__(self, base_url: str | None = None, api_key: str | None = None) -> None:
        super().__init__(base_url=base_url, api_key=api_key)

    # ---------- 两段式：提交 / 轮询 ----------

    def submit_task(self, req: SubmitRequest) -> SubmitOutcome:
        """只创建远端任务，拿到任务 ID 立刻返回；不 sleep、不轮询。"""
        if req.kind not in self.supported_kinds:
            return SubmitOutcome(
                status="failed",
                error_code="unsupported_kind",
                error_message=f"火山方舟适配器不支持 {req.kind} 的异步任务",
            )
        if not self.api_key:
            return SubmitOutcome(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置火山方舟 Key",
            )

        content: list[dict] = [{"type": "text", "text": req.prompt}]
        if req.reference_images:
            # 首张=首帧、第二张=尾帧（官方 role 只有这两种）。
            # 原先两张都标 first_frame，用户传「首帧+尾帧」时视频会从错误状态开始生成。
            # ⚠️ 已知静默丢数据：前端最多允许 3 张参考图（canvas/inputs.ts 只在 >3 时报错），
            # 这里只用前 2 张，**第 3 张被直接丢弃且不报错**。改行为会变现有产出，
            # 需 golden 对比 + 产品决定，属 VideoMode 那一轮处理，本轮保持现状。
            for index, raw in enumerate(req.reference_images[:2]):
                content.append(
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": "data:image/png;base64," + base64.b64encode(raw).decode()
                        },
                        "role": "first_frame" if index == 0 else "last_frame",
                    }
                )

        payload = {"model": req.model, "content": content}
        # R90：比例从 WxH 换算；时长用户选了才传（官方字段 ratio/duration）。
        if req.size:
            payload["ratio"] = size_to_ratio(req.size)
        if req.duration > 0:
            payload["duration"] = req.duration
        try:
            with httpx.Client(timeout=http_timeout(120)) as client:
                resp = client.post(
                    f"{self.base_url}/contents/generations/tasks",
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
        except httpx.HTTPError as exc:
            return SubmitOutcome(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )

        if resp.status_code != 200:
            # 原先的 429 三元判断收进 errors.classify_upstream：429 仍是 provider_busy
            # （worker 靠它标记 Key 不健康），但 402/400+"invalid parameter"/ffmpeg 正文
            # 现在能给出更具体的码。
            return outcome_from_response(resp, secrets=[self.api_key])

        try:
            body = resp.json()
            task_id = body.get("id") or body.get("task_id")
        except ValueError:
            return SubmitOutcome(
                status="failed", error_code="provider_bad_response", error_message="返回格式异常"
            )
        if not task_id:
            return SubmitOutcome(
                status="failed", error_code="provider_empty", error_message="未返回任务 ID"
            )
        # Toonflow saveTaskData：接单即落恢复数据（与 provider_task_id 同一笔事务）。
        recovery.save_task_data(
            {"task_id": str(task_id), "kind": "video", "model": req.model},
            secrets=[self.api_key],
        )
        return SubmitOutcome(status="submitted", provider_task_id=str(task_id))

    def poll_task(self, req: PollRequest) -> GenResult:
        """只查询一次：终态 GenResult，或 GenResult(status="pending")。"""
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置火山方舟 Key",
            )
        try:
            with httpx.Client(timeout=http_timeout(60)) as client:
                resp = client.get(
                    f"{self.base_url}/contents/generations/tasks/{req.provider_task_id}",
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
        except httpx.HTTPError:
            return GenResult(status=POLL_PENDING)  # 瞬时故障：交给 worker 退避重试
        if resp.status_code != 200:
            return GenResult(status=POLL_PENDING)
        try:
            body = resp.json()
        except ValueError:
            return GenResult(status=POLL_PENDING)

        status = str(body.get("status") or "").lower()
        if status in ("succeeded", "success", "completed"):
            url = None
            content = body.get("content") or {}
            if isinstance(content, dict):
                url = content.get("video_url") or content.get("url")
            if not url:
                url = body.get("video_url") or body.get("url")
            if not url:
                return GenResult(
                    status="failed", error_code="provider_empty", error_message="任务完成但没有视频地址"
                )
            fetched = self._fetch_url(url)
            if fetched.status == "succeeded":
                fetched.mime = "video/mp4"
            return fetched
        if status in ("failed", "error", "cancelled"):
            return GenResult(
                status="failed",
                error_code=classify_reason(
                    redact.extract_reason(body), default=ErrorCode.PROVIDER_VIDEO_FAILED
                ),
                error_message=(
                    redact.error_message(body, secrets=[self.api_key], limit=200)
                    or "视频生成失败"
                ),
            )
        return GenResult(status=POLL_PENDING)

    # ---------- 同步兼容路径 ----------

    def generate_video(
        self,
        model: str,
        prompt: str,
        reference_images: list[bytes] | None = None,
        size: str = "",
        duration: int = 0,
    ) -> GenResult:
        """同步入口 = submit_task + deadline 内循环 poll_task（行为与改造前一致）。"""
        outcome = self.submit_task(
            SubmitRequest(
                kind="video",
                model=model,
                prompt=prompt,
                size=size,
                duration=duration,
                reference_images=reference_images,
            )
        )
        if outcome.status == "succeeded" and outcome.result is not None:
            return outcome.result
        if outcome.status != "submitted" or not outcome.provider_task_id:
            return GenResult(
                status="failed",
                error_code=outcome.error_code or "provider_error",
                error_message=outcome.error_message or "视频任务提交失败",
            )
        return self._poll_video(outcome.provider_task_id)

    def _poll_video(self, task_id: str) -> GenResult:
        deadline = time.time() + 900
        while time.time() < deadline:
            time.sleep(5)
            result = self.poll_task(
                PollRequest(kind="video", model="", provider_task_id=task_id)
            )
            if result.status != POLL_PENDING:
                return result
        return GenResult(
            status="failed", error_code="provider_timeout", error_message="视频轮询超时，积分已退回"
        )
