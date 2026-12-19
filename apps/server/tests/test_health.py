import json

from app.version import VERSION


def test_health_ok(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


def test_health_keeps_legacy_fields_and_adds_build(client):
    """旧字段是兼容契约：status/version 必须原地保留，build 只能新增。"""
    body = client.get("/api/health").json()
    assert body["status"] == "ok"
    assert body["version"] == VERSION
    assert isinstance(body["version"], str) and body["version"]
    assert set(body["build"]) == {"version", "revision", "built_at", "dirty"}
    assert body["build"]["version"] == VERSION


def test_health_reports_frozen_build_metadata(client, tmp_path, monkeypatch):
    from app import build_info

    file = tmp_path / "build_info.json"
    file.write_text(
        json.dumps(
            {"revision": "c" * 40, "built_at": "2026-10-31T09:30:00Z", "dirty": True}
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", file)

    body = client.get("/api/health").json()
    assert body["build"] == {
        "version": VERSION,
        "revision": "c" * 40,
        "built_at": "2026-10-31T09:30:00Z",
        "dirty": True,
    }
    # 顶层 version 与 build.version 同源，不能各说一套
    assert body["version"] == body["build"]["version"]


def test_health_without_build_file_is_unknown_not_500(client, tmp_path, monkeypatch):
    from app import build_info

    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", tmp_path / "absent.json")
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["build"]["revision"] is None
    assert body["build"]["built_at"] is None
    assert body["build"]["dirty"] is None
    assert body["version"] == VERSION
