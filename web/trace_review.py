# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

import logging
import re
import unicodedata
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass, replace
from functools import lru_cache
from hashlib import sha256
from os import environ
from pathlib import Path
from threading import Lock
from time import perf_counter
from typing import Literal, NoReturn

import numpy
from fastapi import APIRouter, HTTPException, Request
from pydantic import (
    BaseModel,
    Field,
    FiniteFloat,
    PrivateAttr,
    TypeAdapter,
    ValidationError,
)
from starlette.concurrency import run_in_threadpool

from web.semantic import Sentence, get_encoder
from web.trace_index import SEMANTIC_LIMIT, SEMANTIC_THRESHOLD, EvidenceVectorIndex
from web.trace_ranking import (
    DISPLAY_LIMIT,
    RANKING_DEPTH,
    BM25Index,
    RankedEvidence,
    StatementRanking,
    compare_rankings,
)
from web.word_review import ReviewConflict, ReviewRef, ReviewStore, SavedReview

MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_STATEMENTS = 500
MAX_EVIDENCE = 3_500
MAX_HITS = 3
MAX_WINDOW_CHARS = 1_600
NUMBER = re.compile(r"\d+(?:[.,]\d+)*")
NEGATION = re.compile(r"(?:没有|未曾|尚未|未能|否认|并非|未|不)[\w]{0,3}$")
NEGATIVE_SUFFIX = re.compile(r"^(?:一事|之说|的说法)?(?:不实|有误|尚未证实)")
logger = logging.getLogger(__name__)
processing = Lock()
router = APIRouter(prefix="/api/trace")


class StatementText(BaseModel):
    text: str = Field(min_length=1, max_length=2_400)


class EvidenceText(StatementText):
    source: int = Field(ge=0)
    page: int | None = Field(default=None, ge=1)
    order: int = Field(ge=0)
    filename: str | None = Field(default=None, max_length=1024)
    line: int | None = Field(default=None, ge=1)
    line_indexes: list[int] = Field(default_factory=list, max_length=2000)
    boxes: list[tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]] = Field(
        default_factory=list, max_length=2000
    )


class OcrTraceInput(BaseModel):
    ocr_review: ReviewRef
    review: ReviewRef | None = None
    statements: list[StatementText] | None = Field(
        default=None, min_length=1, max_length=MAX_STATEMENTS
    )


class TraceInput(BaseModel):
    _ocr_review: ReviewRef | None = PrivateAttr(default=None)
    statements: list[StatementText] = Field(min_length=1, max_length=MAX_STATEMENTS)
    evidence: list[EvidenceText] = Field(min_length=1, max_length=MAX_EVIDENCE)


class ReviewedTraceInput(BaseModel):
    review: ReviewRef
    evidence: list[EvidenceText] = Field(min_length=1, max_length=MAX_EVIDENCE)


TRACE_INPUT = TypeAdapter(OcrTraceInput | ReviewedTraceInput | TraceInput)


@dataclass(frozen=True)
class TraceHit:
    evidence_indexes: tuple[int, ...]
    status: Literal["match", "review"]
    notes: tuple[str, ...]


@dataclass(frozen=True)
class TraceResult:
    status: Literal["match", "review", "missing"]
    hits: tuple[TraceHit, ...] = ()


@dataclass(frozen=True)
class TraceRun:
    results: list[TraceResult]
    elapsed_ms: float
    query_vectors: int
    evidence_vectors: int


@dataclass(frozen=True)
class TraceComparison:
    immediate: TraceRun
    persisted: TraceRun
    index_ms: float
    index_reused: bool
    index_size: int
    changed_statement_indexes: tuple[int, ...]


@dataclass(frozen=True)
class TraceRanking:
    statements: list[StatementRanking]
    index_reused: bool
    index_size: int
    top_k: int = DISPLAY_LIMIT


@dataclass(frozen=True)
class _Window:
    indexes: tuple[int, ...]
    text: str
    normalized: str
    grams: frozenset[str]
    numbers: frozenset[str]


def _normalized(text: str) -> str:
    return "".join(
        char
        for char in unicodedata.normalize("NFKC", text).casefold()
        if char.isalnum()
    )


def _numbers(text: str) -> frozenset[str]:
    return frozenset(
        match.replace(",", "")
        for match in NUMBER.findall(unicodedata.normalize("NFKC", text))
    )


def _bigrams(text: str) -> frozenset[str]:
    return frozenset(text[index : index + 2] for index in range(len(text) - 1))


def _windows(evidence: list[EvidenceText]) -> list[_Window]:
    windows: list[_Window] = []
    for index, start in enumerate(evidence):
        indexes: list[int] = []
        texts: list[str] = []
        chars = 0
        for position in range(index, min(len(evidence), index + 3)):
            item = evidence[position]
            if (item.source, item.page, item.order) != (
                start.source,
                start.page,
                start.order + position - index,
            ):
                break
            chars += len(item.text)
            if position != index and chars > MAX_WINDOW_CHARS:
                break
            indexes.append(position)
            texts.append(item.text)
            text = "\n".join(texts)
            normalized = _normalized(text)
            if normalized:
                windows.append(
                    _Window(
                        tuple(indexes),
                        text,
                        normalized,
                        _bigrams(normalized),
                        _numbers(text),
                    )
                )
    return windows


def _literal_hit(query: str, source: _Window) -> tuple[bool, bool]:
    if len(query) < 6 and query != source.normalized:
        return False, False
    index = source.normalized.find(query)
    if index < 0:
        return False, False
    end = index + len(query)
    if (index and query[0].isdigit() and source.normalized[index - 1].isdigit()) or (
        end < len(source.normalized)
        and query[-1].isdigit()
        and source.normalized[end].isdigit()
    ):
        return False, False
    negative = bool(
        NEGATION.search(source.normalized[max(0, index - 8) : index])
        or NEGATIVE_SUFFIX.match(source.normalized[end : end + 10])
    )
    return True, negative


def _rank(
    query: str,
    numbers: frozenset[str],
    grams: frozenset[str],
    candidates: set[int],
    windows: list[_Window],
    similarities: dict[int, float],
) -> TraceResult:
    ranked: list[tuple[float, TraceHit]] = []
    for index in candidates:
        window = windows[index]
        exact, negative = _literal_hit(query, window)
        shared = len(grams & window.grams)
        coverage = shared / max(1, len(grams))
        precision = shared / max(1, len(window.grams))
        semantic = similarities.get(index, 0.0)
        if not exact and not (
            (shared >= 3 and coverage >= 0.34 and precision >= 0.13) or semantic >= 0.89
        ):
            continue
        notes = []
        if exact and negative:
            notes.append("可能含否定表述")
        if numbers and not numbers <= window.numbers:
            notes.append("数字需核对")
        if exact and not notes:
            score = 3 + len(query) / len(window.normalized)
            ranked.append((score, TraceHit(window.indexes, "match", ())))
        else:
            score = 0.6 * coverage + 0.25 * precision + 0.15 * semantic
            ranked.append((score, TraceHit(window.indexes, "review", tuple(notes))))

    hits: list[TraceHit] = []
    used: set[int] = set()
    for _, hit in sorted(
        ranked,
        key=lambda item: (
            -item[0],
            len(item[1].evidence_indexes),
            item[1].evidence_indexes,
        ),
    ):
        if used.intersection(hit.evidence_indexes):
            continue
        hits.append(hit)
        used.update(hit.evidence_indexes)
        if len(hits) == MAX_HITS:
            break
    return TraceResult(hits[0].status, tuple(hits)) if hits else TraceResult("missing")


def compare_text(
    statements: list[StatementText],
    evidence: list[EvidenceText],
    *,
    encode: Callable[[list[str]], list[list[float]] | None] | None = None,
    search: Callable[[list[str]], list[dict[int, float]]] | None = None,
    query_vectors: dict[str, list[float]] | None = None,
) -> list[TraceResult]:
    windows = _windows(evidence)
    postings: dict[str, list[int]] = defaultdict(list)
    exact_index: dict[str, list[int]] = defaultdict(list)
    for index, window in enumerate(windows):
        exact_index[window.normalized].append(index)
        for gram in window.grams:
            postings[gram].append(index)

    queries = [_normalized(item.text) for item in statements]
    indexed: list[tuple[frozenset[str], set[int]]] = []
    results = []
    for query, statement in zip(queries, statements, strict=True):
        grams = _bigrams(query)
        candidates = set(exact_index.get(query, ()))
        if grams:
            # Common fragments must not dominate the candidate list for a long filing.
            counts: Counter[int] = Counter()
            for gram in grams:
                counts.update(postings.get(gram, ()))
            candidates.update(index for index, _ in counts.most_common(120))
        indexed.append((grams, candidates))
        results.append(
            _rank(query, _numbers(statement.text), grams, candidates, windows, {})
        )

    unresolved = [
        index for index, result in enumerate(results) if result.status != "match"
    ]
    singles = [
        index for index, window in enumerate(windows) if len(window.indexes) == 1
    ]
    if not ((encode or search) and unresolved and singles):
        return results

    query_texts = [statements[index].text for index in unresolved]
    if search is not None:
        matches_by_query = search(query_texts)
    else:
        assert encode is not None
        evidence_texts = [windows[index].text for index in singles]
        if query_vectors is None:
            vectors = encode(query_texts + evidence_texts)
            query_count = len(unresolved)
        else:
            vectors = encode(evidence_texts)
            query_count = 0
        if vectors is None:
            return results
        array = numpy.asarray(vectors, dtype=numpy.float32)
        queries_array = (
            array[:query_count]
            if query_vectors is None
            else numpy.asarray(
                [query_vectors[text] for text in query_texts], dtype=numpy.float32
            )
        )
        evidence_vectors = array[query_count:]
        matches_by_query = []
        for vector in queries_array:
            scores = evidence_vectors @ vector
            best = numpy.argsort(-scores, kind="stable")[:SEMANTIC_LIMIT]
            matches_by_query.append(
                {
                    windows[singles[int(offset)]].indexes[0]: float(scores[offset])
                    for offset in best
                    if scores[offset] >= SEMANTIC_THRESHOLD
                }
            )

    window_by_evidence = {windows[index].indexes[0]: index for index in singles}
    for hits, index in zip(matches_by_query, unresolved, strict=True):
        matches = {
            window_by_evidence[evidence_index]: score
            for evidence_index, score in hits.items()
        }
        grams, candidates = indexed[index]
        results[index] = _rank(
            queries[index],
            _numbers(statements[index].text),
            grams,
            candidates | matches.keys(),
            windows,
            matches,
        )
    return results


def _encode(texts: list[str]) -> list[list[float]] | None:
    configured = environ.get("DOCLING_WEB_EMBEDDING_DIR")
    if not configured:
        return None
    try:
        return get_encoder(Path(configured).expanduser()).encode(
            [Sentence(index, (), 0, text) for index, text in enumerate(texts)]
        )
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        logger.warning("Trace semantic model unavailable (%s)", type(exc).__name__)
        return None


def _compare(data: TraceInput, review: SavedReview | None = None) -> list[TraceResult]:
    with processing:
        if data._ocr_review is not None:
            try:
                version, encode = _index_encoder()
                saved = _review_vectors(review, version)
                ids = _usable_evidence(data)
                with _open_index(data, version, ids) as index:

                    def search(texts: list[str]) -> list[dict[int, float]]:
                        vectors = (
                            encode(texts)
                            if saved is None
                            else [saved[text] for text in texts]
                        )
                        return [
                            {ids[i]: score for i, score in hits.items()}
                            for hits in index.search(vectors)
                        ]

                    return compare_text(data.statements, data.evidence, search=search)
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                _index_error(exc)
        if review is not None:
            try:
                version, encode = _index_encoder()
                return compare_text(
                    data.statements,
                    data.evidence,
                    encode=encode,
                    query_vectors=_review_vectors(review, version),
                )
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                _index_error(exc)
        return compare_text(data.statements, data.evidence, encode=_encode)


@lru_cache(maxsize=4)
def _model_digest(files: tuple[tuple[Path, int, int], ...]) -> str:
    digest = sha256()
    for path, _, _ in files:
        digest.update(path.name.encode())
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
    return digest.hexdigest()


def _index_encoder() -> tuple[str, Callable[[list[str]], list[list[float]]]]:
    configured = environ.get("DOCLING_WEB_EMBEDDING_DIR")
    if not configured:
        raise HTTPException(status_code=503, detail="请先配置本地 Embedding 模型。")
    model = Path(configured).expanduser()
    files = []
    for name in (
        "config.json",
        "tokenizer.json",
        "tokenizer_config.json",
        "model.safetensors",
    ):
        path = model / name
        if name == "tokenizer_config.json" and not path.exists():
            continue
        info = path.stat()
        files.append((path, info.st_size, info.st_mtime_ns))
    version = _model_digest(tuple(files))
    encoder = get_encoder(model)

    def encode(texts: list[str]) -> list[list[float]]:
        return encoder.encode(
            [Sentence(i, (), 0, text) for i, text in enumerate(texts)]
        )

    return version, encode


def _index_root() -> Path:
    return Path(
        environ.get("DOCLING_WEB_TRACE_INDEX_DIR", "~/.cache/docling/trace-qdrant")
    ).expanduser()


def review_store() -> ReviewStore:
    return ReviewStore(_index_root() / "word-review")


def _review_vectors(
    review: SavedReview | None, version: str
) -> dict[str, list[float]] | None:
    return review_store().vectors(review, version) if review is not None else None


def _index_error(exc: Exception) -> NoReturn:
    if isinstance(exc, ReviewConflict):
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    logger.warning("Trace vector index failed (%s)", type(exc).__name__)
    raise HTTPException(
        status_code=503, detail="无法使用本地 Qdrant 索引。请检查依赖、模型和索引目录。"
    ) from exc


def _usable_evidence(data: TraceInput) -> list[int]:
    evidence_indexes = [
        index for index, item in enumerate(data.evidence) if _normalized(item.text)
    ]
    if not evidence_indexes:
        raise HTTPException(status_code=422, detail="没有可用于生成向量的证据文本。")
    return evidence_indexes


def _open_index(data: TraceInput, version: str, ids: list[int]) -> EvidenceVectorIndex:
    root = _index_root()
    ref = data._ocr_review
    if ref is not None:
        from web.ocr_edit import load, manifest

        page = load(ref.document_id)
        if page.revision != ref.revision or page.model_version != version:
            raise ReviewConflict("OCR 校对版本或模型已变化。请重新保存并打开溯源。")
        root = manifest(ref.document_id).with_suffix("")
    index = EvidenceVectorIndex(root, version, [data.evidence[i] for i in ids])
    if ref is not None and not index.client.collection_exists(index.collection):
        index.client.close()
        raise ReviewConflict("校对索引缺失。请重新保存 OCR 校对结果。")
    return index


def _benchmark(data: TraceInput, review: SavedReview | None = None) -> TraceComparison:
    evidence_indexes = _usable_evidence(data)

    with processing:
        try:
            version, encode = _index_encoder()
            saved_vectors = _review_vectors(review, version)
            baseline_count = 0

            def encode_baseline(texts: list[str]) -> list[list[float]]:
                nonlocal baseline_count
                baseline_count += len(texts)
                return encode(texts)

            started = perf_counter()
            baseline = compare_text(
                data.statements,
                data.evidence,
                encode=encode_baseline,
                query_vectors=saved_vectors,
            )
            baseline_ms = (perf_counter() - started) * 1000
            started = perf_counter()
            with _open_index(data, version, evidence_indexes) as index:
                created_count = index.prepare(encode)
                index_ms = (perf_counter() - started) * 1000
                query_count = 0

                def search(texts: list[str]) -> list[dict[int, float]]:
                    nonlocal query_count
                    if saved_vectors is None:
                        query_count += len(texts)
                        queries = encode(texts)
                    else:
                        queries = [saved_vectors[text] for text in texts]
                    return [
                        {
                            evidence_indexes[point]: score
                            for point, score in matches.items()
                        }
                        for matches in index.search(queries)
                    ]

                started = perf_counter()
                indexed = compare_text(data.statements, data.evidence, search=search)
                indexed_ms = (perf_counter() - started) * 1000
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            _index_error(exc)

    baseline_evidence = len(evidence_indexes) if baseline_count else 0
    return TraceComparison(
        TraceRun(
            baseline, baseline_ms, baseline_count - baseline_evidence, baseline_evidence
        ),
        TraceRun(indexed, indexed_ms, query_count, 0),
        index_ms,
        created_count == 0,
        len(evidence_indexes),
        tuple(
            i
            for i, (left, right) in enumerate(zip(baseline, indexed, strict=True))
            if left != right
        ),
    )


def _ranking(data: TraceInput, review: SavedReview | None = None) -> TraceRanking:
    evidence_indexes = _usable_evidence(data)
    evidence = [data.evidence[index] for index in evidence_indexes]
    queries = [item.text for item in data.statements]
    with processing:
        try:
            version, encode = _index_encoder()
            saved_vectors = _review_vectors(review, version)
            query_vectors = (
                encode(queries)
                if saved_vectors is None
                else [saved_vectors[text] for text in queries]
            )
            with _open_index(data, version, evidence_indexes) as index:
                created_count = index.prepare(encode)
                dense = index.search(
                    query_vectors, limit=RANKING_DEPTH, score_threshold=None
                )
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            _index_error(exc)

    ranked = compare_rankings(
        queries, dense, BM25Index([item.text for item in evidence])
    )

    def restore(hit: RankedEvidence) -> RankedEvidence:
        return replace(hit, evidence_index=evidence_indexes[hit.evidence_index])

    return TraceRanking(
        [
            StatementRanking(
                [restore(hit) for hit in item.vector],
                [restore(hit) for hit in item.hybrid],
                item.changed,
            )
            for item in ranked
        ],
        created_count == 0,
        len(evidence),
    )


def _resolve_input(
    data: TraceInput | ReviewedTraceInput | OcrTraceInput,
) -> tuple[TraceInput, SavedReview | None]:
    if isinstance(data, OcrTraceInput):
        from web.ocr_edit import load

        page = load(data.ocr_review.document_id)
        if page.revision != data.ocr_review.revision:
            raise HTTPException(409, "OCR 校对结果已更新。请重新打开溯源。")
        if not page.segments or (data.review is None) == (data.statements is None):
            raise HTTPException(422, "请提供一份文书和已保存的 OCR 分片。")
        if data.review is not None:
            resolved, review = _resolve_input(
                ReviewedTraceInput(review=data.review, evidence=page.records())
            )
        else:
            resolved = TraceInput(statements=data.statements, evidence=page.records())
            review = None
        resolved._ocr_review = data.ocr_review
        return resolved, review
    if not isinstance(data, ReviewedTraceInput):
        return data, None
    review = review_store().load(data.review.document_id)
    if review is None or review.revision != data.review.revision:
        raise HTTPException(
            status_code=409,
            detail="校对版本已更新或不在此工作台。请从校对页重新打开溯源。",
        )
    if not review.chunks:
        raise HTTPException(status_code=422, detail="此校对版本没有分片。")
    statements = [
        StatementText.model_construct(text=chunk.text) for chunk in review.chunks
    ]
    return TraceInput(statements=statements, evidence=data.evidence), review


async def _read_input(request: Request) -> tuple[TraceInput, SavedReview | None]:
    body = bytearray()
    async for block in request.stream():
        if len(body) + len(block) > MAX_REQUEST_BYTES:
            raise HTTPException(
                status_code=413, detail="溯源文本超过 4 MB。请分批处理。"
            )
        body.extend(block)
    try:
        data = TRACE_INPUT.validate_json(body)
    except ValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail="请提供有效的文书条目和证据文本。单次最多 500 条文书内容和 3500 条证据文本。",
        ) from exc
    return await run_in_threadpool(_resolve_input, data)


@router.post("/compare")
async def compare_statement_sources(request: Request) -> list[TraceResult]:
    return await run_in_threadpool(_compare, *(await _read_input(request)))


@router.post("/benchmark")
async def benchmark_statement_sources(request: Request) -> TraceComparison:
    return await run_in_threadpool(_benchmark, *(await _read_input(request)))


@router.post("/ranking")
async def compare_retrieval_rankings(request: Request) -> TraceRanking:
    return await run_in_threadpool(_ranking, *(await _read_input(request)))
