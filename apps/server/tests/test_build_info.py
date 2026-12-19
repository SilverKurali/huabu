"""服务端构建元数据的读取契约。

这些测试都通过 tmp_path/monkeypatch 注入文件路径，**不写业务目录**，
也不启动任何真实服务：元数据只从随构建冻结的静态 JSON 读取，运行时不查 git。
"""

import json

import pytest

from app import build_info
from app.version import VERSION

FIELDS = {"version", "revision", "built_at", "dirty"}


def write(path, payload):
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_missing_file_keeps_version_and_marks_unknown(tmp_path, monkeypatch):
    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", tmp_path / "absent.json")
    payload = build_info.current()
    assert set(payload) == FIELDS
    assert payload["version"] == VERSION
    assert payload["revision"] is None
    assert payload["built_at"] is None
    assert payload["dirty"] is None


def test_reads_frozen_metadata_untouched(tmp_path, monkeypatch):
    file = write(
        tmp_path / "build_info.json",
        {"revision": "0" * 40, "built_at": "2026-10-31T09:30:00Z", "dirty": False},
    )
    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", file)
    assert build_info.current() == {
        "version": VERSION,
        "revision": "0" * 40,
        "built_at": "2026-10-31T09:30:00Z",
        "dirty": False,
    }


def test_file_cannot_rename_the_server_version(tmp_path, monkeypatch):
    """三端不冒充同号：文件里写 version 也不生效，版本只认代码常量。"""
    file = write(
        tmp_path / "build_info.json",
        {"version": "0.2.0", "revision": "a" * 40, "built_at": "2026-10-31T09:30:00Z", "dirty": True},
    )
    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", file)
    payload = build_info.current()
    assert payload["version"] == VERSION
    assert payload["version"] != "0.2.0"
    assert payload["dirty"] is True


def test_corrupt_or_foreign_payload_degrades_to_unknown(tmp_path, monkeypatch):
    for name, content in (
        ("broken.json", "{not json"),
        ("list.json", "[]"),
        ("string.json", '"0.1.0"'),
    ):
        file = tmp_path / name
        file.write_text(content, encoding="utf-8")
        monkeypatch.setattr(build_info, "BUILD_INFO_FILE", file)
        payload = build_info.current()
        assert payload == {
            "version": VERSION,
            "revision": None,
            "built_at": None,
            "dirty": None,
        }, name


@pytest.mark.parametrize(
    "raw",
    [
        {"revision": "zzz", "built_at": "2026-10-31T09:30:00Z", "dirty": False},
        {"revision": "a" * 40, "built_at": "yesterday", "dirty": False},
        {"revision": "a" * 40, "built_at": "2026-10-31T09:30:00Z", "dirty": "yes"},
        {"revision": 12345, "built_at": None, "dirty": None},
    ],
)
def test_invalid_field_values_are_dropped_not_trusted(tmp_path, monkeypatch, raw):
    file = write(tmp_path / "build_info.json", raw)
    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", file)
    payload = build_info.current()
    if raw.get("revision") == "a" * 40:
        assert payload["revision"] == "a" * 40
    else:
        assert payload["revision"] is None
    if raw.get("built_at") == "2026-10-31T09:30:00Z":
        assert payload["built_at"] == "2026-10-31T09:30:00Z"
    else:
        assert payload["built_at"] is None
    # dirty 只有真正的布尔才算数；字符串 "yes" 之类一律未知
    expected_dirty = raw.get("dirty") if isinstance(raw.get("dirty"), bool) else None
    assert payload["dirty"] is expected_dirty


def test_payload_never_leaks_the_file_path(tmp_path, monkeypatch):
    file = write(tmp_path / "build_info.json", {"revision": "b" * 40})
    monkeypatch.setattr(build_info, "BUILD_INFO_FILE", file)
    payload = build_info.current()
    assert str(tmp_path) not in json.dumps(payload)
