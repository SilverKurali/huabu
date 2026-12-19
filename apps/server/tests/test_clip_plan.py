"""智能剪辑方案：成功、解析失败、空 prompt、clamp。"""

from app.routers import prompt as prompt_mod


class FakeResult:
    def __init__(self, status, text=None, error_code=None):
        self.status = status
        self.text = text
        self.error_code = error_code


class FakeProvider:
    def __init__(self, result):
        self._result = result

    def generate_text(self, model, prompt):
        return self._result


class FakeModel:
    def __init__(self, id="m1"):
        self.id = id
        self.kind = "text"
        self.enabled = True


def _patch(monkeypatch, text):
    monkeypatch.setattr(prompt_mod, "_resolve_text_model", lambda s, mid: FakeModel("m1"))
    monkeypatch.setattr(prompt_mod, "_generate_text", lambda s, m, p: FakeResult("succeeded", text))


def test_clip_plan_success(auth_headers, client, monkeypatch):
    _patch(monkeypatch, '{"segments":[{"start":1.5,"end":4.2,"note":"开场"}]}')
    r = client.post("/api/prompt/clip-plan", json={"prompt": "保留开场", "duration": 10}, headers=auth_headers)
    assert r.status_code == 200
    segs = r.json()["segments"]
    assert len(segs) == 1
    assert segs[0]["start"] == 1.5
    assert segs[0]["end"] == 4.2


def test_clip_plan_accepts_exactly_twelve_hours(auth_headers, client, monkeypatch):
    _patch(monkeypatch, '{"segments":[{"start":1.5,"end":4.2,"note":"开场"}]}')
    r = client.post(
        "/api/prompt/clip-plan",
        json={"prompt": "保留开场", "duration": prompt_mod.MAX_DURATION_SECONDS},
        headers=auth_headers,
    )
    assert r.status_code == 200


def test_clip_plan_rejects_one_second_over_twelve_hours(auth_headers, client, monkeypatch):
    _patch(monkeypatch, "{}")
    r = client.post(
        "/api/prompt/clip-plan",
        json={"prompt": "保留开场", "duration": prompt_mod.MAX_DURATION_SECONDS + 1},
        headers=auth_headers,
    )
    assert r.status_code == 422
    assert r.json()["code"] == "clip_duration_invalid"


def test_clip_plan_parse_error(auth_headers, client, monkeypatch):
    _patch(monkeypatch, "这不是 JSON")
    r = client.post("/api/prompt/clip-plan", json={"prompt": "x", "duration": 10}, headers=auth_headers)
    assert r.status_code == 502
    assert r.json()["code"] == "clip_parse_error"


def test_clip_plan_empty_prompt(auth_headers, client):
    assert client.post(
        "/api/prompt/clip-plan", json={"prompt": "  ", "duration": 10}, headers=auth_headers
    ).status_code == 422


def test_clip_plan_clamps(auth_headers, client, monkeypatch):
    _patch(monkeypatch, '{"segments":[{"start":-1,"end":99,"note":"x"}]}')
    r = client.post("/api/prompt/clip-plan", json={"prompt": "x", "duration": 10}, headers=auth_headers)
    assert r.status_code == 200
    seg = r.json()["segments"][0]
    assert seg["start"] == 0.0
    assert seg["end"] == 10.0


def test_clip_plan_upstream_failure(auth_headers, client, monkeypatch):
    monkeypatch.setattr(prompt_mod, "_resolve_text_model", lambda s, mid: FakeModel("m1"))
    monkeypatch.setattr(
        prompt_mod, "_generate_text",
        lambda s, m, p: FakeResult("failed", error_code="provider_bad_response"),
    )
    r = client.post("/api/prompt/clip-plan", json={"prompt": "x", "duration": 10}, headers=auth_headers)
    assert r.status_code == 502
