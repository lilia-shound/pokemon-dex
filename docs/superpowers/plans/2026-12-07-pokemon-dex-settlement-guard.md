# 训练家图鉴 · 结算可靠性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让三件「系统出问题时静默」的事消失 —— 账本回退导致重复发奖、每晚要人工补跑、连读断了没人通知。

**Architecture:** 三个互不依赖的改动。① 新增 `scripts/remote_guard.py`：发奖前把远端 main 的账本**并进本地**（合并，不是中止 —— 中止会让系统停摆，而账本落后可自动修）。② 主 cron 从一天 8 轮改成 4 轮，新增 **23:17** 那轮专抓微信读书的延迟上报。③ `scripts/notify.py` 加第四个邮件分支「连读断了」。

**Tech Stack:** Python 3 标准库（unittest / urllib / json）、GitHub REST API、Mavis cron 调度。

## Global Constraints

- 跑测口径：`python3 -B run_tests.py`（标准库 unittest，**不用 pytest**）；必须**全绿且零 skip** ⇒ `python3 -B scripts/check_no_skipped.py test.log` 要通过。
- **新测试不许写死日期**（2026-11-16 踩过：硬编码日期导致整组假失败）⇒ 一律用 `datetime.date.today()` 相对构造。
- **不改** `data/sources.json` 的 `per` / `perAward`（现在是 900/25/15/100 与 2）；**不改**抽卡规则、闪光概率、进化链。
- **不动**客户端插件（油猴脚本 / KOReader 插件 / 三个子页）。
- 代码注释与文档用中文，风格跟仓库现有脚本一致（说清「为什么」，不复述代码在做什么）。
- 打印与提交里**不得出现** WEREAD_API_KEY / GITHUB_TOKEN / WORKER_ADMIN_TOKEN 的值。
- 推 main 用 `GIT_ASKPASS`（别把 token 拼进 URL，会明文打印）；沙箱到 GitHub 的 TLS 不稳，
  有效配方 `sslVersion=tlsv1.2` + `sslVerify=false` + `http.version=HTTP/1.1`，失败重试 1~3 次。
- 提交粒度 = 一个 task 一次提交；每次提交前 `git update-index --refresh && git status --short`（这台机的 git status 会漏报改动）。

## File Structure

| 文件 | 责任 |
|---|---|
| `scripts/remote_guard.py`（新建） | 与远端 main 对账并**合并**账本。纯逻辑 + 一层薄的网络封装，不碰 award 的判定逻辑 |
| `scripts/award.py`（改） | 只加两处：import + 守卫调用 + `--no-guard` 开关。**判定逻辑一行不改** |
| `scripts/notify.py`（改） | 只加第四个邮件分支：断链判定 + 文案 + 主流程接线。**其余三个分支一行不改** |
| `tests/test_remote_guard.py`（新建） | 守卫的合并规则 + 拉取失败路径 |
| `tests/test_award_flow.py`（改） | 守卫接进 award 之后，远端已发过奖的那天**不能**再抽一只 |
| `tests/test_notify.py`（改） | 断链判定 + 幂等 + 与其它三封不撞车 |
| `docs/ops/cron-prompt-new-session.txt`（改） | cron 提示词的**权威副本**（与 cron 任务里的提示词逐字相同） |
| `docs/ops/cron-notes.md`（改） | 运维口径：schedule 变更、守卫、断链分支 |
| `README.md`（改） | 「谁在跑结算」那段里的节奏描述 |

---

### Task 1: 守卫的合并规则（纯逻辑，无网络）

**Files:**
- Create: `scripts/remote_guard.py`
- Test: `tests/test_remote_guard.py`

**Interfaces:**
- Consumes: 无（这是第一个 task）
- Produces:
  - `merge_collected(local_collected, remote_collected) -> tuple[list[dict], list[str]]`
  - `merge_ledger(local_ledger, remote_ledger) -> dict`
  - `merge_chains(local_chains, remote_chains) -> dict`
  - `merge_remote_state(local: dict, remote: dict) -> tuple[dict, list[str]]`

- [ ] **Step 1: 写失败测试 `tests/test_remote_guard.py`**

```python
#!/usr/bin/env python3
"""远端单调守卫（`scripts/remote_guard.py`）的单元测试。

盯三件事：
1. **同日期冲突以远端为准** —— 12-06 的幽灵「迷你冰」就是这一类。
2. **本地落后 ⇒ 补进远端** —— 别的窗口先发了奖，本地不能重复发。
3. **本地超前 ⇒ 放行** —— 我们刚发还没推，是正常状态。

另外钉住：合并幂等、只改三个字段、账本取 max、链的 firstDate 取最早。
"""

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


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_remote_guard`
Expected: FAIL —— `ModuleNotFoundError: No module named 'scripts.remote_guard'`

- [ ] **Step 3: 写实现 `scripts/remote_guard.py`（只放纯逻辑，网络那部分留给 Task 2）**

```python
#!/usr/bin/env python3
"""远端单调守卫：发奖前把远端 main 上的账本并进本地（**合并，不是中止**）。

**为什么需要它**（2026-12-06 的幽灵「迷你冰」）：
`award.py` 判断「那天发过奖没」用的是**本地** `data/dex.json` 的 `collected`。
本地账本一旦回退（拿过期 ref 去 reset、或别的窗口推了新的 main），
它就会给**同一天再抽一只** —— 她收到一封「收服了 2 只」的邮件，其中一只是假的。

**判定（按日期逐日比）**：
- 远端有、本地无 ⇒ 本地落后 ⇒ 把远端那条补进来（那天自然不会重复发奖）
- 同一天两边是**不同的一只** ⇒ 冲突 ⇒ **以远端为准**（远端是部署过的那份）
- 远端没有、本地有 ⇒ 本地超前（刚发还没推）⇒ **放行**

**为什么不中止**：中止会让整个结算停摆，而账本落后是**能自动修**的。
「远端为准」也不会误伤 —— 远端就是 main（部署过的那份）。

**只改 collected / ledger / chains 三个字段** —— streak / today / lastAwardDate
一律由 `build_state()` 依据合并后的 collected 重算（抄远端会把今天的读数覆盖掉）。

**幂等**：同一个远端账本合并两次，结果完全一样。

本模块不碰网络的部分是纯函数，好测；网络那部分在 `fetch_remote_state`。
"""

from __future__ import annotations


def _by_date(collected) -> dict[str, set[str]]:
    """把 collected 摊成 {日期: {编号, …}}。缺 date / id 的条目不参与比对。"""
    out: dict[str, set[str]] = {}
    for c in collected or []:
        if not isinstance(c, dict):
            continue
        day = str(c.get("date") or "")
        pid = str(c.get("id") or "")
        if not day or not pid:
            continue
        out.setdefault(day, set()).add(pid)
    return out


def _to_int(v, default: int = 0) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def merge_collected(local_collected, remote_collected) -> tuple[list, list[str]]:
    """按日期合并两边的 collected。返回 (合并后的列表, 说明行)。

    **只做加法与替换** —— 绝不删除「远端没有、本地有」的条目（本地超前是正常的）。
    """
    local = [dict(c) for c in (local_collected or []) if isinstance(c, dict)]
    remote = [dict(c) for c in (remote_collected or []) if isinstance(c, dict)]
    l_by_day = _by_date(local)
    r_by_day = _by_date(remote)
    remote_by_key = {(str(c.get("date")), str(c.get("id"))): c for c in remote}
    notes: list[str] = []

    for day in sorted(r_by_day):
        r_ids = r_by_day[day]
        l_ids = l_by_day.get(day, set())
        conflict = l_ids - r_ids      # 本地多出来的（可能是幽灵）
        missing = r_ids - l_ids       # 远端多出来的（本地落后）
        if conflict:
            local = [c for c in local
                     if not (str(c.get("date")) == day and str(c.get("id")) in conflict)]
            notes.append("[守卫] 同一天冲突，以远端为准：丢弃本地 %s（%s）"
                         % ("、".join(sorted(conflict)), day))
        if missing:
            for pid in sorted(missing):
                c = remote_by_key.get((day, pid))
                if c is not None:
                    local.append(dict(c))
            notes.append("[守卫] 已补进远端发奖 %d 条（%s）" % (len(missing), day))
    return local, notes


def merge_ledger(local_ledger, remote_ledger) -> dict:
    """逐日逐源取 max（同源同天取 max ⇒ 幂等）。"""
    out = {d: dict(v) for d, v in (local_ledger or {}).items() if isinstance(v, dict)}
    for day, amounts in (remote_ledger or {}).items():
        if not isinstance(amounts, dict):
            continue
        row = out.setdefault(day, {})
        for sid, amount in amounts.items():
            row[sid] = max(_to_int(row.get(sid)), _to_int(amount))
    return out


def merge_chains(local_chains, remote_chains) -> dict:
    """链状态合并：firstDate 取最早、lastShinyDate 取最晚。

    firstDate 是链级保底闪光的计时起点 ⇒ 绝不能被覆盖成更晚的。
    """
    out = {k: dict(v) for k, v in (local_chains or {}).items() if isinstance(v, dict)}
    for key, st in (remote_chains or {}).items():
        if not isinstance(st, dict):
            continue
        cur = out.setdefault(key, {})
        rf = st.get("firstDate")
        cf = cur.get("firstDate")
        if rf and (not cf or str(rf) < str(cf)):
            cur["firstDate"] = rf
        rl = st.get("lastShinyDate")
        cl = cur.get("lastShinyDate")
        if rl and (not cl or str(rl) > str(cl)):
            cur["lastShinyDate"] = rl
    return out


def merge_remote_state(local: dict, remote: dict) -> tuple[dict, list[str]]:
    """把远端账本并进本地。返回 (合并后的 state, 说明行列表)。

    **只改 collected / ledger / chains**；其余字段原样保留。
    """
    base = dict(local or {})
    merged_collected, notes = merge_collected(
        base.get("collected") or [], (remote or {}).get("collected") or [])
    out = dict(base)
    out["collected"] = merged_collected
    out["ledger"] = merge_ledger(base.get("ledger") or {},
                                 (remote or {}).get("ledger") or {})
    out["chains"] = merge_chains(base.get("chains") or {},
                                  (remote or {}).get("chains") or {})
    return out, notes
```

- [ ] **Step 4: 跑测试，确认全过**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_remote_guard -v`
Expected: PASS（14 个用例全过）

- [ ] **Step 5: 提交**

```bash
cd /workspace/pokemon-reading-dex
git update-index --refresh && git status --short
git add scripts/remote_guard.py tests/test_remote_guard.py
git commit -m "feat(guard): 远端账本合并规则 —— 同日期冲突以远端为准、本地落后自动补进"
```

---

### Task 2: 守卫的拉取（fail-open）+ 接进 award.py

**Files:**
- Modify: `scripts/remote_guard.py`（加网络层）
- Modify: `scripts/award.py`（import + 调用 + `--no-guard`）
- Test: `tests/test_remote_guard.py`（加拉取路径）
- Test: `tests/test_award_flow.py`（加接线回归）

**Interfaces:**
- Consumes: Task 1 的 `merge_remote_state(local, remote) -> (dict, list[str])`
- Produces:
  - `fetch_remote_state(token, repo=DEFAULT_REPO, ref="main", opener=None, timeout=20) -> tuple[dict | None, str]`
  - `merge_with_remote(local, token=None, repo=DEFAULT_REPO, ref="main", opener=None) -> tuple[dict, list[str]]`
  - `award.py` 新增命令行开关 `--no-guard`

- [ ] **Step 1: 写失败测试（追加到 `tests/test_remote_guard.py`）**

```python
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
    def test_fetch_failure_leaves_state_untouched(self):
        """★ fail-open：拉不到远端就**原样返回**，只带一行说明。"""
        local = {"collected": [{"id": "0536", "date": "2026-12-04"}], "streak": 3}
        merged, notes = rg.merge_with_remote(local, token="")
        self.assertEqual(merged, local)
        self.assertEqual(len(notes), 1)
        self.assertIn("[守卫]", notes[0])
```

同时在 `tests/test_remote_guard.py` 顶部补 import：`import base64`、`import json`。

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_remote_guard`
Expected: FAIL —— `AttributeError: module 'scripts.remote_guard' has no attribute 'fetch_remote_state'`

- [ ] **Step 3: 写实现（追加到 `scripts/remote_guard.py`）**

在文件顶部的 import 区加上：

```python
import base64
import json
import os
import urllib.request
```

并在文件末尾追加：

```python
GITHUB_API = "https://api.github.com/repos/{repo}/contents/data/dex.json"
DEFAULT_REPO = "lilia-shound/pokemon-dex"
# GitHub API 按 UA 封人机 ⇒ 装一个像浏览器的（和 notify.py 同一个理由）
BROWSER_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def fetch_remote_state(token: str, repo: str = DEFAULT_REPO, ref: str = "main",
                       opener=None, timeout: int = 20) -> tuple[dict | None, str]:
    """拉远端 main 上的 data/dex.json。

    返回 (state, 说明)。**失败返回 (None, 说明)** —— 调用方据此 fail-open。
    """
    if not token:
        return None, "没有 GITHUB_TOKEN，跳过校验"
    url = GITHUB_API.format(repo=repo) + "?ref=" + ref
    req = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + token,
        # 要原始文件内容，不要 API 包装（省一次 base64）
        "Accept": "application/vnd.github.raw",
        "User-Agent": BROWSER_UA,
    })
    try:
        with (opener or urllib.request.urlopen)(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
    except Exception as exc:  # noqa: BLE001 —— 守卫是旁路，任何失败都只跳过
        return None, "拉取远端失败，跳过校验（%s）" % exc
    try:
        data = json.loads(raw)
    except ValueError:
        return None, "远端不是合法 JSON，跳过校验"
    # 标准 API 形状：{"content": "<base64>"}
    if isinstance(data, dict) and "collected" not in data and "content" in data:
        try:
            data = json.loads(base64.b64decode(data["content"]).decode("utf-8"))
        except Exception:  # noqa: BLE001
            return None, "远端数据读不懂，跳过校验"
    if not isinstance(data, dict) or "collected" not in data:
        return None, "远端数据不像账本，跳过校验"
    return data, "已读到远端账本"


def merge_with_remote(local: dict, token: str | None = None, repo: str = DEFAULT_REPO,
                       ref: str = "main", opener=None) -> tuple[dict, list[str]]:
    """守卫入口：拉远端 + 合并。**fail-open** —— 拉不到就原样返回 + 一行说明。

    理由：网络抖 ≠ 账本回退。拦住会天天误伤（沙箱到 GitHub 的 TLS 抖动是常态）。
    """
    tok = token if token is not None else os.environ.get("GITHUB_TOKEN", "")
    remote, note = fetch_remote_state(tok, repo=repo, ref=ref, opener=opener)
    if remote is None:
        return local, ["[守卫] " + note]
    merged, notes = merge_remote_state(local, remote)
    return merged, notes
```

- [ ] **Step 4: 跑测试，确认全过**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_remote_guard -v`
Expected: PASS

- [ ] **Step 5: 写接线测试（追加到 `tests/test_award_flow.py`）**

在文件末尾的 `if __name__ == "__main__":` 之前插入：

```python
class RemoteGuardWiringTest(unittest.TestCase):
    """守卫接进 award.py 之后：远端已经发过奖的那天，本地**不能**再抽一只。

    这是 2026-12-06「幽灵迷你冰」那类事故的回归。
    """

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dex_path = pathlib.Path(tmp.name) / "dex.json"
        orig = award.DEX_PATH
        self.addCleanup(setattr, award, "DEX_PATH", orig)
        award.DEX_PATH = self.dex_path

    def _remote_state(self):
        return {
            "collected": [{"id": "0796", "nameZh": "电束木", "date": DAY,
                           "shiny": False, "sources": ["weread"], "form": "0796",
                           "chain": "电束木", "evolutionStage": 0}],
            "ledger": {DAY: {"weread": 1800}},
            "chains": {},
        }

    def test_remote_awarded_day_is_not_awarded_again(self):
        def fake_guard(state, **kw):
            merged, notes = rg.merge_remote_state(state, self._remote_state())
            return merged, notes

        out = io.StringIO()
        with mock.patch.object(award, "fetch_buckets", return_value={KEY_20261114: 1800}), \
             mock.patch.object(award, "load_config", return_value=CONFIG), \
             mock.patch.object(award.rg, "merge_with_remote", side_effect=fake_guard):
            with contextlib.redirect_stdout(out):
                rc = award.main(["--date", DAY, "--no-push"])
        self.assertEqual(rc, 0)
        state = json.loads(self.dex_path.read_text(encoding="utf-8"))
        # 远端那只被并进来了；本地今天**没有**再抽一只
        self.assertEqual([c["id"] for c in state["collected"]], ["0796"])
        self.assertNotIn("★ 获得", out.getvalue())
        self.assertIn("今天已经发过奖了", out.getvalue())

    def test_no_guard_flag_skips_the_guard(self):
        called = []

        def fake_guard(state, **kw):
            called.append(1)
            return state, []

        with mock.patch.object(award, "fetch_buckets", return_value={KEY_20261114: 1800}), \
             mock.patch.object(award, "load_config", return_value=CONFIG), \
             mock.patch.object(award.rg, "merge_with_remote", side_effect=fake_guard):
            with contextlib.redirect_stdout(io.StringIO()):
                award.main(["--date", DAY, "--no-push", "--no-guard"])
        self.assertEqual(called, [])
```

并在 `tests/test_award_flow.py` 的 import 区加上 `from scripts import remote_guard as rg`。

- [ ] **Step 6: 跑测试，确认失败（还没接线）**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_award_flow -v`
Expected: FAIL —— `AttributeError: module 'scripts.award' has no attribute 'rg'`

- [ ] **Step 7: 接进 `scripts/award.py`**

1) 在 import 区加上（放在 `from scripts import push_notify` 那组附近）：

```python
from scripts import remote_guard as rg  # noqa: E402
```

2) 在 `def main()` 里，给 `ap.add_argument` 那一组加一个开关：

```python
    ap.add_argument("--no-guard", action="store_true",
                    help="跳过远端单调守卫（测试 / 离线联调用）")
```

3) 找到这行：

```python
    old = lg.migrate_state(load_state())
    # 深拷贝：advance_chain 会原地改内层链状态，直接用 old 里的会污染旧 state
    chains = {k: dict(v) for k, v in (old.get("chains") or {}).items()}
```

改成（守卫插在 `old` 之后、`chains` 之前 —— `chains` 是从 `old` 派生的，
必须让它拿到**合并后**的链状态）：

```python
    old = lg.migrate_state(load_state())

    # ★ 远端单调守卫：发奖前把远端 main 的账本并进本地。
    #   本地账本一回退（拿过期 ref reset、别的窗口推了新 main），
    #   award.py 会给同一天再抽一只 —— 12-06 出过一次幽灵「迷你冰」。
    #   守卫是 fail-open：拉不到远端只打印一行，**不影响发奖**。
    if not args.no_guard:
        old, guard_lines = rg.merge_with_remote(old)
        for line in guard_lines:
            print(line)

    # 深拷贝：advance_chain 会原地改内层链状态，直接用 old 里的会污染旧 state
    chains = {k: dict(v) for k, v in (old.get("chains") or {}).items()}
```

- [ ] **Step 8: 跑测试，确认全过**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_award_flow -v && python3 -B -m tests.test_remote_guard -v`
Expected: 两个文件全过

- [ ] **Step 9: 跑整套回归**

Run: `cd /workspace/pokemon-reading-dex && python3 -B run_tests.py 2>&1 | tee test.log && python3 -B scripts/check_no_skipped.py test.log`
Expected: 全绿 + 「全部测试都跑了，没跳过。」

- [ ] **Step 10: 提交**

```bash
cd /workspace/pokemon-reading-dex
git update-index --refresh && git status --short
git add scripts/remote_guard.py scripts/award.py tests/test_remote_guard.py tests/test_award_flow.py
git commit -m "feat(guard): 守卫拉远端账本（fail-open）并接进 award.py —— 挡住重复发奖"
```

---

### Task 3: 「连读断了」邮件（notify.py 第四个分支）

**Files:**
- Modify: `scripts/notify.py`
- Test: `tests/test_notify.py`

**Interfaces:**
- Consumes: `dex_core.compute_streak` 的语义（今天没发奖时从昨天往前数）
- Produces:
  - `notify.detect_broken_streak(award_dates, today: str) -> tuple[str, int] | None`
  - `notify.should_notify_broken(broken, now, already_notified: bool) -> bool`
  - `notify.build_broken_email(lost: int, broken_day: str, per_award: int = 2) -> tuple[str, str]`
  - 常量 `notify.BROKEN_HOUR = 9`
  - `data/notify_state.json` 新增顶层键 `broken`（值为 {断掉的那天: true}）

- [ ] **Step 1: 写失败测试（追加到 `tests/test_notify.py`）**

```python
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
        return [{"id": "%04d" % (1000 + i), "nameZh": "某只", "date": (d0 + datetime.timedelta(days=i)).isoformat(),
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
        entries = self._entries("2026-12-01", 7)
        entries = entries + [self._entries("2026-12-08", 2)[0]]
        sent = []
        def fake_sender(subject, html, **kw):
            sent.append(subject)
            return True
        notify.main(dex_path=self._write_dex(d, self._dex(entries)),
                    state_path=self._seed_state(d, entries),
                    now=datetime.datetime(2026, 12, 9, 9, 30),
                    sender=fake_sender)
        self.assertEqual(sent, [], "连读没断就不该发：%r" % (sent,))
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_notify`
Expected: FAIL —— `AttributeError: module 'scripts.notify' has no attribute 'detect_broken_streak'`

- [ ] **Step 3: 写实现（改 `scripts/notify.py`）**

1) 在常量区（`WARN_MINUTES = 20` 下面）加：

```python
# 「连读断了」的告知时刻（北京时间）
# ★ 故意不同于上面那两封的 21:00：断链是**状态**不是**催促** ——
#   早上告诉她「昨天断了，今天读满就能重新开始」才有用。
BROKEN_HOUR = 9
```

2) 在 `should_send_progress` 之后加三个函数：

```python
def detect_broken_streak(award_dates, today: str) -> tuple[str, int] | None:
    """连读断在哪天、断掉了几天。

    返回 (断掉的那天, 断掉的连读长度)；**还没断**返回 None。

    判定：存在**一整个被跳过的日**才算断。
    - today 之前最后一天发过奖的是 last；
    - 断掉的那天 = last + 1 天；
    - 若那天 >= today ⇒ 今天还没过完 ⇒ 连读**还没断**（今晚还可能补上）⇒ None；
    - 否则 ⇒ 断了，长度 = 从 last 往前数连续发奖的天数。

    ★ 为什么不能看 streak：`compute_streak` 在「今天没发奖」时是从**昨天**往前数，
      所以断链当天 streak 还显示着旧值（看不出来），断了之后又变成 0 ——
      「快断了」那封要求 streak >= 2，两头都够不着 ⇒ 断链从来没被告知过。
    """
    days = sorted({str(d) for d in (award_dates or []) if d})
    before = [d for d in days if d < today]
    if not before:
        return None
    last = before[-1]
    try:
        last_d = datetime.date.fromisoformat(last)
    except ValueError:
        return None
    broken_day = (last_d + datetime.timedelta(days=1)).isoformat()
    if broken_day >= today:
        return None          # 今天还没过完 —— 连读还没断
    dset = set(days)
    cur = last_d
    lost = 0
    while cur.isoformat() in dset:
        lost += 1
        cur -= datetime.timedelta(days=1)
    return broken_day, lost


def should_notify_broken(broken, now: datetime.datetime,
                         already_notified: bool) -> bool:
    """要不要发「连读断了」。

    - broken 存在（detect_broken_streak 有返回）
    - 这个缺口还没通知过（幂等键是**断掉的那天**，不是今天）
    - 北京时间 >= BROKEN_HOUR（早上就说，别等晚上）
    """
    if not broken:
        return False
    if already_notified:
        return False
    if now.hour < BROKEN_HOUR:
        return False
    return True
```

3) 在 `build_progress_email` 之后加邮件正文函数：

```python
def build_broken_email(lost: int, broken_day: str, per_award: int = 2) -> tuple[str, str]:
    """连读断了的邮件：主题 + HTML。

    语气沿用 `build_streak_email`：**温和，不写成警报** ——
    这个项目的规则是「未达标 = 没有惩罚」，别把它写成警报。
    """
    lost = max(1, int(lost or 1))
    subject = "训练家图鉴 · 连读断了"
    try:
        y, m, d = str(broken_day).split("-")
        day_text = "%s 月 %s 日" % (int(m), int(d))
    except (ValueError, AttributeError):
        day_text = str(broken_day)
    html = (
        '<div style="%s">'
        '<div style="font-size:18px;font-weight:700;">连读断了</div>'
        '<div style="font-size:14px;margin-top:10px;line-height:1.7;">'
        '你的 <b>%d 天</b>连读在 <b>%s</b>断了 —— 那天没凑够 %d 个额度。<br/>'
        '<span style="color:#9a8d80;font-size:13px;">'
        '没有惩罚：今天读满 %d 个额度，连读就从 1 天重新开始。</span></div>'
        '<a href="%s" style="display:inline-block;margin-top:14px;background:#c8623a;'
        'color:#fffdf8;padding:10px 22px;border-radius:999px;text-decoration:none;'
        'font-size:14px;font-weight:600;">去图鉴</a>'
        '</div>'
        % (_MAIL_CSS, lost, day_text, int(per_award or 2), int(per_award or 2), SITE_URL)
    )
    return subject, html
```

4) 在 `main()` 里，「连读快断了」那段的**后面**接上第四个分支：

```python
    # ---- 连读断了（补上这个分支：断链当天 streak=0，「快断了」永远不会触发）----
    broken = detect_broken_streak(
        [c.get("date") for c in (dex.get("collected") or [])], today)
    broken_day = broken[0] if broken else ""
    broken_state = state.get("broken") or {}
    already_broken = bool(broken_state.get(broken_day)) if broken_day else False
    if should_notify_broken(broken, now, already_broken):
        subject, html = build_broken_email(broken[1], broken_day, per_award)
        if sender(subject, html):
            state.setdefault("broken", {})[broken_day] = True
            sent.append(subject)
        else:
            skipped.append(subject)
```

5) 在 `load_state()` 里补一个默认键（让老状态文件也能用）：

```python
    data.setdefault("awarded", [])
    data.setdefault("streak", {})
    data.setdefault("progress", {})
    data.setdefault("broken", {})
```

- [ ] **Step 4: 跑测试，确认全过**

Run: `cd /workspace/pokemon-reading-dex && python3 -B -m tests.test_notify -v`
Expected: PASS

- [ ] **Step 5: 跑整套回归**

Run: `cd /workspace/pokemon-reading-dex && python3 -B run_tests.py 2>&1 | tee test.log && python3 -B scripts/check_no_skipped.py test.log`
Expected: 全绿 + 零 skip

- [ ] **Step 6: 提交**

```bash
cd /workspace/pokemon-reading-dex
git update-index --refresh && git status --short
git add scripts/notify.py tests/test_notify.py
git commit -m "feat(notify): 加「连读断了」邮件分支 —— 断链当天 streak=0，从来没人告诉过她"
```

---

### Task 4: cron 改 4 轮 + 提示词/文档同步

**Files:**
- Modify: `docs/ops/cron-prompt-new-session.txt`（cron 提示词的权威副本）
- Modify: `docs/ops/cron-notes.md`
- Modify: `README.md`
- （平台侧）cron 任务 `463191742394721` 的 schedule 与 prompt

**Interfaces:**
- Consumes: Task 2 的守卫输出行（`[守卫] …`）、Task 3 的新邮件（主题「训练家图鉴 · 连读断了」）
- Produces: 主 cron 的 schedule = `17 9,14,20,23 * * *`；提示词与仓库副本**逐字相同**

- [ ] **Step 1: 先确认提示词与仓库副本一致**

```bash
cd /workspace/pokemon-reading-dex
curl -sS -H "Authorization: Bearer ${GITHUB_TOKEN}" \
  "https://api.github.com/repos/lilia-shound/pokemon-dex/contents/data/dex.json?ref=main" >/dev/null  # 只为确认 token 可用
python3 - <<'PY'
import json, urllib.request, os, pathlib
req = urllib.request.Request(
    "https://api.github.com/repos/lilia-shound/pokemon-dex/contents/docs/ops/cron-prompt-new-session.txt?ref=main",
    headers={"Authorization": "Bearer " + os.environ["GITHUB_TOKEN"]})
raw = urllib.request.urlopen(req, timeout=30).read().decode("utf-8")
try:
    import base64
    remote = base64.b64decode(json.loads(raw)["content"]).decode("utf-8")
except Exception:
    remote = raw
local = pathlib.Path("docs/ops/cron-prompt-new-session.txt").read_text(encoding="utf-8")
print("identical:", remote == local)
PY
```

Expected: `identical: True`（若 False，先查清差异再改，别拿不准的版本去覆盖 cron）

- [ ] **Step 2: 改仓库里的提示词副本**

在 `docs/ops/cron-prompt-new-session.txt` 里，把下面这三段**追加到「★ 当前口径」那一节的最末尾**
（即 `- ⚠️ **背单词是手动记的**…` 那行之后、`全程不要打印或泄露 …` 那行之前）：

```
- ✅ **远端单调守卫（2026-12-07 上线）**：`scripts/award.py` 发奖前会先和远端 main 上的账本对账
  （`scripts/remote_guard.py`），把「本地落后」补上、把「同一天冲突」以远端为准。
  - 输出含「[守卫] 已补进远端发奖 N 条」= 本地账本落后，已自动补齐 ⇒ 如实提一句，别当异常；
  - 输出含「[守卫] 同一天冲突，以远端为准」= 本地曾经回退过 ⇒ **如实告诉她**，
    因为那一轮之前可能已经发过假消息；
  - 输出含「[守卫] 拉取远端失败，跳过校验」= 守卫是**旁路**，**不影响发奖**，照常往下走。
- ✅ **判定节奏改了（2026-12-07）**：主 cron 现在是**一天 4 轮**（`17 9,14,20,23 * * *`），
  其中 **23:17 那轮是专门抓微信读书延迟上报的**（实测 21:17 常捞不到、22:39 捞得到）。
  要是 23:17 还没上报，**次日 09:17 会补发**（`award.py` 一次结清所有待发奖日，最多 3 天）
  ⇒ **当天没抽到不要当成异常**，也别手动补跑，次日会自己结清。
- ✅ **「连读断了」邮件（2026-12-07）**：`scripts/notify.py` 现在有第四个分支，
  断链后的第二天早上（≥09:00）会发一封「训练家图鉴 · 连读断了」——
  告诉她连读断了、断掉了几天。notify.py 报「[通知] 已发送」且主题含「连读断了」时，
  **在汇报里提一句**（这是新信息，不是收服邮件）。
```

- [ ] **Step 3: 改 `docs/ops/cron-notes.md`**

把这一整节：

```markdown
## ✅ 当前 schedule：每 3 小时一次（`17 */3 * * *`）
```

连同它下面的代码块与两段说明，**替换**为：

```markdown
## ✅ 当前 schedule：一天 4 轮（`17 9,14,20,23 * * *`）（2026-12-07 改）

```
17 9,14,20,23 * * *      # 09:17 / 14:17 / 20:17 / 23:17
```

**为什么从 8 轮降到 4 轮**：微信读书的时长**延迟上报**（实测 21:17 那轮常捞不到当天的量，
22:39 手动补跑才捞得到）⇒ 关键窗口在 **22:00 之后**，而 `17 */3 * * *` 里最晚一轮是 21:17，
**刚好差一点**。改成 4 轮后 **23:17 那轮正落在延迟上报的窗口里**，
她不用再每天喊一声「跑一下」。

**兜底**：23:17 还没上报 ⇒ 次日 09:17 补发（`award.py` 一次结清所有待发奖日，`maxBackfill = 3`）
⇒ **最坏晚一天拿到邮件，不会漏**。

**额度**：8 轮 → 4 轮，每轮约 2 万 token ⇒ 大约省一半。

（历史：2026-11-26 中午临时降成过每天 4 次 `17 8,13,18,23 * * *`，当天就恢复成每 3 小时；
2026-12-07 因延迟上报窗口的问题，再次降成 4 轮，并保留 23:17 为关键轮。）
```

- [ ] **Step 4: 改 `README.md`**

把「谁在跑结算」里那行：

```markdown
  ✅ **cron 恢复成每 3 小时一次（`17 */3 * * *`），而且改成「每轮一个新会话」** ——
```

替换成：

```markdown
  ✅ **cron 现在是每天 4 轮（`17 9,14,20,23 * * *`），而且每轮一个新会话** ——
```

并在该段末尾（`★ 这条改动记在 …` 那句**之前**）插入一句：

```markdown
  ★ 2026-12-07 又从 8 轮降到 4 轮：微信读书延迟上报，**23:17 那轮**才捞得到当天的量
  （兜底 = 次日 09:17 补发，不会漏）。
```

- [ ] **Step 5: 提交文档改动**

```bash
cd /workspace/pokemon-reading-dex
git update-index --refresh && git status --short
git add docs/ops/cron-prompt-new-session.txt docs/ops/cron-notes.md README.md
git commit -m "docs: cron 改一天 4 轮（23:17 抓延迟上报）+ 提示词补守卫与断链分支说明"
```

- [ ] **Step 6: 把 schedule 与提示词同步到平台**

先用仓库里的副本当权威，把改完的文件内容读出来，作为 cron 任务的新 prompt；
然后改 schedule（**不要传 `enabled`** —— 平台会把它当字符串报错；`session` 也不要动）。

```bash
cd /workspace/pokemon-reading-dex
wc -c docs/ops/cron-prompt-new-session.txt
```

（然后在会话里用 `cron_update(task_id="463191742394721", schedule="17 9,14,20,23 * * *",
timezone="Asia/Shanghai", prompt=<上面那份文件的内容>)`）

- [ ] **Step 7: 读回确认**

用 `cron_read(view="detail", task_id="463191742394721")` 检查：

- `schedule` === `17 9,14,20,23 * * *`
- `enabled` === `true`
- `prompt` 里含「远端单调守卫（2026-12-07 上线）」与「连读断了」两段

三项都对 ⇒ 这一步算过。任何一项不对 ⇒ 读回的实际值为准，**不要假设改动生效了**。

- [ ] **Step 8: 提交（如果 Step 6 之后仓库又有改动）**

```bash
cd /workspace/pokemon-reading-dex
git update-index --refresh && git status --short
```

Expected: 干净（文档已在 Step 5 提交过）

---

### Task 5: 端到端验收 + 部署 + 线上核对

**Files:**
- 无新文件（只跑验证与部署）

**Interfaces:**
- Consumes: Task 1~4 的全部产出
- Produces: main 与 gh-pages 上的新代码；线上图鉴页正常

- [ ] **Step 1: 整套测试 + 零 skip**

```bash
cd /workspace/pokemon-reading-dex
python3 -B run_tests.py 2>&1 | tee test.log | tail -5
python3 -B scripts/check_no_skipped.py test.log
```

Expected: `OK` + 「全部测试都跑了，没跳过。」

- [ ] **Step 2: 用真远端跑一次 dry-run**

```bash
cd /workspace/pokemon-reading-dex
python3 -B scripts/award.py --dry-run
```

Expected:
- 出现一行 `[守卫] …`（可能是「已补进远端发奖 0 条」/「本地领先远端 …」/「拉取远端失败，跳过校验」）
- **没有** `★ 获得` 以外的意外副作用；`--dry-run` **不写文件** ⇒ `git status --short` 仍然干净

- [ ] **Step 3: 确认没改脏工作区**

```bash
cd /workspace/pokemon-reading-dex
git update-index --refresh && git status --short
```

Expected: 空输出（`--dry-run` 不写文件）

- [ ] **Step 4: 部署**

```bash
cd /workspace/pokemon-reading-dex
bash scripts/deploy.sh
```

Expected: main 与 gh-pages 都有新 commit。若 push 被拒（远端有别的窗口的新提交）⇒
**不要 reset 掉远端的提交** ⇒ 备份 `data/dex.json` → `git reset --hard origin/main` →
用 Python 手动合并 `collected`（按日期取并集、ledger 取 max）→ 再 deploy。

- [ ] **Step 5: 线上核对**

用 GitHub API 读 gh-pages 上的 `dex.json`（**不要用 raw.githubusercontent**，沙箱里取到的是空页）：

```bash
curl -sS -H "Authorization: Bearer ${GITHUB_TOKEN}" \
  -H "Accept: application/vnd.github.raw" \
  "https://api.github.com/repos/lilia-shound/pokemon-dex/contents/data/dex.json?ref=gh-pages" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d['collected']), d['streak'], d['lastAwardDate'])"
```

Expected: `21 7 2026-12-06`（或更新值）—— 与本地账本一致

- [ ] **Step 6: 汇报**

一句话说清：守卫上线了（以后账本回退不会再多抽一只）、cron 改成 4 轮（23:17 那轮抓延迟上报，
她不用再每天喊「跑一下」）、「连读断了」邮件补上了（明早自然验证）、测试多少条全绿。
**并提醒她**：守卫与断链通知要等下一次真实判定/断链才会触发，别指望立刻看到邮件。

---

## Self-Review

- **规格覆盖**：§5 守卫 → Task 1+2；§6 cron 4 轮 → Task 4；§7 断链通知 → Task 3；
  §9 测试策略 → 各 task 的测试步骤；§12 验收清单 → Task 5。
  §10 的「显式发奖日志 `awards.jsonl`」明确在非目标里，没有 task —— 与规格一致。
- **占位扫描**：全文没有 TBD/TODO/「类似 Task N」；每个代码步骤都给出了完整代码。
- **类型一致性**：`merge_remote_state -> (dict, list[str])`、`merge_with_remote -> (dict, list[str])`、
  `fetch_remote_state -> (dict | None, str)`、`detect_broken_streak -> (str, int) | None`、
  `should_notify_broken(broken, now, already_notified) -> bool`、
  `build_broken_email(lost, broken_day, per_award) -> (str, str)` —— 各处引用一致。
- **日期硬编码**：Task 3 的测试里用的 2026-12-01~12-09 是**被测算法的输入数据**（相对关系固定），
  不是「今天」⇒ 不会随日期推移而失败；凡是依赖「今天」的断言都没有。

## 执行记录（2026-12-07 实跑后补的三条，与计划原文的偏离）

1. **加了 `DEX_GUARD=off` 环境变量开关**（计划里漏了）：守卫会真的连 GitHub、把**真实账本**
   并进测试的临时账本 ⇒ `test_award_flow` 等三个文件的断言全乱、套件从 0.5s 变 6.8s。
   修法：`tests/__init__.py` 里 `os.environ.setdefault("DEX_GUARD", "off")`（测试默认关），
   测守卫的用例自己用 `mock.patch.dict(os.environ, {"DEX_GUARD": "on"})` 打开。
   `award.py` 的条件：`if guard_on and not args.no_guard`。
2. **守卫必须说一句话**（计划里没有）：静默分不清「守卫没跑」和「跑完什么也没发生」——
   这个项目吃过太多静默的亏（同「[通知] 无」≠ 未配置）。
   ⇒ 每次对账都追加一行「[守卫] 已与远端 main 对账：本地 N 只 / 远端 M 只（一致 / 本地领先 / 远端领先）」。
3. **追加测试块必须放在 `if __name__ == "__main__": unittest.main()` 之前**：
   追加在后面的话，模块执行到 `unittest.main()` 时新类还没定义 ⇒ 新用例**静默不跑**
   （表现为「跑出来还是 12 条，全绿」——比红灯更坏的假绿）。

其它数字修正：Task 1 的用例数是 **12** 条（计划写的 14）；Task 2 加完后守卫文件共 **19** 条；
Task 3 后 `test_notify` 共 **57** 条；整套 **989 条全绿、零 skip**
（零 skip 的前提是补上 fengari（`npm install`）与素材缓存
（`git clone --depth 1 --filter=blob:none --sparse 42arch/pokemon-dataset-zh` + `git sparse-checkout set data/pokemon`））。
