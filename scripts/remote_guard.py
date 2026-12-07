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

import base64
import json
import os
import urllib.request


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
    # ★ 一定要说一句「对过账了」：静默分不清「守卫没跑」和「跑完什么也没发生」
    #   （这个项目吃过太多静默的亏）。这里报两边的只数，一眼看出有没有落后。
    local_n = len(local.get("collected") or [])
    remote_n = len(remote.get("collected") or [])
    if local_n == remote_n:
        tail = "（一致）"
    elif local_n > remote_n:
        tail = "（本地领先，还没推，正常）"
    else:
        tail = "（远端领先，本地已补齐）"
    notes = notes + ["[守卫] 已与远端 main 对账：本地 %d 只 / 远端 %d 只%s"
                     % (local_n, remote_n, tail)]
    return merged, notes
