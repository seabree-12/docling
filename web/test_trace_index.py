# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from web.trace_index import EvidenceVectorIndex
from web.trace_review import EvidenceText


class TraceIndexTests(TestCase):
    def test_reopen_reuses_vectors_and_keeps_source_reference(self) -> None:
        documents = [
            EvidenceText(
                text="已经签字", source=0, page=3, order=0, filename="证据.pdf"
            ),
            EvidenceText(text="设备正常", source=1, page=2, order=0),
        ]
        with TemporaryDirectory() as folder:
            with EvidenceVectorIndex(Path(folder), "model-version", documents) as index:
                self.assertEqual(index.prepare(lambda _: [[1.0, 0.0], [0.0, 1.0]]), 2)
            with EvidenceVectorIndex(Path(folder), "model-version", documents) as index:
                self.assertEqual(
                    index.prepare(lambda _: self.fail("re-encoded the evidence")), 0
                )
                self.assertEqual(list(index.search([[1.0, 0.0]])[0]), [0])
                self.assertEqual(
                    index.client.retrieve(index.collection, ids=[0])[0].payload["page"],
                    3,
                )

    def test_changed_evidence_or_model_gets_a_different_index(self) -> None:
        with TemporaryDirectory() as folder:
            evidence = [EvidenceText(text="原始内容", source=0, page=1, order=0)]
            modified = [EvidenceText(text="修改内容", source=0, page=1, order=0)]
            with EvidenceVectorIndex(Path(folder), "v1", evidence) as index:
                collection = index.collection
            with EvidenceVectorIndex(Path(folder), "v1", modified) as index:
                self.assertNotEqual(index.collection, collection)
            with EvidenceVectorIndex(Path(folder), "v2", evidence) as index:
                self.assertNotEqual(index.collection, collection)
