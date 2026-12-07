#!/usr/bin/env python3
"""远端单调守卫（scripts/remote_guard.py）的单元测试。

盯三件事：
1. **同日期冲突以远端为准** —— 12-06 的幽灵「迷你冰」就是这一类。
2. **本地落后 ⇒ 补进远端** —— 别的窗口先发了奖，本地不能重复发。
3. **本地超前 ⇒ 放行** —— 我们刚发还没推，是正常状态。

另外钉住：合并幂等、只改三个字段、账本取 max、链的 firstDate 取最早。
"""

import base64
import json
import unittest

from scripts import remote_guard as rg


def entry(day, pid, name="某只"):
    return {"id": pid, "nameZh": name, "date": day, "shiny": False}


class MergeCollectedTest(unittest.TestCase):
    def test_remote_only_day_is_added(self):
        local = [entry("2026-12-04", "0536")]
        remote = [entry("2026-12-04", "0536"), entry("2026-12-05", "0796")]
        merged, notes = rg.merge_collected(local, remote)
        self.assertEqual([c["id"] for c in merged], ["0536", "0796"])
        self.assertTrue(any("补进远端" in n for n in notes))

    def test_same_day_conflict_keeps_remote(self):
        """12-06：远端是电束木，本地是迷你冰 ⇒ 以远端为准，迷你冰丢掉。"""
        local = [entry("2026-12-05", "0866", "迷你冰")]
        remote = [entry("2026-12-05", "0796", "电束木")]
        merged, notes = rg.merge_collected(local, remote)
        self.assertEqual([c["id"] for c in merged], ["0796"])
        self.assertTrue(any("以远端为准" in n for n in notes))

    def test_local_ahead_is_kept(self):
        """本地超前（刚发还没推）⇒ 原样保留，不动。"""
        local = [entry("2026-12-07", "0925")]
        merged, notes = rg.merge_collected(local, [])
        self.assertEqual([c["id"] for c in merged], ["0925"])
        self.assertEqual(notes, [])

    def test_same_entry_is_not_duplicated(self):
        local = [entry("2026-12-04", "0536")]
        remote = [entry("2026-12-04", "0536")]
        merged, _ = rg.merge_collected(local, remote)
        self.assertEqual(len(merged), 1)

    def test_remote_partial_day_adds_only_missing(self):
        local = [entry("2026-12-04", "0536")]
        remote = [entry("2026-12-04", "0536"), entry("2026-12-04", "0796")]
        merged, _ = rg.merge_collected(local, remote)
        self.assertEqual(sorted(c["id"] for c in merged), ["0536", "0796"])

    def test_entries_without_date_are_ignored_in_comparison(self):
        """缺 date 的条目不参与比对（但仍留在本地，不被删）。"""
        local = [{"id": "0536"}]
        merged, notes = rg.merge_collected(local, [])
        self.assertEqual(len(merged), 1)
        self.assertEqual(notes, [])


class MergeLedgerTest(unittest.TestCase):
    def test_same_day_same_source_takes_max(self):
        out = rg.merge_ledger({"2026-12-05": {"pom": 25}},
                               {"2026-12-05": {"pom": 50}})
        self.assertEqual(out["2026-12-05"]["pom"], 50)

    def test_different_sources_are_both_kept(self):
        out = rg.merge_ledger({"2026-12-05": {"weread": 1800}},
                               {"2026-12-05": {"pom": 25}})
        self.assertEqual(out["2026-12-05"], {"weread": 1800, "pom": 25})


class MergeChainsTest(unittest.TestCase):
    def test_first_date_takes_the_earliest(self):
        """firstDate 是链级保底闪光的计时起点 ⇒ 绝不能被覆盖成更晚的。"""
        out = rg.merge_chains({"伊布": {"firstDate": "2026-12-05"}},
                              {"伊布": {"firstDate": "2026-11-21"}})
        self.assertEqual(out["伊布"]["firstDate"], "2026-11-21")

    def test_last_shiny_date_takes_the_latest(self):
        out = rg.merge_chains({"伊布": {"lastShinyDate": "2026-12-05"}},
                              {"伊布": {"lastShinyDate": "2026-12-20"}})
        self.assertEqual(out["伊布"]["lastShinyDate"], "2026-12-20")


class MergeRemoteStateTest(unittest.TestCase):
    def _local(self):
        return {
            "version": 2,
            "collected": [entry("2026-12-04", "0536")],
            "streak": 3,
            "today": {"date": "2026-12-07", "seconds": 261},
            "lastAwardDate": "2026-12-04",
            "ledger": {"2026-12-04": {"weread": 3509}},
            "chains": {"伊布": {"firstDate": "2026-11-21", "lastShinyDate": None}},
            "updatedAt": "2026-12-04T23:52:00+08:00",
        }

    def _remote(self):
        return {
            "collected": [entry("2026-12-04", "0536"), entry("2026-12-05", "0796")],
            "ledger": {"2026-12-04": {"weread": 3509},
                       "2026-12-05": {"weread": 3570}},
            "chains": {"伊布": {"firstDate": "2026-11-21"}},
        }

    def test_only_three_fields_change(self):
        """★ 守卫只碰 collected / ledger / chains —— streak 与 today 一律重算。"""
        out, notes = rg.merge_remote_state(self._local(), self._remote())
        self.assertEqual(len(out["collected"]), 2)
        self.assertEqual(out["ledger"]["2026-12-05"]["weread"], 3570)
        self.assertEqual(out["streak"], 3)
        self.assertEqual(out["today"], {"date": "2026-12-07", "seconds": 261})
        self.assertEqual(out["lastAwardDate"], "2026-12-04")
        self.assertEqual(out["updatedAt"], "2026-12-04T23:52:00+08:00")
        self.assertTrue(notes)

    def test_merge_is_idempotent(self):
        once, _ = rg.merge_remote_state(self._local(), self._remote())
        twice, notes2 = rg.merge_remote_state(once, self._remote())
        self.assertEqual(once["collected"], twice["collected"])
        self.assertEqual(once["ledger"], twice["ledger"])
        self.assertEqual(notes2, [])


class FakeResponse:
    """最小 urlopen 替身：只给 read()。"""

    def __init__(self, payload: bytes):
        self._payload = payload

    def read(self):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FetchRemoteStateTest(unittest.TestCase):
    def test_fetches_raw_json(self):
        body = json.dumps({"collected": [{"id": "0796", "date": "2026-12-05"}]})
        opener = lambda req, timeout=None: FakeResponse(body.encode("utf-8"))
        state, note = rg.fetch_remote_state("tok", opener=opener)
        self.assertEqual(len(state["collected"]), 1)
        self.assertEqual(note, "已读到远端账本")

    def test_decodes_base64_api_shape(self):
        """标准 API 形状 {"content": "<base64>"} 也要认。"""
        body = json.dumps({"content": base64.b64encode(
            json.dumps({"collected": []}).encode("utf-8")).decode("ascii")})
        opener = lambda req, timeout=None: FakeResponse(body.encode("utf-8"))
        state, note = rg.fetch_remote_state("tok", opener=opener)
        self.assertEqual(state["collected"], [])

    def test_missing_token_is_fail_open(self):
        state, note = rg.fetch_remote_state("")
        self.assertIsNone(state)
        self.assertIn("没有 GITHUB_TOKEN", note)

    def test_network_error_is_fail_open(self):
        def boom(req, timeout=None):
            raise OSError("network down")
        state, note = rg.fetch_remote_state("tok", opener=boom)
        self.assertIsNone(state)
        self.assertIn("拉取远端失败", note)

    def test_broken_json_is_fail_open(self):
        opener = lambda req, timeout=None: FakeResponse(b"not json")
        state, note = rg.fetch_remote_state("tok", opener=opener)
        self.assertIsNone(state)
        self.assertIn("跳过校验", note)


class MergeWithRemoteTest(unittest.TestCase):
    def test_it_says_it_did_the_check(self):
        """★ 静默分不清「没跑」和「跑完没事」⇒ 必须有一句对账结论。"""
        body = json.dumps({"collected": [{"id": "0536", "date": "2026-12-04"}]})
        opener = lambda req, timeout=None: FakeResponse(body.encode("utf-8"))
        local = {"collected": [{"id": "0536", "date": "2026-12-04"}]}
        merged, notes = rg.merge_with_remote(local, token="tok", opener=opener)
        self.assertTrue(any("已与远端 main 对账" in n for n in notes), notes)
        self.assertTrue(any("一致" in n for n in notes), notes)

    def test_fetch_failure_leaves_state_untouched(self):
        """★ fail-open：拉不到远端就**原样返回**，只带一行说明。"""
        local = {"collected": [{"id": "0536", "date": "2026-12-04"}], "streak": 3}
        merged, notes = rg.merge_with_remote(local, token="")
        self.assertEqual(merged, local)
        self.assertEqual(len(notes), 1)
        self.assertIn("[守卫]", notes[0])


if __name__ == "__main__":
    unittest.main()
