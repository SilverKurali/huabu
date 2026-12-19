from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Any, Iterable

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Asset, Canvas, CanvasNode, CanvasSnapshot

MAX_RESULT_VERSIONS = 50


def parse_params(raw: str | None) -> dict[str, Any]:
    try:
        params = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return params if isinstance(params, dict) else {}


def asset_uuid(value: Any) -> uuid.UUID | None:
    if value is None:
        return None
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return None


def normalize_versions(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    versions: list[dict[str, str]] = []
    seen: set[uuid.UUID] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        asset_id = asset_uuid(item.get("asset_id"))
        if asset_id is None or asset_id in seen:
            continue
        seen.add(asset_id)
        version = {"asset_id": str(asset_id)}
        task_id = asset_uuid(item.get("task_id"))
        if task_id is not None:
            version["task_id"] = str(task_id)
        created_at = item.get("created_at")
        if isinstance(created_at, str) and created_at:
            version["created_at"] = created_at
        versions.append(version)
    return versions


def merge_versions(*groups: Iterable[dict[str, str]]) -> list[dict[str, str]]:
    merged: list[dict[str, str]] = []
    seen: set[str] = set()
    for group in groups:
        for version in group:
            asset_id = version["asset_id"]
            if asset_id in seen:
                continue
            seen.add(asset_id)
            merged.append(dict(version))
    return merged


def limit_versions(
    versions: list[dict[str, str]], selected_asset_id: uuid.UUID | None
) -> list[dict[str, str]]:
    if len(versions) <= MAX_RESULT_VERSIONS:
        return versions
    latest = versions[-MAX_RESULT_VERSIONS:]
    selected = str(selected_asset_id) if selected_asset_id is not None else None
    if selected is None or any(v["asset_id"] == selected for v in latest):
        return latest
    selected_version = next((v for v in versions if v["asset_id"] == selected), None)
    if selected_version is None:
        return latest
    return [selected_version, *latest[-(MAX_RESULT_VERSIONS - 1) :]]


def selected_version(
    params: dict[str, Any], versions: list[dict[str, str]]
) -> uuid.UUID | None:
    selected = asset_uuid(params.get("selected_asset_id"))
    if selected is None:
        return None
    return selected if any(v["asset_id"] == str(selected) for v in versions) else None


def record_node_result(node: CanvasNode, asset: Any, task: Any) -> None:
    params = parse_params(node.params_json)
    previous = normalize_versions(params.get("result_versions"))
    current_asset_id = asset_uuid(node.asset_id)
    if current_asset_id is not None:
        previous = merge_versions(previous, [{"asset_id": str(current_asset_id)}])

    new_asset_id = asset_uuid(asset.id)
    if new_asset_id is None:  # pragma: no cover - ORM Asset.id 始终是 UUID
        raise ValueError("asset id must be a UUID")
    created_at = asset.created_at or datetime.now(timezone.utc)
    new_version = {
        "asset_id": str(new_asset_id),
        "task_id": str(task.id),
        "created_at": created_at.isoformat(),
    }
    versions = limit_versions(merge_versions(previous, [new_version]), new_asset_id)
    params["result_versions"] = versions
    params["selected_asset_id"] = str(new_asset_id)
    node.params_json = json.dumps(params, ensure_ascii=False)
    node.asset_id = asset.id


def merge_saved_result_state(
    existing_raw: str | None,
    existing_asset_id: Any,
    incoming_params: dict[str, Any],
    incoming_asset_id: Any,
) -> tuple[dict[str, Any], uuid.UUID | None]:
    existing = parse_params(existing_raw)
    merged_params = dict(incoming_params)
    current_asset_id = asset_uuid(existing_asset_id)
    legacy_incoming_id = asset_uuid(incoming_asset_id)

    existing_versions = normalize_versions(existing.get("result_versions"))
    if current_asset_id is not None:
        existing_versions = merge_versions(
            existing_versions, [{"asset_id": str(current_asset_id)}]
        )
    incoming_versions = normalize_versions(incoming_params.get("result_versions"))
    versions = merge_versions(existing_versions, incoming_versions)
    if not versions and current_asset_id is None and legacy_incoming_id is not None:
        versions = [{"asset_id": str(legacy_incoming_id)}]

    server_selected = selected_version(existing, existing_versions)
    if server_selected is None and current_asset_id is not None and any(
        v["asset_id"] == str(current_asset_id) for v in existing_versions
    ):
        server_selected = current_asset_id
    submitted_selection = "selected_asset_id" in incoming_params
    incoming_selected = asset_uuid(incoming_params.get("selected_asset_id"))
    server_has_newer_result = server_selected is not None and not any(
        v["asset_id"] == str(server_selected) for v in incoming_versions
    )
    if server_has_newer_result:
        selected = server_selected
    elif incoming_selected is not None and any(
        v["asset_id"] == str(incoming_selected) for v in versions
    ):
        selected = incoming_selected
    else:
        selected = server_selected

    if selected is None and not submitted_selection and legacy_incoming_id is not None and any(
        v["asset_id"] == str(legacy_incoming_id) for v in versions
    ):
        selected = legacy_incoming_id

    versions = limit_versions(versions, selected)
    if versions or "result_versions" in existing or "result_versions" in incoming_params:
        merged_params["result_versions"] = versions
    if selected is not None:
        merged_params["selected_asset_id"] = str(selected)
    else:
        merged_params.pop("selected_asset_id", None)

    row_asset_id = selected
    if row_asset_id is None and not submitted_selection:
        row_asset_id = current_asset_id
    return merged_params, row_asset_id


def present_result_state(
    raw: str | None, current_asset_id: Any, fallback_asset_id: Any
) -> tuple[dict[str, Any], uuid.UUID | None]:
    params = parse_params(raw)
    current = asset_uuid(current_asset_id)
    fallback = asset_uuid(fallback_asset_id)
    versions = normalize_versions(params.get("result_versions"))
    if not versions and current is not None:
        versions = [{"asset_id": str(current)}]

    selected = selected_version(params, versions)
    output_asset_id = selected or fallback or current
    if not versions and output_asset_id is not None:
        versions = [{"asset_id": str(output_asset_id)}]
    version_selection = selected
    if version_selection is None and output_asset_id is not None and any(
        v["asset_id"] == str(output_asset_id) for v in versions
    ):
        version_selection = output_asset_id
    versions = limit_versions(versions, version_selection)

    if versions or "result_versions" in params:
        params["result_versions"] = versions
    if version_selection is not None:
        params["selected_asset_id"] = str(version_selection)
    else:
        params.pop("selected_asset_id", None)
    return params, output_asset_id


def result_version_reference_counts(
    session: Session, asset_ids: Iterable[uuid.UUID]
) -> dict[uuid.UUID, int]:
    targets = {asset_id for value in asset_ids if (asset_id := asset_uuid(value)) is not None}
    counts = {asset_id: 0 for asset_id in targets}
    if not targets:
        return counts
    for raw in session.scalars(select(CanvasNode.params_json)):
        referenced = {
            asset_uuid(version["asset_id"])
            for version in normalize_versions(parse_params(raw).get("result_versions"))
        }
        for asset_id in referenced & targets:
            counts[asset_id] += 1
    for raw in session.scalars(select(CanvasSnapshot.snapshot_json)):
        referenced = {
            asset_uuid(version["asset_id"]) for version in snapshot_result_versions(raw)
        }
        for asset_id in referenced & targets:
            counts[asset_id] += 1
    return counts


def snapshot_result_versions(raw: str | None) -> list[dict[str, str]]:
    data = parse_params(raw)
    nodes = data.get("nodes")
    if not isinstance(nodes, list):
        return []
    versions: list[dict[str, str]] = []
    for node in nodes:
        if not isinstance(node, dict) or not isinstance(node.get("params"), dict):
            continue
        versions = merge_versions(
            versions, normalize_versions(node["params"].get("result_versions"))
        )
    return versions


def restore_snapshot_result_state(
    raw_params: dict[str, Any], current_asset_id: Any
) -> dict[str, Any]:
    params = dict(raw_params) if isinstance(raw_params, dict) else {}
    current = asset_uuid(current_asset_id)
    versions = normalize_versions(params.get("result_versions"))
    if selected_version(params, versions) is None and current is not None:
        versions = limit_versions(
            merge_versions(versions, [{"asset_id": str(current)}]), current
        )
        params["result_versions"] = versions
        params["selected_asset_id"] = str(current)
    return params


def submitted_result_asset_ids(nodes: Iterable[Any]) -> set[uuid.UUID]:
    submitted: set[uuid.UUID] = set()
    for node in nodes:
        params = node.params if isinstance(node.params, dict) else {}
        for version in normalize_versions(params.get("result_versions")):
            asset_id = asset_uuid(version["asset_id"])
            if asset_id is not None:
                submitted.add(asset_id)
        for value in (params.get("selected_asset_id"), node.asset_id):
            asset_id = asset_uuid(value)
            if asset_id is not None:
                submitted.add(asset_id)
    return submitted


def project_result_asset_ids(
    session: Session, project_id: uuid.UUID, *, live_only: bool = False
) -> set[uuid.UUID]:
    conditions = [Canvas.project_id == project_id]
    if live_only:
        conditions.append(Canvas.deleted_at.is_(None))
    referenced: set[uuid.UUID] = set()
    node_rows = session.execute(
        select(CanvasNode.asset_id, CanvasNode.params_json)
        .join(Canvas, Canvas.id == CanvasNode.canvas_id)
        .where(*conditions)
    )
    for current, raw in node_rows:
        asset_id = asset_uuid(current)
        if asset_id is not None:
            referenced.add(asset_id)
        for version in normalize_versions(parse_params(raw).get("result_versions")):
            referenced.add(uuid.UUID(version["asset_id"]))

    snapshot_rows = session.scalars(
        select(CanvasSnapshot.snapshot_json)
        .join(Canvas, Canvas.id == CanvasSnapshot.canvas_id)
        .where(*conditions)
    )
    for raw in snapshot_rows:
        for version in snapshot_result_versions(raw):
            referenced.add(uuid.UUID(version["asset_id"]))
        data = parse_params(raw)
        nodes = data.get("nodes")
        if not isinstance(nodes, list):
            continue
        for node in nodes:
            if not isinstance(node, dict):
                continue
            asset_id = asset_uuid(node.get("asset_id"))
            if asset_id is not None:
                referenced.add(asset_id)
    return referenced


def invalid_new_asset_references(
    session: Session, project_id: uuid.UUID, nodes: Iterable[Any], user: Any
) -> set[uuid.UUID]:
    submitted = submitted_result_asset_ids(nodes)
    new_ids = submitted - project_result_asset_ids(session, project_id)
    if not new_ids:
        return set()
    rows = session.execute(select(Asset.id, Asset.owner_id).where(Asset.id.in_(new_ids))).all()
    found = {asset_id for asset_id, _ in rows}
    invalid = new_ids - found
    if user.role != "admin":
        invalid.update(asset_id for asset_id, owner_id in rows if owner_id != user.id)
    return invalid
