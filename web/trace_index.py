# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

import hashlib
import json
from collections.abc import Callable, Sequence
from pathlib import Path

from pydantic import BaseModel

SEMANTIC_LIMIT = 12
SEMANTIC_THRESHOLD = 0.82
INDEX_VERSION = "trace-evidence-v1"


class EvidenceVectorIndex:
    """A local Qdrant collection scoped to one evidence set and model version."""

    def __init__(
        self, root: Path, model_version: str, evidence: Sequence[BaseModel]
    ) -> None:
        from qdrant_client import QdrantClient

        self.documents = [item.model_dump(mode="json") for item in evidence]
        identity = json.dumps(
            [INDEX_VERSION, model_version, self.documents],
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )
        self.collection = "ocr_" + hashlib.sha256(identity.encode()).hexdigest()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.client = QdrantClient(path=str(root))

    def __enter__(self) -> "EvidenceVectorIndex":
        return self

    def __exit__(self, *_: object) -> None:
        self.client.close()

    def prepare(self, encode: Callable[[list[str]], list[list[float]]]) -> int:
        from qdrant_client import models

        size = len(self.documents)
        exists = self.client.collection_exists(self.collection)
        if exists and self.client.count(self.collection, exact=True).count == size:
            return 0

        vectors = encode([str(document["text"]) for document in self.documents])
        if not vectors or len(vectors) != size:
            raise ValueError("Evidence vectors are incomplete")
        if not exists:
            self.client.create_collection(
                self.collection,
                vectors_config=models.VectorParams(
                    size=len(vectors[0]), distance=models.Distance.COSINE
                ),
            )
        for start in range(0, size, 64):
            self.client.upsert(
                self.collection,
                points=[
                    models.PointStruct(
                        id=index, vector=vectors[index], payload=self.documents[index]
                    )
                    for index in range(start, min(start + 64, size))
                ],
                wait=True,
            )
        return size

    def search(
        self,
        vectors: list[list[float]],
        *,
        limit: int = SEMANTIC_LIMIT,
        score_threshold: float | None = SEMANTIC_THRESHOLD,
    ) -> list[dict[int, float]]:
        from qdrant_client import models

        batches = self.client.query_batch_points(
            self.collection,
            requests=[
                models.QueryRequest(
                    query=vector,
                    limit=limit,
                    score_threshold=score_threshold,
                    with_payload=False,
                )
                for vector in vectors
            ],
        )
        return [
            {int(point.id): point.score for point in batch.points} for batch in batches
        ]
