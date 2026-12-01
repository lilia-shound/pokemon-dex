# 投递链路自证（自检按钮 + 两段状态 + 结算进度邮件）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让免登录投递链路的每一步都有「一眼能看出来」的自证 —— 10 秒验通链路、交上去说清「已收但待结算」、额度攒到 1 个但没抽到时也通知她。

**Architecture:** 新增 Worker 端点 `POST /ping`（只回声，不进队列不碰账本）；三个子页各加一个「自检链路」按钮与两个共享文案函数（逐字相同，由防漂移测试盯着）；服务端 `scripts/notify.py` 新增「结算进度邮件」规则。抽卡权仍然只在 cron 跑的 `award.py` 里，客户端只报投入量。

**Tech Stack:** Cloudflare Pages Functions（Worker，ESM，node 规格测试）、原生 JS（三个子页的 app.js）、Python 3.11 标准库（notify.py）、unittest。

**设计文档：** `docs/superpowers/specs/2026-12-01-pokemon-dex-ingest-selfcheck-design.md`

## Global Constraints

- **Python 3.11，只用标准库**；测试放 `tests/test_*.py`，类名 `XxxTest`，方法名 `test_xxx`，中文注释与 docstring。
- **一次提交只做一件事**；commit message **中文、动词开头**（例：`feat(worker): 加 POST /ping 链路自检端点`）。
- 提交前 `python3 -B run_tests.py` 必须**全绿且零 skip**（用 `python3 scripts/check_no_skipped.py <日志>` 验）。
- **抽卡权只在服务端**（cron 跑的 `scripts/award.py`）；客户端只报投入量，**绝不**自己算抽卡结果。
- **三个子页的共享投递函数必须逐字相同**（`tests/test_ingest_drift.py` 归一化后逐字比较）；新增的共享函数必须同时加进那个测试的 `SHARED_FUNCTIONS`。
- **改任何子页的 `app.js` 都要 bump 版本号**：三个子页 `app.js?v=2` → `?v=3`；番茄钟页还要动 `site/pomodoro/sw.js` 的 `pomodoro-shell-v3` → `-v4` 与 `site/pomodoro/app.js` 的 `register('sw.js?v=3')` → `?v=4`（两处）。
- 「今天」一律 **UTC+8**（服务端 Asia/Shanghai；客户端用 `todayCst()`）。
- **沙箱 → GitHub 的 TLS 握手不稳**：push 报 `gnutls_handshake() failed` / `GnuTLS recv error (-110)` 是网络抖动，**重试 6~8 次**，每次 `git -c http.version=HTTP/1.1 push`；不要因此改代码。
- 推 main 前先 `git fetch origin main && git rebase origin/main`（**cron 也会推 main**）。
- 推远端用 `GIT_ASKPASS`（脚本在 `/workspace/.tooling/askpass.sh`），**token 不打印、不进命令行**。
- 站点发布**只走** `bash scripts/deploy.sh`（它会 build site、提交、推 main + gh-pages）。
- Worker 发布：`python3 worker/build_pages.py` 然后 `cd worker && npx --yes wrangler pages deploy pages --project-name=pokemon-dex-ingest --branch=main`（需要 `CLOUDFLARE_API_TOKEN`；**npm registry 很慢，wrangler 第一次下载要给 10 分钟以上超时**）。
- 不改抽卡口径：`perAward`（2）、各源 `per`、微信读书 `tolerance`（60）都**不动**。
- **不新增任何能手动凑额度的入口**（不加「+5」按钮）。

---

### Task 1: Worker 的 `POST /ping` 链路自检端点

**Files:**
- Modify: `worker/index.js`（加 `handlePing` + 路由 + 头部注释）
- Test: `tests/worker_handler_spec.mjs`（node 规格，假 KV、不联网）
- Deploy: `worker/pages/`（`python3 worker/build_pages.py` 生成，不进 git 提交）

**Interfaces:**
- Consumes: 无（独立端点）
- Produces: HTTP `POST {ingest.url 的 origin}/ping`，请求头 `X-Dex-Token`；
  - 200 → `{"ok": true, "serverTime": "<ISO8601>", "source": "pokemon-dex-ingest"}`
  - 401 → `{"ok": false, "error": "凭证不对"}`
  - 503 → `{"ok": false, "error": "队列存储没绑定"}`
  - **不写 KV、不读队列**（客户端 Task 2 用它做自检）

- [ ] **Step 1: 写失败的规格**

在 `tests/worker_handler_spec.mjs` 里，`// ── health ──` 那一段之前插入：

```js
// ── ping：链路自检（**不进队列、不碰账本**） ──────────────────
{
  const env = { ...ENV, INGEST_KV: fakeKV() };
  const r = await call(post('/ping', {}, { 'X-Dex-Token': 'tok-ingest' }), env);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.ok, true);
  assert.strictEqual(r.data.source, 'pokemon-dex-ingest');
  assert.strictEqual(typeof r.data.serverTime, 'string');
  // ★ 自检不许往队列里塞东西（否则会占掉 200 条上限里的位置）
  assert.strictEqual(env.INGEST_KV.map.size, 0);
}

// ── ping：凭证不对 ⇒ 401 ───────────────────────────────────
{
  const env = { ...ENV, INGEST_KV: fakeKV() };
  const r = await call(post('/ping', {}, { 'X-Dex-Token': 'wrong' }), env);
  assert.strictEqual(r.status, 401);
}

// ── ping：KV 没绑 ⇒ 503（部署事故要在自检时就暴露） ──────────
{
  const r = await call(post('/ping', {}, { 'X-Dex-Token': 'tok-ingest' }), { ...ENV });
  assert.strictEqual(r.status, 503);
}
```

- [ ] **Step 2: 跑规格确认它红**

Run: `node tests/worker_handler_spec.mjs`
Expected: FAIL（`AssertionError: 404 !== 200` —— 现在 `/ping` 落到「没有这个接口」）

- [ ] **Step 3: 实现端点**

在 `worker/index.js` 的 `handleHealth` 函数**之后**插入：

```js
/**
 * 链路自检：只回答「我还在吗」——**不进队列、不碰账本**。
 *
 * ★ 为什么要有它：她点完「同步到图鉴」只看到「已收」，账本还要等 cron
 *   （最多 3 小时）才动 ⇒ 中间那段是静默的。自检让她 10 秒内就知道
 *   「客户端 → 接收端」这一段通不通，不用先跑满 25 分钟。
 * ★ KV 没绑也回 503 —— 那种部署事故要在自检时就暴露，别等真交报告才发现。
 */
async function handlePing(request, env) {
  if (!env.INGEST_TOKEN || bearer(request, 'X-Dex-Token') !== env.INGEST_TOKEN) {
    return json({ ok: false, error: '凭证不对' }, 401);
  }
  if (!kvBinding(env)) return json({ ok: false, error: '队列存储没绑定' }, 503);
  return json({
    ok: true,
    serverTime: new Date().toISOString(),
    source: 'pokemon-dex-ingest',
  });
}
```

在 `handleRequest` 的路由里，`/ingest` 那一行**之后**插入：

```js
    if (path === '/ping' && request.method === 'POST') return await handlePing(request, env);
```

把 `worker/index.js` 头部注释里的「四个端点：」改成「五个端点：」，并在下面两行之间插入一行：

```
 *   POST /ingest   客户端交报告（X-Dex-Token）
 *   POST /ping     客户端链路自检（X-Dex-Token；不进队列、不碰账本）
 *   GET  /pull     cron 拉队列（X-Dex-Admin）
```

- [ ] **Step 4: 跑规格确认它绿**

Run: `node tests/worker_handler_spec.mjs`
Expected: 退出码 0，无输出（规格脚本只在失败时打印）

- [ ] **Step 5: 跑全量测试确认没打破别的**

Run: `python3 -B run_tests.py 2>&1 | tail -5`
Expected: `OK`（零 skip）

- [ ] **Step 6: 提交**

```bash
git add worker/index.js tests/worker_handler_spec.mjs
git commit -m "feat(worker): 加 POST /ping 链路自检端点（不进队列、不碰账本）"
```

- [ ] **Step 7: 部署 Worker**

```bash
python3 worker/build_pages.py
cd worker && npx --yes wrangler pages deploy pages --project-name=pokemon-dex-ingest --branch=main
```

★ **npm registry 很慢**（实测一次 metadata 请求 11.7 秒）⇒ 第一次下 wrangler 可能要几分钟，
超时给到 10 分钟以上。`CLOUDFLARE_API_TOKEN` 从环境里的 secret 取（不打印）。

部署后自检一次：

```bash
curl -sS -m 60 -A 'Mozilla/5.0' -X POST \
  -H "X-Dex-Token: $(cat /workspace/.tooling/secrets/INGEST_TOKEN)" \
  https://pokemon-dex-ingest.pages.dev/ping
```

Expected: `{"ok":true,"serverTime":"...","source":"pokemon-dex-ingest"}`
（token 不回显到终端输出里 —— 用 `$(cat ...)` 而不是 echo）

- [ ] **Step 8: 把 main 推上去**（Task 2 的客户端要连这个端点）

```bash
git fetch origin main && git rebase origin/main
# 沙箱 → GitHub 的 TLS 会抖 ⇒ 重试 8 次
for i in $(seq 1 8); do
  git -c http.version=HTTP/1.1 push origin HEAD:main && break
  sleep 7
done
```

---

### Task 2: 三个子页的「自检链路」按钮 + 两段状态文案

**Files:**
- Modify: `site/pomodoro/app.js`（`pingLink` / `submitOkMsg` / `submitFailMsg` + 按钮回调 + `sw.js?v=4`）
- Modify: `site/pomodoro/index.html`（按钮 + `app.js?v=3`）
- Modify: `site/pomodoro/sw.js`（`pomodoro-shell-v3` → `-v4`）
- Modify: `site/words/app.js`（同样三个函数 + 按钮回调 + 成功/失败文案）
- Modify: `site/words/index.html`（按钮 + `app.js?v=3`）
- Modify: `site/koreader/app.js`（同样三个函数 + 按钮回调 + 成功/失败文案）
- Modify: `site/koreader/index.html`（按钮 + `app.js?v=3`）
- Test: `tests/test_ingest_drift.py`（`SHARED_FUNCTIONS` 加三个新函数）
- Test: `tests/test_worker_client.py`（node 探针：ping 成功 / 凭证不对 / 网络不通 / 通道没开）
- Test: `tests/test_pomodoro_selfcheck.py`（新建：浏览器里点「自检链路」按钮）

**Interfaces:**
- Consumes: Task 1 的 `POST /ping`（地址 = `ingest.url` 的 origin + `/ping`；token = `ingest.token`）
- Produces:
  - `async function pingLink() -> {ok: boolean, kind: string, message: string, status?: number, elapsedMs?: number, serverTime?: string}`
    （`kind`：`ok` / `off` / `client` / `network` / `auth` / `busy` / `server`）
  - `function submitOkMsg(days, receipt) -> string`
  - `function submitFailMsg(err, saved) -> string`
  - 三页各有一个 `<button class="btn mini" id="btnPing">自检链路</button>`

- [ ] **Step 1: 先让防漂移测试红（把三个新函数加进共享清单）**

在 `tests/test_ingest_drift.py` 的 `SHARED_FUNCTIONS` 列表里，`"flushMsg",` 那一行**之后**插入：

```python
    "pingLink",
    "submitOkMsg",
    "submitFailMsg",
```

Run: `python3 -B -m tests.test_ingest_drift 2>&1 | tail -5`
Expected: FAIL（`test_every_shared_function_exists_on_every_page` 报「pomodoro 页里没有 `pingLink`」——
三页都还没写 ⇒ 抠不出来会先报「没有这个函数」）

- [ ] **Step 2: 在 `site/pomodoro/app.js` 写三个共享函数**

放在 `function flushMsg(...)` 函数**之后**（三个子页里这个函数的相对位置保持一致，
虽然防漂移测试只看函数体，但排版一致更好读）：

```js
/**
 * 链路自检：问一声接收端「你还在吗」——**不进队列、不碰账本**。
 *
 * ★ 为什么要有它：交上去之后，账本要等 cron（最多 3 小时）才动 ⇒ 中间那段是静默的。
 *   自检先证明「客户端 → 接收端」这一段通不通，别把时间浪费在跑满 25 分钟上。
 * ★ 三页逐字相同（tests/test_ingest_drift.py 盯着）⇒ 措辞也放在这里。
 * @returns {Promise<{ok: boolean, kind: string, message: string}>}
 */
async function pingLink() {
  if (!ingestAvailable()) {
    return { ok: false, kind: 'off', message: '通道没开（走 GitHub 老办法），不用自检' };
  }
  let url = '';
  try {
    const u = new URL(String(INGEST.url || ''));
    u.pathname = '/ping';
    url = u.toString();
  } catch (e) {
    return { ok: false, kind: 'client', message: '通道地址不对 · 先别交报告' };
  }
  const startedAt = Date.now();
  let resp = null;
  let text = '';
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'X-Dex-Token': INGEST.token || '' },
    });
    text = await resp.text();
  } catch (e) {
    return {
      ok: false, kind: 'network', elapsedMs: Date.now() - startedAt,
      message: '链路不通（网络）· 先别交报告',
    };
  }
  const elapsedMs = Date.now() - startedAt;
  if (!resp.ok) {
    const kind = (resp.status === 401 || resp.status === 403) ? 'auth'
      : (resp.status === 429 ? 'busy'
        : (resp.status >= 400 && resp.status < 500 ? 'client' : 'server'));
    return {
      ok: false, kind: kind, status: resp.status, elapsedMs: elapsedMs,
      message: '链路不通（' + kind + '）· 先别交报告',
    };
  }
  let serverTime = '';
  try {
    const d = JSON.parse(text || '{}');
    serverTime = String(d.serverTime || '');
  } catch (e) { /* 解析不了就当没有 —— 反正是通的 */ }
  return {
    ok: true, kind: 'ok', status: resp.status, elapsedMs: elapsedMs,
    serverTime: serverTime, message: '链路通 ✓ 服务端收到',
  };
}

/**
 * 交上去之后的那句话：**说清「已收」与「已结算」是两件事**。
 * @param {number} days 交上去的天数
 * @param {string} receipt 回执（#xxxx · HH:MM）
 * @returns {string}
 */
function submitOkMsg(days, receipt) {
  return '已收进服务端 ✓ ' + days + ' 天 · ' + (receipt || '') +
    ' · 额度等下一轮结算（最多约 3 小时）';
}

/**
 * 没交上去时的那句话：**她要知道量还在本机**（存住了 ⇒ 下次自动补发；没存住 ⇒ 走老办法）。
 * @param {*} err 失败对象
 * @param {boolean} saved 量有没有存进本机待发队列
 * @returns {string}
 */
function submitFailMsg(err, saved) {
  const why = (err && err.message) ? err.message : '未知原因';
  return '暂时交不上去（' + why + '）—— ' +
    (saved ? '已存着，下次打开自动补发。'
           : '没存住（这台设备的浏览器不让存），请用下面的「用 GitHub 提交（老办法）」交上去。');
}
```

- [ ] **Step 3: 把同样三个函数搬到另外两页（只改配置变量名）**

`site/words/app.js` 与 `site/koreader/app.js`：
- 函数体**逐字相同**，只把 `INGEST.url` / `INGEST.token` 换成 `state.ingest.url` / `state.ingest.token`
  （防漂移测试会把 `state.ingest` 归一化成 `INGEST` ⇒ 两边必须这么写）

★ 记数页与 KOReader 落地页**没有 `toast()`**，只有 `setResult(text)` ⇒ 按钮回调用 `setResult`。

- [ ] **Step 4: 防漂移测试转绿**

Run: `python3 -B -m tests.test_ingest_drift 2>&1 | tail -5`
Expected: `OK`

- [ ] **Step 5: 写客户端行为测试（node 探针）**

在 `tests/test_worker_client.py` 的背单词页探针（`WORDS_NODE_PROBE`）里，`obs.hangingBody = hangResult;` **之后**插入：

```js
  /* ---- 链路自检：通 / 凭证不对 / 网络不通 / 通道没开 ---- */
  reset();
  api.state.ingest = { url: 'https://worker.example/ingest', token: 'tok-abc', enabled: true };
  fetchImpl = function (url, opts) {
    fetchCalls.push({ url: String(url), options: opts || {} });
    return okResponse({ ok: true, serverTime: '2026-12-01T12:34:56.000Z' });
  };
  const pingOk = await api.pingLink();
  obs.ping = {
    ok: pingOk.ok, kind: pingOk.kind, message: pingOk.message,
    url: fetchCalls.length ? fetchCalls[0].url : '',
    token: fetchCalls.length ? (fetchCalls[0].options.headers || {})['X-Dex-Token'] : '',
  };

  reset();
  api.state.ingest = { url: 'https://worker.example/ingest', token: 'bad', enabled: true };
  fetchImpl = function () {
    return Promise.resolve({
      ok: false, status: 401,
      text: function () { return Promise.resolve('{"ok":false,"error":"凭证不对"}'); },
    });
  };
  const pingAuth = await api.pingLink();
  obs.pingAuth = { ok: pingAuth.ok, kind: pingAuth.kind, message: pingAuth.message };

  reset();
  api.state.ingest = { url: 'https://worker.example/ingest', token: 'tok-abc', enabled: true };
  fetchImpl = function () { throw new Error('连不上'); };
  const pingNet = await api.pingLink();
  obs.pingNet = { ok: pingNet.ok, kind: pingNet.kind, message: pingNet.message };

  reset();
  api.state.ingest = null;
  const pingOff = await api.pingLink();
  obs.pingOff = { ok: pingOff.ok, kind: pingOff.kind, message: pingOff.message };
```

★ 背单词页的 `API` 导出里要加上 `pingLink`（否则 node 探针拿不到）：

```js
    postIngest, ingestAvailable, flushPending, doSubmit, pingLink,
```

在 `tests/test_worker_client.py` 的 `WordsIngestBehaviorTest` 里加三条测试：

```python
    def test_the_self_check_reaches_the_server(self):
        """★ 自检要真的打到接收端的 /ping，并带上凭证。"""
        p = self.obs.get("ping") or {}
        self.assertTrue(p.get("ok"), "自检应该成功：%r" % (p,))
        self.assertEqual(p.get("kind"), "ok")
        self.assertIn("链路通", p.get("message") or "")
        self.assertEqual(p.get("url"), "https://worker.example/ping",
                         "自检要打 /ping，不是 /ingest")
        self.assertEqual(p.get("token"), "tok-abc", "自检要带凭证")

    def test_the_self_check_says_why_it_failed(self):
        """凭证不对 / 网络不通 / 通道没开 ⇒ 三种都说清楚，不静默。"""
        auth = self.obs.get("pingAuth") or {}
        self.assertFalse(auth.get("ok"))
        self.assertEqual(auth.get("kind"), "auth")
        self.assertIn("先别交报告", auth.get("message") or "")
        net = self.obs.get("pingNet") or {}
        self.assertEqual(net.get("kind"), "network")
        off = self.obs.get("pingOff") or {}
        self.assertEqual(off.get("kind"), "off")
```

- [ ] **Step 6: 写浏览器用例（番茄钟页点「自检链路」）**

新建 `tests/test_pomodoro_selfcheck.py`：

```python
"""番茄钟页的「自检链路」按钮（真实浏览器 + Playwright）。

跑法：
    python3 -B -m tests.test_pomodoro_selfcheck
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
CHROME = browser_path.chromium_path()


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
```

★ 预检（OPTIONS）也要拦 —— 跨源 POST 带 `X-Dex-Token` 会先发预检；
  上面 `_ping_route` 已经把 OPTIONS 一并接住了（浏览器仍会做 CORS 检查 ⇒ 响应里必须带
  `Access-Control-Allow-Origin`）。

- [ ] **Step 7: 跑这三个测试确认绿**

Run: `python3 -B -m tests.test_worker_client 2>&1 | tail -5 && python3 -B -m tests.test_ingest_drift 2>&1 | tail -3 && python3 -B -m tests.test_pomodoro_selfcheck 2>&1 | tail -5`
Expected: 三个都 `OK`

- [ ] **Step 8: 三个页面加按钮 + 接线**

`site/pomodoro/index.html`：把

```html
          <button class="btn mini" id="btnSync">同步到图鉴</button>
```

改成

```html
          <button class="btn mini" id="btnSync">同步到图鉴</button>
          <button class="btn mini" id="btnPing" type="button">自检链路</button>
```

`site/pomodoro/app.js`：在 `$('#btnSync').onclick = doSync;` **之后**加

```js
  $('#btnPing').onclick = function () {
    pingLink().then(function (r) {
      toast(r.message, 4200);
    });
  };
```

`site/words/index.html` 与 `site/koreader/index.html`：把

```html
  <button class="btn" id="submitBtn" type="button"
```

改成

```html
  <button class="btn mini" id="btnPing" type="button">自检链路</button>
  <button class="btn" id="submitBtn" type="button"
```

（按钮放在「交上去」**前面**，两个页面结构一样）

`site/words/app.js` 与 `site/koreader/app.js`：在各自 `submitBtn` 的 onclick 绑定**之后**加

```js
  $('#btnPing').onclick = function () {
    pingLink().then(function (r) {
      setResult(r.message);
    });
  };
```

- [ ] **Step 9: 两段状态文案（交上去的那句 + 失败的那句）**

三个页面现在的成功句分别是：

- 番茄钟页 `site/pomodoro/app.js`：`toast('已记录 ' + Object.keys(days).length + ' 天 · ' + data.receipt, 4200);`
- 记数页 `site/words/app.js`：`setResult('已记录 ✓ ' + data.receipt);`
- KOReader 页 `site/koreader/app.js`：`setResult('已记录 ✓ ' + data.receipt);`

**逐字换成**：

- 番茄钟页：

```js
    toast(submitOkMsg(Object.keys(days).length, data.receipt), 4600);
```

- 记数页与 KOReader 页：

```js
      setResult(submitOkMsg(Object.keys(days).length, data.receipt));
```

三个页面现在的失败句都是这一段（措辞一样，只是番茄钟页在 `catch` 里）：

```js
      setResult('暂时交不上去（' + (err && err.message ? err.message : '未知原因') + '）—— ' +
        (saved ? '已存着，下次打开自动补发。'
               : '没存住（这台设备的浏览器不让存），请用下面的「用 GitHub 提交（老办法）」交上去。'));
```

**逐字换成**（把「量还在本机」这句收进共享函数，三页措辞保证一致）：

```js
      setResult(submitFailMsg(err, saved));
```

★ **同步框里加一行「已交上去」**（番茄钟页 `renderSync()` 的 html 里，`上次同步` 那段**之前**插入）：

```js
  if (S().lastSyncAt) {
    const at = new Date(S().lastSyncAt);
    // ★ 按**北京时间**显示（和服务端同一个口径）
    const cs = new Date(at.getTime() + 8 * 3600 * 1000);
    html += '<br><span class="lit">上次同步：' +
      (cs.getUTCMonth() + 1) + '-' + pad(cs.getUTCDate()) + ' ' +
      pad(cs.getUTCHours()) + ':' + pad(cs.getUTCMinutes()) + '</span>';
    html += '<br><span class="lit">今天的 ' + t.minutes + ' 分钟 = <b>' + credits +
      '</b> 个额度（已交上去 ✓）· 掉一只要凑满 2 个额度</span>';
  }
```

（`t.minutes` / `credits` 已经在 `renderSync()` 里算好了。）

- [ ] **Step 10: bump 版本号（三页 + 番茄钟的 SW）**

- `site/pomodoro/index.html`：`app.js?v=2` → `app.js?v=3`
- `site/words/index.html`：`app.js?v=2` → `app.js?v=3`
- `site/koreader/index.html`：`app.js?v=2` → `app.js?v=3`
- `site/pomodoro/sw.js`：`const CACHE = 'pomodoro-shell-v3';` → `'pomodoro-shell-v4';`
- `site/pomodoro/app.js`：`navigator.serviceWorker.register('sw.js?v=3')` → `?v=4`

Run: `python3 -B -m tests.test_worker_client 2>&1 | tail -5`
Expected: `OK`（`ScriptVersionGuardTest` 会检查 SW 的版本与页面一致）

- [ ] **Step 11: 跑全量测试**

Run: `python3 -B run_tests.py 2>&1 | tail -5`
Expected: `OK`（零 skip）

- [ ] **Step 12: 提交 + 推 + 发布站点**

```bash
git add site/pomodoro/app.js site/pomodoro/index.html site/pomodoro/sw.js \
        site/words/app.js site/words/index.html \
        site/koreader/app.js site/koreader/index.html \
        tests/test_ingest_drift.py tests/test_worker_client.py \
        tests/test_pomodoro_selfcheck.py
git commit -m "feat(三个子页): 加「自检链路」按钮，并把「已收 / 待结算」说清楚"
git fetch origin main && git rebase origin/main
for i in $(seq 1 8); do git -c http.version=HTTP/1.1 push origin HEAD:main && break; sleep 7; done
bash scripts/deploy.sh
```

---

### Task 3: `scripts/notify.py` 加「结算进度邮件」

**Files:**
- Modify: `scripts/notify.py`（`should_send_progress` / `build_progress_email` / `_source_lines` / `main()` 里的分支 / `load_state` 的默认键）
- Test: `tests/test_notify.py`

**Interfaces:**
- Consumes: `data/dex.json` 的 `today.credit` / `today.perAward` / `today.sources` / `streak` / `collected`
- Produces:
  - `should_send_progress(credit, per_award, awarded_today, now, warned_today) -> bool`
  - `build_progress_email(credit, per_award, streak, sources) -> tuple[str, str]`
  - `data/notify_state.json` 新增键 `progress: {"YYYY-MM-DD": true}`

- [ ] **Step 1: 写失败的测试**

在 `tests/test_notify.py` 里加一个类（放在文件末尾的 `if __name__ == "__main__":` 之前）：

```python
class ProgressEmailTest(unittest.TestCase):
    """★ 「今天攒到额度了但没抽到」也要通知她 —— 那是投递后唯一的回音。"""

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
```

★ 该文件已经 `import datetime` 且 `from scripts import notify` ⇒ **不用再加 import**。

- [ ] **Step 2: 跑测试确认它红**

Run: `python3 -B -m tests.test_notify 2>&1 | tail -8`
Expected: FAIL（`AttributeError: module 'scripts.notify' has no attribute 'should_send_progress'`）

- [ ] **Step 3: 实现判定与邮件**

在 `scripts/notify.py` 的 `should_warn_streak` 函数**之后**插入：

```python
def should_send_progress(credit: int, per_award: int, awarded_today: bool,
                         now: datetime.datetime, warned_today: bool) -> bool:
    """今天要不要发「今天攒到几个额度了」这封进度邮件。

    四条全满足才发：
    - 今天已经有额度（credit >= 1）—— 没有额度就没有进度可说；
    - **今天还没抽到宝可梦** —— 抽到过就有收服邮件了，不重复打扰；
    - 北京时间已经 >= 21:00（她晚上读书/背词时提醒最有用）；
    - 今天还没发过进度邮件（一天最多一封）。
    """
    if warned_today:
        return False
    if int(credit or 0) < 1:
        return False
    if awarded_today:
        return False
    if now.hour < WARN_HOUR:
        return False
    return True


def _source_lines(sources: dict) -> list[str]:
    """今天的量写成「微信读书 1786 秒 / 番茄钟 25 分钟」。"""
    try:
        with open(REGISTRY_PATH, encoding="utf-8") as f:
            reg = json.load(f)
    except (OSError, ValueError):
        reg = {}
    out = []
    for sid, amount in (sources or {}).items():
        src = (reg.get("sources") or {}).get(sid) or {}
        try:
            v = int(amount)
        except (TypeError, ValueError):
            continue
        if v <= 0:
            continue
        out.append("%s %d %s" % (src.get("name") or sid, v, src.get("unit") or ""))
    return out


def build_progress_email(credit: int, per_award: int, streak: int,
                         sources: dict) -> tuple[str, str]:
    """进度邮件：今天攒到几个额度、还差几个掉一只。"""
    credit = int(credit or 0)
    per_award = int(per_award or 2)
    missing = max(0, per_award - credit)
    subject = "训练家图鉴 · 今天 %d/%d 个额度" % (credit, per_award)
    lines = _source_lines(sources)
    body = "今天已经攒到 <b>%d</b> 个额度" % credit
    if lines:
        body += "（%s）" % "、".join(lines)
    body += "。"
    if missing > 0:
        body += "<br/>还差 <b>%d</b> 个额度就掉 1 只宝可梦。" % missing
    else:
        body += "<br/>额度已经够了。"
    body += "<br/><b>%d 天连读</b>。" % int(streak or 0)
    body += ('<br/><span style="color:#9a8d80;font-size:13px;">'
             '没到 %d 个额度就没有宝可梦，也没有惩罚 —— 明天照样能重新开始。</span>'
             % per_award)
    html = (
        '<div style="%s">'
        '<div style="font-size:18px;font-weight:700;">今天的进度</div>'
        '<div style="font-size:14px;margin-top:10px;line-height:1.7;">%s</div>'
        '<a href="%s" style="display:inline-block;margin-top:14px;background:#c8623a;'
        'color:#fffdf8;padding:10px 22px;border-radius:999px;text-decoration:none;'
        'font-size:14px;font-weight:600;">去图鉴</a>'
        '</div></div>'
    ) % (_MAIL_CSS, body, SITE_URL)
    return (subject, html)
```

★ `_MAIL_CSS` 是 `scripts/notify.py` 里现成的样式常量（`build_streak_email` 在用）⇒ 直接复用。

★ 在 `scripts/notify.py` 顶部常量区（`STATE_PATH = "data/notify_state.json"` 那一行**之后**）加：

```python
REGISTRY_PATH = "data/sources.json"
```

- [ ] **Step 4: 在 `main()` 里接上规则**

在 `scripts/notify.py` 的 `main()` 里，「连读快断了」那一段**之前**插入：

```python
    # ---- 今天的进度（额度有了、但今天还没抽到 ⇒ 说一声） ----
    progress_state = state.get("progress") or {}
    warned_progress = bool(progress_state.get(today))
    awarded_today = any(str(c.get("date") or "") == today
                         for c in (dex.get("collected") or []))
    credit = int((dex.get("today") or {}).get("credit") or 0)
    per_award = int((dex.get("today") or {}).get("perAward") or 2)
    if should_send_progress(credit, per_award, awarded_today, now, warned_progress):
        subject, html = build_progress_email(
            credit, per_award, int(dex.get("streak") or 0),
            (dex.get("today") or {}).get("sources") or {})
        if sender(subject, html):
            state.setdefault("progress", {})[today] = True
            sent.append(subject)
        else:
            skipped.append(subject)
```

★ `load_state()` 里加默认键（不然老状态文件没有 `progress`）：

```python
    data.setdefault("awarded", [])
    data.setdefault("streak", {})
    data.setdefault("progress", {})
```

- [ ] **Step 5: 跑测试确认它绿**

Run: `python3 -B -m tests.test_notify 2>&1 | tail -5`
Expected: `OK`

- [ ] **Step 6: 跑全量测试**

Run: `python3 -B run_tests.py 2>&1 | tail -5`
Expected: `OK`（零 skip）

- [ ] **Step 7: 提交 + 推**

```bash
git add scripts/notify.py tests/test_notify.py
git commit -m "feat(notify): 加「结算进度邮件」—— 额度有了但没抽到也说一声"
git fetch origin main && git rebase origin/main
for i in $(seq 1 8); do git -c http.version=HTTP/1.1 push origin HEAD:main && break; sleep 7; done
```

---

### Task 4: 文档 + 真机跑通验收

**Files:**
- Modify: `README.md`（加一节「投递链路自证」）
- Modify: `docs/ops/cron-notes.md`（记下 `/ping` 端点与验收结果）
- Modify: `docs/ops/cron-prompt-new-session.txt`（**只在 cron 需要知道新端点时**才动 —— 它不需要，cron 用的是 `/pull`）

**Interfaces:**
- Consumes: Task 1/2/3 的成果
- Produces: 她能照着做的验收清单（设计文档 §9）

- [ ] **Step 1: README 加一节**

在 README 里讲投递通道的那一节后面，加：

```markdown
### 投递链路自证

交上去之后，**账本要等 cron（最多约 3 小时）才动** —— 中间那段是静默的。
三件事让这段不再「猜」：

- **自检链路**：三个子页都有「自检链路」按钮 ⇒ 10 秒内知道能不能交上去
  （它打 `POST {接收端}/ping`，**不进队列、不碰账本**）
- **两段状态说清楚**：交上去的提示写明「已收进服务端 ✓ #xxxx · 额度等下一轮结算」
- **结算进度邮件**：今天攒到 1 个额度但还没抽到 ⇒ 当天发一封进度邮件（一天最多一封）

诊断模式：网址后面加 `?diag=1`（或 `#diag`）⇒ 页面上能看到每一次请求的
payload / 耗时 / 状态码 / 响应体。
```

- [ ] **Step 2: 运维文档记下新端点**

在 `docs/ops/cron-notes.md` 末尾追加：

```markdown
## ★ 链路自检端点（2026-12-01）

`POST https://pokemon-dex-ingest.pages.dev/ping`（`X-Dex-Token`）：
**只回声，不进队列、不碰账本** ⇒ 客户端用它 10 秒验通链路。
- 200 `{"ok":true,"serverTime":"...","source":"pokemon-dex-ingest"}`
- 401 凭证不对 / 503 队列存储没绑定

cron **不用**这个端点（cron 用的是 `/pull`）。

### ★ 已知取舍：客户端可以自报任意投入量

番茄钟页的快捷按钮（+10/+20/+50）能手动加分钟 ⇒ 理论上能手动凑出额度换宝可梦。
根因是架构本身：客户端只报量，服务端没法验证「这 25 分钟是不是真跑出来的」
（要验证就得给客户端发签名密钥，复杂度与收益不成比例）。

**本轮不处理，也不新增任何放大它的入口**（不加「+5」按钮）⇒ 取舍权在姜来手里。
```

- [ ] **Step 3: 真机验收（她做，第 2/3/5 步；我做第 1/4 步）**

| # | 谁 | 做什么 | 看到什么算过 |
|---|---|---|---|
| 1 | 我 | `curl` 打一次 `/ping` | `{"ok":true,...}` |
| 2 | 她 | 开 `https://lilia-shound.github.io/pokemon-dex/pomodoro/` → 点「自检链路」 | 「链路通 ✓ 服务端收到」 |
| 3 | 她 | 跑一轮 25 分钟番茄钟 → 点「同步到图鉴」 | toast「已收进服务端 ✓ #xxxx · HH:MM · 额度等下一轮结算」 |
| 4 | 我 | 盯下一轮 cron | 队列被拉走；`data/dex.json` 里当天的 `pom` = 25；`today.credit` 从 0 变 1 |
| 5 | 她 | 刷新图鉴页 | 「今日额度」面板出现「番茄钟 25 分钟 · 1 个额度」 |

★ 第 4 步的观测命令（**不要用 `/pull`** —— 它会消费队列，cron 就拉不到了）：

```bash
cd /workspace/pokemon-reading-dex
git fetch origin main && git rebase origin/main
python3 -c "
import json
d=json.load(open('data/dex.json'))
print('today', json.dumps(d['today'], ensure_ascii=False))
print('ledger', json.dumps(d['ledger'].get('2026-12-01'), ensure_ascii=False))
"
```

- [ ] **Step 4: 提交 + 推 + 发布**

```bash
git add README.md docs/ops/cron-notes.md
git commit -m "docs: 记下链路自检端点与真机验收清单"
git fetch origin main && git rebase origin/main
for i in $(seq 1 8); do git -c http.version=HTTP/1.1 push origin HEAD:main && break; sleep 7; done
bash scripts/deploy.sh
```

---

## 收尾自查

- [ ] `python3 -B run_tests.py` 全绿**且** `python3 scripts/check_no_skipped.py <日志>` 说「没跳过」
- [ ] `bash scripts/deploy.sh` 跑完，线上 `https://lilia-shound.github.io/pokemon-dex/pomodoro/` 能看到「自检链路」按钮
- [ ] 线上 `site/words/app.js` 与 `site/koreader/app.js` 也是 `?v=3`（旧 `?v=2` 会被 CDN 缓存住）
- [ ] 真机五步全部通过（§Task 4 Step 3 的表）
