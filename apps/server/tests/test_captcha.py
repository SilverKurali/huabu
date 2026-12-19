"""人机验证码（app.captcha）单元测试。"""

import time

from app import captcha


def test_generate_captcha_returns_id_svg_answer():
    captcha_id, svg, answer = captcha.generate_captcha()
    assert captcha_id
    assert svg.startswith("data:image/svg+xml;base64,")
    assert len(answer) == 4


def test_verify_correct_answer():
    captcha_id, _svg, answer = captcha.generate_captcha()
    assert captcha.verify_captcha(captcha_id, answer) is True


def test_verify_wrong_answer():
    captcha_id, _svg, answer = captcha.generate_captcha()
    wrong = "0000" if answer != "0000" else "1111"
    assert captcha.verify_captcha(captcha_id, wrong) is False


def test_verify_is_case_insensitive():
    captcha_id, _svg, answer = captcha.generate_captcha()
    assert captcha.verify_captcha(captcha_id, answer.upper()) is True

    captcha_id2, _svg2, answer2 = captcha.generate_captcha()
    assert captcha.verify_captcha(captcha_id2, answer2.lower()) is True


def test_verify_consumes_once():
    captcha_id, _svg, answer = captcha.generate_captcha()
    assert captcha.verify_captcha(captcha_id, answer) is True
    # 第二次（无论对错）都拿不到：已被消费
    assert captcha.verify_captcha(captcha_id, answer) is False


def test_verify_unknown_id_false():
    assert captcha.verify_captcha("nonexistent", "abcd") is False


def test_verify_expired_false():
    captcha_id, _svg, answer = captcha.generate_captcha(ttl=0)
    time.sleep(0.01)  # 确保 monotonic 时钟已过 ttl=0
    assert captcha.verify_captcha(captcha_id, answer) is False
