"""邮件通知（`scripts/notify.py`）的测试。

重点盯三件事：

1. **补发的宝可梦也要通知** —— `award.py` 会一次结清所有待发奖日，
   所以「今天」这轮可能收服的是前天甚至大前天那只 ⇒ 判定不能只看 date == 今天。
2. **幂等** —— 同一条目（同一天同一只）永远只通知一次。
3. **连读提醒的四个条件** —— streak≥2、今天没达标、≥21:00、今天没发过。

跑法：

    python3 -B run_tests.py                          # 整套
    python3 -B -m tests.test_notify                 # 只跑这个文件
"""

from __future__ import annotations

import datetime
import json
import os
import pathlib
import tempfile
import unittest

from scripts import notify


class AwardDetectTest(unittest.TestCase):
    """判定「哪些条目还没通知过」。"""

    def test_key_is_date_and_id(self):
        self.assertEqual(notify.award_key({"date": "2026-11-22", "id": "0163"}),
                         "2026-11-22#0163")

    def test_a_fresh_entry_is_pending(self):
        got = notify.pending_awards([{"date": "2026-11-22", "id": "0163"}], [])
        self.assertEqual(len(got), 1)

    def test_an_already_notified_entry_is_not_pending(self):
        entries = [{"date": "2026-11-22", "id": "0163"}]
        got = notify.pending_awards(entries, ["2026-11-22#0163"])
        self.assertEqual(got, [])

    def test_a_backfilled_older_day_is_still_pending(self):
        """★ 补发的也要通知 —— 不能按「是不是今天」筛。"""
        entries = [{"date": "2026-11-20", "id": "0471"}]
        got = notify.pending_awards(entries, [])
        self.assertEqual([e["id"] for e in got], ["0471"])

    def test_the_same_id_on_two_days_counts_twice(self):
        entries = [{"date": "2026-11-20", "id": "0471"},
                   {"date": "2026-11-22", "id": "0471"}]
        got = notify.pending_awards(entries, ["2026-11-20#0471"])
        self.assertEqual([e["date"] for e in got], ["2026-11-22"])

    def test_empty_input_gives_empty_output(self):
        self.assertEqual(notify.pending_awards([], []), [])


class StreakWarnTest(unittest.TestCase):
    """判定「连读快断了」。"""

    def _now(self, hour):
        return datetime.datetime(2026, 11, 23, hour, 0, 0)

    def test_warns_when_streak_is_two_and_not_reached(self):
        self.assertTrue(notify.should_warn_streak(2, 1, 2, self._now(21), False))

    def test_does_not_warn_when_streak_is_one(self):
        """连读只有 1 天时断了无所谓 —— 不打扰。"""
        self.assertFalse(notify.should_warn_streak(1, 0, 2, self._now(21), False))

    def test_does_not_warn_before_nine_pm(self):
        self.assertFalse(notify.should_warn_streak(4, 0, 2, self._now(20), False))

    def test_does_not_warn_after_reaching_the_goal(self):
        self.assertFalse(notify.should_warn_streak(4, 2, 2, self._now(21), False))

    def test_does_not_warn_twice_in_one_day(self):
        self.assertFalse(notify.should_warn_streak(4, 0, 2, self._now(22), True))

    def test_warns_at_exactly_nine_pm(self):
        self.assertTrue(notify.should_warn_streak(4, 0, 2, self._now(21), False))


class StateFileTest(unittest.TestCase):
    """幂等标记存在哪儿。"""

    def test_missing_file_gives_an_empty_state(self):
        with tempfile.TemporaryDirectory() as d:
            st = notify.load_state(os.path.join(d, "nope.json"))
            self.assertEqual(st, {"awarded": [], "streak": {}, "progress": {},
                             "broken": {}})

    def test_broken_file_gives_an_empty_state(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "s.json")
            pathlib.Path(p).write_text("{ not json", encoding="utf-8")
            st = notify.load_state(p)
            self.assertEqual(st["awarded"], [])

    def test_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "s.json")
            notify.save_state({"awarded": ["a#b"], "streak": {"2026-11-23": True}}, p)
            st = notify.load_state(p)
            self.assertEqual(st["awarded"], ["a#b"])
            self.assertTrue(st["streak"]["2026-11-23"])

    def test_state_file_is_written_as_utf8_json(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "s.json")
            notify.save_state({"awarded": [], "streak": {"2026-11-23": True}}, p)
            raw = pathlib.Path(p).read_text(encoding="utf-8")
            self.assertIn("2026-11-23", raw)
            self.assertEqual(json.loads(raw)["streak"]["2026-11-23"], True)


class EmailContentTest(unittest.TestCase):
    """邮件正文：要有立绘、名字、闪光标、连读天数、连读提醒的安慰话。"""

    POKEDEX = {
        "0961": {"id": "0961", "nameZh": "三海地鼠", "types": ["水", "地面"],
                 "art": "0961.webp", "artShiny": "0961-shiny.webp"},
    }

    def test_award_email_names_the_pokemon(self):
        subject, html = notify.build_award_email(
            [{"date": "2026-11-23", "id": "0961", "nameZh": "三海地鼠", "shiny": False}],
            self.POKEDEX, streak=4, total=9, source_text="微信读书 30 分钟 + 番茄钟 25 分钟")
        self.assertIn("三海地鼠", subject)
        self.assertIn("三海地鼠", html)
        self.assertIn("0961.webp", html)

    def test_award_email_marks_shiny(self):
        _, html = notify.build_award_email(
            [{"date": "2026-11-23", "id": "0961", "nameZh": "三海地鼠", "shiny": True}],
            self.POKEDEX, streak=4, total=9, source_text="微信读书 30 分钟")
        self.assertIn("闪光", html)
        self.assertIn("0961-shiny.webp", html)

    def test_award_email_shows_the_award_day_for_a_backfill(self):
        """补发的要标出是哪天的 —— 不能让人以为是今天收的。"""
        _, html = notify.build_award_email(
            [{"date": "2026-11-20", "id": "0961", "nameZh": "三海地鼠", "shiny": False}],
            self.POKEDEX, streak=4, total=9, source_text="微信读书 30 分钟",
            today="2026-11-23")
        self.assertIn("补发", html)
        self.assertIn("11 月 20 日", html)

    def test_award_email_hides_the_day_for_a_today_award(self):
        """★ 当天收服的不显示日期 —— QQ 会把「2026-11-23」自动变成蓝色下划线链接，
        看着像排版坏了（客户端行为，HTML 拦不住）⇒ 当天就不写日期。"""
        _, html = notify.build_award_email(
            [{"date": "2026-11-23", "id": "0961", "nameZh": "三海地鼠", "shiny": False}],
            self.POKEDEX, streak=4, total=9, source_text="微信读书 30 分钟",
            today="2026-11-23")
        self.assertNotIn("2026-11-23", html)
        self.assertNotIn("补发", html)

    def test_award_email_shows_progress(self):
        _, html = notify.build_award_email(
            [{"date": "2026-11-23", "id": "0961", "nameZh": "三海地鼠", "shiny": False}],
            self.POKEDEX, streak=4, total=9, source_text="微信读书 30 分钟")
        self.assertIn("9", html)
        self.assertIn("1028", html)

    def test_award_email_for_many_pokemon(self):
        subject, html = notify.build_award_email(
            [{"date": "2026-11-21", "id": "0471", "nameZh": "冰伊布", "shiny": False},
             {"date": "2026-11-22", "id": "0163", "nameZh": "咕咕", "shiny": False}],
            {}, streak=4, total=9, source_text="微信读书 30 分钟")
        self.assertIn("2", subject)
        self.assertIn("冰伊布", html)
        self.assertIn("咕咕", html)

    def test_streak_email_states_the_streak(self):
        subject, html = notify.build_streak_email(missing=1, streak=4, per_award=2)
        self.assertIn("连读", subject)
        self.assertIn("4", html)
        self.assertIn("1", html)

    def test_streak_email_says_it_is_not_a_punishment(self):
        """对齐「未达标 = 没有惩罚」的设计 —— 别吓她。"""
        _, html = notify.build_streak_email(missing=1, streak=4, per_award=2)
        self.assertIn("没有惩罚", html)

    def test_streak_email_gives_a_readable_minutes_figure(self):
        """官方 900 秒 = 1 额度，但官方漏计三成 ⇒ 文案写 20 分钟不是 15。"""
        _, html = notify.build_streak_email(missing=1, streak=4, per_award=2)
        self.assertIn("20 分钟", html)


class SendMailTest(unittest.TestCase):
    """发信：不配 key 就跳过；网络炸了不许抛异常。"""

    def test_without_api_key_it_skips_quietly(self):
        self.assertFalse(notify.send_email("t", "<p>h</p>", api_key="", to_addr="a@b.c"))

    def test_without_recipient_it_skips_quietly(self):
        self.assertFalse(notify.send_email("t", "<p>h</p>", api_key="re_x", to_addr=""))

    def test_it_posts_to_resend(self):
        """用 opener 假造一次发送，检查请求体。"""
        captured = {}

        class FakeResp:
            def read(self):
                return b'{"id":"abc"}'

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake_opener(req, timeout=None):
            captured["url"] = req.full_url
            captured["body"] = json.loads(req.data.decode("utf-8"))
            captured["headers"] = req.headers
            return FakeResp()

        ok = notify.send_email("标题", "<p>正文</p>", api_key="re_x",
                                to_addr="me@example.com", opener=fake_opener)
        self.assertTrue(ok)
        self.assertEqual(captured["url"], "https://api.resend.com/emails")
        self.assertEqual(captured["body"]["subject"], "标题")
        self.assertEqual(captured["body"]["to"], ["me@example.com"])
        self.assertIn("re_x", str(captured["headers"]))
        # ★ 必须带浏览器 UA —— 否则 Cloudflare 403（error code 1010）
        self.assertIn("Mozilla/5.0", str(captured["headers"]))

    def test_a_network_error_does_not_raise(self):
        def boom(req, timeout=None):
            raise OSError("network down")
        self.assertFalse(notify.send_email("t", "<p>h</p>", api_key="re_x",
                                            to_addr="me@example.com", opener=boom))


class MainFlowTest(unittest.TestCase):
    """端到端：读 dex.json → 判定 → 发 → 记幂等。"""

    def _dex(self, **kw):
        base = {
            "version": 2,
            "collected": [],
            "streak": 0,
            "today": {"date": "2026-11-23", "seconds": 0, "threshold": 1800,
                      "sources": {}, "credit": 0, "perAward": 2},
        }
        base.update(kw)
        return base

    def _write_dex(self, d, dex):
        p = os.path.join(d, "dex.json")
        pathlib.Path(p).write_text(json.dumps(dex, ensure_ascii=False), encoding="utf-8")
        return p

    def test_a_new_pokemon_triggers_one_email(self):
        dex = self._dex(collected=[{"date": "2026-11-23", "id": "0961",
                                    "nameZh": "三海地鼠", "shiny": False}])
        d = tempfile.mkdtemp()
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        res = notify.main(dex_path=self._write_dex(d, dex),
                          state_path=os.path.join(d, "state.json"),
                          now=datetime.datetime(2026, 11, 23, 10, 0),
                          sender=fake_sender)
        self.assertEqual(len(sent), 1)
        self.assertIn("三海地鼠", sent[0])
        self.assertEqual(res["sent"], sent)

    def test_running_twice_does_not_send_twice(self):
        """★ 幂等 —— 第二轮不该再发一遍。"""
        dex = self._dex(collected=[{"date": "2026-11-23", "id": "0961",
                                    "nameZh": "三海地鼠", "shiny": False}])
        d = tempfile.mkdtemp()
        dex_p = self._write_dex(d, dex)
        st_p = os.path.join(d, "state.json")
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 11, 23, 10, 0), sender=fake_sender)
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 11, 23, 10, 30), sender=fake_sender)
        self.assertEqual(len(sent), 1)

    def test_streak_warning_is_sent_after_nine_pm(self):
        dex = self._dex(streak=4)
        d = tempfile.mkdtemp()
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, dex),
                    state_path=os.path.join(d, "state.json"),
                    now=datetime.datetime(2026, 11, 23, 21, 30), sender=fake_sender)
        self.assertEqual(len(sent), 1)
        self.assertIn("连读", sent[0])

    def test_streak_warning_is_not_sent_in_the_morning(self):
        dex = self._dex(streak=4)
        d = tempfile.mkdtemp()
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, dex),
                    state_path=os.path.join(d, "state.json"),
                    now=datetime.datetime(2026, 11, 23, 9, 0), sender=fake_sender)
        self.assertEqual(sent, [])

    def test_streak_warning_only_once_per_day(self):
        dex = self._dex(streak=4)
        d = tempfile.mkdtemp()
        dex_p = self._write_dex(d, dex)
        st_p = os.path.join(d, "state.json")
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 11, 23, 21, 30), sender=fake_sender)
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 11, 23, 22, 30), sender=fake_sender)
        self.assertEqual(len(sent), 1)

    def test_nothing_to_say_sends_nothing(self):
        dex = self._dex()
        d = tempfile.mkdtemp()
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, dex),
                    state_path=os.path.join(d, "state.json"),
                    now=datetime.datetime(2026, 11, 23, 21, 30), sender=fake_sender)
        self.assertEqual(sent, [])

    def test_a_failed_send_does_not_mark_it_as_notified(self):
        """发失败 ⇒ 下轮还要重发（宁可重发不要漏发）。"""
        dex = self._dex(collected=[{"date": "2026-11-23", "id": "0961",
                                    "nameZh": "三海地鼠", "shiny": False}])
        d = tempfile.mkdtemp()
        dex_p = self._write_dex(d, dex)
        st_p = os.path.join(d, "state.json")
        def failing(subject, html, **kw):
            return False
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 11, 23, 10, 0), sender=failing)
        st = notify.load_state(st_p)
        self.assertEqual(st["awarded"], [])


class ProgressEmailTest(unittest.TestCase):
    """★ 「今天攒到额度了但没抽到」也要通知她 —— 那是投递后唯一的回音。

    背景：客户端交上去之后，账本要等 cron 才动 ⇒ 交完到结算之间是静默的。
    这一封邮件就是那段静默里唯一的回音（收服邮件只在**真的抽到**时才有）。
    """

    def _now(self, hour=21, minute=0):
        return datetime.datetime(2026, 12, 1, hour, minute)

    def test_it_fires_when_there_is_a_credit_and_no_pokemon_today(self):
        self.assertTrue(
            notify.should_send_progress(1, 2, False, self._now(), False))

    def test_it_does_not_fire_when_a_pokemon_was_collected_today(self):
        """今天已经抽到了 ⇒ 收服邮件已经说过进度，不重复打扰。"""
        self.assertFalse(
            notify.should_send_progress(2, 2, True, self._now(), False))

    def test_it_does_not_fire_without_any_credit(self):
        self.assertFalse(
            notify.should_send_progress(0, 2, False, self._now(), False))

    def test_it_does_not_fire_before_nine_in_the_evening(self):
        self.assertFalse(
            notify.should_send_progress(1, 2, False, self._now(hour=15), False))

    def test_it_fires_only_once_a_day(self):
        self.assertFalse(
            notify.should_send_progress(1, 2, False, self._now(), True))

    def test_the_email_says_how_many_credits_are_missing(self):
        subject, html = notify.build_progress_email(
            1, 2, 3, {"weread": 1786, "pom": 25})
        self.assertIn("1/2", subject)
        self.assertIn("还差", html)
        self.assertIn("1", html)
        self.assertIn("微信读书", html)
        self.assertIn("番茄钟", html)

    def test_the_email_keeps_the_tone_gentle(self):
        """没掉宝可梦也没有惩罚 —— 别写成警报。"""
        _subject, html = notify.build_progress_email(1, 2, 0, {})
        self.assertIn("没有惩罚", html)

    def test_the_email_says_the_amount_is_enough(self):
        """额度够了（还没抽到）⇒ 说「额度已经够了」，别还说「还差 N 个」。"""
        _subject, html = notify.build_progress_email(2, 2, 1, {"pom": 25})
        self.assertIn("额度已经够了", html)
        self.assertNotIn("还差", html)


class ProgressMailFlowTest(unittest.TestCase):
    """进度邮件的端到端：读 dex.json → 判定 → 发 → 记幂等。"""

    def _dex(self, **kw):
        base = {
            "version": 2,
            "collected": [],
            "streak": 0,
            "today": {"date": "2026-12-01", "seconds": 1786, "threshold": 1740,
                      "sources": {"weread": 1786}, "credit": 1, "perAward": 2},
        }
        base.update(kw)
        return base

    def _write_dex(self, d, dex):
        p = os.path.join(d, "dex.json")
        pathlib.Path(p).write_text(json.dumps(dex, ensure_ascii=False), encoding="utf-8")
        return p

    def test_the_progress_mail_is_sent_in_the_evening(self):
        d = tempfile.mkdtemp()
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, self._dex()),
                    state_path=os.path.join(d, "state.json"),
                    now=datetime.datetime(2026, 12, 1, 21, 30),
                    sender=fake_sender)
        self.assertEqual(len(sent), 1, "今天有额度但没抽到 ⇒ 该有一封进度邮件：%r" % (sent,))
        self.assertIn("1/2", sent[0])

    def test_it_is_not_sent_twice_in_a_day(self):
        """★ 一天最多一封 —— 第二轮（3 小时后）不该再发。"""
        d = tempfile.mkdtemp()
        dex_p = self._write_dex(d, self._dex())
        st_p = os.path.join(d, "state.json")
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 12, 1, 21, 30), sender=fake_sender)
        notify.main(dex_path=dex_p, state_path=st_p,
                    now=datetime.datetime(2026, 12, 1, 22, 30), sender=fake_sender)
        self.assertEqual(len(sent), 1, "同一天不该发两封：%r" % (sent,))

    def test_it_is_not_sent_when_a_pokemon_was_collected_today(self):
        """今天已经抽到了 ⇒ 收服邮件已经说过进度。"""
        d = tempfile.mkdtemp()
        dex = self._dex(collected=[{"date": "2026-12-01", "id": "0961",
                                     "nameZh": "三海地鼠", "shiny": False}])
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, dex),
                    state_path=os.path.join(d, "state.json"),
                    now=datetime.datetime(2026, 12, 1, 21, 30),
                    sender=fake_sender)
        self.assertEqual(len(sent), 1, "只该有收服邮件那一封：%r" % (sent,))
        self.assertIn("三海地鼠", sent[0])

    def test_it_is_not_sent_in_the_morning(self):
        d = tempfile.mkdtemp()
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, self._dex()),
                    state_path=os.path.join(d, "state.json"),
                    now=datetime.datetime(2026, 12, 1, 10, 0),
                    sender=fake_sender)
        self.assertEqual(sent, [], "早上别催：%r" % (sent,))


class BrokenStreakTest(unittest.TestCase):
    """判定「连读断了」—— 断链当天 streak=0，「快断了」永远不会触发，只能另开一支。"""

    def _dates(self, start, n):
        d0 = datetime.date.fromisoformat(start)
        return [(d0 + datetime.timedelta(days=i)).isoformat() for i in range(n)]

    def test_not_broken_when_today_is_awarded(self):
        today = "2026-12-07"
        self.assertIsNone(notify.detect_broken_streak(self._dates("2026-12-01", 7), today))

    def test_not_broken_on_the_missing_day_itself(self):
        """当天没达标 ⇒ 还没过完 ⇒ 连读还没断（由 21:00 的「快断了」负责）。"""
        today = "2026-12-08"
        self.assertIsNone(notify.detect_broken_streak(self._dates("2026-12-01", 7), today))

    def test_broken_the_day_after_the_miss(self):
        today = "2026-12-09"
        got = notify.detect_broken_streak(self._dates("2026-12-01", 7), today)
        self.assertEqual(got, ("2026-12-08", 7))

    def test_broken_even_if_she_qualified_today(self):
        """今天达标了也要说 —— 断链是既成事实。"""
        today = "2026-12-09"
        dates = self._dates("2026-12-01", 7) + [today]
        self.assertEqual(notify.detect_broken_streak(dates, today), ("2026-12-08", 7))

    def test_no_awards_means_nothing_broken(self):
        self.assertIsNone(notify.detect_broken_streak([], "2026-12-09"))

    def test_single_day_streak_is_reported_too(self):
        today = "2026-12-03"
        self.assertEqual(notify.detect_broken_streak(["2026-12-01"], today),
                         ("2026-12-02", 1))


class BrokenNotifyTest(unittest.TestCase):
    """「连读断了」这封的触发条件、时机与幂等。"""

    def _dex(self, collected, today="2026-12-09"):
        return {
            "version": 2,
            "collected": collected,
            "streak": 0,
            "lastAwardDate": collected[-1]["date"] if collected else None,
            "today": {"date": today, "seconds": 0, "threshold": 1740,
                      "sources": {}, "credit": 0, "perAward": 2},
            "ledger": {}, "chains": {},
        }

    def _write_dex(self, d, dex):
        p = os.path.join(d, "dex.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(dex, f, ensure_ascii=False)
        return p

    def _entries(self, start, n):
        d0 = datetime.date.fromisoformat(start)
        return [{"id": "%04d" % (1000 + i), "nameZh": "某只",
                 "date": (d0 + datetime.timedelta(days=i)).isoformat(),
                 "shiny": False} for i in range(n)]

    def _seed_state(self, d, entries):
        """把前 7 天都标成「已通知」—— 否则收服邮件会一起发出来。"""
        p = os.path.join(d, "state.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"awarded": ["%s#%s" % (e["date"], e["id"]) for e in entries],
                       "streak": {}, "progress": {}, "broken": {}}, f, ensure_ascii=False)
        return p

    def test_not_sent_before_nine(self):
        d = tempfile.mkdtemp()
        entries = self._entries("2026-12-01", 7)
        sent = []

        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True

        notify.main(dex_path=self._write_dex(d, self._dex(entries)),
                    state_path=self._seed_state(d, entries),
                    now=datetime.datetime(2026, 12, 9, 8, 30),
                    sender=fake_sender)
        self.assertEqual(sent, [], "早上别催：%r" % (sent,))

    def test_sent_once_after_nine(self):
        d = tempfile.mkdtemp()
        entries = self._entries("2026-12-01", 7)
        sent = []

        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True

        state_path = self._seed_state(d, entries)
        dex_path = self._write_dex(d, self._dex(entries))
        notify.main(dex_path=dex_path, state_path=state_path,
                    now=datetime.datetime(2026, 12, 9, 9, 30), sender=fake_sender)
        self.assertEqual(len(sent), 1, "只该有一封：%r" % (sent,))
        self.assertIn("连读断了", sent[0])

        # 再跑一次 ⇒ 幂等，不再发
        notify.main(dex_path=dex_path, state_path=state_path,
                    now=datetime.datetime(2026, 12, 9, 21, 30), sender=fake_sender)
        self.assertEqual(len(sent), 1, "同一个缺口只说一次：%r" % (sent,))

    def test_not_sent_when_streak_is_intact(self):
        d = tempfile.mkdtemp()
        entries = self._entries("2026-12-01", 7) + self._entries("2026-12-08", 1)
        sent = []

        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True

        notify.main(dex_path=self._write_dex(d, self._dex(entries)),
                    state_path=self._seed_state(d, entries),
                    now=datetime.datetime(2026, 12, 9, 9, 30),
                    sender=fake_sender)
        self.assertEqual(sent, [], "连读没断就不该发：%r" % (sent,))


if __name__ == "__main__":
    unittest.main()
