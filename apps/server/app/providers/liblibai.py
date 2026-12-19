"""LiblibAI 媒体编辑适配器（R82）。

按公开接口约定拆成两个调用面——

1. **网关推理（同步，返回图片字节）**，宿主 ``liblibai_bridge_url``（由环境变量
   ``LIBLIBAI_BRIDGE_URL`` 或后台供应商 ``bridge_url`` 字段配置）：

   - ``remove_background`` → ``POST /gateway/remove-background-api/inference``
   - ``matting``           → ``POST /gateway/segment-anything-api/inference``
   - ``erase``             → ``POST /gateway/remove-object-api/inference``
   - ``redraw``            → ``POST /gateway/remove-object-api-ldm/inference``

2. **任务接口（提交 + 轮询）**，宿主 ``Provider.base_url``（后台配置）：

   - 提交 ``POST /api/task/generation/create``，轮询 ``GET /api/task/generation/progress``
   - ``upscale`` → ``topaz-image-upscaler``（enhanceImage）；``relight`` →
     ``nebula-ultra``（scene=light-control）；``outpaint`` → ``nebula-core``
     （scene=expand-image）。

⚠️ 响应解析做了多路径兜底，实际供应商接入时如响应结构有差异需按真实返回微调。
"""

import base64
import logging
import time
import uuid

import httpx

from ..config import settings
from . import redact
from .base import GenResult
from .errors import ErrorCode, classify_reason, failure_from_response
from .timeouts import http_timeout

log = logging.getLogger("huabu.liblibai")

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

# 网关推理：操作名 → gateway 段（见模块 docstring）
_GATEWAY_OPS = {
    "remove_background": "remove-background-api",
    "matting": "segment-anything-api",
    "erase": "remove-object-api",
    "redraw": "remove-object-api-ldm",
}
# 任务接口操作（扩图/补光/高清放大）
_TASK_OPS = ("outpaint", "relight", "upscale")
# 视频任务操作（异步，volcano 系列模型）
_VIDEO_OPS = ("video_enhance", "subtitle_erase", "video_matting")
# 视频操作 → 模型名
_VIDEO_MODELS = {
    "video_enhance": "volcano-video-upscaler",
    "subtitle_erase": "volcano-subtitle-eraser",
    "video_matting": "volcano-portrait-matting",
}
# 人声分离模型（BS-Roformer）
_SEPARATE_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"


class LiblibaiProvider:
    name = "liblibai"
    #: 声明本适配器具备媒体编辑能力（media.py 据此守门：非媒体适配器不给调）
    media_capable = True

    def __init__(
        self,
        base_url: str | None = None,
        api_key: str | None = None,
        bridge_url: str | None = None,
    ) -> None:
        self.base_url = (base_url or "").rstrip("/")
        self.api_key = api_key or ""
        self.bridge_url = (bridge_url or settings.liblibai_bridge_url).rstrip("/")

    # ---------- 图片编辑（同步入口，供 /api/media/image/{id}/edit 调用） ----------

    def edit_image(self, operation: str, image: bytes, model: str | None = None, **params) -> GenResult:
        """对单张图片执行一次编辑，返回结果图片字节。

        网关类操作同步返回；任务类操作内部提交 + 轮询直到终态（同步兼容路径，
        与 agnes.generate_video 同款）。``model`` 是后台配置的上游模型名（R86），
        为空时回退到内置默认（旧行为）。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 LiblibAI Key",
            )
        if operation in _GATEWAY_OPS:
            return self._gateway_edit(operation, image)
        if operation in _TASK_OPS:
            return self._task_edit(operation, image, params, model)
        return GenResult(
            status="failed",
            error_code="unsupported_operation",
            error_message=f"不支持的编辑操作 {operation}",
        )

    # ---------- 视频编辑（异步任务，同步轮询到终态） ----------

    def edit_video(self, operation: str, video: bytes, model: str | None = None, **params) -> GenResult:
        """对一段视频执行一次编辑（增强/去字幕/抠图），返回结果视频字节。

        ``model`` 是后台配置的上游模型名（R86），为空时回退到 ``_VIDEO_MODELS`` 默认。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 LiblibAI Key",
            )
        if operation not in _VIDEO_OPS:
            return GenResult(
                status="failed",
                error_code="unsupported_operation",
                error_message=f"不支持的视频操作 {operation}",
            )
        payload = self._video_payload(operation, video, params, model)
        task_id = self._submit_task(payload)
        if isinstance(task_id, GenResult):
            return task_id
        log.info("liblibai %s 视频任务已提交：%s", operation, task_id)
        return self._poll(task_id, self._parse_video, timeout=600)

    # ---------- 人声分离（异步任务，返回多轨） ----------

    def separate_audio(self, audio: bytes, model: str | None = None) -> GenResult:
        """人声分离（BS-Roformer），返回 ``stems=[(名, 音频字节), …]``（人声/伴奏等）。

        ``model`` 是后台配置的上游模型名（R86），为空时回退到 ``_SEPARATE_MODEL``。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 LiblibAI Key",
            )
        payload = {
            "provider": "",
            "model": model or _SEPARATE_MODEL,
            "taskType": "vocal_split",
            "params": {"url": "data:audio/mpeg;base64," + base64.b64encode(audio).decode()},
            "requestId": uuid.uuid4().hex,
        }
        task_id = self._submit_task(payload)
        if isinstance(task_id, GenResult):
            return task_id
        log.info("liblibai 人声分离任务已提交：%s", task_id)
        return self._poll(task_id, self._parse_stems, timeout=600)

    def _gateway_edit(self, operation: str, image: bytes) -> GenResult:
        if not self.bridge_url:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 LiblibAI 网关地址（LIBLIBAI_BRIDGE_URL 或供应商 bridge_url）",
            )
        api = _GATEWAY_OPS[operation]
        uri = "data:image/png;base64," + base64.b64encode(image).decode()
        resp = self._post(f"{self.bridge_url}/gateway/{api}/inference", {"image": uri}, timeout=180)
        if isinstance(resp, GenResult):
            return resp
        return self._parse_image(resp)

    def _submit_task(self, payload: dict) -> GenResult | str:
        """提交任务，返回 task_id（str）或错误 GenResult。"""
        resp = self._post(f"{self.base_url}/api/task/generation/create", payload, timeout=120)
        if isinstance(resp, GenResult):
            return resp
        try:
            body = resp.json()
        except ValueError:
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="返回格式异常"
            )
        data = body.get("data") if isinstance(body.get("data"), dict) else body
        task_id = body.get("task_id") or body.get("id") or data.get("task_id")
        if not task_id:
            return GenResult(
                status="failed", error_code="provider_empty", error_message="未返回任务 ID"
            )
        return str(task_id)

    def _poll(self, task_id: str, parser, timeout: float = 300) -> GenResult:
        """轮询到终态，交给 parser（``_parse_image``/``_parse_video``/``_parse_stems``）解析。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            time.sleep(3)
            resp = self._get(
                f"{self.base_url}/api/task/generation/progress?task_id={task_id}", timeout=60
            )
            if isinstance(resp, GenResult):
                if resp.error_code in ("provider_unreachable", "provider_timeout"):
                    continue  # 瞬时故障：退避重试
                return resp
            try:
                body = resp.json()
            except ValueError:
                continue
            status = str(body.get("status") or "").lower()
            if status in ("succeeded", "success", "completed", "done"):
                return parser(body)
            if status in ("failed", "error", "cancelled"):
                return GenResult(
                    status="failed",
                    error_code=classify_reason(
                        redact.extract_reason(body), default=ErrorCode.PROVIDER_TASK_FAILED
                    ),
                    error_message=(
                        redact.error_message(body, secrets=[self.api_key], limit=200) or "任务失败"
                    ),
                )
        return GenResult(
            status="failed", error_code="provider_timeout", error_message="任务超时，请稍后重试"
        )

    def _task_edit(self, operation: str, image: bytes, params: dict, model: str | None) -> GenResult:
        resolved, payload = self._task_payload(operation, image, params, model)
        task_id = self._submit_task(payload)
        if isinstance(task_id, GenResult):
            return task_id
        log.info("liblibai %s 任务已提交：%s（模型 %s）", operation, task_id, resolved)
        return self._poll(task_id, self._parse_image)

    def _task_payload(self, operation: str, image: bytes, params: dict, model: str | None) -> tuple[str, dict]:
        uri = "data:image/png;base64," + base64.b64encode(image).decode()
        request_id = uuid.uuid4().hex
        if operation == "upscale":
            name = model or "topaz-image-upscaler"
            return name, {
                "provider": "upscaler",
                "model": name,
                "taskType": "image",
                "params": {"scale": int(params.get("scale") or 2), "imageList": [uri]},
                "requestId": request_id,
            }
        if operation == "relight":
            name = model or "nebula-ultra"
            return name, {
                "provider": "nebula",
                "model": name,
                "taskType": "image",
                "params": {"originImage": uri, "scene": "light-control", **params},
                "requestId": request_id,
            }
        name = model or "nebula-core"
        return name, {
            "provider": "nebula",
            "model": name,
            "taskType": "image",
            "params": {"originImage": uri, "scene": "expand-image", **params},
            "requestId": request_id,
        }

    def _video_payload(self, operation: str, video: bytes, params: dict, model: str | None) -> dict:
        uri = "data:video/mp4;base64," + base64.b64encode(video).decode()
        return {
            "provider": "volcano",
            "model": model or _VIDEO_MODELS[operation],
            "taskType": "video",
            "params": {"videoList": [uri], **params},
            "requestId": uuid.uuid4().hex,
        }

    # ---------- 响应解析（多路径兜底，真 Key 联调可微调） ----------

    def _parse_image(self, body) -> GenResult:
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        if isinstance(data, list):
            data = data[0] if data else {}
        if not isinstance(data, dict):
            data = {}

        for source in (data, body):
            for key in ("b64_json", "image", "image_base64"):
                raw = source.get(key)
                if not isinstance(raw, str):
                    continue
                cleaned = raw.split(",", 1)[1] if raw.startswith("data:image/") else raw
                try:
                    return GenResult(status="succeeded", image_bytes=base64.b64decode(cleaned))
                except (ValueError, TypeError):
                    continue
            # 结果可能是托管 URL
            url = source.get("url") or source.get("image_url")
            if url:
                return self._fetch_url(url)
            # 任务结果有时是 imageList[0]
            image_list = source.get("imageList")
            if isinstance(image_list, list) and image_list and isinstance(image_list[0], str):
                return self._fetch_url(image_list[0])

        return GenResult(
            status="failed", error_code="provider_empty", error_message="供应商未返回图片"
        )

    def _parse_video(self, body) -> GenResult:
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        url = None
        if isinstance(data, dict):
            url = data.get("url") or data.get("video_url") or data.get("videoList")
            if isinstance(url, list):
                url = url[0] if url else None
        url = url or body.get("url") or body.get("video_url")
        if not url:
            return GenResult(
                status="failed", error_code="provider_empty", error_message="供应商未返回视频"
            )
        fetched = self._fetch_url(url)
        if fetched.status == "succeeded":
            fetched.mime = "video/mp4"
        return fetched

    def _parse_stems(self, body) -> GenResult:
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        if isinstance(data, dict):
            audios = data.get("audios") or data.get("audioList") or data.get("stems")
        else:
            audios = body.get("audios") or body.get("audioList") or body.get("stems")
        if not isinstance(audios, list) or not audios:
            return GenResult(
                status="failed", error_code="provider_empty", error_message="供应商未返回分离结果"
            )
        names = ("vocals", "background", "sfx")
        stems: list[tuple[str, bytes]] = []
        for idx, item in enumerate(audios):
            if isinstance(item, str):
                url = item
            elif isinstance(item, dict):
                url = item.get("url")
            else:
                url = None
            if not url:
                continue
            fetched = self._fetch_url(url)
            if fetched.status == "succeeded" and fetched.image_bytes:
                stems.append((names[idx] if idx < len(names) else f"stem{idx}", fetched.image_bytes))
        if not stems:
            return GenResult(
                status="failed", error_code="provider_empty", error_message="供应商未返回分离结果"
            )
        return GenResult(status="succeeded", stems=stems)

    # ---------- HTTP 层（对齐 agnes.py 的超时/错误语义） ----------

    def _post(self, url: str, payload: dict, timeout: float):
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 LiblibAI Key",
            )
        try:
            with httpx.Client(timeout=http_timeout(timeout)) as client:
                resp = client.post(
                    url,
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
        except httpx.TimeoutException:
            return GenResult(
                status="failed", error_code="provider_timeout", error_message="请求超时，请重试"
            )
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )
        if resp.status_code >= 400:
            return failure_from_response(resp, secrets=[self.api_key])
        return resp

    def _get(self, url: str, timeout: float):
        try:
            with httpx.Client(timeout=http_timeout(timeout)) as client:
                resp = client.get(
                    url, headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA}
                )
        except httpx.TimeoutException:
            return GenResult(
                status="failed", error_code="provider_timeout", error_message="请求超时，请重试"
            )
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )
        if resp.status_code >= 400:
            return failure_from_response(resp, secrets=[self.api_key])
        return resp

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
