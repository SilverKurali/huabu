"""MiniMax 适配器。

- 文本：OpenAI 兼容 /v1/chat/completions（复用通用实现）
- 视频：异步任务
    POST /v1/video_generation          创建，返回 task_id
    GET  /v1/query/video_generation    轮询 task_id
- 语音：/v1/t2a_v2（自有协议，暂未实现，调用会返回明确错误）

MiniMax 部分接口需要 group_id 查询参数，可在供应商备注里记录，这里按官方默认行为请求。
"""

import time

import httpx

from ..config import settings
from . import redact, recovery
from .base import POLL_PENDING, GenResult, PollRequest, SubmitOutcome, SubmitRequest
from .errors import ErrorCode, classify_reason, outcome_from_response
from .laozhang import _UA, LaozhangProvider
from .timeouts import http_timeout

_VIDEO_KINDS = ("video",)


class MinimaxProvider(LaozhangProvider):
    name = "minimax"
    supported_kinds = _VIDEO_KINDS
    # 视频是异步任务：提交拿 task_id，之后可用 poll_task 跨进程恢复
    supports_resume = True

    # ---------- 两段式：提交 / 轮询 ----------

    def submit_task(self, req: SubmitRequest) -> SubmitOutcome:
        """只创建远端任务，拿到 task_id 立刻返回；不 sleep、不轮询。"""
        if req.kind not in self.supported_kinds:
            return SubmitOutcome(
                status="failed",
                error_code="unsupported_kind",
                error_message=f"MiniMax 适配器不支持 {req.kind} 的异步任务",
            )
        if not self.api_key:
            return SubmitOutcome(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 MiniMax Key",
            )
        payload = {"model": req.model, "prompt": req.prompt}
        # R90：用户选了时长才传（官方字段 duration，单位秒）；没选保持原样，
        # 免得给不认识的档位让上游 400。
        if req.duration > 0:
            payload["duration"] = req.duration
        try:
            with httpx.Client(timeout=http_timeout(90)) as client:
                resp = client.post(
                    f"{self.base_url}/video_generation",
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
            # 状态码 + 正文一起判：429→provider_busy、402→余额不足、
            # 400+"invalid parameter"→param_unsupported、正文含 ffmpeg→ffmpeg_required
            return outcome_from_response(resp, secrets=[self.api_key])
        try:
            body = resp.json()
            task_id = body.get("task_id") or body.get("id")
        except ValueError:
            return SubmitOutcome(
                status="failed", error_code="provider_bad_response", error_message="返回格式异常"
            )
        if not task_id:
            return SubmitOutcome(
                status="failed", error_code="provider_empty", error_message="未返回 task_id"
            )
        # Toonflow saveTaskData：拿到上游 ID 的这一刻就把"续查所需的最小数据"交出去，
        # 由 checkpoint 与 provider_task_id 同一笔事务落库，重启后据此续查。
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
                error_message="服务端未配置 MiniMax Key",
            )
        headers = {"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA}
        try:
            with httpx.Client(timeout=http_timeout(60)) as client:
                resp = client.get(
                    f"{self.base_url}/query/video_generation",
                    params={"task_id": req.provider_task_id},
                    headers=headers,
                )
        except httpx.HTTPError:
            return GenResult(status=POLL_PENDING)  # 瞬时故障：交给 worker 退避重试
        if resp.status_code != 200:
            return GenResult(status=POLL_PENDING)
        try:
            body = resp.json()
        except ValueError:
            return GenResult(status=POLL_PENDING)
        status = str(body.get("status") or body.get("task_status") or "").lower()
        if status in ("success", "succeeded", "completed"):
            url = None
            for key in ("file_id", "video_url", "url"):
                if body.get(key):
                    url = body[key]
                    break
            if not url:
                return GenResult(
                    status="failed", error_code="provider_empty", error_message="任务完成但没有视频地址"
                )
            if str(url).startswith("http"):
                fetched = self._fetch_url(url)
                if fetched.status == "succeeded":
                    fetched.mime = "video/mp4"
                return fetched
            return GenResult(
                status="failed",
                error_code="provider_need_file_api",
                error_message=f"返回的是 file_id（{url}），需要再调文件下载接口，暂未接入",
            )
        if status in ("fail", "failed", "error"):
            # 兜底仍是 provider_video_failed（既有契约），但正文若明确指向
            # 内容审核 / 余额不足 / 参数不支持 / 缺 ffmpeg，就升级成更具体的码。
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
        return GenResult(status="failed", error_code="provider_timeout", error_message="视频轮询超时")

    def generate_audio(self, model: str, text: str, voice: str = "alloy") -> GenResult:
        return GenResult(
            status="failed",
            error_code="provider_unsupported",
            error_message="当前供应商（MiniMax）暂不支持语音生成，请改用其他语音模型",
        )

    def _detail(self, resp) -> str:
        """非 200 响应的可读原因（**已脱敏**）。保留给子类与历史调用点。"""
        return redact.error_message(resp, secrets=[self.api_key], limit=180)
