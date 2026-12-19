"""人机验证码（SVG，零依赖）。

进程内存存储：``captcha_id -> (answer, expires_at)``。校验即消费（一次性），
过期自动作废。不用图片库，纯字符串拼 SVG，返回 ``data:image/svg+xml;base64,...``。
"""

import base64
import random
import secrets
import string
import threading
import time
import uuid

# 去掉易混淆字符（0/O、1/l/I）的字母数字集
_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz"

_CAPTCHA_TTL_SECONDS = 300  # 5 分钟
_LENGTH = 4

_store: dict[str, tuple[str, float]] = {}
_lock = threading.Lock()


def _random_color(lo: int = 20, hi: int = 120) -> str:
    return f"rgb({random.randint(lo, hi)},{random.randint(lo, hi)},{random.randint(lo, hi)})"


def _svg_for(text: str) -> str:
    """把 4 个字符画成 120x40 的 SVG：随机位置/旋转/颜色 + 干扰线 + 噪点。"""
    width, height = 120, 40
    parts: list[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}">',
        f'<rect width="{width}" height="{height}" fill="#f5f6f8"/>',
    ]
    # 3 条干扰线
    for _ in range(3):
        x1, y1 = random.randint(0, width), random.randint(0, height)
        x2, y2 = random.randint(0, width), random.randint(0, height)
        parts.append(
            f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" '
            f'stroke="{_random_color(140, 210)}" stroke-width="1"/>'
        )
    # 字符
    step = width / (_LENGTH + 1)
    for i, ch in enumerate(text):
        x = step * (i + 1) - 14
        y = random.randint(22, 32)
        rotate = random.randint(-30, 30)
        parts.append(
            f'<text x="{x}" y="{y}" font-size="{random.randint(24, 30)}" '
            f'font-family="monospace" font-weight="bold" fill="{_random_color()}" '
            f'transform="rotate({rotate} {x} {y})">{ch}</text>'
        )
    # 噪点
    for _ in range(30):
        cx, cy = random.randint(0, width), random.randint(0, height)
        parts.append(f'<circle cx="{cx}" cy="{cy}" r="1" fill="{_random_color(120, 200)}"/>')
    parts.append("</svg>")
    return "".join(parts)


def generate_captcha(ttl: int = _CAPTCHA_TTL_SECONDS) -> tuple[str, str, str]:
    """返回 ``(captcha_id, svg_data_uri, answer)``。答案存进程内存，校验即作废。"""
    answer = "".join(secrets.choice(_ALPHABET) for _ in range(_LENGTH))
    svg = _svg_for(answer)
    encoded = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    data_uri = f"data:image/svg+xml;base64,{encoded}"

    captcha_id = uuid.uuid4().hex
    with _lock:
        _purge_expired_locked()
        _store[captcha_id] = (answer, time.monotonic() + ttl)
    return captcha_id, data_uri, answer


def verify_captcha(captcha_id: str, answer: str) -> bool:
    """校验人机验证码。命中即消费（无论大小写），过期/不存在/不匹配都返回 False。"""
    if not captcha_id or not answer:
        return False
    with _lock:
        _purge_expired_locked()
        entry = _store.pop(captcha_id, None)
    if entry is None:
        return False
    expected, expires_at = entry
    if time.monotonic() > expires_at:
        return False
    return secrets.compare_digest(expected.lower(), answer.strip().lower())


def _purge_expired_locked() -> None:
    now = time.monotonic()
    expired = [cid for cid, (_a, exp) in _store.items() if exp <= now]
    for cid in expired:
        _store.pop(cid, None)
