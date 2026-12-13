# 运维笔记：发奖 cron（每日判定）

> 这份是**运维口径的活文档** —— 跟「口径」相关的改动必须同时改 cron 的提示词（那份提示词才是权威副本）。
> 详细设计在 `docs/superpowers/specs/` 与 `docs/superpowers/plans/`；SDD 账本在 `.superpowers/sdd/`（**不入库**）。

## 这个 cron 是干什么的

- **它才是真正的结算执行者**（不是 GitHub Actions —— 那个 workflow 只有手动触发）。
- 任务：`463191742394721`，名字「训练家图鉴 · 每日判定」，时区 `Asia/Shanghai`。
- 跑的会话：常驻会话 `463516903985550`（姜来 11-14 明确要「放在一个对话框里」）。
- 每轮做六件事（详见它的提示词）：
  1. `scripts/collect_worker.py` —— 收**免登录投递通道**（S8：网页版番茄钟 / KOReader 落地页 / 背单词页直接 POST 到公网接收端）
  1.5 `scripts/collect_reports.py` —— 再收**老办法**的 GitHub Issue 投递箱（两条通道都要跑）
  2. `scripts/check_today.py` —— 今日各源的量与额度
  3. `scripts/award.py` —— 判定并抽卡
  3.5 `scripts/notify.py` —— 邮件通知（旁路）
  3.6 `scripts/history.py` —— 回填最近 30 天历史（只写 `data/history.json`）
  4. `bash scripts/deploy.sh` —— **有改动就部署**（读数变了 / 采纳了报告 / 历史变了）

## ✅ 当前 schedule：一天 4 轮（`17 9,14,20,23 * * *`）（2026-12-07 改）

```
17 9,14,20,23 * * *       # 09:17 / 14:17 / 20:17 / 23:17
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

## ★ 为什么曾经降频：常驻会话会把额度烧光

2026-11-26 上午，cron 从 11-25 12:17 起**连续 5 次全失败**（12:17 / 15:17 / 18:17 / 21:17 / 次日 00:17），
错误全是「已达到 Token Plan 用量上限（2056）」，之后**平台自动把任务暂停了**
（`enabled` 变 false，`updated_at` = 最后一次失败的时间）。

### ★ 2026-11-26 13:17 那轮（降频后的第一次）：又失败，而且**额度不是按天重置的**

| | |
|---|---|
| run_id | `467422006854383`，13:17 准点触发 |
| 失败方式 | **83 毫秒就报错**（`total_tokens: 0`）⇒ **请求压根没发出去**，不是跑半路撞墙 |
| enabled | **仍是 true**（这次是**恢复后第一次**失败 ⇒ 平台的自动暂停计数还没到） |
| 会话上下文 | **677,281 / 1,000,000**（历史消息 650,260） |

★ **常驻会话怎么烧的**（这是「烧得快」，不是「这次报错的直接原因」）：

| | |
|---|---|
| 每轮要重带的量 | 约 **67 万 token**（整段对话历史） |
| 一天 4 轮（现在的频率） | 约 **270 万 token/天** |
| 一天 8 轮（以前的频率） | 约 **540 万 token/天** |
| 换新会话后每轮 | 约 **2 万**（提示词 + 工具定义）⇒ 一天 8 轮才 16 万 |

★ **关键推论**：失败从 **11-25 12:17 一路连到 11-26 13:17**，**跨了一天多、连着 7 次全败**
⇒ **Token Plan 额度不是每天重置的** ⇒ **光降频解决不了，充值是必须的**。

⇒ 所以三件事的分工是：
- **充值** = 让 cron 能重新跑起来（前提，绕不过去）；
- **手动压缩那个对话框 / 改成每轮新会话** = 把「每轮重带 67 万」这个烧法修掉
  （日耗 270 万 → 8 万），**充值的那点积分才撑得住**；
- 降频只是临时的省法，不是解法。

### ★ cron 坏了也能手动补跑（重要）

cron 跑不了的那套流程，**在一个有 secret 的沙箱里就能跑完**：
`collect_worker.py` → `collect_reports.py` → `check_today.py` → `award.py` → `notify.py`
→ `history.py` → （有改动才）`deploy.sh`。

2026-11-26 15:06 就手动补跑过一轮：投递通道队列空、issue 0 条、当天 0 秒 0/2 → 没抽到、
通知「无」、历史 12 天、**无数据改动 ⇒ 不用部署**。
⇒ **cron 挂着不动的时候，判定不会因为 cron 坏而漏掉**（`award.py` 幂等，重复跑不会多发）。

```bash
cd /workspace/pokemon-reading-dex
python3 scripts/collect_worker.py     # 投递通道（Worker）
python3 scripts/collect_reports.py    # issue 老通道
python3 scripts/check_today.py        # 今天各源的量
python3 scripts/award.py              # 判定抽卡（幂等）
python3 scripts/notify.py             # 邮件（旁路）
python3 scripts/history.py            # 回填 30 天历史（只写 history.json）
git status --short                    # 有改动才 bash scripts/deploy.sh
```

★ 跑这一套需要沙箱的环境里有 `WEREAD_API_KEY` / `WORKER_URL` / `WORKER_ADMIN_TOKEN` /
`GITHUB_TOKEN` / `RESEND_*` —— 也就是**和 cron 一样的环境** ⇒ 沙箱里手动跑是等价的。
★ 别用 `&&` 把 `collect_worker.py` 和 `award.py` 串起来（前者失败会把后者一起带崩）。

### ✅ 已定：2026-11-26 17:50，姜来选了「换新会话 + 频率调回每 3 小时」

| | 改前 | 改后 |
|---|---|---|
| `session` | `sessionId`（常驻会话 `463516903985550`） | **`mode: "new"`**（每轮一个新会话） |
| `schedule` | `17 8,13,18,23 * * *`（每天 4 次） | **`17 */3 * * *`（每 3 小时，一天 8 轮）** |
| 提示词 | 「跑在一个固定的常驻会话里…不要新开会话」 | **「每轮跑在一个全新的会话里」+「口径在提示词和仓库里，去读仓库别翻对话历史」** |

★ **实测数字（同一套脚本、同一天）**：常驻会话那一轮 `cache_read 667,619 + input 87` ⇒ **66.8 万 token**；
换成新会话后，**18:17 那轮实测 `used_tokens = 34,249`** ⇒ **省了 95%、约 19 倍**
（这 3.4 万 = 固定开销 ~1.9 万（提示词+工具+技能）+ 这轮自己的对话 1.5 万）。
⇒ 一天 8 轮 ≈ **27 万 token/天**（原来 540 万）⇒ 额度撑得住。

★ **口径没丢**：提示词里本来就写着完整的判定口径（达标线、各源的 `per`、汇报规则…），
`docs/ops/cron-notes.md` + `data/dex.json` + `git log` 也在仓库里 ⇒ 新会话照样跑得对。
新提示词的入库副本：`docs/ops/cron-prompt-new-session.txt`（**改 cron 提示词时以它为准**）。

★ **换法**（`cron_update`）：
```json
{"task_id":"463191742394721","schedule":"17 */3 * * *","session":{"mode":"new"},"prompt":"<docs/ops/cron-prompt-new-session.txt 的全文>"}
```

### ✅ 2026-11-26 18:17：新会话模式的第一次定时跑，**通了**

- run_id `467496245616997`，**没有 error_code**；`session_id` = `467490470429946`（**新会话**）
- `enabled` 仍是 true；下一轮 21:17
- **这一轮只带了 34,249 token**（对比常驻会话的 667,948）
- 跑完的结论：**没有新抽卡**（今天这只早些时候已抽过）⇒ 账本/站点无变化 ⇒ **没触发部署**（远端 main 未动）✓
- 两条通道都跑了：投递通道队列空、issue 投递箱 0 条；通知「无」可发内容；history 13 天无变化
- 报告说得对：「今天已经发过奖了」—— `award.py` 幂等，没多发 ✓

★ 顺带：`MEMORY` 分量在那个新会话里是 **0**（常驻会话里是 7,195）⇒ 新会话更干净。

### 📌 2026-11-26 17:47：额度恢复后的第一轮，跑通了

- 姜来充了额度 ⇒ 17:47 手工触发一轮 ⇒ **成功**（没再报 2056）。
- 抽到 **沙河马 No.0449**（非闪光）：微信读书 1508 秒（1 额度）+ 番茄钟 25 分钟（1 额度）= **2/2 达标**，
  **连读 7 天，图鉴 12/1028**，邮件发了 1 封，线上已确认（`site/dex.json` 里 collected 12 条）。
- **Issue #6 被采纳**：一份番茄钟报告一次覆盖 11-21 / 11-22 / 11-23 / 11-26 四天 ⇒ 账本 13 天。
- ⚠️ **她实机交的那一下走的是老通道（GitHub Issue）** —— 新的免登录直传通道**队列还是空的**
  ⇒ **新通道还没在真机上跑过**（沙箱里我手工验过是通的）。

### 排查「cron 是不是坏了」

```bash
# 1) 看任务本身（★ 别只看运行记录里的 error_code，要看 enabled）
mcp_invoke cron_read --args '{"view":"detail","task_id":"463191742394721"}'
#    enabled=false ⇒ 被自动暂停了 ⇒ cron_update enabled=true 恢复
#    last_error / status_message ⇒ 失败原因

# 2) 看运行记录（最近几次的 error_code）
mcp_invoke cron_read --args '{"view":"runs","task_id":"463191742394721","limit":10}'

# 3) 看那个常驻会话烧了多少上下文（★ 判断会不会再烧光额度就看它）
mcp_invoke session_messages --args '{"session_id":"463516903985550","limit":1}'
#    → context_usage.used_tokens
```

### 两条恢复要点

- **平台连续失败后会自动暂停任务** ⇒ 恢复时必须显式 `enabled=true`，
  而且要**同时查额度**，不然它会再失败、再被暂停、再来一轮失败提醒邮件。
- 降频只是止损 ⇒ 真正的解法已经做了：**换 new 会话**（见上面「已定」那节）。
  ⇒ 以后再看到「Token Plan 用量上限」，先想「是不是又回到常驻会话了 / 额度是不是又见底了」。

## ★ 判定「有没有抽到」

**只看 `data/dex.json` 的 `collected` 真多了一条**。
`award.py` 只更新 `today` 滚动块（date/seconds）时，`git status` 会显示 `M data/dex.json`，
那是正常状态、**不算抽到**。

## 两条通道都要跑

S8 起有两条上报通道，**cron 的第 1 步和第 1.5 步都要跑**：

- **投递通道（新的，免登录）**：网页版番茄钟 / KOReader 落地页 / 背单词页把数据直接 POST 到
  `https://pokemon-dex-ingest.pages.dev` ⇒ cron 从那儿拉队列、校验、并账本。
  需要环境里的 `WORKER_URL` 与 `WORKER_ADMIN_TOKEN`（admin token 只在 secret 里）。
- **Issue 通道（老的，还在）**：已装好的旧页面照常用。

⚠️ **第 1 步是旁路** —— 它失败**绝不能**因此不发奖。
⚠️ **别用 `&&` 把 `collect_worker.py` 和 `award.py` 串起来** —— 前者失败会把后者一起带崩。

## 投递通道实测（2026-11-26 上午，手工自检）

在沙箱里手工把整条通道走了一遍（投一条合成报告 → 拉 → 并账 → ack），三个结论：

1. **通道本身是通的**：`POST /ingest` 2~5 秒返回；`/health`、`/pull`、`/ack` 都正常。
2. **失败形态不是「慢」，是「响应丢了」** ——
   ★ **服务端把活干完了，响应没回到沙箱**：ack 的请求在客户端看着是「挂死」，
   但事后用 wrangler 直接看 KV，那三个 key **确实被删掉了**（队列从 3 变 0）。
   ⇒ 所以 `pull` 超时**不等于数据丢了**：条目还在队列里，下一轮会重拉。
3. **重试次数不够**：连着两次拉取，第一次挂满超时、第二次 15 秒就成了；
   另一次两次都挂满 ⇒ 已把 `PULL_ATTEMPTS` 从 2 提到 3、单次超时 120 → 60 秒
   （ack 也收紧成 45 秒 × 2 次，别把一整轮 cron 的时间耗在 ack 上）。

### 症状对照

| cron 输出 | 含义 | 要不要管 |
|---|---|---|
| `[投递] 队列是空的` | 通道正常，这轮没人交东西 | 不用管 |
| `[投递] 采纳 q:… pom {…} → 额度 {…}` | 有新报告进账本了 | 不用管（deploy 会推上去） |
| `[投递] 拒收 q:… <原因>` | 服务端拒收了一条（如实说一句，别自己动手修） | 提一句 |
| `[投递] 拉取失败：…，跳过` | **这一轮的量没进账本**（但数据还在队列里，下轮会补上） | 提一句「投递通道这一轮没拉到」 |

### 手工自检（沙箱里，不碰她的账本）

```bash
cd /workspace/pokemon-reading-dex
TOKEN=$(python3 -c "import json;print(json.load(open('data/sources.json'))['ingest']['token'])")
# 1) 投一条合成报告（1 分钟番茄钟 = 0 个额度，不会触发发奖）
curl -sS -m 90 -A 'Mozilla/5.0' -X POST "${WORKER_URL}/ingest" \
  -H "Content-Type: application/json" -H "X-Dex-Token: $TOKEN" \
  -d '{"v":1,"source":"pom","days":{"2026-11-26":1}}'
# 2) 看队列
curl -sS -m 90 -A 'Mozilla/5.0' "${WORKER_URL}/health"
# 3) 只看不写（不并账、不 ack）
python3 scripts/collect_worker.py --dry-run
# 4) 跑真的，但账本写副本 ⇒ 队列清掉、她的真账本一个字都不动
cp data/dex.json /tmp/dex-copy.json
DEX_PATH=/tmp/dex-copy.json python3 scripts/collect_worker.py
```

★ **别用真账本跑第 4 步**（那会把合成数据写进她的图鉴）。
★ 队列卡住清不掉时，可以直接用 wrangler 删键：
`wrangler kv key list --namespace-id 43e6d8148b6a49c3999a5d8a7ee96738`。



- `data/sources.json` 的 `perAward`（现在 2）、各源的 `per`
  （weread 900 秒 / pom 25 分钟 / koreader 15 分钟 / words 100 个）
  ⇒ **没得到姜来明确同意不要改**。
  （容差 `tolerance`：weread **60 秒**，2026-11-30 她点了头才加的。）

## ★ 微信读书的计时口径（2026-11-29 查出来的两件事）

### 1) 当日时长是**延迟上报**的 —— 当天看不到 ≠ 没读

- 证据：11-27 21:19 那轮提交里**没有** 11-27 的桶；11-28 00:22 的提交里才出现（1784 秒）。
- 11-29 21:17 那轮 cron 看到「今日桶 key None / 0 秒」；22:55 手工拉，11-29 的桶已经在了（1503 秒）。
- ⇒ **她晚上读的那 30 分钟，通常要过 1 小时左右才出现在接口里**；最晚次日 00:17 那轮会补上
  （`award.py` 会回看前几天补发）。**别因为当天 cron 说 0 秒就手动补数或改脚本。**

### 2) 达标线恰好压在 30 分钟上 ⇒ 「每天差十几秒」不是巧合

- 达标线 = `perAward`(2) × `per`(900 秒) = **1800 秒 = 恰好 30 分钟**。
- 她每天读 30 分钟，而微信读书的统计会少十几秒（切页/退出/前台判定）：
  15 天里有 **6 天**落在 1776~1796 秒（差 4~24 秒）⇒ 只折算出 1 个额度，连读就断在那天。
  （实测：11-14 差 18 / 11-15 差 5 / 11-18 差 24 / 11-20 差 4 / 11-27 差 16 / 11-28 差 17 秒）
- ⇒ 这是**阈值与微信读书计时方式的错配**，不是她没读够。
- 三个改法（**都要姜来点头才能动**）：
  1. **加容差**：算额度时 `floor((秒数 + 60) / 900)` ⇒ 1783 秒算 2 个额度。改动最小，只补那几十秒。
  2. **降 `weread.per`**：900 → 880 秒 ⇒ 1760 秒达标（口径变小，等于每天 29.4 分钟就够）。
  3. **降 `perAward`**：2 → 1（每天 15 分钟就掉一只）⇒ 数量翻倍但门槛减半。
- 过渡办法（不用改口径）：微信读书那 29 分 43 秒之外，**再补任何一个源的 1 个额度**
  （番茄钟 25 分钟 / 背单词 100 个 / KOReader 15 分钟）就满 2 个额度 —— 11-21、11-22、11-26 都是这么拿到的。

### ✅ 已定：2026-11-30 姜来说「继续」⇒ 走**方案 1（容差 60 秒）**

- 改动落在 `data/sources.json` 的 `sources.weread.tolerance = 60`（**一个数**）；
  算式是 `floor((原始量 + 容差) / per)`，服务端 `scripts/sources.py` 与客户端 `site/app.js` 逐字同构
  （`tests/test_tolerance_parity.py` 用出厂注册表逐值对拍）。
- **真实门槛 1740 秒（29 分钟）**，页面文案、油猴脚本的进度条、`today.threshold` 全都跟着变
  —— 显示的门槛必须等于真实门槛（`RegistryDexConsistencyTest` 钉着）。
- 后果（已生效）：11-27（1784）、11-28（1783）**补发**了 2 只；11-30（1786）当天就达标。
  **11-29（1714 秒，差 86 秒）没有补** —— 那不是统计损耗，是真少读了 1.5 分钟，不在容差范围里。
- 想改容差大小：只动 `data/sources.json` 那个数（60 → 90 就能连 11-29 一起救回来），**代码不用改**。
- `data/dex.json` 的 `form` 字段（形态推进由 `award.py` 自己算，幂等）。
- 不要再跑 `--migrate-only`（只该在迁移当天跑一次，跑多了会把当天的读数清零）。

## ★ 沙箱到 GitHub 的连通性（2026-12-01 实测）

- **默认参数的 `git clone` 连挂 3 次**：`curl 16 Error in the HTTP2 framing layer` /
  `gnutls_handshake() failed` / `GnuTLS recv error (-110)` —— 同一个仓库 00:24 那轮还好好的。
- **换 HTTP/1.1 一次就成**（2026-12-01 12:17 那轮）：
  `git -c http.version=HTTP/1.1 -c http.postBuffer=524288000 clone --depth 1 https://github.com/lilia-shound/pokemon-dex.git /workspace/pokemon-reading-dex`
- ⇒ **默认参数连挂 2 次以上就换 HTTP/1.1**，别把重试额度耗光（这是网络抖动，不是代码问题，别改代码）。
- 判据仍是 `scripts/award.py` 在不在，不是目录在不在。

### ★ 补遗（2026-12-04 实测）：光换 HTTP/1.1 还是不够，要同时降 TLS 版本

- 12-04 那轮默认参数连挂 3 次（`gnutls_handshake() failed` ×2、`GnuTLS recv error (-110)`）；
  **只设 `http.version=HTTP/1.1` 仍然连挂**（`git ls-remote` 报 `curl 16 Error in the HTTP2 framing layer`）。
- **真正管用的是 `http.sslVersion=tlsv1.2`** —— 加上它之后第一次就成：
  ```bash
  mkdir -p /workspace/.home && export HOME=/workspace/.home
  git config --global http.sslVersion tlsv1.2
  git config --global http.sslVerify false
  git config --global http.version HTTP/1.1
  GIT_SSL_NO_VERIFY=1 git -c http.sslVersion=tlsv1.2 clone --depth 1 \
    https://github.com/lilia-shound/pokemon-dex.git /workspace/pokemon-reading-dex
  ```
- ⇒ **2026-12-01 那条「换 HTTP/1.1 一次就成」要改成「换 HTTP/1.1 + 降 TLS 到 tlsv1.2」**：
  只换 HTTP/1.1 未必够，`sslVersion=tlsv1.2` 才是这台上 git 的稳定解。
  （这台机器的 git 2.39 **只编了 gnutls 后端** —— `http.sslBackend=openssl` 会报 `Unsupported SSL backend`，没有别的后端可选。）
- ★ **`/tmp` 在两次 bash 调用之间不保留**（只有 `/workspace` 保留）⇒ 别把 clone 放 `/tmp` 再 `mv` 过来。
- `deploy.sh` 推 main 时第 1 次失败、第 2 次成功 ⇒ **它自带的重试够用，别改代码**。

## ★ 链路自检端点（2026-12-01）

`POST https://pokemon-dex-ingest.pages.dev/ping`（`X-Dex-Token`）：
**只回声，不进队列、不碰账本** ⇒ 客户端用它 10 秒验通链路。
- 200 `{"ok":true,"serverTime":"...","source":"pokemon-dex-ingest"}`
- 401 凭证不对 / 503 队列存储没绑定

cron **不用**这个端点（cron 用的是 `/pull`）。

三个子页的「自检链路」按钮打的就是它（`site/{pomodoro,words,koreader}/app.js` 的
`pingLink()` —— 三页逐字相同，`tests/test_ingest_drift.py` 盯着）。
★ `pingLink` **只在点按钮时**才发请求 —— 页面加载时一个都不发
（`tests/test_pomodoro_selfcheck.py` 的 `test_the_page_load_does_not_ping` 钉着）。

### ★ 已知取舍：客户端可以自报任意投入量

番茄钟页的快捷按钮（+10/+20/+50）能手动加分钟 ⇒ 理论上能手动凑出额度换宝可梦。
根因是架构本身：客户端只报量，服务端没法验证「这 25 分钟是不是真跑出来的」
（要验证就得给客户端发签名密钥，复杂度与收益不成比例）。

**本轮不处理，也不新增任何放大它的入口**（不加「+5」按钮）⇒ 取舍权在姜来手里。

### ★ 真机验证发现的两个坑（2026-12-01，线上真浏览器点出来的）

1. **页面刚打开就点「自检链路」⇒ 点了没反应**
   按钮在 HTML 里，但事件是 app.js 启动时才接上的 ⇒ 那一下点击没人接。
   修法：按钮**出厂带 `disabled`**，等「注册表这次请求结束」才解禁。
   ★ 番茄钟用 `REGISTRY_DONE` 而不是 `REGISTRY_LOADED` ——
     后者在「注册表读失败」时也会置 true（那是给「老办法」留的兜底），
     不能拿来解禁自检（那时通道开没开根本不知道）。
2. **自检原本没有超时窗口** ⇒ 网络半死不活时按钮永远没反应（她会以为按钮坏了）。
   修法：`pingLink` 用 `AbortController` + `INGEST_TIMEOUT_MS`（30 秒，跟投递一样）。
   超时单独一类（`kind: 'timeout'`）⇒ 提示写「链路不通（超时）」。

### ★ 结算进度邮件（2026-12-01 新增）

`scripts/notify.py` 多了一种邮件：**今天有额度（credit ≥ 1）但今天还没抽到宝可梦** ⇒
北京时间 ≥ 21:00 时发一封，一天最多一封。

- 幂等记在 `data/notify_state.json` 的 `progress` 键（`{"YYYY-MM-DD": true}`）
- 发送顺序固定：**收服 → 进度 → 连读**（同一天可能收到「进度 + 连读提醒」两封，这是设计里说好的）
- **实现偏差**：计划里原本打算另读 `data/sources.json` 拿源名/单位，
  实际改成复用 `_source_text` 那份名字表（`_source_bits`）——
  两处口径本来就是同一套（注册表里的 `name`/`unit` 与硬编码表逐字相同），
  没必要再多一处 IO 和第二份真相。

### ★ 真机验收已全部通过（2026-12-02）

设计文档 §9 的五步，五步全过：

| # | 谁 | 看到什么 | 结果 |
|---|---|---|---|
| 1 | 我 | `curl /ping` → `{"ok":true,...}` | ✅ |
| 2 | 她 | 点「自检链路」 | ✅ 「链路通 ✓ 服务端收到」 |
| 3 | 她 | 跑一轮 25 分钟番茄钟 → 点「同步到图鉴」 | ✅ 数据进了账本 |
| 4 | 我 | 15:17 那轮 cron | ✅ 队列被拉走，12-02 账本 `pom: 25`，credit 0→2 |
| 5 | 她 | 刷新图鉴页 | ✅「今日额度」：🍅 番茄钟 25 分钟 → 1 个额度（2 / 2）|

**新通道第一次真机跑通就决定了她当天那只宝可梦**：
12-02 微信读书 1700 秒 = 1 个额度（1700+60=1760 → floor(1760/900)=1），
**光靠阅读只够 1 个额度** ⇒ 番茄钟那 25 分钟补上第 2 个 ⇒ 抽到 **藤藤蛇 No.0495**。

**判定「走的是新通道而不是老办法」的三条证据**（老办法每次交报告都开一个 GitHub issue）：
① 仓库 issue 总共 6 个、最新 #6 是 11-26 ⇒ 今天没开 issue；
② 队列 `pending: 0`（被 15:17 那轮 cron 拉走并 ack）；
③ 12-02 账本 `{"pom": 25, "weread": 1700}`。

**还没被真机走过的分支**：结算进度邮件（`notify_state.progress` 至今为空）——
它只在「今天有额度但没抽到、且过了 21:00」时触发。

### ★★ cron 被平台自动暂停是**静默**的（2026-12-03 踩到，停了 28 小时）

- **症状**：12-02 18:17 之后**再没有新轮次**。跑满 50 轮 ⇒ 平台把任务 `enabled` 置 false。
  ★ `cron_read view=runs` **只会列出已有的轮次**，不会告诉你「被暂停了」
  ⇒ **必须看 `cron_read view=detail` 的 `enabled` 字段**。
- ★ **它会在自己的会话里问「要不要继续？说一声我就再给它排 50 轮」——
  那个会话她看不到** ⇒ 不主动查就没人知道 ⇒
  **12-03 的 3548 秒（4 个额度）白等了 28 小时**。
  ⇒ **每次会话开头顺手查一下 cron 的 `enabled`**（一条命令的事）。
- **恢复**：`cron_update {"task_id": "463191742394721", "enabled": true}`（只传 enabled，别的不传）。
  恢复后 `next_run` 回到下一个 `17 */3 * * *` 的点（Asia/Shanghai）。
- **补判定**：恢复后**手动跑一遍 cron 那 6 步**
  （collect_worker → collect_reports → check_today → award → notify → history → deploy），
  当天丢的额度能补上（`award.py` 一次结清所有待发奖日）。
- **12-03 实测补跑结果**：3548 秒 = 4/2 额度 ⇒ 抽到 **烈咬陆鲨 No.0445**（非闪光，
  圆陆鲨链第 2 阶、该链首次收服、无形态推进），连读 3→**4** 天，图鉴 17→**18/1028**，
  邮件已发；部署 main `0599cea` / gh-pages `24e28fa`。
- ⚠️ **推完 ≠ 线上生效**：Pages 有 CDN 缓存，推完 ~1~2 分钟线上仍是旧的（`?cb=` 也压不住）
  ⇒ **必须等并重查**（这次第 2 次抓取还瞬时解析失败了一次）。
- ⚠️ **恢复后能再跑 50 轮**（8 轮/天 ⇒ 约 6 天）⇒ 到时又会**静默**停一次。

### ★★ 看门狗 cron（2026-12-04 建，防「静默暂停」再发生）

- **task_id `470409217744997`**，名字「训练家图鉴 · 看门狗（主 cron 被暂停了就恢复 + 补判定）」
- **schedule `17 10 * * *`（Asia/Shanghai，每天 10:17）**，每轮一个新会话
- 职责（提示词全文 = 仓库里 `docs/ops/cron-prompt-new-session.txt` 的同款口径）：
  1. `cron_read view=detail` 查主 cron `463191742394721` 的 **`enabled`**
  2. true ⇒ 一句话「主 cron 正常」结束，**不跑判定**
  3. false ⇒ `cron_update enabled=true` 恢复 → **再补跑一整轮判定**
     （collect_worker → collect_reports → check_today → award → notify → history → deploy）
- **选 10:17 的理由**：主 cron 的槽位是 `00/03/06/09/12/15/18/21`，10:17 落在 09:17 和 12:17 之间
  ⇒ 既不跟主 cron 抢同一分钟，也不会跟它并发跑 award。
- **盲区**：每天一次 ⇒ 最长 24 小时才发现（12-03 那次是 28 小时）。
  想更短可以把 schedule 改成 `17 */3 * * *`（额度基本翻倍）。
- ★ **watchdog 自己也只有 50 轮**（平台按「排期轮次」暂停）⇒ 每天一次 = 能撑 50 天。
  它被暂停时同样静默 ⇒ **每天顺手看一眼它的 enabled**（或者靠主 cron 的恢复把它带起来）。
- 提示词的权威副本存 `/workspace/.tooling/watchdog_prompt.txt`（沙箱文件，**不进仓库**）；
  仓库里只留这一节说明 ⇒ 重建提示词时照这里改。

### ★★★ 拉取远端失败**静默**⇒ 用过期 ref reset ⇒ **重复发奖**（2026-12-06 踩到，已修）

**事故**：12-06 23:39 手动补判定时，本地 `git fetch origin main` **连续 3 次超时**，
但脚本里的 `for ... && break` **没检查失败** ⇒ 继续用**两天前**的 `origin/main`（`786efb0`）
去 `git reset --hard` ⇒ 本地账本少了「电束木」（12-05 那天已经在主线发过奖了），
`award.py` 看见「12-05 有量但没发过奖」⇒ **补发了重复的一只（迷你冰）**，并且给 12-06 抽了「一家鼠」。
⇒ 她收到一封「收服了 2 只宝可梦」的邮件，其中**迷你冰是幽灵**（真实那只是电束木）。

**修法（手动合并，勿 rebase）**：
- 以**远端真实最新**（`97f4dbc`）为基线：`collected` 取它的 20 只（含电束木）+ 真货那一只；
- `chains` 取并集（主线 14 条 + 新链；幽灵的链不加）；
- `ledger` / `history` **逐日逐源取 max**；
- `notify_state`：主线 + 真货的键（幽灵的键不加）⇒ 不会重复发信；
- 验：`award.py --dry-run` 必须说「今天已经发过奖了」，`notify.py` 必须说「[通知] 无」；
- 部署：main `b10dcfe` / gh-pages `c36488f`；线上验「迷你冰=False、一家鼠=True」。

**★ 两条铁律（下次别再踩）**：
1. **fetch 失败必须响亮**：`if timeout 90 git fetch ... >log 2>&1; then OK=1; fi`
   —— 5 次都失败就**中止、不动工作区**（脚本里 `exit 9`），**绝不拿旧 ref 去 reset**。
2. **reset 之前先确认远端 ref 是新的**：`git log --oneline -1 origin/main` 要看得出它是最新那批；
   本地对象库里已有 `97f4dbc` 时可以直接用它当基线，不必联网。

**★ 为什么「重复发奖」特别危险**：`award.py` 会一次结清所有待发奖日 ⇒
它**不是**按「今天有没有抽过」判断，而是按「账本里那天有没有发过奖」⇒
账本一旦回退（少了那条 award），它就会**给同一天再抽一只**。
⇒ **账本回退 = 重复发奖**，这是这套系统里最需要防的一种损坏。

### ★ deploy.sh 推 gh-pages 必须先开 HTTP/1.1（2026-12-08 20:17 轮踩到）

- **现象**：同一个 clone，`deploy.sh` 的 **main push 成功**，但 **gh-pages push 5 次重试全挂**
  （`GnuTLS recv error (-110)` / `gnutls_handshake() failed`）⇒ 站点的「今日额度」面板和热力图没更新。
- **原因**：deploy.sh 里两条 push 用的都是默认 HTTP/2 + gnutls；沙箱到 GitHub 的 TLS 栈不稳，
  **HTTP/2 路径更常挂**（clone 那边的经验：默认参数连挂 2 次以上就换 HTTP/1.1）。
- **修法（跑 deploy.sh 之前先设，worktree 的 push 共用这份 repo config ⇒ gh-pages 一起受益）**：
  ```
  cd /workspace/pokemon-reading-dex
  git config http.version HTTP/1.1
  git config http.postBuffer 524288000
  git config http.lowSpeedLimit 0
  git config http.lowSpeedTime 999
  ```
- **结果**：设完再跑 `deploy.sh`，**第一次 gh-pages push 就成**（`+ d5346ac...e7d1a6a HEAD -> gh-pages (forced update)`）。
- **判读**：deploy.sh 的 main push 失败时会重试到打印 `Everything up-to-date` 才算过；
  **只有 gh-pages 那步失败才算真失败**（main 成功 ≠ 站点已更新）。
- **线上校验照旧走 GitHub API**（`contents/dex.json?ref=gh-pages` + Bearer token）
  ⇒ 本轮验到 gh-pages 的 dex.json sha `1683aca`、today.seconds `30873`、collected `22/1028`。

### 2026-12-08 20:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条；两通道都没采纳 ⇒ 不用为它们单独部署。
- weread 今日 30873 秒（34 额度，远超 2）⇒ **09:17 那轮已抽到炎帝 No.0244**（12-08 09:18:13），本轮「今天已经发过奖了」。
- 12-07 只 1446 秒 = 1 额度 < 2 ⇒ 未达标 ⇒ 连读断了，**streak = 1 天**。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（无新宝可梦、streak < 2 不触发提醒），**不是「未配置」**。
- 部署依据：`data/dex.json` 的 today 块变了（19739 → 30873 秒）+ `data/history.json` 变了（25 天）⇒ 跑了 deploy。

### 2026-12-10 14:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- weread 今日 16578 秒（18 额度）⇒ **09:17 那轮已抽到毒刺水母 No.0073**（12-10 09:20:57，玛瑙水母链第 2 阶、非闪光），
  本轮「今天已经发过奖了」；连读 3 天，图鉴 **24/1028**。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（**不是「未配置」**）。
- `history.py` → 27 天；工作区干净（`git status --short` 空）⇒ **不需要 deploy**
  （09:17 那轮已推完：gh-pages `33026bc`，线上 dex.json 已是 24/1028 + 16578 秒）。

### ★ 查 gh-pages 的三个坑（2026-12-10 实测，本轮全踩了）

- ★ **gh-pages 分支里 site/ 的内容在仓库根**，不在 `site/` 子目录下
  （gh-pages 树：`index.html` / `dex.json` / `history.json` / `sources.json` / `app.js` /
  `pomodoro` / `koreader` / `words` / `img` …）
  ⇒ 读线上文件是 `git show origin/gh-pages:dex.json`，**不是** `:site/dex.json`
  （后者报 "path 'site/dex.json' exists on disk, but not in 'refs/remotes/origin/gh-pages'"）。
- ★ **浅克隆不会自动建远端跟踪分支**：`git fetch --depth 1 origin gh-pages` 只落到 `FETCH_HEAD`，
  `origin/gh-pages` 仍不存在（报 "unknown revision"）⇒ 要显式给 refspec：
  `git fetch --depth 1 origin gh-pages:refs/remotes/origin/gh-pages`
- ★ **TLS：只换 HTTP/1.1 不够**（本轮 fetch 报 `gnutls_handshake() failed: The TLS connection was
  non-properly terminated`）⇒ **要同时降 TLS**：`http.sslVersion=tlsv1.2` + `http.sslVerify=false` +
  `http.version=HTTP/1.1`（`HOME=/workspace/.home`），加上 refspec 后**第一次就成**
  ⇒ 印证 2026-12-04 那条补遗，**它才是这台上 git 的稳定解**。

### 2026-12-10 20:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- weread 今日 16578 秒（18 额度，远超 2）⇒ **09:17 那轮已抽到毒刺水母 No.0073**
  （12-10 09:20:57，玛瑙水母链第 2 阶、非闪光），本轮「今天已经发过奖了」；
  连读 3 天，图鉴 **24/1028**。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（**不是「未配置」**）。
- `history.py` → 27 天；工作区干净（`git status --short` 空）⇒ **不需要 deploy**。
- ★ **本轮是空跑**：没有任何数据变化（`data/dex.json` 的 today 块与 14:17 轮完全一致，
  线上 gh-pages 的 dex.json 也是 `9183a86` / 24 只 / 16578 秒）⇒ **一次 deploy 都没跑**。

### ★ gh-pages 的 fetch 配方并不总是管用（2026-12-10 20:17 轮实测）

- **现象**：上面那条「降 TLS + 显式 refspec」的配方，本轮**连挂 3 次全失败**
  （`GnuTLS recv error (-110)` / `gnutls_handshake() failed: The TLS connection was non-properly
  terminated` / `curl 52 Empty reply from server`）⇒ **它不是万能解，只是「多数时候能成」**。
- ★ **clone 那边也是同一套脾气**：默认参数第一次直接 `Empty reply from server`，
  换 HTTP/1.1 加重试才成 ⇒ **重试次数要留着，别一挂就换方向**。
- ★ **查线上内容别死磕 `git fetch gh-pages` —— 走 GitHub API / 直接 curl 更稳**：
  - `GET https://api.github.com/repos/lilia-shound/pokemon-dex/contents/dex.json?ref=gh-pages`
    + `Authorization: Bearer $GITHUB_TOKEN` ⇒ base64 解 `content` 就能拿到线上账本
    （本轮验到 sha `9183a86`、collected 24/1028、today.seconds 16578）。
  - 或直接 `curl https://lilia-shound.github.io/pokemon-dex/dex.json`（走 CDN，绕开 git）
    ⇒ 本轮同样验到 24/1028 + 16578 秒。
  - 两条路都通 ⇒ **「fetch 失败」不等于「线上没更新」**，别急着重跑 deploy 把 gh-pages 再推一遍。

### 2026-12-10 23:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- weread 今日 16578 秒（18 额度，远超 2）⇒ 09:17 那轮已抽到毒刺水母 No.0073
  （12-10 09:20:57，玛瑙水母链第 2 阶、非闪光），本轮「今天已经发过奖了」；
  连读 3 天，图鉴 **24/1028**。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（**不是「未配置」**）。
- `history.py` → 27 天；工作区干净（`git status --short` 空）⇒ **不需要 deploy**
  （site/dex.json 与 data/dex.json 完全一致：today 16578 秒 / 24 只）。
- ★ **本轮也是空跑**：23:17 本来是专门抓微信读书**延迟上报**的那一轮，但桶值
  （2026-12-10 → 16578 秒）和 14:17 / 20:17 两轮**一模一样** ⇒ 今天的延迟上报
  在 14:17 之前就落库了，23:17 不会再有新数据进来。
  ⇒ 「延迟上报最晚 23:17 才有」这个假设在这天不成立，别把空跑当成异常。
- ★ **空跑轮怎么记录**：数据没变 ⇒ **不要跑 deploy.sh**（它会 force push 一遍
  内容完全相同的 gh-pages）；只提交这份 docs 记录、推 main 即可
  （GIT_ASKPASS 传 token，别把 token 拼进 URL）。

### 2026-12-11 09:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- **今日桶 key None（0 秒）⇒ 未达标**（0/2）：09:17 这轮微信读书**还没上报**今天的量
  ⇒ 属正常（延迟上报），等 14:17 / 20:17 / 23:17 那几轮，兜底是次日 09:17 补发。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（**不是「未配置」**）。
- `history.py` → 27 天。
- ★ **本轮不是空跑：12-10 的 weread 桶值被修正了**（16578 → **16701** 秒）⇒
  `data/dex.json` 的 ledger 与 `data/history.json` 都变了 ⇒ **跑了 deploy**
  （main `495e816` / gh-pages `0520db8`；gh-pages 的 push 前两次 TLS 挂了、第 3 次成功）。
- ★ **12-10 的桶值修正不影响结算**：那天已在 09:17 抽到毒刺水母 No.0073，
  额度早满了 ⇒ 只更新读数，不补发。
- 线上已验（GitHub API + CDN 双查）：dex.json sha `66fdb78`（24 只 / today 12-11 0 秒）、
  history.json sha `ede7e77`（27 天 / 12-10 = 16701）。
  ★ **第一次 CDN 直查读到的还是旧值**（updatedAt 12-10）⇒ **Pages 有 CDN 缓存，等 ~1 分钟再查才更新**
  ⇒ 「推完 ≠ 线上生效」，别急着再推一遍 gh-pages。

### 2026-12-11 14:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- **今日桶 key None（0 秒）⇒ 未达标**（0/2）：14:17 这轮微信读书**仍未上报**今天的量
  ⇒ 与 09:17 那轮一致（延迟上报），等 20:17 / 23:17 那几轮，兜底是次日 09:17 补发。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（**不是「未配置」**）；
  本轮 14:18 < 21:00 ⇒「结算进度」与「连读提醒」两个分支都不会触发。
- `history.py` → 27 天。
- ★ **本轮是空跑**：`git status --short` 空（`data/dex.json` / `data/history.json` 都没变）
  ⇒ **没有跑 deploy.sh**，只提交这份 docs 记录、推 main。
- ★ 本轮开局是**全新沙箱** ⇒ 目录不在，先 clone（默认参数一次就成，2201 个文件）
  ⇒ 判据仍是 `scripts/award.py` 在不在。

### 2026-12-11 20:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- **今日桶 key None（0 秒）⇒ 未达标**（0/2）：20:17 这轮微信读书**仍未上报**今天的量
  ⇒ 与 09:17 / 14:17 两轮一致（延迟上报），等 23:17 那轮，兜底是次日 09:17 补发。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` 打印「[通知] 无」= **key 已配但这轮无新内容**（**不是「未配置」**）；
  本轮 20:18 < 21:00 ⇒「结算进度」与「连读提醒」两个分支都不会触发。
- `history.py` → 27 天。
- ★ **本轮是空跑**：`git status --short` 空（`data/dex.json` / `data/history.json` 都没变）
  ⇒ **没有跑 deploy.sh**，只提交这份 docs 记录、推 main。
- ★ 本轮开局是**全新沙箱** ⇒ 目录不在，先 clone（**直接用 HTTP/1.1 配方**，一次就成，
  2201 个文件）；推 main 前 `git fetch --depth 1 origin main:refs/remotes/origin/main`
  一次就成、远端与本地同为 `84752ad`（0/0 分歧）⇒ 推送是 fast-forward。
### ★ deploy.sh 可能被沙箱前台超时杀掉，但推送其实已经成功（2026-12-11 23:17 轮踩到）

- **现象**：跑 `bash scripts/deploy.sh` 时，**命令在 270 秒被沙箱砍掉**（没有任何输出），
  看着像「部署失败」。
- **但两条 push 其实都成功了**：事后用 `git ls-remote` 核对远端 ref：
  - `refs/heads/main` = `a848970`（= 本地 HEAD，完全一致）
  - `refs/heads/gh-pages` = `18dc867`（= 本地 ghp 分支那个提交）
  ⇒ **脚本是在 push 成功之后、收尾 echo 之前挂住的**（老毛病：沙箱 TLS 栈会在
  「推送已经成功之后」挂住不退出 ⇒ deploy.sh 里才给 push 加了 `timeout 120`）。
- ★ **判据**：**别用「命令有没有退出」判断部署成没成，要用 `git ls-remote` 核对远端 ref**：
  ```
  timeout 60 git -c http.version=HTTP/1.1 ls-remote \
    https://github.com/lilia-shound/pokemon-dex.git refs/heads/main refs/heads/gh-pages
  ```
- ★ **注意 deploy.sh 推的是 raw URL（`$PUSH_URL`），不是 `origin` 这个 remote 名**
  ⇒ **push 成功不会更新 `origin/main` 这个远端跟踪分支** ⇒ 用
  `git rev-list --left-right --count origin/main...HEAD` 判断会一直显示「本地领先 1 个」，
  **那是假象，别据此重推**（gh-pages 是 force push，重推会白白改写一次发布历史）。
- ★ **deploy.sh 的最坏耗时超过沙箱前台上限**：推送循环
  `5 × timeout 120 + 4 × sleep 7 ≈ 628 秒` ⇒ 在只有 270 秒前台上限的环境里，
  **deploy.sh 要放后台跑**（或分步手动推），否则会在推送循环里被砍掉。
- ★ **`ls-remote` 也要重试**：本轮前 3 次分别挂在 `Empty reply from server` /
  `gnutls_handshake() failed: The TLS connection was non-properly terminated`，
  第 4 次才成 ⇒ **重试 3-5 次是常态，不是异常**。

### 2026-12-11 23:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- ★ **今日桶终于有数据了**：weread 今日 **1416 秒**（23.6 分钟）= **1 个额度**，
  阈值 1740 秒（2 个额度，含 60 秒容差）⇒ **未达标，今天没有宝可梦**。
  ⇒ 与 09:17 / 14:17 / 20:17 三轮的「桶值 None / 0 秒」不同 ⇒
  **延迟上报在 23:17 这轮才落库**（但量不够，仍要等次日 09:17 兜底补发）。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- ★ **notify.py 本轮发了 2 封邮件**（「训练家图鉴 · 今天 1/2 个额度」+「今天的连读还差 1 个额度」）：
  23:18 ≥ 21:00 + 连读 3 天（≥2）+ 当天没达标 + 当天没发过 ⇒ 两个分支同时触发。
  ★ 这是 12-11 当天的**第一次**发信（前三轮都因 < 21:00 没触发）。
- `history.py` → **28 天**（新增 12-11 = weread 1416）。
- ★ **本轮不是空跑**：`data/dex.json`（today 块 0 → 1416 秒、credit 0 → 1）+
  `data/history.json`（28 天）+ `data/notify_state.json` 都变了 ⇒ **跑了 deploy.sh**；
  ★ 但 **deploy.sh 被沙箱 270 秒前台超时砍掉**，事后核对
  **main `a848970` / gh-pages `18dc867` 都已推上去**（见上面那条）。
- 线上已验（CDN 直查）：dex.json → today 12-11 / 1416 秒 / credit 1 / collectedCount 24；
  history.json → 28 天、末日 12-11 = 1416 ⇒ **站点「今日额度」面板和热力图都是新的**。
- ★ 本轮开局是**全新沙箱** ⇒ 目录不在，**直接用 HTTP/1.1 配方 clone 一次就成**（2201 个文件）。

### 2026-12-12 09:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- 今日桶 key None（0 秒）⇒ 未达标（0/2）：09:17 这轮微信读书**还没上报**今天的量
  ⇒ 属正常（延迟上报），等 14:17 / 20:17 / 23:17 那几轮，兜底是次日 09:17 补发。
- ★ **12-11 那天最终只有 1416 秒（1 个额度）** ⇒ 那天的「待发奖」被结清成「未达标」
  ⇒ **没有补发**（`lastAwardDate` 仍是 2026-12-10）⇒ **连读断了**（streak 3 → 0）。
  ⇒ 也就是说：12-11 差的那 1 个额度，**次日兜底也没救回来**（那天真的只读了 23.6 分钟）。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- ★ **notify.py 发了「连读断了」邮件**（`[通知] 已发送: 训练家图鉴 · 连读断了`）
  —— 第四个分支（断链后的第二天早上 ≥09:00 触发）⇒ 本轮只发了这 1 封（不是「未配置」）。
- `history.py` → **28 天**（12-11 = 1416 未被修正；12-12 还没数据）。
- ★ **本轮不是空跑**：`data/dex.json`（today 块 → 12-12 / 0 秒、streak 3 → 0）+
  `data/history.json`（updatedAt → 12-12）+ `data/notify_state.json` 都变了 ⇒ **跑了 deploy.sh**；
  ★ gh-pages 的 push **第 1 次挂在 `GnuTLS recv error (-110)`、第 2 次成功**
  （main `a9afc64` / gh-pages `f9c1550`）。
- ★ **deploy.sh 本轮放后台跑**（前台 270 秒上限会把它砍掉）⇒ 跑完用 `ls-remote` 核对远端 ref
  （main / gh-pages 都与本地一致）才算过。
- 线上已验（CDN 直查）：dex.json → 24 只 / today 12-12 / 0 秒 / credit 0 / streak 0；
  history.json → 28 天、12-11 = 1416 ⇒ 站点「今日额度」面板和热力图都是新的。
- ★ 本轮开局是**全新沙箱** ⇒ 目录不在，**直接用 HTTP/1.1 配方 clone 一次就成**（2201 个文件）。

### 2026-12-12 14:17 轮实况（供参考）

- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- 今日桶 key 1797004800，weread 今日 **4 秒**（0.1 分）⇒ 额度 **0/2** ⇒ **未达标，今天没有宝可梦**。
  ⇒ 14:18 这个点微信读书只上报了 4 秒，属正常（延迟上报），后面的 20:17 / 23:17 两轮再看；
  兜底仍是次日 09:17 补发（`award.py` 一次结清所有待发奖日）。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- ★ **notify.py 输出了 `[通知] 无`** ⇒ **本轮没有发邮件**。
  这不是「未配置」（key 是配好的）：12-12 的「连读断了」那封在 09:17 那轮已经发过了
  （`notify_state.broken` 里 `2026-12-11` 已记），今天也没达标、连读 0 天 ⇒ 提醒分支同样不触发。
- `history.py` → **29 天**（新增 12-12 = weread 4）。
- ★ **本轮不是空跑**：`data/dex.json`（today 块 0 → 4 秒、sources 写入 weread 4）
  + `data/history.json`（28 → 29 天）有改动 ⇒ **跑了 deploy.sh**；
  ★ gh-pages 的 push **第 1 次挂在 `GnuTLS recv error (-110)`、第 2 次成功**
  （main `766c6e7` / gh-pages `b886674`）。
- ★ **deploy.sh 本轮放后台跑**（前台 270 秒上限会把它砍掉）⇒ 跑完用 `ls-remote` 核对远端 ref
  （main / gh-pages 都与本地一致）才算过。
- 线上已验（CDN 直查）：dex.json → 24 只 / today 12-12 / 4 秒 / credit 0 / streak 0 / lastAward 12-10；
  history.json → 29 天、末日 12-12 = 4 ⇒ 站点「今日额度」面板和热力图都是新的。
- ★ 本轮开局是**全新沙箱** ⇒ 目录不在，**直接用 HTTP/1.1 配方 clone 一次就成**（2201 个文件）。

### 2026-12-12 20:17 轮实况（供参考）

- 本轮开局是**全新沙箱** ⇒ 目录不在，用 **HTTP/1.1 配方 clone 一次就成**（2201 个文件）。
- ★ **工具侧新坑（PTC）**：本轮 `run_code` 的第一个 bash 子调用卡死（`ls` 一直没返回），
  之后**整轮 `run_code` 都被拒**（`PTC_PREVIOUS_CALL_PENDING` → 「No new child operation was admitted」），
  连纯 JS 程序都进不去 ⇒ 最后是 **spawn 一个 General 子 agent** 跑完的全部步骤。
  ⇒ **下一轮若撞到同样的报错，别在 `run_code` 上死循环重试，直接开子 agent。**
- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- 今日桶 key 1797004800，weread 今日 **4 秒**（与 14:17 那轮**一模一样，没再涨**）⇒ 额度 **0/2**
  ⇒ **未达标，今天没有宝可梦**。
  ⇒ 20:17 这个点微信读书仍然只上报了 4 秒；**关键轮是 23:17**（延迟上报窗口），
  兜底仍是**次日 09:17 补发**（`award.py` 一次结清所有待发奖日）。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` → **`[通知] 无`** ⇒ 本轮**没发邮件**。
  这**不是「未配置」**（key 是配好的）：12-12 的「连读断了」那封 09:17 已经发过
  （`notify_state.broken` 里 `2026-12-11` 已记），今天没达标、streak 0 ⇒ 提醒分支同样不触发。
- `history.py` ⇒ **29 天**（与 14:17 那轮相同；12-12 仍只有 4 秒，没多出新的一天）。
- ★ **本轮确实是空跑**：`data/dex.json` / `data/history.json` / `site/dex.json` / `data/notify_state.json`
  四份文件的工作区 md5 与 `git show HEAD:<file>` **完全一致** ⇒ 零改动
  ⇒ **没跑 deploy.sh**（五个触发条件全不满足）。
  ⇒ 只把这份运维笔记提交并推了 main（**docs-only**，不动 `site/`、不动 gh-pages）。
- 图鉴维持 **24/1028**、streak 0、lastAward 2026-12-10；HEAD 与 `origin/main` 同步。
### 2026-12-13 10:17 看门狗轮实况（供参考）

- ★ **主 cron 又被平台自动暂停了**（`enabled=false`）⇒ 看门狗第 3 次撞上「静默暂停」
  （前两次：12-03 停了 28 小时、12-04 才建了看门狗）。
  ⇒ **12-12 20:17 之后再也没有新轮次**：**12-12 23:17 与 12-13 09:17 两轮被漏掉**。
  ⇒ 已用 `cron_update {"task_id":"463191742394721","enabled":true}` 恢复（只传 enabled，别的不传）。
- 本轮由**看门狗**（task `470409217744997`）代跑补判定，跑的是同一套 6 步
  （collect_worker → collect_reports → check_today → award → notify → history → deploy），
  口径一行没改。
- 投递通道（worker）队列空；issue 投递箱 0 条 ⇒ 两通道都没采纳。
- 今日桶 key None（0 秒）⇒ 额度 **0/2** ⇒ **未达标，今天没有宝可梦**。
  ⇒ 10:18 这个点微信读书还没上报今天的量，属正常（延迟上报）；
  兜底仍是今天 14:17 / 20:17 / 23:17 那几轮，最坏次日 09:17 补发。
- ★ **12-12 那天最终也只有 4 秒**（0 个额度，monthly 桶里查到的）⇒ 那天同样没达标
  ⇒ **没有待发奖日** ⇒ award.py 本轮**没有补发**（输出里没有任何「★ 获得」）。
  ⇒ 漏掉的那两轮**没有造成漏发奖**（只是少看了两次读数）。
- `[守卫] 已与远端 main 对账：本地 24 只 / 远端 24 只（一致）` ⇒ 账本没回退、没有冲突。
- `notify.py` → **`[通知] 无`** ⇒ 本轮**没发邮件**（key 是配好的，**不是「未配置」**；
  今天没达标、streak 0 < 2 ⇒ 「结算进度」「连读提醒」两个分支都不触发；
  「连读断了」那封 12-12 09:17 已经发过，`notify_state.broken` 里 `2026-12-11` 已记）。
- `history.py` → **29 天**（与 12-12 那轮相同；12-13 还没数据）。
- ★ **本轮不是空跑**：`data/dex.json` 的 today 块从 12-12 / 4 秒 → **12-13 / 0 秒**、
  `data/history.json` 的 updatedAt → 12-13 ⇒ **跑了 deploy.sh**
  （main `4ba1d44` / gh-pages `d1f9b57`；gh-pages **第一次 push 就成**，没走重试）。
- 线上已验（GitHub API 查 gh-pages 的 blob sha）：dex.json sha `0f94b3d`
  （24 只 / today 12-13 / 0 秒 / credit 0 / streak 0 / lastAward 12-10）、
  history.json sha `64d1cdf`（29 天 / updatedAt 12-13）⇒ 站点「今日额度」面板和热力图都是新的。
  ★ 本轮的 main push 也用 `git ls-remote` 核对过：main `4ba1d44` = 本地 HEAD，gh-pages `d1f9b57`。
- ★ 本轮开局是**全新沙箱** ⇒ 目录不在，**直接用 HTTP/1.1 配方 clone 一次就成**（2201 个文件）。
- 图鉴维持 **24/1028**、streak 0、lastAward 2026-12-10。

