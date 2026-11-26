"""投递的「可诊断化」：失败分类、成功回执、诊断模式。

跑法：

    python3 -B run_tests.py
    python3 -B -m tests.test_ingest_diagnostics

★ 这一组**不碰浏览器**：把三个子页的 `postIngest` / `diagOn` / `diagLine`
  抠出来放进 node 沙箱，喂假的 `fetch` / `document` / `location`，断言：
  - 失败被分成 超时 / 连不上 / 凭证 / 忙 / 拒收 / 5xx，且都是中文人话；
  - 成功带回 `#条目id · 时刻` 的回执；
  - `?diag=1` 打开后，payload 与响应原文真的出现在页面上（假 document 里）。

（真正的浏览器观感断言在 `tests/test_worker_client.py` 的 BrowserTest 里。）
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

from tests.test_worker_client import _function_body

ROOT = pathlib.Path(__file__).resolve().parent.parent
PAGES = {
    "pomodoro": ROOT / "site" / "pomodoro" / "app.js",
    "words": ROOT / "site" / "words" / "app.js",
    "koreader": ROOT / "site" / "koreader" / "app.js",
}
NODE = shutil.which("node")

JS_HEADER = r"""
'use strict';
const D = JSON.parse(process.env.DEX_HARNESS_DEPS);

let boxEl = null;
const document = {
  body: { appendChild(el) { boxEl = el; } },
  documentElement: { appendChild(el) { boxEl = el; } },
  createElement() { return { id: '', style: {}, textContent: '', scrollTop: 0, scrollHeight: 0 }; },
  getElementById(id) { return (id === 'diagBox' && boxEl) ? boxEl : null; },
};
const location = { search: D.diag ? '?diag=1' : '', hash: '' };

const INGEST = { enabled: true, url: 'https://example.invalid/ingest', token: 't' };
const state = { ingest: INGEST };
const INGEST_TIMEOUT_MS = 30000;

const response = {
  ok: D.status >= 200 && D.status < 300,
  status: D.status,
  text: async () => D.text,
};
const fetch = async () => {
  if (D.abort) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
  if (D.fetchError) throw new TypeError(D.fetchError);
  return response;
};
"""

JS_EPILOGUE = r"""
(async () => {
  const out = { diagOn: diagOn() };
  try {
    const data = await postIngest({ v: 1, source: D.source, days: { '2026-11-26': 5 } });
    out.ok = true;
    out.id = data.id;
    out.receipt = data.receipt;
    out.elapsedIsNumber = typeof data.elapsedMs === 'number';
  } catch (e) {
    out.ok = false;
    out.kind = e.kind || null;
    out.permanent = !!e.permanent;
    out.status = e.status || null;
    out.message = e.message;
  }
  out.box = boxEl ? boxEl.textContent : '';
  process.stdout.write(JSON.stringify(out));
})();
"""


def _extract(page: pathlib.Path) -> str:
    js = page.read_text(encoding="utf-8")
    parts = [
        _function_body(js, "async function postIngest("),
        _function_body(js, "function ingestAvailable("),
        _function_body(js, "function diagOn("),
        _function_body(js, "function diagLine("),
    ]
    return "\n\n".join(parts)


def run_page(name: str, *, status: int = 200, fetch_error: str | None = None,
             abort: bool = False, diag: bool = False,
             body: dict | None = None, body_text: str | None = None) -> dict:
    if NODE is None:
        raise unittest.SkipTest("找不到 node")

    if body_text is not None:
        text = body_text
    elif body is not None:
        text = json.dumps(body)
    elif status >= 400:
        text = json.dumps({"ok": False, "error": "服务端说不行"})
    else:
        text = json.dumps({"ok": True, "id": "abcd1234efgh",
                           "receivedAt": "2026-11-26T13:36:00.000Z"})

    deps = {
        "status": status,
        "text": text,
        "fetchError": fetch_error,
        "abort": abort,
        "diag": diag,
        "source": {"pomodoro": "pom", "words": "words", "koreader": "koreader"}[name],
    }

    script = "\n".join([JS_HEADER, _extract(PAGES[name]), JS_EPILOGUE])

    with tempfile.TemporaryDirectory() as td:
        probe = pathlib.Path(td) / "probe.js"
        probe.write_text(script, encoding="utf-8")
        env = dict(os.environ)
        env["DEX_HARNESS_DEPS"] = json.dumps(deps)
        proc = subprocess.run([NODE, str(probe)], capture_output=True, text=True,
                              encoding="utf-8", env=env, timeout=60)

    if proc.returncode != 0:
        raise AssertionError("探针跑挂了：%s\n%s" % (proc.stdout, proc.stderr))
    return json.loads(proc.stdout)


class IngestDiagnosticsTest(unittest.TestCase):
    """三个子页都要有同一套诊断能力。"""

    def test_every_page_reports_the_same_kind_of_failures(self):
        cases = [
            dict(status=401, expect_kind="auth", expect="凭证不对"),
            dict(status=429, expect_kind="busy", expect="429"),
            dict(status=400, expect_kind="client", expect="拒收"),
            dict(status=503, expect_kind="server", expect="服务端出错"),
            dict(fetch_error="Failed to fetch", expect_kind="network", expect="连不上接收端"),
            dict(abort=True, expect_kind="timeout", expect="秒"),
        ]
        for name in PAGES:
            for case in cases:
                with self.subTest(page=name, case=case):
                    out = run_page(name, **{k: v for k, v in case.items()
                                            if not k.startswith("expect")})
                    self.assertFalse(out["ok"])
                    self.assertEqual(out["kind"], case["expect_kind"],
                                     "%s 页的失败分类不对：%s" % (name, out))
                    self.assertIn(case["expect"], out["message"],
                                  "%s 页的失败文案不是人话：%s" % (name, out["message"]))

    def test_a_successful_post_returns_a_receipt_with_id_and_time(self):
        for name in PAGES:
            with self.subTest(page=name):
                out = run_page(name)
                self.assertTrue(out["ok"], out)
                self.assertRegex(out["receipt"], r"^#abcd1234 · \d\d:\d\d$",
                                 "成功回执里没有条目 id 或时刻：%r" % (out["receipt"],))

    def test_the_diagnostic_box_shows_payload_and_response(self):
        for name in PAGES:
            with self.subTest(page=name):
                out = run_page(name, diag=True)
                self.assertTrue(out["diagOn"], "?diag=1 没让诊断模式生效")
                box = out["box"]
                self.assertIn("提交", box, "诊断框里没有 payload")
                self.assertIn("abcd1234efgh", box, "诊断框里没有服务端返回的 id")
                self.assertIn("status=200", box, "诊断框里没有 HTTP 状态")

    def test_the_diagnostic_box_is_off_by_default(self):
        for name in PAGES:
            with self.subTest(page=name):
                out = run_page(name, diag=False)
                self.assertFalse(out["diagOn"])
                self.assertEqual(out["box"], "", "没开诊断模式却往页面上写了东西")

    def test_a_5xx_failure_shows_the_response_body_in_diagnostics(self):
        for name in PAGES:
            with self.subTest(page=name):
                out = run_page(name, status=503, diag=True,
                               body_text='{"ok":false,"error":"队列存储没绑定"}')
                self.assertEqual(out["kind"], "server")
                self.assertIn("队列存储没绑定", out["box"],
                              "诊断模式没把响应原文摊出来")

    def test_permanent_failures_are_still_marked_permanent(self):
        for name in PAGES:
            with self.subTest(page=name):
                out = run_page(name, status=400)
                self.assertTrue(out["permanent"], "4xx 应该标记成永久失败（别再重试）")
                out = run_page(name, status=429)
                self.assertFalse(out["permanent"], "429 是暂时的，不该标成永久")


if __name__ == "__main__":
    unittest.main()
