"""OpenAI Responses API 适配器（/responses）。

与 Chat Completions 的差异：
- 输入用 input 字段（字符串或消息数组，内容块类型是 input_text）
- 输出在 output[].content[].text（类型 output_text）
"""

import httpx

from ..config import settings
from . import redact
from .base import GenResult
from .errors import failure_from_response
from .timeouts import http_timeout

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36"


class ResponsesProvider:
    name = "responses"

    def __init__(self, base_url: str | None = None, api_key: str | None = None) -> None:
        self.base_url = (base_url or settings.provider_base_url).rstrip("/")
        self.api_key = api_key or settings.provider_api_key

    def generate_text(
        self, model: str, prompt: str, reference_images: list[bytes] | None = None
    ) -> GenResult:
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Key",
            )
        blocks: list[dict] = [{"type": "input_text", "text": prompt}]
        if reference_images:
            import base64 as _b64

            for raw in reference_images[:3]:
                blocks.append(
                    {
                        "type": "input_image",
                        "image_url": "data:image/png;base64," + _b64.b64encode(raw).decode(),
                    }
                )
        payload = {"model": model, "input": [{"role": "user", "content": blocks}]}
        try:
            with httpx.Client(timeout=http_timeout(180)) as client:
                resp = client.post(
                    f"{self.base_url}/responses",
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
        except httpx.TimeoutException:
            return GenResult(status="failed", error_code="provider_timeout", error_message="请求超时")
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )

        if resp.status_code != 200:
            return failure_from_response(resp, secrets=[self.api_key])

        try:
            data = resp.json()
        except ValueError:
            return GenResult(status="failed", error_code="provider_bad_response", error_message="返回格式异常")

        # 优先取便捷字段，其次遍历 output
        if isinstance(data.get("output_text"), str) and data["output_text"].strip():
            return GenResult(status="succeeded", text=data["output_text"], mime="text/plain")

        chunks: list[str] = []
        for item in data.get("output", []):
            if not isinstance(item, dict):
                continue
            for block in item.get("content", []):
                if isinstance(block, dict) and block.get("type") in ("output_text", "text"):
                    chunks.append(block.get("text", ""))
        if not chunks:
            return GenResult(status="failed", error_code="provider_empty", error_message="没有返回文本")
        return GenResult(status="succeeded", text="\n".join(chunks), mime="text/plain")

    def generate_image(self, model: str, prompt: str, size: str = "1024x1024", reference_images=None) -> GenResult:
        return GenResult(
            status="failed",
            error_code="provider_unsupported",
            error_message="Responses 协议当前只接文本，图片请用图像模型",
        )

    def generate_video(self, model: str, prompt: str, reference_images=None, size: str = "", duration: int = 0) -> GenResult:
        return GenResult(
            status="failed", error_code="provider_unsupported", error_message="Responses 协议不支持视频生成"
        )

    def generate_audio(self, model: str, text: str, voice: str = "alloy") -> GenResult:
        return GenResult(
            status="failed", error_code="provider_unsupported", error_message="Responses 协议不支持语音合成"
        )
