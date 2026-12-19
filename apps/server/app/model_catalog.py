"""按模型 ID 推断类型，并生成默认倍率建议。"""

import re

IMAGE_HINTS = (
    "image", "dall", "flux", "midjourney", "mj", "imagen", "banana", "stable-diffusion",
    "sdxl", "sd3", "kolors", "seedream", "wanx", "cogview", "paint", "photo",
)
VIDEO_HINTS = (
    "video", "veo", "kling", "seedance", "sora", "runway", "hailuo", "pika", "vidu",
    "wan2", "cogvideo", "minimax-video", "movie",
)
AUDIO_HINTS = ("tts", "audio", "speech", "voice", "suno", "music", "sound")
# 语音识别：输入音频、输出文本，与"文字转语音"是反向流程，当前节点不支持
TRANSCRIBE_HINTS = ("asr", "stt", "transcribe", "recognition", "whisper")
TEXT_HINTS = (
    "gpt", "claude", "gemini", "qwen", "deepseek", "llama", "chat", "instruct",
    "pro", "flash", "turbo", "sonnet", "opus", "haiku", "glm", "kimi", "grok", "mistral",
)

DEFAULT_RATE = {
    "image": 10,
    "video": 60,
    "audio": 5,
    "text": 2,
    "transcribe": 3,
    "edit": 10,
}


def guess_kind(model_id: str) -> str:
    """按模型 ID 推断类型；视频/音频优先，其次图片，最后落文本。"""
    mid = model_id.lower()
    if any(h in mid for h in VIDEO_HINTS):
        return "video"
    if any(h in mid for h in TRANSCRIBE_HINTS):
        return "transcribe"
    if any(h in mid for h in AUDIO_HINTS):
        return "audio"
    if any(h in mid for h in IMAGE_HINTS):
        return "image"
    if any(h in mid for h in TEXT_HINTS):
        return "text"
    return "text"


ACRONYMS = {
    "gpt": "GPT", "tts": "TTS", "veo": "Veo", "flux": "FLUX", "sdxl": "SDXL",
    "sd3": "SD3", "ai": "AI", "api": "API", "xl": "XL", "hd": "HD", "vl": "VL",
}


def guess_display_name(model_id: str) -> str:
    """把 model-id 转成可读名称：agnes-image-2.5-flash -> Agnes Image 2.5 Flash"""
    base = model_id.split("/")[-1]
    parts = re.split(r"[-_]", base)
    out = []
    for p in parts:
        if not p:
            continue
        low = p.lower()
        if low in ACRONYMS:
            out.append(ACRONYMS[low])
        elif re.fullmatch(r"v?\d+(\.\d+)?", p):
            out.append(p.upper() if p.startswith("v") else p)
        else:
            out.append(p[:1].upper() + p[1:])
    return " ".join(out) or model_id


def default_rate(kind: str) -> int:
    return DEFAULT_RATE.get(kind, 10)


def supports_reference_guess(model_id: str, kind: str) -> bool:
    """常见支持图生图的命名：*-image、flux-kontext、nano-banana 等。"""
    if kind not in ("image", "edit"):
        return False
    mid = model_id.lower()
    return any(h in mid for h in ("image", "kontext", "banana", "edit"))


# ---------- R90：模型生成参数能力（比例/分辨率/秒数） ----------
#
# 上游 /models 端点只回模型 ID，不回能力清单；「自动匹配」只能靠命名约定 +
# 已知系列表。匹配结果是**初始建议**：后台建模型行时自动填进 supported_params，
# 管理员可手动改；猜错了不影响运行（客户端只把它当选项列表）。

# 图片：比例全档；分辨率取"长边"约定（1:1 + 1024 = 1024x1024，16:9 + 1024 = 1024x576）
IMAGE_RATIOS = ["1:1", "4:3", "3:4", "2:3", "3:2", "16:9", "9:16"]
IMAGE_RESOLUTIONS = [1024, 1280, 1536, 2048]
# 视频：分辨率取"高度"约定（16:9 + 720 = 1280x720）
VIDEO_RATIOS = ["16:9", "9:16", "1:1"]
VIDEO_RESOLUTIONS = [480, 720, 1080]
VIDEO_DURATIONS = [5, 10]

# 已知系列的覆盖表：命中关键词 → 覆盖对应维度（都来自各家公开文档/项目内适配器注释）
_SERIES_OVERRIDES: list[tuple[str, dict]] = [
    # Agnes 官方文档：seconds "4"-"12"（适配器 agnes.py 同注释）
    ("agnes-video", {"durations": [4, 8, 12]}),
    # 常见 3s/4s/6s 短视频系（veo 快速档、部分 wan2 档）
    ("veo", {"durations": [4, 6, 8]}),
    ("wan2", {"durations": [5]}),
]


def guess_capabilities(model_id: str, kind: str) -> dict:
    """按模型名 + 类型推断支持的生成参数，返回 supported_params 初始值。

    返回结构固定为 {"ratios": [...], "resolutions": [...], "durations": [...]}；
    durations 只对视频有意义（图片恒空列表）。非图片/视频类型返回空 dict，
    表示「该模型没有可调参数」（文本/音频的参数走 voice 等别的字段）。
    """
    if kind in ("image", "edit"):
        caps = {"ratios": list(IMAGE_RATIOS), "resolutions": list(IMAGE_RESOLUTIONS), "durations": []}
    elif kind == "video":
        caps = {"ratios": list(VIDEO_RATIOS), "resolutions": list(VIDEO_RESOLUTIONS), "durations": list(VIDEO_DURATIONS)}
    else:
        return {}
    mid = model_id.lower()
    for keyword, override in _SERIES_OVERRIDES:
        if keyword in mid:
            caps.update(override)
            break
    return caps
