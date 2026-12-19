"""离线验收专用 Provider。永不注册到生产模型目录，不使用网络或真实凭据。"""

import hashlib
import json
import struct
import time
import zlib
from pathlib import Path

from app.providers.base import GenResult

FIXTURES = Path(__file__).resolve().parents[1] / "tests" / "fixtures"

#: AI 自动拆剧本提示词里的**唯一**标记（与 app/storyboard_split.py 的 MARKER 同值）。
#: 刻意不从 app 导入：本模块是离线验收专用 provider，只依赖最小面。
STORYBOARD_MARKER = "[HUABU_STORYBOARD_SPLIT_V1]"

#: 模拟拆镜结果：固定两条，覆盖 title/prompt/motion；现场没有空行也能"拆"出来，
#: 演示时才能分清"是模型给的"还是"本地按空行分的"。
MOCK_STORYBOARD_SHOTS = [
    {
        "title": "雨夜巷口",
        "prompt": "雨夜的巷口，她停下脚步，把伞收了起来；暖黄路灯在积水里散开",
        "motion": "镜头缓慢推进",
    },
    {
        "title": "伞下的对视",
        "prompt": "他抬头看她，雨滴沿着伞沿落下，两人在伞下对视",
        "motion": "镜头微微上摇",
    },
]


def mock_png() -> bytes:
    def chunk(kind, payload):
        return struct.pack("!I", len(payload)) + kind + payload + struct.pack("!I", zlib.crc32(kind + payload))

    width, height = 320, 180
    row = b"\x00" + b"\x19\x87\xa0" * width
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack("!2I5B", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(row * height)) + chunk(b"IEND", b"")


class MockProvider:
    name = "offline-mock"

    def __init__(self, delay_seconds: float = 0):
        self.calls: list[dict] = []
        self.spoken: dict[str, str] = {}
        self.delay_seconds = max(0, delay_seconds)

    def _record(self, kind, model, prompt="", reference_images=None, **extra):
        self.calls.append({"kind": kind, "model": model, "prompt": prompt,
                           "reference_hashes": [hashlib.sha256(raw).hexdigest() for raw in reference_images or []], **extra})
        if self.delay_seconds:
            time.sleep(self.delay_seconds)
        return "[fail]" in prompt

    def generate_text(self, model, prompt, reference_images=None):
        if self._record("text", model, prompt, reference_images):
            return GenResult(status="failed", error_code="mock_failure", error_message="模拟上游失败")
        if STORYBOARD_MARKER in (prompt or ""):
            # 只有 AI 自动拆镜的提示词带这个标记：返回模拟镜头 JSON，
            # 其余文本调用（旧对话、文案节点）仍是下面那句模拟文案。
            return GenResult(
                status="succeeded",
                text=json.dumps({"shots": MOCK_STORYBOARD_SHOTS}, ensure_ascii=False),
                usage={"prompt_tokens": 320, "completion_tokens": 180},
            )
        return GenResult(status="succeeded", text=f"【模拟文案】{prompt or '红色苹果'}")

    def generate_image(self, model, prompt, size="1024x1024", reference_images=None):
        if self._record("image", model, prompt, reference_images, size=size):
            return GenResult(status="failed", error_code="mock_failure", error_message="模拟上游失败")
        return GenResult(status="succeeded", image_bytes=mock_png(), mime="image/png")

    def generate_video(self, model, prompt, reference_images=None, size="", duration=0):
        if self._record("video", model, prompt, reference_images, size=size, duration=duration):
            return GenResult(status="failed", error_code="mock_failure", error_message="模拟视频失败")
        return GenResult(status="succeeded", image_bytes=(FIXTURES / "mock-video.mp4").read_bytes(), mime="video/mp4")

    def generate_audio(self, model, text, voice="alloy"):
        self._record("audio", model, text, voice=voice)
        raw = (FIXTURES / "mock-audio.mp3").read_bytes()
        self.spoken[hashlib.sha256(raw).hexdigest()] = text
        return GenResult(status="succeeded", image_bytes=raw, mime="audio/mpeg")

    def generate_transcribe(self, model, audio, mime="audio/mpeg"):
        digest = hashlib.sha256(audio).hexdigest()
        self._record("transcribe", model, audio_hash=digest, mime=mime)
        return GenResult(status="succeeded", text=self.spoken.get(digest, "【模拟转写】这是一段离线测试音频"))
