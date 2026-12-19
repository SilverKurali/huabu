"""TTS 音色定义。

按模型前缀区分：不同供应商的音色体系完全不同，不能混用。
前端从 /api/models 的 voices 字段读取，按模型渲染下拉。
"""

# 小米 MiMo（官方文档：mimo.mi.com/docs/zh-CN/api/audio/tts）
MIMO_VOICES = [
    {"id": "mimo_default", "label": "默认"},
    {"id": "冰糖", "label": "冰糖 · 甜美女声"},
    {"id": "茉莉", "label": "茉莉 · 温柔女声"},
    {"id": "苏打", "label": "苏打 · 清爽男声"},
    {"id": "白桦", "label": "白桦 · 沉稳男声"},
    {"id": "Mia", "label": "Mia · 英文女声"},
    {"id": "Chloe", "label": "Chloe · 英文女声"},
    {"id": "Milo", "label": "Milo · 英文男声"},
    {"id": "Dean", "label": "Dean · 英文男声"},
]

# OpenAI tts-1 / tts-1-hd（官方 6 个固定音色）
OPENAI_VOICES = [
    {"id": "alloy", "label": "Alloy · 中性"},
    {"id": "echo", "label": "Echo · 男声"},
    {"id": "fable", "label": "Fable · 叙事"},
    {"id": "onyx", "label": "Onyx · 低沉男声"},
    {"id": "nova", "label": "Nova · 女声"},
    {"id": "shimmer", "label": "Shimmer · 柔和女声"},
]


def voices_for(model_id: str) -> list[dict]:
    """按模型 ID 返回可用音色。未知模型返回空列表（前端就不显示音色选择）。"""
    mid = model_id.lower()
    if mid.startswith("mimo-v2.5-tts"):
        # voiceclone 需要传音频样本，voicedesign 用描述文本，都不走预置音色
        if "voiceclone" in mid or "voicedesign" in mid:
            return []
        return MIMO_VOICES
    if mid.startswith("tts-1"):
        return OPENAI_VOICES
    return []


def default_voice(model_id: str) -> str:
    vs = voices_for(model_id)
    return vs[0]["id"] if vs else ""
