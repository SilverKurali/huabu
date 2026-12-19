"""Anthropic Messages 适配器（/v1/messages）。

与 OpenAI 形态的差异：
- 鉴权用 x-api-key + anthropic-version，而不是 Bearer
- system 是顶层参数，不是 messages 里的一条
- 回复在 content 数组里，按 block 拼接
- 图片走 content block：{type: image, source: {type: base64, ...}}
"""

import base64

import httpx

from ..config import settings
from . import redact
from .base import GenResult
from .errors import failure_from_response
from .timeouts import http_timeout

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36"


class AnthropicProvider:
    name = "anthropic_messages"

    def __init__(self, base_url: str | None = None, api_key: str | None = None) -> None:
        self.base_url = (base_url or settings.provider_base_url).rstrip("/")
        self.api_key = api_key or settings.provider_api_key

    def _headers(self) -> dict:
        return {
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "User-Agent": _UA,
        }

    # ---------- 文本 ----------

    def generate_text(
        self, model: str, prompt: str, reference_images: list[bytes] | None = None
    ) -> GenResult:
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置 Anthropic Key",
            )
        if reference_images:
            content: list[dict] = []
            for raw in reference_images[:3]:
                content.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/png",
                            "data": base64.b64encode(raw).decode(),
                        },
                    }
                )
            content.append({"type": "text", "text": prompt})
            return self._text_call(
                {"model": model, "max_tokens": 4096, "messages": [{"role": "user", "content": content}]}
            )
        payload = {
            "model": model,
            "max_tokens": 4096,
            "messages": [{"role": "user", "content": prompt}],
        }
        return self._text_call(payload)

    def _text_call(self, payload: dict) -> GenResult:
        try:
            with httpx.Client(timeout=http_timeout(180)) as client:
                resp = client.post(f"{self.base_url}/messages", json=payload, headers=self._headers())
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
            blocks = resp.json().get("content", [])
        except ValueError:
            return GenResult(status="failed", error_code="provider_bad_response", error_message="返回格式异常")

        texts = [b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"]
        if not texts:
            return GenResult(status="failed", error_code="provider_empty", error_message="没有返回文本")
        return GenResult(status="succeeded", text="\n".join(texts), mime="text/plain")

    # ---------- 图片 / 视频 ----------

    def generate_image(
        self,
        model: str,
        prompt: str,
        size: str = "1024x1024",
        reference_images: list[bytes] | None = None,
    ) -> GenResult:
        """Anthropic 无图片生成；有参考图时退回"让模型描述/改写提示词"的文本能力。"""
        if reference_images:
            content: list[dict] = []
            for raw in reference_images[:3]:
                content.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/png",
                            "data": base64.b64encode(raw).decode(),
                        },
                    }
                )
            content.append({"type": "text", "text": prompt})
            return self._text_call(
                {"model": model, "max_tokens": 4096, "messages": [{"role": "user", "content": content}]}
            )
        return GenResult(
            status="failed",
            error_code="provider_unsupported",
            error_message="Anthropic 协议不支持图片生成，请在模型管理里改用图像模型",
        )

    def generate_video(self, model: str, prompt: str, reference_images=None, size: str = "", duration: int = 0) -> GenResult:
        return GenResult(
            status="failed",
            error_code="provider_unsupported",
            error_message="Anthropic 协议不支持视频生成",
        )

    def generate_audio(self, model: str, text: str, voice: str = "alloy") -> GenResult:
        return GenResult(
            status="failed",
            error_code="provider_unsupported",
            error_message="Anthropic 协议不支持语音合成",
        )
