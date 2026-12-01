"""番茄钟页的「自检链路」按钮（真实浏览器 + Playwright）。

跑法：
    python3 -B -m tests.test_pomodoro_selfcheck

★ 为什么要有这个测试：交上去之后，账本要等 cron（最多 3 小时）才动 ⇒ 中间那段是静默的。
  「自检链路」按钮让她 10 秒内就知道能不能交上去 ⇒ 必须真的能点、真的能说清楚。
"""

from __future__ import annotations

import json
import pathlib
import shutil
import unittest

from playwright.sync_api import sync_playwright

from tests import browser_path
from tests.test_dex_page_s5 import _make_server

ROOT = pathlib.Path(__file__).resolve().parent.parent
CHROME = browser_path.chromium_or_none()


def _registry() -> dict:
    """带免登录通道配置的注册表（地址换成假的，测试里把它拦下来）。"""
    return {
        "version": 1, "perAward": 2, "maxPerDay": 1,
        "maxBackfill": 3, "ledgerDays": 30,
        "ingest": {"url": "https://worker.example/ingest", "token": "tok-test",
                   "enabled": True},
        "sources": {
            "weread": {"name": "微信读书", "unit": "秒", "per": 900, "mode": "pull",
                       "enabled": True, "maxPerDay": 86400},
            "pom": {"name": "番茄钟", "unit": "分钟", "per": 25, "mode": "push",
                    "enabled": True, "maxPerDay": 1440},
        },
    }


class PomodoroSelfCheckTest(unittest.TestCase):
    """★ 点一下「自检链路」⇒ 10 秒内知道她能不能交上去。"""

    @classmethod
    def setUpClass(cls):
        if not CHROME or not (shutil.which("chromium") or pathlib.Path(CHROME).exists()):
            raise unittest.SkipTest("找不到 chromium，跳过浏览器测试")
        cls.httpd = _make_server(ROOT / "site")
        cls.origin = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        cls._pw = sync_playwright().start()
        cls.browser = cls._pw.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])

    @classmethod
    def tearDownClass(cls):
        try:
            cls.browser.close()
        finally:
            cls._pw.stop()
            cls.httpd.shutdown()
            cls.httpd.server_close()

    def setUp(self):
        self.page = self.browser.new_page(viewport={"width": 430, "height": 900})
        self.page.route("**/sources.json",
                        lambda route: route.fulfill(
                            status=200, content_type="application/json",
                            body=json.dumps(_registry())))

    def tearDown(self):
        self.page.close()

    def _ping_route(self, status=200, body=None):
        def handler(route):
            if route.request.method == "OPTIONS":
                route.fulfill(status=204, headers={
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "POST,OPTIONS",
                    "Access-Control-Allow-Headers": "Content-Type,X-Dex-Token",
                })
                return
            route.fulfill(status=status, content_type="application/json",
                          headers={"Access-Control-Allow-Origin": "*"},
                          body=json.dumps(body or {"ok": True,
                                                  "serverTime": "2026-12-01T12:34:56.000Z"}))
        return handler

    def test_the_button_says_the_link_is_alive(self):
        self.page.route("**/ping", self._ping_route())
        self.page.goto(self.origin + "/pomodoro/index.html", wait_until="commit")
        self.page.wait_for_selector("#btnPing", timeout=30000)
        self.page.click("#btnPing")
        self.page.wait_for_function(
            "() => { const t = document.querySelector('#toast');"
            " return t && t.textContent.includes('链路通'); }", timeout=15000)
        self.assertIn("链路通", self.page.inner_text("#toast"))

    def test_the_button_says_why_it_failed(self):
        self.page.route("**/ping", self._ping_route(
            status=401, body={"ok": False, "error": "凭证不对"}))
        self.page.goto(self.origin + "/pomodoro/index.html", wait_until="commit")
        self.page.wait_for_selector("#btnPing", timeout=30000)
        self.page.click("#btnPing")
        self.page.wait_for_function(
            "() => { const t = document.querySelector('#toast');"
            " return t && t.textContent.includes('链路不通'); }", timeout=15000)
        self.assertIn("先别交报告", self.page.inner_text("#toast"))

    def test_the_page_load_does_not_ping(self):
        """★ 自检**只在她点按钮时**才发 —— 页面加载不许多发一个请求。

        （「页面不该多发网络请求」是这一页的老规矩：注册表只许拉一次。
        自检是第三个 fetch，但它必须是**点击触发**的。）
        """
        pings = []
        self.page.route("**/ping", lambda route: (pings.append(route.request.url),
                                                    self._ping_route()(route))[1])
        self.page.goto(self.origin + "/pomodoro/index.html", wait_until="commit")
        self.page.wait_for_selector("#btnPing", timeout=30000)
        # 等注册表与清单都跑完（页面加载完 = 那些 fetch 都发过了）
        self.page.wait_for_timeout(2500)
        self.assertEqual(pings, [], "页面加载时不该发自检请求：%r" % (pings,))

    def test_the_button_ships_disabled(self):
        """★ 按钮**出厂就带 disabled** —— 注册表没到之前不许能点。

        真机验证时踩到的坑：一开页面就点「自检链路」，那时按钮还没接上事件 ⇒
        点了**什么也没发生**（她只会以为按钮坏了）。
        而且那时通道开没开都还不知道 ⇒ 硬点也只能回一句「通道没开」，那是在骗她。

        ★ 为什么查文件而不是掐着网络：注册表请求要**一直悬着**才能观察那个窗口，
          而那会留一条挂死的 asyncio 任务（关页面时刷一片警告）。
          HTML 出厂带 disabled 才是这个保证的**根**——
          JS 只会在「注册表这次读完了」之后才把它解禁。
        """
        html = (ROOT / "site" / "pomodoro" / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="btnPing"', html)
        import re
        m = re.search(r'<button[^>]*id="btnPing"[^>]*>', html)
        self.assertIsNotNone(m, "找不到自检按钮")
        self.assertIn("disabled", m.group(0),
                      "自检按钮出厂必须带 disabled：%s" % (m.group(0),))

    def test_the_button_wakes_up_when_the_registry_lands(self):
        """★ 注册表到了 ⇒ 按钮解禁（不然她永远点不动）。"""
        self.page.goto(self.origin + "/pomodoro/index.html", wait_until="commit")
        self.page.wait_for_selector("#btnPing", timeout=30000)
        self.page.wait_for_function(
            "() => { const b = document.querySelector('#btnPing');"
            " return b && !b.disabled; }", timeout=30000)
        self.assertFalse(self.page.is_disabled("#btnPing"),
                         "注册表到了之后自检按钮必须能点")


if __name__ == "__main__":
    unittest.main()
