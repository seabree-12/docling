# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass
from math import log1p

RANKING_DEPTH = 25
DISPLAY_LIMIT = 5
RRF_K = 60
BM25_K1 = 1.2
BM25_B = 0.75
TERMS = re.compile(r"[\u3400-\u9fff\U00020000-\U000323af]+|[a-z0-9]+")
THOUSANDS = re.compile(r"(?<=\d),(?=\d{3}(?:\D|$))")


def _tokens(text: str) -> list[str]:
    text = THOUSANDS.sub("", unicodedata.normalize("NFKC", text).casefold())
    tokens: list[str] = []
    for term in TERMS.findall(text):
        if term.isascii() or len(term) == 1:
            tokens.append(term)
        else:
            tokens.extend(term[index : index + 2] for index in range(len(term) - 1))
    return tokens


class BM25Index:
    """An inverted index over the same OCR segments used by dense retrieval."""

    def __init__(self, documents: list[str]) -> None:
        self.size = len(documents)
        self.postings: dict[str, list[tuple[int, int]]] = defaultdict(list)
        self.lengths: list[int] = []
        for index, text in enumerate(documents):
            tokens = _tokens(text)
            self.lengths.append(len(tokens))
            for term, frequency in Counter(tokens).items():
                self.postings[term].append((index, frequency))
        self.avg_length = sum(self.lengths) / max(1, self.size)

    def search(self, query: str) -> dict[int, float]:
        if self.avg_length == 0:
            return {}
        scores: dict[int, float] = defaultdict(float)
        for term in sorted(set(_tokens(query))):
            postings = self.postings.get(term, ())
            frequency = len(postings)
            weight = log1p((self.size - frequency + 0.5) / (frequency + 0.5))
            for index, count in postings:
                length = self.lengths[index] / self.avg_length
                denominator = count + BM25_K1 * (1 - BM25_B + BM25_B * length)
                scores[index] += weight * count * (BM25_K1 + 1) / denominator
        ranked = sorted(scores, key=lambda index: (-scores[index], index))
        return {index: scores[index] for index in ranked[:RANKING_DEPTH]}


@dataclass(frozen=True)
class RankedEvidence:
    evidence_index: int
    vector_rank: int | None
    bm25_rank: int | None
    vector_score: float | None
    bm25_score: float | None


@dataclass(frozen=True)
class StatementRanking:
    vector: list[RankedEvidence]
    hybrid: list[RankedEvidence]
    changed: bool


def compare_rankings(
    queries: list[str], dense: list[dict[int, float]], bm25: BM25Index
) -> list[StatementRanking]:
    results = []
    for query, vector_scores in zip(queries, dense, strict=True):
        vector = sorted(vector_scores, key=lambda index: (-vector_scores[index], index))
        keyword_scores = bm25.search(query)
        vector_ranks = {index: rank for rank, index in enumerate(vector, start=1)}
        keyword_ranks = {
            index: rank for rank, index in enumerate(keyword_scores, start=1)
        }

        def fusion_key(index: int) -> tuple[float, int, int, int]:
            vector_rank = vector_ranks.get(index)
            keyword_rank = keyword_ranks.get(index)
            score = (1 / (RRF_K + vector_rank) if vector_rank else 0) + (
                1 / (RRF_K + keyword_rank) if keyword_rank else 0
            )
            return (
                -score,
                keyword_rank or RANKING_DEPTH + 1,
                vector_rank or RANKING_DEPTH + 1,
                index,
            )

        hybrid = sorted(vector_ranks.keys() | keyword_ranks.keys(), key=fusion_key)
        top_vector = vector[:DISPLAY_LIMIT]
        top_hybrid = hybrid[:DISPLAY_LIMIT]

        def to_evidence(index: int) -> RankedEvidence:
            return RankedEvidence(
                index,
                vector_ranks.get(index),
                keyword_ranks.get(index),
                vector_scores.get(index),
                keyword_scores.get(index),
            )

        results.append(
            StatementRanking(
                vector=[to_evidence(index) for index in top_vector],
                hybrid=[to_evidence(index) for index in top_hybrid],
                changed=top_vector != top_hybrid,
            )
        )
    return results
