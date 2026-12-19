"""算子：对已有产物做一次原子变换，产出一个新节点。

V0.4 只做基于图生图的三类：高清、多角度、变体。
"""

OPERATORS: dict[str, dict] = {
    "upscale": {
        "label": "高清",
        "credit_rate": 10,
        "prompt": (
            "把这张图放大并显著提升清晰度与细节：保留完全相同的构图、主体、光线、色调与材质，"
            "只增强锐度、纹理与微小细节，输出高质量版本。不要改变内容。"
        ),
    },
    "angle": {
        "label": "多角度",
        "credit_rate": 12,
        "prompt": (
            "从侧面约 45 度的机位重新拍摄同一个主体。保持人物/物体的外观、服装、配色、"
            "光线方向与氛围完全一致，只改变观察角度，背景风格保持一致。"
        ),
    },
    "variation": {
        "label": "变体",
        "credit_rate": 8,
        "prompt": (
            "保持主体、构图、光线和整体风格不变，生成一个细节上有变化的版本："
            "微调姿态或局部元素，让画面看起来是同一场景的另一次拍摄。"
        ),
    },
}


def get_operator(name: str) -> dict | None:
    return OPERATORS.get(name)
