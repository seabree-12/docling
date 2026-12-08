# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from unittest import TestCase

from web.trace_review import EvidenceText, StatementText, compare_text


class TraceReviewTests(TestCase):
    def test_direct_match_preserves_both_source_regions(self) -> None:
        evidence = [
            EvidenceText(text="张三于５月３日向李四", source=0, page=2, order=0),
            EvidenceText(text="转账 3000 元。", source=0, page=2, order=1),
            EvidenceText(text="同日另有其他通知。", source=0, page=2, order=2),
        ]
        result = compare_text(
            [StatementText(text="张三于5月3日向李四转账3000元。")], evidence
        )[0]
        self.assertEqual(result.status, "match")
        self.assertEqual(result.hits[0].evidence_indexes, (0, 1))

    def test_amount_mismatch_and_negative_context_require_review(self) -> None:
        evidence = [
            EvidenceText(
                text="张三于5月3日向李四转账13000元。", source=0, page=1, order=0
            ),
            EvidenceText(text="张三未向李四转账3000元。", source=1, page=1, order=0),
        ]
        results = compare_text(
            [
                StatementText(text="张三于5月3日向李四转账3000元。"),
                StatementText(text="向李四转账3000元。"),
            ],
            evidence,
        )
        self.assertEqual(results[0].status, "review")
        self.assertIn("数字需核对", results[0].hits[0].notes)
        self.assertEqual(results[1].status, "review")
        self.assertTrue(any("可能含否定表述" in hit.notes for hit in results[1].hits))

    def test_direct_match_never_spans_pages_or_sources(self) -> None:
        statement = StatementText(text="张三于5月3日向李四转账3000元。")
        evidence = [
            EvidenceText(text="张三于5月3日向李四", source=0, page=1, order=0),
            EvidenceText(text="转账3000元。", source=0, page=2, order=0),
            EvidenceText(text="转账3000元。", source=1, page=1, order=0),
        ]
        result = compare_text([statement], evidence)[0]
        self.assertNotEqual(result.status, "match")
        self.assertTrue(all(len(hit.evidence_indexes) == 1 for hit in result.hits))

    def test_unrelated_text_remains_unmatched(self) -> None:
        result = compare_text(
            [StatementText(text="合同在2023年11月签订。")],
            [EvidenceText(text="设备检查合格。", source=0, page=1, order=0)],
        )[0]
        self.assertEqual(result.status, "missing")
        self.assertFalse(result.hits)

    def test_semantic_candidate_is_still_marked_for_review(self) -> None:
        result = compare_text(
            [StatementText(text="双方同意解除协议。")],
            [EvidenceText(text="当事人协商终止合同。", source=0, page=1, order=0)],
            encode=lambda texts: [[1.0, 0.0] for _ in texts],
        )[0]
        self.assertEqual(result.status, "review")
        self.assertEqual(result.hits[0].evidence_indexes, (0,))
