# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from itertools import pairwise
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, ValidationError, model_validator
from starlette.concurrency import run_in_threadpool
from typing_extensions import Self

from web import trace_review as trace
from web.ocr_review import MAX_LINES, OcrLine, OcrSegment, _line_separator
from web.trace_index import EvidenceVectorIndex
from web.word_review import ReviewId, ReviewRef, Revision

router = APIRouter(prefix="/api/ocr/review")


class SourcePage(BaseModel):
    source_digest: ReviewId
    filename: str = Field(min_length=1, max_length=1024)
    page: int = Field(ge=1)
    page_count: int = Field(ge=1)
    width: int = Field(gt=0, le=3000)
    height: int = Field(gt=0, le=3000)
    image: str = Field(
        min_length=1, max_length=32_000_000, pattern=r"^[a-zA-Z0-9+/]+=*$"
    )
    lines: list[OcrLine] = Field(max_length=MAX_LINES)


class Draft(SourcePage):
    groups: list[list[int]] = Field(max_length=MAX_LINES)
    base_revision: Revision | None = None

    @model_validator(mode="after")
    def validate_page(self) -> Self:
        if self.page > self.page_count or any(
            not line.text.strip()
            or not (
                0 <= line.left < line.right <= 1 and 0 <= line.top < line.bottom <= 1
            )
            for line in self.lines
        ):
            raise ValueError("Invalid OCR page")
        used = set()
        for group in self.groups:
            if not group:
                raise ValueError("Empty group")
            for index in group:
                if index in used or not 0 <= index < len(self.lines):
                    raise ValueError("Duplicate or missing OCR box")
                used.add(index)
        return self

    def segments(self) -> list[OcrSegment]:
        result = []
        for group in sorted(map(sorted, self.groups)):
            words = [self.lines[i].text for i in group]
            pieces = [words[0]]
            for left, right in pairwise(words):
                if left.endswith("\u00ad"):
                    pieces[-1] = pieces[-1][:-1]
                else:
                    pieces.append(_line_separator(left, right))
                pieces.append(right)
            text = "".join(pieces)
            if len(text) > 2400:
                raise HTTPException(422, "单个 OCR 分片最多 2400 字。请缩小选区。")
            result.append(OcrSegment(text, tuple(group)))
        return result


class SavedPage(SourcePage, ReviewRef):
    format: Literal["docling.ocr-review.v1"] = "docling.ocr-review.v1"
    segments: list[OcrSegment]
    model_version: str
    collection: str | None = None

    def records(self) -> list[trace.EvidenceText]:
        return [
            trace.EvidenceText(
                text=part.text,
                filename=self.filename,
                page=self.page,
                source=0,
                order=order * 2,
                line_indexes=list(part.line_indexes),
                boxes=[
                    (line.left, line.top, line.right, line.bottom)
                    for i in part.line_indexes
                    for line in [self.lines[i]]
                ],
            )
            for order, part in enumerate(self.segments)
        ]


def page_id(source_digest: str, page: int) -> str:
    from hashlib import sha256

    return sha256(f"{source_digest}:{page}".encode()).hexdigest()


@router.get("/source/{source_digest}/{page}")
def restore(source_digest: ReviewId, page: int) -> SavedPage | None:
    identifier = page_id(source_digest, page)
    return load(identifier) if manifest(identifier).exists() else None


def manifest(identifier: ReviewId) -> Path:
    return trace._index_root() / "ocr-review" / f"{identifier}.json"


@router.get("/{identifier}")
def load(identifier: ReviewId) -> SavedPage:
    try:
        return SavedPage.model_validate_json(manifest(identifier).read_bytes())
    except FileNotFoundError as exc:
        raise HTTPException(404, "此页尚未保存校对结果。") from exc


def save(draft: Draft) -> SavedPage:
    identifier = page_id(draft.source_digest, draft.page)
    path = manifest(identifier)
    segments = draft.segments()
    with trace.processing:
        previous = load(identifier) if path.exists() else None
        if draft.base_revision != (previous.revision if previous else None):
            raise HTTPException(409, "此页已有较新的校对版本。请重新打开原文件。")
        try:
            version, encode = trace._index_encoder()
            saved = SavedPage(
                **draft.model_dump(exclude={"groups", "base_revision"}),
                document_id=identifier,
                revision=uuid4().hex,
                segments=segments,
                model_version=version,
            )
            records = [item for item in saved.records() if trace._normalized(item.text)]
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with EvidenceVectorIndex(path.with_suffix(""), version, records) as index:
                if records:
                    reuse = (
                        previous.collection
                        if previous and previous.model_version == version
                        else None
                    )
                    index.prepare(encode, reuse_from=reuse)
                    saved.collection = index.collection
                with NamedTemporaryFile(dir=path.parent, delete=False) as handle:
                    temporary = Path(handle.name)
                    try:
                        handle.write(saved.model_dump_json().encode())
                        handle.close()
                        temporary.replace(path)
                    finally:
                        temporary.unlink(missing_ok=True)
                if (
                    previous
                    and previous.collection
                    and previous.collection != saved.collection
                ):
                    try:
                        index.client.delete_collection(previous.collection)
                    except (ValueError, RuntimeError, OSError) as exc:
                        trace.logger.warning(
                            "Obsolete OCR index cleanup failed (%s)", type(exc).__name__
                        )
            return saved
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            trace._index_error(exc)


@router.post("")
async def save_page(request: Request) -> SavedPage:
    body = bytearray()
    async for block in request.stream():
        if len(body) + len(block) > 36 * 1024 * 1024:
            raise HTTPException(413, "校对数据过大。请降低图片分辨率。")
        body.extend(block)
    try:
        draft = Draft.model_validate_json(body)
    except ValidationError as exc:
        raise HTTPException(
            422, "请检查原图与分片。每个识别框只能属于一个分片。"
        ) from exc
    return await run_in_threadpool(save, draft)
