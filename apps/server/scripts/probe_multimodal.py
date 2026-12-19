"""探测模型是否真能读图。

用法（在 apps/server 目录下）：
    .venv/bin/python scripts_probe_multimodal.py            # 只测未标记的文本模型
    .venv/bin/python scripts_probe_multimodal.py --all      # 全部重测
    .venv/bin/python scripts_probe_multimodal.py --model kimi-k2.6

原理：生成一张左红右蓝的图，要求模型说出两边颜色。
只有准确答出「红 + 蓝」才算真支持读图——很多模型会接收 image_url 参数
但实际看不到图（回答"我无法查看图片"），必须用内容判断而不是看接口是否报错。
"""

import argparse
import base64
import io
import sys
import time
from pathlib import Path

import httpx
from sqlalchemy import select

# 允许从仓库任意位置运行：把 apps/server 加进 sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.db import SessionLocal  # noqa: E402
from app.models import Model, Provider, ProviderKey

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36"

QUESTION = "这张图左边和右边分别是什么颜色？直接用一句话回答。"


def make_test_image() -> str:
    """左半红、右半蓝的纯色图。

    必须够大——2x1 之类的小图模型看不清，会给出错误答案，
    从而把支持读图的模型误判成不支持。
    这里用纯 zlib+struct 手写 PNG，不依赖 PIL。
    """
    import struct
    import zlib

    W, H = 240, 120
    raw = bytearray()
    for y in range(H):
        raw.append(0)  # 每行的 filter byte
        for x in range(W):
            if x < W // 2:
                raw.extend((220, 30, 30))  # 左：红
            else:
                raw.extend((30, 60, 220))  # 右：蓝

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    return base64.b64encode(png).decode()


def probe(model: Model, provider: Provider, key: str, b64: str) -> tuple[bool, str]:
    payload = {
        "model": model.id,
        "max_tokens": 300,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": QUESTION},
                    {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                ],
            }
        ],
    }
    try:
        with httpx.Client(timeout=90) as c:
            r = c.post(
                f"{provider.base_url.rstrip('/')}/chat/completions",
                json=payload,
                headers={"Authorization": f"Bearer {key}", "User-Agent": UA},
            )
    except httpx.HTTPError as exc:
        return False, f"网络异常 {type(exc).__name__}"

    if r.status_code != 200:
        return False, f"HTTP {r.status_code}（无法判定，保持原值）"

    try:
        txt = (r.json()["choices"][0]["message"].get("content") or "").strip()
    except (KeyError, IndexError, ValueError):
        return False, "返回解析失败"

    # 很多模型会说"我无法查看图片，请您描述左右两侧的颜色"——
    # 里面同时含"左""右""颜色"，所以必须严格核对两个颜色词都出现
    has_red = "红" in txt or "red" in txt.lower()
    has_blue = "蓝" in txt or "blue" in txt.lower()
    # 排除"无法查看/没收到"之类的拒答
    refused = any(w in txt for w in ("无法查看", "无法看到", "没有收到", "未能收到", "无法判断", "看不到"))
    if has_red and has_blue and not refused:
        return True, txt[:60]
    if not txt:
        return False, "返回空（可能 token 用尽或模型无视觉）"
    return False, txt[:60]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="全部文本模型重测")
    ap.add_argument("--model", help="只测指定模型 ID")
    args = ap.parse_args()

    b64 = make_test_image()

    with SessionLocal() as s:
        stmt = select(Model).where(Model.kind == "text")
        if args.model:
            stmt = stmt.where(Model.id == args.model)
        elif not args.all:
            stmt = stmt.where(Model.supports_image_input.is_(False))

        targets = list(s.scalars(stmt))
        if not targets:
            print("没有需要测试的模型。用 --all 强制全部重测。")
            return 0

        print(f"待测 {len(targets)} 个模型\n")
        changed = 0
        for m in targets:
            provider = s.get(Provider, m.provider_id) if m.provider_id else None
            if provider is None:
                print(f"  {m.id:28} 跳过：找不到供应商")
                continue
            key_row = s.scalar(
                select(ProviderKey).where(
                    ProviderKey.provider_id == provider.id, ProviderKey.enabled.is_(True)
                )
            )
            key = key_row.api_key if key_row else provider.api_key
            if not key:
                print(f"  {m.id:28} 跳过：供应商没有可用 Key")
                continue

            ok, detail = probe(m, provider, key, b64)
            if ok != m.supports_image_input:
                m.supports_image_input = ok
                changed += 1
            print(f"  {'✅' if ok else '❌'} {m.id:28} {detail}")
            time.sleep(1.5)

        s.commit()
        print(f"\n完成，{changed} 个模型的标记发生变化")

        print("\n当前支持读图的模型：")
        for m in s.scalars(select(Model).where(Model.supports_image_input.is_(True))):
            print(f"  {m.id}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
