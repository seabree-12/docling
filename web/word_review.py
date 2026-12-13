# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

import logging
from collections.abc import Callable
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field, TypeAdapter, model_validator
from typing_extensions import Self

from web.semantic import Chunk, Sentence

MAX_REVIEW_SENTENCES = 20_000
MAX_REVIEW_CHUNKS = 500
MAX_CHUNK_CHARS = 12_000
MAX_REVIEW_REQUEST_BYTES = 16 * 1024 * 1024
ReviewId = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
Revision = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
REVIEW_FORMAT = "docling.word-review.v1"
SENTENCES = TypeAdapter(list[Sentence])
logger = logging.getLogger(__name__)


class ReviewConflict(ValueError):
    """The saved review no longer matches the requested revision or model."""


def document_id(source_digest: str, sentences: list[Sentence]) -> str:
    return sha256(source_digest.encode() + SENTENCES.dump_json(sentences)).hexdigest()


class ReviewRef(BaseModel):
    document_id: ReviewId
    revision: Revision


class ReviewDraft(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    source_digest: ReviewId
    sentences: list[Sentence] = Field(min_length=1, max_length=MAX_REVIEW_SENTENCES)
    ranges: list[tuple[int, int]] = Field(max_length=MAX_REVIEW_CHUNKS)
    base_revision: Revision | None = None

    @model_validator(mode="after")
    def validate_ranges(self) -> Self:
        for number, sentence in enumerate(self.sentences, start=1):
            if sentence.id != number:
                raise ValueError("原文语句编号不连续。")
        previous = 0
        for start, end in sorted(self.ranges):
            if not 1 <= start <= end <= len(self.sentences) or start <= previous:
                raise ValueError("分片超出原文或存在重叠。")
            previous = end
        for chunk in self.chunks():
            if not chunk.text.strip() or len(chunk.text) > MAX_CHUNK_CHARS:
                raise ValueError(f"每个分片需有正文且不超过 {MAX_CHUNK_CHARS} 字。")
        return self

    def chunks(self) -> list[Chunk]:
        chunks = []
        for start, end in sorted(self.ranges):
            first = self.sentences[start - 1]
            text = first.text + "".join(
                item.separator + item.text for item in self.sentences[start:end]
            )
            chunks.append(Chunk(start, start, end, first.headings, text))
        return chunks


class SavedReview(ReviewRef):
    format: Literal["docling.word-review.v1"] = REVIEW_FORMAT
    filename: str
    model_version: str
    chunks: list[Chunk]


def point_id(text: str) -> str:
    return str(UUID(bytes=sha256(text.encode()).digest()[:16]))


class ReviewStore:
    """Publish a review only after all vectors in the revision exist in Qdrant."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def _manifest(self, identifier: str) -> Path:
        return self.root / "documents" / f"{identifier}.json"

    def load(self, identifier: ReviewId) -> SavedReview | None:
        try:
            return SavedReview.model_validate_json(
                self._manifest(identifier).read_bytes()
            )
        except FileNotFoundError:
            return None

    def save(
        self,
        draft: ReviewDraft,
        model_version: str,
        encode: Callable[[list[str]], list[list[float]]],
    ) -> SavedReview:
        from qdrant_client import QdrantClient, models

        identifier = document_id(draft.source_digest, draft.sentences)
        manifest = self._manifest(identifier)
        manifest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with closing(QdrantClient(path=str(self.root / "vectors"))) as client:
            previous = self.load(identifier)
            if (previous.revision if previous else None) != draft.base_revision:
                raise ReviewConflict("此文档已有较新的校对版本。请重新打开后再保存。")
            chunks = draft.chunks()
            saved = SavedReview(
                document_id=identifier,
                revision=uuid4().hex,
                filename=draft.filename,
                model_version=model_version,
                chunks=chunks,
            )
            collection = self._collection(saved)
            texts = {point_id(chunk.text): chunk.text for chunk in chunks}
            exists = client.collection_exists(collection)
            stored = (
                client.retrieve(collection, list(texts), with_payload=False)
                if exists and texts
                else []
            )
            missing = texts.keys() - {str(record.id) for record in stored}
            if missing:
                pending = [key for key in texts if key in missing]
                vectors = encode([texts[key] for key in pending])
                if not vectors or len(vectors) != len(pending):
                    raise ValueError("Word review vectors are incomplete")
                if not exists:
                    client.create_collection(
                        collection,
                        vectors_config=models.VectorParams(
                            size=len(vectors[0]), distance=models.Distance.COSINE
                        ),
                    )
                for start in range(0, len(pending), 64):
                    client.upsert(
                        collection,
                        [
                            models.PointStruct(id=key, vector=vector)
                            for key, vector in zip(
                                pending[start : start + 64],
                                vectors[start : start + 64],
                                strict=True,
                            )
                        ],
                        wait=True,
                    )
            with NamedTemporaryFile(dir=manifest.parent, delete=False) as handle:
                temporary = Path(handle.name)
                try:
                    handle.write(saved.model_dump_json().encode())
                    handle.close()
                    temporary.replace(manifest)
                finally:
                    temporary.unlink(missing_ok=True)
            if previous is not None and previous.chunks:
                old_collection = self._collection(previous)
                try:
                    if old_collection != collection:
                        client.delete_collection(old_collection)
                    elif exists:
                        stale = {
                            point_id(chunk.text) for chunk in previous.chunks
                        } - texts.keys()
                        if stale:
                            client.delete(
                                collection,
                                models.PointIdsList(points=sorted(stale)),
                                wait=True,
                            )
                except (OSError, RuntimeError, ValueError) as exc:
                    # The published manifest controls which vectors can be used.
                    logger.warning(
                        "Could not remove obsolete review vectors (%s)",
                        type(exc).__name__,
                    )
        return saved

    def vectors(
        self, review: SavedReview, model_version: str
    ) -> dict[str, list[float]]:
        from qdrant_client import QdrantClient

        if review.model_version != model_version:
            raise ReviewConflict("当前向量模型已更换。请重新保存校对结果。")
        texts = {point_id(chunk.text): chunk.text for chunk in review.chunks}
        if not texts:
            return {}

        with closing(QdrantClient(path=str(self.root / "vectors"))) as client:
            current = self.load(review.document_id)
            if current is None or current.revision != review.revision:
                raise ReviewConflict("校对结果已有新版本。请重新打开溯源。")
            collection = self._collection(review)
            if not client.collection_exists(collection):
                raise ReviewConflict("未找到文书向量。请重新保存校对结果。")
            records = client.retrieve(
                collection, list(texts), with_payload=False, with_vectors=True
            )
        vectors = {
            texts[str(record.id)]: record.vector
            for record in records
            if isinstance(record.vector, list)
        }
        if len(vectors) != len(texts):
            raise ReviewConflict("已保存的文书向量不完整。请重新保存校对结果。")
        return vectors

    @staticmethod
    def _collection(review: SavedReview) -> str:
        identity = f"{review.document_id}:{review.model_version}"
        return "word_" + sha256(identity.encode()).hexdigest()
