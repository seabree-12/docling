# SPDX-FileCopyrightText: The Docling Contributors
# SPDX-License-Identifier: MIT

from unittest import TestCase

from web.trace_ranking import BM25Index, compare_rankings


class RankingTests(TestCase):
    def test_bm25_matches_the_complete_amount_token(self) -> None:
        bm25 = BM25Index(["凭证金额 13000 元", "另一份凭证金额 3,000 元"])
        self.assertEqual(list(bm25.search("3000")), [1])

    def test_hybrid_can_promote_a_keyword_match_over_dense_only(self) -> None:
        bm25 = BM25Index(["设备款已转出", "凭证编号 ABC1049, 金额 3000 元", "消息通知"])
        [result] = compare_rankings(
            ["查询凭证 ABC1049, 金额 3000 元"], [{0: 0.94, 1: 0.91, 2: 0.78}], bm25
        )
        self.assertEqual([hit.evidence_index for hit in result.vector], [0, 1, 2])
        self.assertEqual(result.hybrid[0].evidence_index, 1)
        self.assertEqual(result.hybrid[0].bm25_rank, 1)
        self.assertTrue(result.changed)

    def test_no_shared_keywords_preserves_dense_order(self) -> None:
        [result] = compare_rankings(
            ["无关"], [{1: 0.88, 0: 0.82}], BM25Index(["甲甲", "乙乙"])
        )
        self.assertFalse(result.changed)
        self.assertTrue(all(hit.bm25_rank is None for hit in result.hybrid))

    def test_hybrid_can_return_keyword_only_evidence(self) -> None:
        [result] = compare_rankings(
            ["编号 ZX2499"], [{0: 0.9}], BM25Index(["物流", "编号 ZX2499"])
        )
        self.assertEqual({hit.evidence_index for hit in result.hybrid}, {0, 1})
        self.assertIsNone(
            next(hit for hit in result.hybrid if hit.evidence_index == 1).vector_rank
        )
