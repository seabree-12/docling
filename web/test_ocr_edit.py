# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from web.ocr_edit import router
from web.trace_review import router as trace_router


class OcrEditTests(TestCase):
    def test_review_round_trip(self) -> None:
        app = FastAPI()
        app.include_router(router)
        app.include_router(trace_router)
        calls = []

        def encode(texts):
            calls.extend(texts)
            return [[1.0, 0.0] for _ in texts]

        draft = {
            "source_digest": "a" * 64,
            "filename": "receipt.png",
            "page": 1,
            "page_count": 1,
            "width": 100,
            "height": 100,
            "image": "YWJj",
            "lines": [
                dict(
                    text=text,
                    confidence=1,
                    left=0,
                    right=1,
                    top=i / 4,
                    bottom=(i + 1) / 4,
                )
                for i, text in enumerate(["Paid", "Header", "today"])
            ],
            "groups": [[2, 0], [1]],
        }
        with (
            TemporaryDirectory() as folder,
            patch.dict("os.environ", {"DOCLING_WEB_TRACE_INDEX_DIR": folder}),
            patch("web.trace_review._index_encoder", return_value=("v1", encode)),
            TestClient(app) as client,
        ):

            def save(**changes):
                return client.post("/api/ocr/review", json={**draft, **changes})

            for invalid in ([[0], [0]], [[-1]], [[3]], [[]]):
                self.assertEqual(save(groups=invalid).status_code, 422)
            first = save().json()
            self.assertEqual(
                first["segments"][0], {"text": "Paid today", "line_indexes": [0, 2]}
            )
            self.assertEqual(calls, ["Paid today", "Header"])
            calls.clear()
            second = save(groups=[[0, 2]], base_revision=first["revision"]).json()
            self.assertEqual(save().status_code, 409)
            self.assertEqual(
                client.get("/api/ocr/review/" + first["document_id"]).json(), second
            )
            payload = {
                "statements": [{"text": "Transfer"}],
                "ocr_review": {
                    "document_id": second["document_id"],
                    "revision": second["revision"],
                },
            }
            result = client.post("/api/trace/ranking", json=payload).json()
            self.assertTrue(result["index_reused"])
            self.assertEqual(len(result["statements"][0]["vector"]), 1)
            self.assertEqual(
                client.post("/api/trace/compare", json=payload).status_code, 200
            )
            self.assertEqual(calls, ["Transfer", "Transfer"])
            payload["ocr_review"]["revision"] = first["revision"]
            self.assertEqual(
                client.post("/api/trace/ranking", json=payload).status_code, 409
            )
