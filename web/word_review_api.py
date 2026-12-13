# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from fastapi import APIRouter, HTTPException, Request
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from web.trace_review import _index_encoder, _index_error, processing, review_store
from web.word_review import MAX_REVIEW_REQUEST_BYTES, ReviewDraft, ReviewId, SavedReview

router = APIRouter(prefix="/api/word-review")


def _save(draft: ReviewDraft) -> SavedReview:
    with processing:
        try:
            version, encode = _index_encoder()
            return review_store().save(draft, version, encode)
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            _index_error(exc)


@router.get("/{identifier}")
def get_review(identifier: ReviewId) -> SavedReview:
    saved = review_store().load(identifier)
    if saved is None:
        raise HTTPException(status_code=404, detail="还没有保存此文档的校对结果。")
    return saved


@router.post("")
async def save_review(request: Request) -> SavedReview:
    body = bytearray()
    async for block in request.stream():
        if len(body) + len(block) > MAX_REVIEW_REQUEST_BYTES:
            raise HTTPException(
                status_code=413, detail="校对数据超过 16 MB。请拆分文档后处理。"
            )
        body.extend(block)
    try:
        draft = ReviewDraft.model_validate_json(body)
    except ValidationError as exc:
        message = str(exc.errors(include_input=False, include_url=False)[0]["msg"])
        raise HTTPException(
            status_code=422,
            detail=message.removeprefix("Value error, ")
            if message.startswith("Value error, ")
            else "校对数据无效。请检查分片范围与数量。",
        ) from exc
    return await run_in_threadpool(_save, draft)
