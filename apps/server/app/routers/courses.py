"""课程 / 学院：浏览、详情。

对标 LibTV 的 /api/course/v1/*（教程 / 学院 / 大师课）。课程由管理后台/种子创建，
客户端只读。公开接口。
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..models import Course
from ..schemas import CourseDetail, CourseSummary

router = APIRouter(prefix="/api/courses", tags=["courses"])

VALID_CATEGORIES = ("tutorial", "academy", "masterclass")


@router.get("", response_model=list[CourseSummary])
def list_courses(
    category: str | None = Query(None, description="tutorial / academy / masterclass"),
    session: Session = Depends(get_session),
) -> list[CourseSummary]:
    stmt = select(Course).order_by(Course.created_at.desc())
    if category:
        if category not in VALID_CATEGORIES:
            raise HTTPException(
                status_code=422,
                detail={"code": "invalid_category", "message": "category 只能是 tutorial / academy / masterclass"},
            )
        stmt = stmt.where(Course.category == category)
    courses = session.scalars(stmt).all()
    return [
        CourseSummary(
            id=c.id,
            category=c.category,
            title=c.title,
            description=c.description,
            cover_asset_id=c.cover_asset_id,
        )
        for c in courses
    ]


@router.get("/{course_id}", response_model=CourseDetail)
def get_course(course_id: uuid.UUID, session: Session = Depends(get_session)) -> CourseDetail:
    course = session.get(Course, course_id)
    if course is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "课程不存在"})
    return CourseDetail(
        id=course.id,
        category=course.category,
        title=course.title,
        description=course.description,
        cover_asset_id=course.cover_asset_id,
        body=course.body,
    )
