"""Agnes（Sapiens AI）适配器。

协议说明（Sapiens / Agnes 兼容接口）：
- LLM：POST /v1/chat/completions 正常
- 图片：POST /v1/images/generations，返回 data[0].url（不是 b64）
- 视频：POST /v1/video/generations，需 mode 字段；未实名认证时 429 限流
"""

import base64
import json
import logging
import time
import re

import httpx

from ..config import settings
from . import redact, recovery
from .base import POLL_PENDING, GenResult, PollRequest, SubmitOutcome, SubmitRequest
from .errors import ErrorCode, classify_reason
from .timeouts import http_timeout

logger = logging.getLogger(__name__)

log = logging.getLogger("huabu.agnes")

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
_MD_IMAGE = re.compile(r"!\[[^\]]*\]\(data:image/(\w+);base64,([A-Za-z0-9+/=]+)")


class AgnesProvider:
    name = "agnes"
    supported_kinds = ("video",)
    # 视频是异步任务：提交拿 video_id，之后可用 poll_task 跨进程恢复
    supports_resume = True

    def __init__(self, base_url: str | None = None, api_key: str | None = None) -> None:
        self.base_url = (base_url or settings.agnes_base_url).rstrip("/")
        self.api_key = api_key or settings.agnes_api_key

    # ---------- 文本 ----------

    def generate_text(
        self, model: str, prompt: str, reference_images: list[bytes] | None = None
    ) -> GenResult:
        # 文本通道暂不消费参考图：sapiens 的 /v1/chat/completions 按纯文本调用。
        # 形参与基类保持一致，否则 worker 无条件传 reference_images 会 TypeError。
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Agnes Key",
            )
        payload = {"model": model, "messages": [{"role": "user", "content": prompt}]}
        resp = self._post("/chat/completions", payload, timeout=120)
        if isinstance(resp, GenResult):
            return resp
        try:
            body = resp.json()
            content = body["choices"][0]["message"]["content"]
        except (KeyError, IndexError, ValueError):
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="供应商返回格式异常"
            )
        if isinstance(content, list):
            content = "\n".join(str(p.get("text", "")) for p in content if isinstance(p, dict))
        return GenResult(
            status="succeeded", text=str(content), mime="text/plain", usage=body.get("usage")
        )

    # ---------- 图片 ----------

    def generate_image(
        self,
        model: str,
        prompt: str,
        size: str = "1024x1024",
        reference_images: list[bytes] | None = None,
    ) -> GenResult:
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Agnes Key",
            )
        if reference_images:
            return self._edit_image(model, prompt, reference_images)

        payload = {"model": model, "prompt": prompt, "n": 1, "size": size}
        resp = self._post("/images/generations", payload, timeout=180)
        if isinstance(resp, GenResult):
            return resp
        try:
            item = resp.json()["data"][0]
        except (KeyError, IndexError, ValueError):
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="供应商返回格式异常"
            )
        if item.get("b64_json"):
            return GenResult(status="succeeded", image_bytes=base64.b64decode(item["b64_json"]))
        if item.get("url"):
            return self._fetch_url(item["url"])
        return GenResult(status="failed", error_code="provider_empty", error_message="供应商未返回图片")

    def _edit_image(self, model: str, prompt: str, references: list[bytes]) -> GenResult:
        content: list[dict] = [{"type": "text", "text": prompt}]
        for raw in references[:3]:
            b64 = base64.b64encode(raw).decode()
            content.append(
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}}
            )
        payload = {"model": model, "messages": [{"role": "user", "content": content}]}
        resp = self._post("/chat/completions", payload, timeout=240)
        if isinstance(resp, GenResult):
            return resp
        try:
            text = resp.json()["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, ValueError):
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="供应商返回格式异常"
            )
        if isinstance(text, list):
            text = " ".join(str(p.get("text", "")) for p in text if isinstance(p, dict))
        m = _MD_IMAGE.search(text)
        if not m:
            # 同 laozhang：模型正文不是错误原因，脱敏后只写日志，不进任务记录
            logger.warning(
                "provider_no_image model=%s text=%s",
                model,
                redact.error_message(text, secrets=[self.api_key], limit=200),
            )
            return GenResult(
                status="failed",
                error_code="provider_no_image",
                error_message="模型没有返回图片（只回了文字）",
            )
        return GenResult(status="succeeded", image_bytes=base64.b64decode(m.group(2)))

    # ---------- 视频 ----------

    def _video_payload(self, req: SubmitRequest) -> dict:
        # R90：size（WxH 或空）换算成 Agnes 的 "720P"/"1080P" 高度档；
        # duration 钳进官方文档的 4-12 秒区间，未指定用原默认 5。
        try:
            height = int(req.size.lower().split("x", 1)[1]) if "x" in req.size else 0
        except (IndexError, ValueError):
            height = 0
        size_tier = "1080P" if height >= 1080 else "720P"
        seconds = min(max(int(req.duration or 5), 4), 12)
        payload: dict = {
            "model": req.model,
            "prompt": req.prompt,
            "mode": "reference" if req.reference_images else "text",
            "size": size_tier,
            "seconds": str(seconds),
            "n": 1,
        }
        if req.reference_images:
            payload["images"] = [
                "data:image/png;base64," + base64.b64encode(raw).decode()
                for raw in req.reference_images[:5]
            ]
        return payload

    def submit_task(self, req: SubmitRequest) -> SubmitOutcome:
        """只创建远端任务，拿到 video_id 立刻返回；不 sleep、不轮询。

        队列满不再在这里排队：返回 ``video_queue_full`` 让 worker 用退避重试，
        这样进程重启也不会丢掉已排上的任务。
        """
        if req.kind not in self.supported_kinds:
            return SubmitOutcome(
                status="failed",
                error_code="unsupported_kind",
                error_message=f"Agnes 适配器不支持 {req.kind} 的异步任务",
            )
        if not self.api_key:
            return SubmitOutcome(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Agnes Key",
            )
        resp = self._post("/videos", self._video_payload(req), timeout=120)
        if isinstance(resp, GenResult):
            return SubmitOutcome(
                status="failed",
                error_code=resp.error_code,
                error_message=resp.error_message,
            )
        try:
            body = resp.json()
        except ValueError:
            return SubmitOutcome(
                status="failed", error_code="provider_bad_response", error_message="返回格式异常"
            )
        video_id = body.get("video_id") or body.get("id") or body.get("task_id")
        if not video_id:
            return SubmitOutcome(
                status="failed", error_code="provider_empty", error_message="未返回 video_id"
            )
        # Toonflow saveTaskData：接单即落恢复数据。
        # Agnes 的轮询 URL 需要 model_name，所以它比别家多存一个字段——
        # 这正是"按 ID 就能续查"不够用、需要恢复数据的典型例子。
        recovery.save_task_data(
            {"video_id": str(video_id), "kind": "video", "model": req.model},
            secrets=[self.api_key],
        )
        return SubmitOutcome(status="submitted", provider_task_id=str(video_id))

    def poll_task(self, req: PollRequest) -> GenResult:
        """只查询一次：终态 GenResult，或 GenResult(status="pending")。

        仍在进行中时把远端进度放进 ``usage={"progress": N}``，供同步兼容路径
        在超时文案里带上进度（与改造前的提示一致）。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Agnes Key",
            )
        root = self.base_url[:-3] if self.base_url.endswith("/v1") else self.base_url
        query = f"{root}/agnesapi?video_id={req.provider_task_id}&model_name={req.model}"
        try:
            with httpx.Client(timeout=http_timeout(60)) as client:
                resp = client.get(
                    query,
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
        progress = int(body.get("progress") or 0)
        if status == "completed":
            url = body.get("url")
            if not url:
                return GenResult(
                    status="failed", error_code="provider_empty", error_message="任务完成但没有视频地址"
                )
            fetched = self._fetch_url(url)
            if fetched.status == "succeeded":
                fetched.mime = "video/mp4"
            return fetched
        if status in ("failed", "error"):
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
        return GenResult(status=POLL_PENDING, usage={"progress": progress})

    def generate_video(
        self,
        model: str,
        prompt: str,
        reference_images: list[bytes] | None = None,
        size: str = "",
        duration: int = 0,
    ) -> GenResult:
        """创建任务 + 轮询直到完成（同步兼容路径，行为与改造前一致）。

        官方文档（agnes-video-25-flash）：
        - 创建：POST /v1/videos，mode=text|keyframe|reference，size "720P"/"1080P"，seconds "4"-"12"
        - 查询：GET /agnesapi?video_id=<id>&model_name=<model>
        - 完成：顶层 url 字段
        """
        req = SubmitRequest(
            kind="video",
            model=model,
            prompt=prompt,
            size=size,
            duration=duration,
            reference_images=reference_images,
        )
        outcome = self._create_video_with_retry(req)
        if outcome.status == "succeeded" and outcome.result is not None:
            return outcome.result
        if outcome.status != "submitted" or not outcome.provider_task_id:
            return GenResult(
                status="failed",
                error_code=outcome.error_code or "provider_error",
                error_message=outcome.error_message or "视频任务提交失败",
            )
        return self._poll_video(outcome.provider_task_id, model)

    def _create_video_with_retry(self, req: SubmitRequest) -> SubmitOutcome:
        """队列满时排队等待（**只给同步兼容路径用**；submit_task 本身绝不休眠）。

        免费通道的队列会长时间处于满状态，短重试没有意义。
        按 30s 起步退避到 2 分钟，总时长最多 12 分钟——
        再长会长期占用后台线程，拖慢图片/文本生成。
        期间任务保持 running，前端显示"排队中"，用户不会看到失败。
        """
        deadline = time.time() + settings.video_queue_wait_seconds
        delay = 30
        attempt = 0
        while time.time() < deadline:
            attempt += 1
            outcome = self.submit_task(req)
            if outcome.status == "submitted":
                return outcome
            msg = (outcome.error_message or "").lower()
            is_queue_full = "queue" in msg or outcome.error_code == "video_queue_full"
            if not is_queue_full:
                return outcome
            log.info("视频队列已满，第 %d 次重试，%ds 后再试", attempt, delay)
            time.sleep(delay)
            delay = min(120, int(delay * 1.5))
        return SubmitOutcome(
            status="failed",
            error_code="video_queue_full",
            error_message=(
                f"视频队列持续已满，排队 {attempt} 次 / "
                f"{settings.video_queue_wait_seconds // 60} 分钟后仍未排上，请稍后重试"
            ),
        )

    def _poll_video(self, video_id: str, model: str) -> GenResult:
        deadline = time.time() + 600  # 最多等 10 分钟
        last_progress = 0

        while time.time() < deadline:
            time.sleep(4)
            result = self.poll_task(
                PollRequest(kind="video", model=model, provider_task_id=video_id)
            )
            if result.status != POLL_PENDING:
                return result
            last_progress = int((result.usage or {}).get("progress") or last_progress)

        return GenResult(
            status="failed",
            error_code="provider_timeout",
            error_message=f"视频轮询超时（进度 {last_progress}%），积分已退回",
        )

    # ---------- 公共 ----------

    def _post(self, path: str, payload: dict, timeout: float):
        try:
            with httpx.Client(timeout=http_timeout(timeout)) as client:
                resp = client.post(
                    f"{self.base_url}{path}",
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
        except httpx.TimeoutException:
            return GenResult(status="failed", error_code="provider_timeout", error_message="生成超时，请重试")
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )

        if resp.status_code != 200:
            return self._failure(resp)
        return resp

    def _failure(self, resp) -> GenResult:
        # 通用判定先走 errors.classify_upstream（429→provider_busy、402→余额不足、
        # 400+"invalid parameter"→param_unsupported…），再叠 Agnes 自家的两个专有码：
        # 免费视频池排满 / 本平台用户额度不足。这两个必须优先，否则会被通用判定吃掉。
        code = ErrorCode.PROVIDER_ERROR
        detail = ""
        try:
            body = resp.json()
            detail = redact.error_message(body, secrets=[self.api_key], limit=200)
            raw_detail = str(body.get("error", {}).get("message") or body.get("message") or "")
            if body.get("code") == "video_queue_full" or "queue is full" in raw_detail.lower():
                code = ErrorCode.VIDEO_QUEUE_FULL
            elif body.get("code") == "insufficient_user_quota":
                code = ErrorCode.INSUFFICIENT_USER_QUOTA
            else:
                code = classify_reason(raw_detail, default=ErrorCode.PROVIDER_ERROR)
                if resp.status_code == 429 and code == ErrorCode.PROVIDER_ERROR:
                    code = ErrorCode.PROVIDER_RATE_LIMITED
        except ValueError:
            detail = redact.error_message(resp, secrets=[self.api_key], limit=200)
            code = classify_reason(detail, default=ErrorCode.PROVIDER_ERROR)
            if resp.status_code == 429 and code == ErrorCode.PROVIDER_ERROR:
                code = ErrorCode.PROVIDER_RATE_LIMITED
        return GenResult(
            status="failed", error_code=code, error_message=detail or f"HTTP {resp.status_code}"
        )

    def stream_text(
        self, model: str, prompt: str, on_delta, reference_images: list[bytes] | None = None
    ) -> GenResult:
        """流式文本：``/chat/completions`` 带 ``stream: true``，按 SSE 逐段回调。

        与 laozhang 的同名方法同形：``text`` 是整段最终文本，等于所有 on_delta 拼起来；
        失败一律给 GenResult(failed)，不往上抛异常。sapiens 的文本通道就是 OpenAI
        兼容的 SSE，所以按同一套帧格式解析。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Agnes Key",
            )
        payload = {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "stream": True,
        }
        pieces: list[str] = []
        usage: dict | None = None
        try:
            with httpx.Client(timeout=http_timeout(120)) as client:
                with client.stream(
                    "POST",
                    f"{self.base_url}/chat/completions",
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                ) as resp:
                    if resp.status_code != 200:
                        resp.read()
                        return self._failure(resp)
                    for line in resp.iter_lines():
                        if not line:
                            continue
                        line = line.strip()
                        if not line.startswith("data:"):
                            continue
                        data = line[len("data:") :].strip()
                        if data == "[DONE]":
                            break
                        try:
                            chunk = json.loads(data)
                        except ValueError:
                            continue
                        if isinstance(chunk.get("usage"), dict):
                            usage = chunk["usage"]
                        try:
                            delta = chunk["choices"][0].get("delta") or {}
                        except (KeyError, IndexError, TypeError):
                            continue
                        piece = delta.get("content")
                        if isinstance(piece, list):
                            piece = "".join(
                                str(p.get("text", "")) for p in piece if isinstance(p, dict)
                            )
                        if not piece:
                            continue
                        pieces.append(str(piece))
                        on_delta(str(piece))
        except httpx.TimeoutException:
            return GenResult(
                status="failed", error_code="provider_timeout", error_message="生成超时，请重试"
            )
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )
        text = "".join(pieces)
        if not text:
            return GenResult(status="failed", error_code="provider_empty", error_message="没有返回文本")
        return GenResult(status="succeeded", text=text, mime="text/plain", usage=usage)

    def _fetch_url(self, url: str) -> GenResult:
        try:
            with httpx.Client(timeout=http_timeout(120)) as client:
                raw = client.get(url).content
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_fetch_failed",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )
        return GenResult(status="succeeded", image_bytes=raw)
