# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from web.semantic import Sentence
from web.trace_review import router as trace_router
from web.word_review import ReviewConflict, ReviewDraft, ReviewStore
from web.word_review_api import router as review_router


class WordReviewTests(TestCase):
    def setUp(self) -> None:
        self.sentences = [
            Sentence(1, ("Section",), 1, "Payment was sent."),
            Sentence(2, ("Section",), 1, "It was received.", " "),
            Sentence(3, ("Other",), 2, "The package arrived.", "\n"),
        ]

    def draft(
        self, ranges: list[list[int]], revision: str | None = None
    ) -> ReviewDraft:
        return ReviewDraft(
            filename="sample.docx",
            source_digest="a" * 64,
            sentences=self.sentences,
            ranges=ranges,
            base_revision=revision,
        )

    def test_overlap_and_out_of_bounds_are_rejected(self) -> None:
        for ranges in ([[1, 2], [2, 3]], [[3, 2]], [[1, 4]], [[0, 1]]):
            with self.subTest(ranges=ranges), self.assertRaises(ValidationError):
                self.draft(ranges)

    def test_save_reuses_unchanged_vectors_and_publishes_only_current_chunks(
        self,
    ) -> None:
        calls = []

        def encode(texts: list[str]) -> list[list[float]]:
            calls.append(texts)
            return [[1.0, float(len(text))] for text in texts]

        with TemporaryDirectory() as folder:
            root = Path(folder)
            first = ReviewStore(root).save(self.draft([[1, 1], [3, 3]]), "v1", encode)
            store = ReviewStore(root)
            second = store.save(
                self.draft([[1, 2], [3, 3]], first.revision), "v1", encode
            )
            self.assertEqual(
                calls,
                [
                    ["Payment was sent.", "The package arrived."],
                    ["Payment was sent. It was received."],
                ],
            )
            self.assertEqual(store.load(first.document_id), second)
            self.assertEqual([chunk.start for chunk in second.chunks], [1, 3])
            self.assertEqual(
                store.vectors(second, "v1").keys(),
                {"Payment was sent. It was received.", "The package arrived."},
            )
            with self.assertRaises(ReviewConflict):
                store.save(self.draft([[2, 2]], first.revision), "v1", encode)
            self.assertEqual(store.load(first.document_id), second)

    def test_trace_modes_only_encode_evidence_after_saving(self) -> None:
        app = FastAPI()
        app.include_router(review_router)
        app.include_router(trace_router)
        query = "Payment was sent. It was received."
        evidence = "The funds arrived."
        encoding_requests = []

        def encode(texts: list[str]) -> list[list[float]]:
            encoding_requests.extend(texts)
            return [[1.0, 0.0] for _ in texts]

        with (
            TemporaryDirectory() as folder,
            patch.dict("os.environ", {"DOCLING_WEB_TRACE_INDEX_DIR": folder}),
            patch("web.word_review_api._index_encoder", return_value=("v1", encode)),
            patch("web.trace_review._index_encoder", return_value=("v1", encode)),
            TestClient(app) as client,
        ):
            response = client.post(
                "/api/word-review", json=self.draft([[1, 2]]).model_dump(mode="json")
            )
            self.assertEqual(response.status_code, 200, response.text)
            saved = response.json()
            self.assertEqual(encoding_requests, [query])
            encoding_requests.clear()

            payload = {
                "review": {key: saved[key] for key in ("document_id", "revision")},
                "evidence": [{"text": evidence, "source": 0, "order": 0}],
            }
            for mode in ("compare", "benchmark", "ranking"):
                response = client.post(f"/api/trace/{mode}", json=payload)
                self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(set(encoding_requests), {evidence})
            self.assertEqual(len(response.json()["statements"]), 1)

            payload["review"]["revision"] = "0" * 32
            self.assertEqual(
                client.post("/api/trace/ranking", json=payload).status_code, 409
            )
