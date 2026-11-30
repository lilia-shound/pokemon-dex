"""容差（tolerance）的跨语言对拍：服务端 Python ↔ 客户端 JS ↔ 油猴脚本。

★ 为什么要有这个测试：
额度折算有两份实现 —— 服务端 `scripts/sources.py` 的 `credit_for_day` 和
客户端 `site/app.js` 的 `creditForSource`。两边算不一样 =
「她明明凑够了，页面却说没够」（或者反过来，白发一只）。
容差是加在这条算式中间的一环（`+ tolerance` 再 `// per`），
容差一旦只在一边加了，两边就会在**边界值**上分叉 —— 那正是最常出事的地方。

所以这里拿**出厂注册表**（data/sources.json）跑一整张网格：
    服务端 Python 的结果 == 客户端 JS 的结果 == 油猴脚本算出来的门槛
并额外钉死「页面上写的门槛 = 真实门槛」（= per × perAward − 容差）。

跑法：
    python3 -B -m tests.test_tolerance_parity
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

from scripts import sources as src

ROOT = pathlib.Path(__file__).resolve().parent.parent
REGISTRY_PATH = ROOT / "data" / "sources.json"
APP_JS = ROOT / "site" / "app.js"
PLUGIN_JS = ROOT / "plugin" / "weread-dex.user.js"

# 网格里故意贴着容差的边界：1740 = 1800 − 60（容差 60 时起算第二个额度的门槛）
RAW_VALUES = (
    0, 1, 14, 15, 16, 24, 25, 26, 99, 100, 101, 149, 150,
    899, 900, 901, 1739, 1740, 1741, 1776, 1783, 1799, 1800, 1808,
    1859, 1860, 2865, 5000, 99999, -5,
)

NODE_PROBE = r"""
'use strict';
const fs = require('fs');

/* ---------- 从源文件里抠出函数（跟 test_client_filter_parity.py 同一套手法） ---------- */
function skipString(s, i) {
  const q = s[i];
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\') { j += 2; continue; }
    if (s[j] === q) return j + 1;
    j += 1;
  }
  return s.length;
}
function skipTemplate(s, i) {
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\') { j += 2; continue; }
    if (s[j] === '`') return j + 1;
    j += 1;
  }
  return s.length;
}
function skipComment(s, i) {
  if (s[i + 1] === '/') {
    const nl = s.indexOf('\n', i);
    return nl < 0 ? s.length : nl;
  }
  const end = s.indexOf('*/', i + 2);
  return end < 0 ? s.length : end + 2;
}
function matchBracket(s, openIdx, open, close) {
  let depth = 0;
  let i = openIdx;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "'") { i = skipString(s, i); continue; }
    if (c === '`') { i = skipTemplate(s, i); continue; }
    if (c === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) { i = skipComment(s, i); continue; }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}
function extractFunction(src, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\(', 'g');
  let m;
  while ((m = re.exec(src)) !== null) {
    const start = m.index;
    const parenOpen = src.indexOf('(', start);
    const parenClose = matchBracket(src, parenOpen, '(', ')');
    const braceOpen = src.indexOf('{', parenClose);
    const braceClose = matchBracket(src, braceOpen, '{', '}');
    if (braceClose < 0) continue;
    return src.slice(start, braceClose + 1);
  }
  throw new Error('找不到函数 ' + name);
}

const registry = JSON.parse(process.env.REGISTRY_JSON);
const appSrc = fs.readFileSync(process.env.APP_JS_PATH, 'utf8');
const pluginSrc = fs.readFileSync(process.env.PLUGIN_JS_PATH, 'utf8');

globalThis.SOURCES = registry;

const appFns = new Function(
  extractFunction(appSrc, 'formatRaw') + '\n' +
  extractFunction(appSrc, 'formatNice') + '\n' +
  extractFunction(appSrc, 'toleranceOf') + '\n' +
  extractFunction(appSrc, 'registrySources') + '\n' +
  extractFunction(appSrc, 'creditForSource') + '\n' +
  extractFunction(appSrc, 'equivalentsText') + '\n' +
  'return { formatNice: formatNice, toleranceOf: toleranceOf, ' +
  'registrySources: registrySources, creditForSource: creditForSource, ' +
  'equivalentsText: equivalentsText };'
)();

const pluginFns = new Function(
  extractFunction(pluginSrc, 'registryThreshold') + '\n' +
  'return { registryThreshold: registryThreshold };'
)();

/* ---------- 逐源逐值算额度 ---------- */
const credits = {};
for (const s of appFns.registrySources()) {
  const row = {};
  for (const raw of JSON.parse(process.env.RAW_VALUES_JSON)) {
    row[String(raw)] = appFns.creditForSource(raw, s.cfg);
  }
  credits[s.id] = row;
}

process.stdout.write(JSON.stringify({
  credits: credits,
  tolerance: {
    weread: appFns.toleranceOf(registry.sources.weread),
    pom: appFns.toleranceOf(registry.sources.pom),
  },
  pluginThreshold: pluginFns.registryThreshold(),
  equivalents: appFns.equivalentsText(Number(registry.perAward)),
}));
"""


def _node() -> str | None:
    return shutil.which("node")


def run_probe(registry: dict) -> dict:
    """在 node 里跑客户端那份算式与油猴脚本的门槛，返回观测结果。"""
    node = _node()
    if not node:
        raise unittest.SkipTest("找不到 node，跳过跨语言对拍")
    with tempfile.TemporaryDirectory() as td:
        probe = pathlib.Path(td) / "probe.js"
        probe.write_text(NODE_PROBE, encoding="utf-8")
        env = dict(os.environ)
        env["REGISTRY_JSON"] = json.dumps(registry, ensure_ascii=False)
        env["RAW_VALUES_JSON"] = json.dumps(list(RAW_VALUES))
        env["APP_JS_PATH"] = str(APP_JS)
        env["PLUGIN_JS_PATH"] = str(PLUGIN_JS)
        proc = subprocess.run(
            [node, str(probe)],
            capture_output=True,
            text=True,
            env=env,
            timeout=120,
        )
        if proc.returncode != 0:
            raise AssertionError(
                "对拍探针跑挂了（exit %d）：\n%s" % (proc.returncode, proc.stderr[-4000:])
            )
        try:
            return json.loads(proc.stdout)
        except ValueError as exc:
            raise AssertionError("对拍探针的输出不是 JSON：%r / %s" % (proc.stdout[:400], exc))


class ToleranceParityTest(unittest.TestCase):
    """服务端 ↔ 客户端 ↔ 油猴脚本：容差这条链上三边必须完全一致。"""

    @classmethod
    def setUpClass(cls):
        if not _node():
            raise unittest.SkipTest("找不到 node，跳过跨语言对拍")
        cls.registry = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
        cls.obs = run_probe(cls.registry)

    def test_the_client_and_the_server_agree_on_every_value(self):
        """★ 逐源逐值对拍（含贴着容差边界的 1739/1740/1741）。"""
        for sid, row in self.obs["credits"].items():
            cfg = self.registry["sources"][sid]
            for raw in RAW_VALUES:
                with self.subTest(source=sid, raw=raw):
                    server = src.credit_for_day(self.registry, {sid: raw})[sid]
                    page = row[str(raw)]
                    self.assertEqual(
                        page, server,
                        "源 %s 原始量 %s：客户端算 %s，服务端算 %s"
                        % (sid, raw, page, server))

    def test_the_client_reads_the_tolerance_from_the_registry(self):
        """客户端必须真的读注册表里的容差（写死 0 就等于没改）。"""
        self.assertEqual(self.obs["tolerance"]["weread"], 60)
        self.assertEqual(self.obs["tolerance"]["pom"], 0)

    def test_the_tolerance_shifts_the_boundary_in_both_sides(self):
        """1740 秒起算 2 个额度（1800 − 60）；1739 秒仍然是 1 个。"""
        row = self.obs["credits"]["weread"]
        self.assertEqual(row["1740"], 2)
        self.assertEqual(row["1739"], 1)
        server = src.credit_for_day(self.registry, {"weread": 1740})
        self.assertEqual(server["weread"], 2)

    def test_the_plugin_threshold_equals_the_real_threshold(self):
        """油猴脚本的门槛必须等于真实门槛（1740 秒），不是 1800。

        ★ 不然脚本要等 30 分钟才上报，而服务端 29 分钟就已经算达标了。
        """
        expected = src.source_threshold(
            self.registry, "weread", int(self.registry["perAward"]))
        self.assertEqual(expected, 1740)
        self.assertEqual(self.obs["pluginThreshold"], expected)

    def test_the_page_shows_the_real_threshold(self):
        """页面写的「几个额度 ≈ 多少」必须含容差 ⇒ 微信读书那行显示 29 分钟。"""
        text = self.obs["equivalents"]
        self.assertIn("微信读书 29 分钟", text)
        self.assertNotIn("微信读书 30 分钟", text)


if __name__ == "__main__":
    unittest.main()
