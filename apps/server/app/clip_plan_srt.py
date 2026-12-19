"""智能剪辑使用的确定性 SRT 解析与单段上限。"""

import re
from dataclasses import dataclass

# 剪辑片段最长 5 分钟（FilmCraft 快捷剪辑的合理上限，避免一次截出整段长视频）。
# 截取接口与字幕方案共用同一个数字：方案阶段就按它预检，不留"采用到一半才被拒"的段。
MAX_CLIP_SECONDS = 300

# 字幕输入的体量上限：整个文件会发给文本模型，也会在请求里同步解析。
MAX_SRT_BYTES = 256 * 1024
MAX_SRT_CUES = 2000
# 视频时长的合理上限（12 小时）：再大的数只会让"超出视频时长"的校验形同虚设。
MAX_DURATION_SECONDS = 12 * 3600


@dataclass(frozen=True)
class SrtCue:
    cue_id: str
    start_ms: int
    end_ms: int
    text: str


class SrtParseError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# 只认 ASCII 数字，且每一位数都有上限：`\d` 会放行 Unicode 数字，不设上限的超长数字串
# 会一路走到 int() 的字符串位数限制（Python 3.11+ 直接抛 ValueError → 500）。
_TIME = re.compile(r"([0-9]{2,3}):([0-5][0-9]):([0-5][0-9]),([0-9]{3})")


def _milliseconds(value: str) -> int:
    match = _TIME.fullmatch(value)
    if match is None:
        raise SrtParseError(
            "srt_invalid_time",
            f"字幕时间“{value}”不合法，应使用 HH:MM:SS,mmm",
        )
    hours, minutes, seconds, milliseconds = (int(part) for part in match.groups())
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + milliseconds


def parse_srt(text: str, duration: float) -> list[SrtCue]:
    normalized = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    if not normalized.strip():
        raise SrtParseError("srt_empty", "字幕内容为空")

    blocks = re.split(r"\n[\t ]*\n+", normalized.strip())
    # 先数块数再逐块解析：几千条坏字幕不该先吐出几千次解析，再用第一条的错敷衍过去
    if len(blocks) > MAX_SRT_CUES:
        raise SrtParseError("srt_too_many_cues", f"字幕最多 {MAX_SRT_CUES} 条（收到 {len(blocks)} 条）")

    cues: list[SrtCue] = []
    seen_ids: set[str] = set()
    previous_end = -1
    for block in blocks:
        lines = block.split("\n")
        if len(lines) < 2 or not lines[0].strip():
            raise SrtParseError("srt_invalid_cue", "字幕块必须包含 cueId 和时间轴")

        cue_id = lines[0].strip()
        if cue_id in seen_ids:
            raise SrtParseError("srt_duplicate_cue", f"字幕 cueId“{cue_id}”重复")
        seen_ids.add(cue_id)

        timing = lines[1].strip()
        if timing.count("-->") != 1:
            raise SrtParseError(
                "srt_invalid_arrow", f"字幕 cueId“{cue_id}”的时间轴必须使用 -->"
            )
        start_text, end_text = (part.strip() for part in timing.split("-->"))
        start_ms = _milliseconds(start_text)
        end_ms = _milliseconds(end_text)
        if end_ms <= start_ms:
            raise SrtParseError(
                "srt_invalid_range", f"字幕 cueId“{cue_id}”的结束时间必须晚于开始时间"
            )
        if end_ms > duration * 1000:
            raise SrtParseError(
                "srt_exceeds_duration", f"字幕 cueId“{cue_id}”超出视频时长"
            )
        if start_ms < previous_end:
            raise SrtParseError(
                "srt_overlap", f"字幕 cueId“{cue_id}”与前一条字幕重叠或乱序"
            )
        previous_end = end_ms
        cues.append(SrtCue(cue_id, start_ms, end_ms, "\n".join(lines[2:]).strip()))

    return cues
