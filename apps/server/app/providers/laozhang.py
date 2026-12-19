"""老张 API（OpenAI 兼容中转）适配器。

实测（2026-10-29）：
- 文生图：POST /v1/images/generations 返回 data[0].b64_json
- 图生图：POST /v1/chat/completions 带 image_url，返回 markdown 里的 data URL
- gpt-image-1 / gemini-2.5-flash-image 可用；flux-2-pro 可能 429
"""

import base64
import json
import logging
import time
import re

import httpx

from ..config import settings
from . import redact
from .base import Balance, GenResult, PriceQuote, PriceRequest
from .errors import failure_from_response
from .timeouts import http_timeout

logger = logging.getLogger(__name__)

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
_MD_IMAGE = re.compile(r"!\[[^\]]*\]\(data:image/(\w+);base64,([A-Za-z0-9+/=]+)")
_RAW_DATA_URL = re.compile(r"data:image/(\w+);base64,([A-Za-z0-9+/=]+)")
_MD_URL = re.compile(r"!\[[^\]]*\]\((https?://[^)\s]+)\)")


def _as_float(value) -> float | None:
    """能转 float 就转，转不了返回 None（给可选能力的解析用）。"""
    try:
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


class LaozhangProvider:
    name = "laozhang"

    def __init__(self, base_url: str | None = None, api_key: str | None = None) -> None:
        self.base_url = (base_url or settings.provider_base_url).rstrip("/")
        self.api_key = api_key or settings.provider_api_key

    # ---------- 对外入口 ----------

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
                error_message="服务端未配置模型供应商 Key",
            )
        if reference_images:
            return self._edit_image(model, prompt, reference_images)
        return self._text_to_image(model, prompt, size)

    # ---------- 文生图 ----------

    def _text_to_image(self, model: str, prompt: str, size: str) -> GenResult:
        payload: dict = {"model": model, "prompt": prompt, "n": 1, "size": size}
        if model.startswith("sensenova-"):
            # 日日新默认会打官方 Logo 水印，必须显式关掉，否则出图不能商用
            payload["watermark"] = False
            payload["output_format"] = "png"
            payload["prompt_extend"] = True
        resp = self._post("/images/generations", payload, timeout=settings.provider_timeout)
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

    # ---------- 图生图 ----------

    def _edit_image(self, model: str, prompt: str, references: list[bytes]) -> GenResult:
        content: list[dict] = [{"type": "text", "text": prompt}]
        for raw in references[:3]:  # 最多 3 张参考图，控制请求体积
            b64 = base64.b64encode(raw).decode()
            content.append({"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}})

        payload = {
            "model": model,
            "messages": [{"role": "user", "content": content}],
        }
        resp = self._post("/chat/completions", payload, timeout=max(settings.provider_timeout, 240))
        if isinstance(resp, GenResult):
            return resp

        try:
            message = resp.json()["choices"][0]["message"]
        except (KeyError, IndexError, ValueError):
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="供应商返回格式异常"
            )

        text = message.get("content") or ""
        if isinstance(text, list):  # 少数实现会把 content 拆成段
            text = " ".join(str(p.get("text", "")) for p in text if isinstance(p, dict))

        match = _MD_IMAGE.search(text) or _RAW_DATA_URL.search(text)
        if match:
            return GenResult(status="succeeded", image_bytes=base64.b64decode(match.group(2)))
        # 有些模型会返回图片 URL 而不是 base64
        url_match = _MD_URL.search(text)
        if url_match:
            return self._fetch_url(url_match.group(1))
        # 模型正文不是错误原因：它常常是「好的，我已经把图片放大并提升了清晰度……请看：」
        # 这种自夸话术（真实库里就这么存的），既不能当失败原因给用户看，也不该进任务记录。
        # 原始正文脱敏后只写服务端日志，供运营排查上游行为。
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

    # ---------- 文本 ----------

    def generate_text(
        self, model: str, prompt: str, reference_images: list[bytes] | None = None
    ) -> GenResult:
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置模型供应商 Key",
            )
        if reference_images:
            content: list[dict] = [{"type": "text", "text": prompt}]
            for raw in reference_images[:3]:
                content.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:image/png;base64," + base64.b64encode(raw).decode()},
                    }
                )
            payload = {"model": model, "messages": [{"role": "user", "content": content}]}
        else:
            payload = {"model": model, "messages": [{"role": "user", "content": prompt}]}
        resp = self._post("/chat/completions", payload, timeout=180)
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
        if not content:
            return GenResult(status="failed", error_code="provider_empty", error_message="没有返回文本")
        return GenResult(
            status="succeeded", text=str(content), mime="text/plain", usage=body.get("usage")
        )

    def stream_text(
        self, model: str, prompt: str, on_delta, reference_images: list[bytes] | None = None
    ) -> GenResult:
        """流式文本：``/chat/completions`` 带 ``stream: true``，按 SSE 逐段回调。

        只在「用户盯着屏幕等」的地方用（管理助手对话）。返回值与 generate_text
        同形——``text`` 是整段最终文本，等于所有 on_delta 拼起来；
        失败一律给 GenResult(failed)，不往上抛异常，调用方按 status 判断即可。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置模型供应商 Key",
            )
        payload: dict = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": True}
        pieces: list[str] = []
        usage: dict | None = None
        try:
            with httpx.Client(timeout=http_timeout(180)) as client:
                with client.stream(
                    "POST",
                    f"{self.base_url}/chat/completions",
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                ) as resp:
                    if resp.status_code >= 400:
                        resp.read()
                        return failure_from_response(resp, secrets=[self.api_key])
                    for line in resp.iter_lines():
                        if not line:
                            continue
                        line = line.strip()
                        if not line.startswith("data:"):
                            continue  # 空行、注释行、event: 行都不管
                        data = line[len("data:") :].strip()
                        if data == "[DONE]":
                            break
                        try:
                            chunk = json.loads(data)
                        except ValueError:
                            continue  # 半截帧/心跳，跳过即可
                        if isinstance(chunk.get("usage"), dict):
                            usage = chunk["usage"]
                        try:
                            delta = chunk["choices"][0].get("delta") or {}
                        except (KeyError, IndexError, TypeError):
                            continue
                        piece = delta.get("content")
                        if isinstance(piece, list):  # 少数网关会分块给内容数组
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
            # 一条增量都没来：有些网关无视 stream 参数，只回一个完整 JSON，
            # 这里不猜，直接判失败让上层退回非流式（上层有 fallback）。
            return GenResult(status="failed", error_code="provider_empty", error_message="没有返回文本")
        return GenResult(status="succeeded", text=text, mime="text/plain", usage=usage)

    # ---------- 视频 ----------

    def generate_video(self, model: str, prompt: str, reference_images=None, size: str = "", duration: int = 0) -> GenResult:
        return GenResult(
            status="failed",
            error_code="provider_unsupported",
            error_message="该供应商没有视频生成接口",
        )

    # ---------- 语音识别（ASR） ----------

    def generate_transcribe(self, model: str, audio: bytes, mime: str = "audio/mpeg") -> GenResult:
        """语音转文字。

        MiMo ASR 走 chat/completions 的 input_audio 内容块，
        只支持 mp3 / wav，音频以 data URL 传入。
        """
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置模型供应商 Key",
            )
        if mime not in ("audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav"):
            return GenResult(
                status="failed",
                error_code="unsupported_format",
                error_message=f"只支持 mp3 / wav，收到 {mime}",
            )
        fmt = "wav" if "wav" in mime else "mp3"
        data_url = f"data:audio/{fmt};base64,{base64.b64encode(audio).decode()}"
        payload = {
            "model": model,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "input_audio", "input_audio": {"data": data_url}}
                    ],
                }
            ],
            "asr_options": {"language": "auto"},
        }
        resp = self._post("/chat/completions", payload, timeout=180)
        if isinstance(resp, GenResult):
            return resp
        try:
            body = resp.json()
            text = body["choices"][0]["message"].get("content") or ""
        except (KeyError, IndexError, ValueError):
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="返回格式异常"
            )
        if not text.strip():
            return GenResult(status="failed", error_code="provider_empty", error_message="没有识别出内容")
        usage = body.get("usage") or {}
        return GenResult(
            status="succeeded",
            text=text.strip(),
            mime="text/plain",
            usage={
                "prompt_tokens": usage.get("prompt_tokens", 0),
                "completion_tokens": usage.get("completion_tokens", 0),
                "seconds": usage.get("seconds", 0),
            },
        )

    # ---------- 音频（TTS） ----------

    def generate_audio(self, model: str, text: str, voice: str = "alloy") -> GenResult:
        # 小米 MiMo 的 TTS 走 chat/completions：要朗读的文本放在 assistant 消息里
        if model.startswith("mimo-"):
            return self._mimo_tts(model, text, voice)
        return self._openai_tts(model, text, voice)

    def _mimo_tts(self, model: str, text: str, voice: str) -> GenResult:
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置模型供应商 Key",
            )
        mimo_voice = voice if voice and voice != "alloy" else "mimo_default"
        payload = {
            "model": model,
            "messages": [{"role": "assistant", "content": text}],
            "audio": {"format": "mp3", "voice": mimo_voice},
        }
        resp = self._post("/chat/completions", payload, timeout=180)
        if isinstance(resp, GenResult):
            return resp
        try:
            audio = resp.json()["choices"][0]["message"]["audio"]["data"]
        except (KeyError, IndexError, ValueError, TypeError):
            return GenResult(
                status="failed", error_code="provider_bad_response", error_message="没有返回音频数据"
            )
        raw = base64.b64decode(audio)
        if not raw:
            return GenResult(status="failed", error_code="provider_empty", error_message="音频为空")
        return GenResult(status="succeeded", image_bytes=raw, mime="audio/mpeg")

    def _openai_tts(self, model: str, text: str, voice: str = "alloy") -> GenResult:
        if not self.api_key:
            return GenResult(
                status="failed",
                error_code="provider_not_configured",
                error_message="服务端未配置模型供应商 Key",
            )
        payload = {"model": model, "input": text, "voice": voice, "response_format": "mp3"}
        try:
            with httpx.Client(timeout=http_timeout(180)) as client:
                resp = client.post(
                    f"{self.base_url}/audio/speech",
                    json=payload,
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
        except httpx.TimeoutException:
            return GenResult(status="failed", error_code="provider_timeout", error_message="配音超时")
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )

        if resp.status_code != 200:
            return failure_from_response(resp, secrets=[self.api_key])

        audio = resp.content
        if not audio:
            return GenResult(status="failed", error_code="provider_empty", error_message="没有返回音频")
        return GenResult(status="succeeded", image_bytes=audio, mime="audio/mpeg")

    # ---------- 可选能力：供应商侧实价 / 余额 ----------
    #
    # OpenAI 兼容中转大多跑 one-api / new-api，会把自家价目表和额度开在
    # /api/pricing、/dashboard/billing/* 上。形状各家略有差异，所以这里
    # **尽力而为**：认不出来就返回 None，交给本地价目表兜底。
    # 这两个方法绝不允许抛异常影响下单——query_price / query_balance 也会兜一层。

    def get_price(self, request: PriceRequest) -> PriceQuote | None:
        """读中转站公开价目表，按模型名取单次价格。认不出就 None。"""
        try:
            with httpx.Client(timeout=http_timeout(10)) as client:
                resp = client.get(
                    f"{self.base_url}/api/pricing",
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
            if resp.status_code != 200:
                return None
            body = resp.json()
        except Exception:  # noqa: BLE001 —— 可选能力，任何失败都降级
            return None
        items = body.get("data") if isinstance(body, dict) else None
        if not isinstance(items, list):
            return None
        for item in items:
            if not isinstance(item, dict):
                continue
            if str(item.get("model_name") or item.get("model")) != request.model:
                continue
            # one-api 的 model_price 是「每次调用」的美元价；0 表示按 token 计费，
            # 那种情况本地估价与实价不可比，直接放弃（返回 None 比乱比更安全）。
            raw = item.get("model_price") or item.get("quota_type")
            try:
                amount = float(item.get("model_price") or 0)
            except (TypeError, ValueError):
                return None
            if amount <= 0:
                return None
            return PriceQuote(
                price=f"${amount:g}/次",
                tips="供应商公开价目表（one-api /api/pricing）",
                amount=amount,
                unit="per_call",
                currency="USD",
            )
        return None

    def get_balance(self) -> Balance | None:
        """读中转站账户额度。认不出就 None。"""
        try:
            with httpx.Client(timeout=http_timeout(10)) as client:
                resp = client.get(
                    f"{self.base_url}/dashboard/billing/credit_grants",
                    headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                )
            if resp.status_code != 200:
                return None
            body = resp.json()
        except Exception:  # noqa: BLE001
            return None
        if not isinstance(body, dict):
            return None
        for key in ("total_available", "total_granted", "balance"):
            if body.get(key) is None:
                continue
            try:
                return Balance(
                    balance=float(body[key]),
                    unit=str(body.get("unit") or "USD"),
                    total_consumption=_as_float(body.get("total_used")),
                    total_recharge=_as_float(body.get("total_granted")),
                )
            except (TypeError, ValueError):
                return None
        return None

    # ---------- 公共 ----------

    def _post(self, path: str, payload: dict, timeout: float):
        # 连接类错误重试 3 次：DNS 偶尔会返回脏地址（实测解析到过无关 CDN 的 IP），
        # 换一次解析通常就好了。连接超时压到 10 秒，所以重试成本可控。
        resp = None
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                with httpx.Client(timeout=http_timeout(timeout)) as client:
                    resp = client.post(
                        f"{self.base_url}{path}",
                        json=payload,
                        headers={"Authorization": f"Bearer {self.api_key}", "User-Agent": _UA},
                    )
                break
            except httpx.TimeoutException:
                return GenResult(
                    status="failed", error_code="provider_timeout", error_message="生成超时，请重试"
                )
            except httpx.ConnectError as exc:
                last_err = exc
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
                    continue
            except httpx.HTTPError as exc:
                return GenResult(
                    status="failed",
                    error_code="provider_unreachable",
                    error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
                )

        if resp is None:
            return GenResult(
                status="failed",
                error_code="provider_unreachable",
                error_message=(
                    "连不上供应商（已重试 3 次）："
                    + redact.error_message(last_err, secrets=[self.api_key], limit=150)
                ),
            )

        if resp.status_code != 200:
            return failure_from_response(resp, secrets=[self.api_key])
        return resp

    def _fetch_url(self, url: str) -> GenResult:
        try:
            with httpx.Client(timeout=http_timeout(settings.provider_timeout)) as client:
                raw = client.get(url).content
        except httpx.HTTPError as exc:
            return GenResult(
                status="failed",
                error_code="provider_fetch_failed",
                error_message=redact.error_message(exc, secrets=[self.api_key], limit=200),
            )
        return GenResult(status="succeeded", image_bytes=raw)
