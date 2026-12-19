"""R90：按模型名推断生成参数能力（比例/分辨率/时长）。"""

from app.model_catalog import guess_capabilities
from app.providers.base import size_to_ratio


def test_image_model_gets_ratio_and_resolution_but_no_duration():
    caps = guess_capabilities("seedream-4", "image")
    assert "1:1" in caps["ratios"]
    assert "16:9" in caps["ratios"]
    # 定妆照竖构图档也要有（角色卡通道借 image）
    assert "2:3" in caps["ratios"]
    assert 1024 in caps["resolutions"]
    assert caps["durations"] == []


def test_video_model_gets_default_duration_tiers():
    caps = guess_capabilities("kling-v2", "video")
    assert "16:9" in caps["ratios"]
    assert 720 in caps["resolutions"]
    assert caps["durations"] == [5, 10]


def test_known_series_override_duration_tiers():
    # Agnes 官方文档：seconds 4-12
    assert guess_capabilities("agnes-video-25-flash", "video")["durations"] == [4, 8, 12]
    assert guess_capabilities("veo-3", "video")["durations"] == [4, 6, 8]


def test_non_media_kinds_have_no_params():
    assert guess_capabilities("gpt-5", "text") == {}
    assert guess_capabilities("tts-1", "audio") == {}


def test_size_to_ratio_common_tiers():
    assert size_to_ratio("1280x720") == "16:9"
    assert size_to_ratio("720x1280") == "9:16"
    assert size_to_ratio("1024x1024") == "1:1"
    assert size_to_ratio("768x1024") == "3:4"
    # 解析不了（空串/怪格式）回落默认横屏，不给上游发怪比例
    assert size_to_ratio("") == "16:9"
    assert size_to_ratio("720P") == "16:9"
