/* ============================================================
   KOReader 阅读时长落地页
   —— 手机扫二维码落到的那一页：
        https://lilia-shound.github.io/pokemon-dex/koreader/?days=2026-11-21:25,2026-11-20:50
      它只做三件事：
        1. 把短链里的 days= 展开成「哪天读了多久」
        2. 折算成几个额度（per 从 sources.json 读；拉不到退回 15）
        3. **点「交上去」直接交**（免登录投递通道，不用登录 GitHub）；
           交不上去的先存在本机（pendingIngest.koreader），下次打开自动补发；
           通道没开时**退回老办法**（打开预填好的 GitHub 新建 issue 页，人点 Submit）。
   —— 这一页**只报数**：抽卡权只在服务端，它自己不动图鉴。

   线格式（`YYYY-MM-DD:分钟`，逗号分隔，日期倒序）的解析规则是**定死的**，
   与 Lua 的 `Report.decode_days`、Python 的 `parse_days` 一一对应：
     - 一段必须**完全**匹配才收；不完全匹配就**整段丢掉**（不 trim、不做别的容错）
     - 数字只认 ASCII 0-9
     - 解析不出来任何一天 ⇒ 页面显示友好提示，不显示一个空的 0
   ============================================================ */
'use strict';

(function () {

  /* ---------- 中枢接线 ---------- */
  const CDN = 'https://lilia-shound.github.io/pokemon-dex/';
  const REPO = 'lilia-shound/pokemon-dex';
  const SOURCE_ID = 'koreader';
  const ISSUE_NEW = 'https://github.com/' + REPO + '/issues/new';
  /** 拉不到 sources.json 时的兜底口径（与服务端注册表一致：15 分钟 = 1 个额度） */
  const DEFAULT_PER = 15;
  /** 单日上限（分钟）—— 服务端 credit_for_day 会先夹到它再折算 */
  const DEFAULT_MAX_PER_DAY = 1440;

  /* ---------- 免登录投递通道 · 常量 ---------- */
  /**
   * 待发队列的 localStorage 键 —— **必须按源分开**。
   *
   * 三个子页（番茄钟 / 背单词 / KOReader）**同源 ⇒ 共用同一份 localStorage**。
   * 若本页也用 'pendingIngest'（番茄钟页那个键），两个页面的条目会混在一个数组里 ⇒
   * 队列超 50 条时 slice(-50) 会**静默丢掉别页最老的那条报告**。
   * ⇒ 本页用 'pendingIngest.koreader'；番茄钟页是 'pendingIngest'，背单词页是 'pendingIngest.words'。
   */
  const PENDING_KEY = 'pendingIngest.koreader';
  /** 单次投递的超时（毫秒） */
  const INGEST_TIMEOUT_MS = 30000;   // ★ 30 秒：实测从国内打这个接收端，**首包**（新边缘 IP / 冷启动）要 7~45 秒
  /**
   * 投递进行中（连点两次「交上去」时用它挡住第二次）。
   *
   * workers.dev 在国内慢，15 秒超时窗口里很容易再点一下 ⇒ 两个 POST 同时在飞；
   * 两个都失败的话，同一份报告会入队两次，白占 50 条上限、还把别的报告挤掉。
   */
  let INGESTING = false;

  /* ---------- 线格式 ---------- */
  /**
   * 一天里每一段的样子：YYYY-MM-DD:分钟
   *
   * **数字只认 ASCII 0-9** —— 所以用 [0-9] 而不是 \d
   * （JS 的 \d 本来也就是 ASCII-only，这里写出来是让规则一眼可见；
   *  Lua 的 %d 只认 ASCII，Python 的 \d 会认 Unicode 数字 —— 那边才必须用 [0-9]）。
   *
   * JS 的 `$`（没有 /m flag）只匹配字符串**末尾** ——
   * 所以 "2026-11-21:25\n" 这种带尾换行的段在这里**不匹配**（整段丢掉），
   * 与 Lua 一致（Python 侧现在也用 fullmatch，三端一样紧 —— 见 tests/test_koreader_lua.py）。
   */
  const WIRE_CHUNK = /^([0-9]{4}-[0-9]{2}-[0-9]{2}):([0-9]+)$/;

  /* ---------- 纯逻辑（浏览器与 node 都跑得起来） ---------- */

  /**
   * 把天数串解成 {日期: 分钟}。
   * @param {string} wire 形如 "2026-11-21:25,2026-11-20:50"
   * @returns {Object<string, number>}
   */
  function parseDays(wire) {
    const out = {};
    const text = (wire === null || wire === undefined) ? '' : String(wire);
    if (!text) return out;
    for (const chunk of text.split(',')) {
      const m = WIRE_CHUNK.exec(chunk);
      if (m) out[m[1]] = parseInt(m[2], 10);   // "007" ⇒ 7（与 Lua/Python 一致）
    }
    return out;
  }

  /**
   * 把 {日期: 分钟} 编回天数串（日期倒序，逗号分隔）—— Lua 的 Report.encode_days。
   * @param {Object<string, number>} days
   * @returns {string}
   */
  function encodeDays(days) {
    return Object.keys(days || {}).sort().reverse()
      .map(d => d + ':' + days[d]).join(',');
  }

  /**
   * 一天折算多少额度：**按天**向下取整（不跨天凑零头）。
   * 与服务端 scripts/sources.py 的 credit_for_day 口径一致：
   * 先夹到单日上限、再夹到 0，最后 // per。
   * @param {number} minutes
   * @param {number} per 多少分钟 = 1 个额度
   * @param {number} cap 单日上限（分钟）
   * @returns {number}
   */
  function creditsForDay(minutes, per, cap) {
    let amount = Number(minutes);
    if (!Number.isFinite(amount)) amount = 0;
    if (amount > cap) amount = cap;
    if (amount < 0) amount = 0;
    return Math.floor(amount / per);
  }

  /**
   * 这些分钟一共折算多少个额度：**按天 floor 再相加**。
   * 例：25 分钟 + 50 分钟、per=15 ⇒ 1 + 3 = 4（不是 floor(75/15) = 5）。
   * @param {Object<string, number>} days
   * @param {number} per
   * @param {number} cap
   * @returns {number}
   */
  function creditsForDays(days, per, cap) {
    const p = Number(per) >= 1 ? Number(per) : DEFAULT_PER;
    const c = Number(cap) >= 0 ? Number(cap) : DEFAULT_MAX_PER_DAY;
    let total = 0;
    for (const d of Object.keys(days || {})) total += creditsForDay(days[d], p, c);
    return total;
  }

  /**
   * 把每天的分钟数**夹到单日上限**。
   *
   * 为什么要在落地页夹：服务端 `scripts/collect_reports.py` 的规则是
   * 「任一天超过该源的 maxPerDay ⇒ **整份报告丢弃**」——
   * 而插件的 collect_days 不夹单日分钟数 ⇒ 理论上能产出服务端拒收的报告，
   * 而页面只字不提 ⇒ 用户会以为交上去了。所以在编 body 时先夹住，
   * 夹过的那些天要在页面上说清楚（见 renderClampNote）。
   *
   * **夹取的口径要与 creditsForDay 一致**（两道夹）：
   *   1. 不是数的（NaN / undefined）⇒ 当 0；
   *   2. 超上限 ⇒ 夹到上限；负数 ⇒ 夹到 0。
   * 两边口径不一致 ⇒ 页面显示的分钟数、额度、提交的值会对不上。
   *
   * @param {Object<string, number>} days
   * @param {number} cap 单日上限（分钟）
   * @returns {{days: Object<string, number>, clamped: Array<{day: string, raw: number, capped: number}>}}
   */
  function clampDays(days, cap) {
    const limit = Number(cap) >= 0 ? Number(cap) : DEFAULT_MAX_PER_DAY;
    const out = {};
    const clamped = [];
    Object.keys(days || {}).forEach(d => {
      const raw = Number(days[d]);
      let amount = Number.isFinite(raw) ? raw : 0;   // 不是数的当 0（与 creditsForDay 一样）
      if (amount > limit) amount = limit;            // 超上限 ⇒ 夹到上限
      if (amount < 0) amount = 0;                    // 负数 ⇒ 夹到 0
      out[d] = amount;
      // 只有「超上限被夹」才提示（那是用户该知道、也该改的事）；
      // 负数 / 非数是脏数据 ⇒ 静默归零（不然服务端会把整份报告丢掉）。
      if (raw > limit) clamped.push({ day: d, raw: raw, capped: amount });
    });
    return { days: out, clamped: clamped };
  }

  /**
   * 最新的一天（日期倒序里的第一个）。ISO 日期字符串比大小就是比日期先后。
   * @param {Object<string, number>} days
   * @returns {string} 没有就空串
   */
  function latestDay(days) {
    const keys = Object.keys(days || {}).sort();
    return keys.length ? keys[keys.length - 1] : '';
  }

  /**
   * 报告体：{v, source, days} —— 服务端 scripts/collect_reports.py 的 parse_report 认这个格式。
   * days 的键按**日期倒序**排（跟天数串一个顺序，读起来顺）。
   * @param {Object<string, number>} days
   * @returns {Object}
   */
  function buildReport(days) {
    const ordered = {};
    Object.keys(days || {}).sort().reverse().forEach(d => { ordered[d] = days[d]; });
    return { v: 1, source: SOURCE_ID, days: ordered };
  }

  /**
   * issue 的标题：`[report] koreader <最新的一天>`。
   * @param {Object<string, number>} days
   * @returns {string}
   */
  function buildIssueTitle(days) {
    return '[report] ' + SOURCE_ID + ' ' + latestDay(days);
  }

  /**
   * 预填好的 GitHub 新建 issue 链接（与番茄钟那套同一个格式）。
   * @param {Object<string, number>} days
   * @returns {string}
   */
  function buildIssueUrl(days) {
    return ISSUE_NEW + '?title=' + encodeURIComponent(buildIssueTitle(days)) +
      '&body=' + encodeURIComponent(JSON.stringify(buildReport(days)));
  }

  /* ---------- 免登录投递通道（纯逻辑：浏览器与 node 都跑得起来） ---------- */

  /**
   * 页面侧的两个口子 —— node 探针里可以替换。
   *
   * 这一页是 IIFE，浏览器里才有 DOM；而投递这套逻辑**必须能真跑一遍**才算测过
   * （只做子串匹配等于没测）⇒ 把「写提示」和「重画页面」收成两个可替换的函数：
   * 页面里是默认实现，node 里换成收集器 / 空函数。
   */
  const ui = {
    /** 写一行**纯文本**提示（结果提示用这个 —— 服务器来的错误消息不能当 HTML 插） */
    hint: function (text) {
      if (typeof document === 'undefined') return;
      const el = document.querySelector('#submitHint');
      if (!el) return;
      const msg = String(text == null ? '' : text);
      // ★ 内容没变就别重写 DOM —— 重写会把内容换掉，
      //   鼠标按下到松开那一下就点空了。
      if (el.textContent !== msg) el.textContent = msg;
    },
    /** 状态变了要重画（页面里是 renderDays） */
    render: function () {
      if (typeof document === 'undefined') return;
      renderDays();
    },
  };

  /* ---------- 日期与天数的把关（与服务端同一口径） ---------- */

  /**
   * 是不是**真实存在**的 YYYY-MM-DD（2026-02-30 这种会被踢掉）。
   *
   * ★ 与服务端 worker/lib/validate.cjs 的 isDate **同一口径** ——
   *   服务端是**整份拒收**（不是只拒那一天）⇒ 客户端就不该放它过去。
   * @param {string} s
   * @returns {boolean}
   */
  function isRealDate(s) {
    if (typeof s !== 'string' || s.length !== 10) return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s + 'T00:00:00Z');
    if (isNaN(d.getTime())) return false;
    return d.toISOString().slice(0, 10) === s;
  }

  /**
   * 北京时间（UTC+8）的今天。
   *
   * ★ 写死 +8 小时，与服务端 worker/lib/validate.cjs 的 todayCst 同一口径
   *   （账本、图鉴页、服务端全部按 Asia/Shanghai 分天）。
   * @param {number} [nowMs] 现在（毫秒）；不给就用 Date.now()
   * @returns {string} YYYY-MM-DD
   */
  function todayCst(nowMs) {
    const ms = (typeof nowMs === 'number' && Number.isFinite(nowMs)) ? nowMs : Date.now();
    return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /**
   * 把要交上去的那些天**过一遍服务端也会过的那几关**。
   *
   * 服务端 worker/lib/validate.cjs 是**整份拒收**的：
   *   - 日期不是真日期（2026-02-30）⇒ 拒；
   *   - 日期在未来（按 UTC+8 的今天判）⇒ 拒；
   *   - 一次超过 30 天 ⇒ 拒。
   * ⇒ 客户端先剔掉这些天（并说明剔了哪些），不然整份报告交不上。
   *
   * @param {Object<string, number>} days {日期: 量}
   * @returns {{days: Object<string, number>, dropped: Array<{day: string, why: string}>}}
   */
  function filterReportDays(days) {
    const MAX_DAYS = 30;                    // 与服务端 MAX_REPORT_DAYS 对齐
    const today = todayCst();
    const raw = days || {};
    const ok = {};
    const dropped = [];
    Object.keys(raw).sort().forEach(day => {
      if (!isRealDate(day)) {
        dropped.push({ day: day, why: '不是真实存在的日期' });
      } else if (day > today) {
        dropped.push({ day: day, why: '日期在未来' });
      } else {
        ok[day] = raw[day];
      }
    });
    const kept = Object.keys(ok).sort().slice(-MAX_DAYS);
    if (kept.length < Object.keys(ok).length) {
      const keep = new Set(kept);
      Object.keys(ok).forEach(day => {
        if (!keep.has(day)) dropped.push({ day: day, why: '一次最多带 ' + MAX_DAYS + ' 天' });
      });
    }
    const out = {};
    kept.forEach(day => { out[day] = ok[day]; });
    dropped.sort((a, b) => (a.day < b.day ? -1 : (a.day > b.day ? 1 : 0)));
    return { days: out, dropped: dropped };
  }

  /* ---------- 待发队列 ---------- */

  /**
   * 本机存储现在能不能用 —— 读抛异常就是不能用（隐私模式 / 无痕 / 企业策略）。
   *
   * ★ 存不住的时候**必须说出来**（见 flushPending）：否则她以为
   *   「已存着，下次打开自动补发」，其实那份报告已经没了。
   */
  let STORAGE_OK = true;

  /** 读待发队列（坏数据当空队列）。 */
  function pendingQueue() {
    let raw = null;
    try {
      raw = window.localStorage.getItem(PENDING_KEY);
    } catch (e) {
      STORAGE_OK = false;      // ★ 读不了 ⇒ 队列不可信（不许假装它是真的空队列）
      return [];
    }
    STORAGE_OK = true;
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }   // 坏数据当空队列（**不是**存储不可用）
  }
  /** 写待发队列（只留最近 50 条）。 */
  function savePending(list) {
    try {
      // ★ 超限时**静默丢掉最老的那条** —— 这是规格里定的取舍，不改行为。
      //   丢的是最老的报告（最可能已经过期），保的是最近的 50 条。
      window.localStorage.setItem(PENDING_KEY, JSON.stringify((list || []).slice(-50)));
      return true;
    } catch (e) { /* 存不住就算了 —— 顶多这次没交上 */ return false; }
  }
  /**
   * 把一份报告排进待发队列。
   * @param {Object} report 要排队的报告
   * @param {boolean} toFront true = 塞回队首（补发失败时用，保持「最老在前」）
   * @returns {boolean} **存住没有**（存不住时调用方不许说「已存着」）
   */
  function enqueueReport(report, toFront) {
    const list = pendingQueue();
    if (!toFront) {
      list.push(report);
      return savePending(list);
    }
    // ★ 放回队首的那条**一定留住** —— 队列满 50 条时 slice(-50) 会把它挤掉
    //   （它在 index 0）⇒ 那条报告就永远丢了，等于「补发失败」＝「丢数据」。
    //   ⇒ 留「队首那条 + 最近 49 条」。
    list.unshift(report);
    const kept = list.length > 50 ? [list[0]].concat(list.slice(-49)) : list;
    return savePending(kept);
  }
  /** 取出队首（没有就 null）。 */
  function shiftPending() {
    const list = pendingQueue();
    if (!list.length) return null;
    const head = list.shift();
    savePending(list);
    return head;
  }

  /**
   * 把一份报告 POST 到免登录通道。
   * 成功返回服务端的回包；失败**抛异常**（调用方负责提示与排队）。
   *
   * ★ 失败要分「永久」与「暂时」：
   *   - 4xx（429 除外）⇒ 服务端说这份报告**本身**有问题 ⇒ 再试一万次也一样；
   *   - 网络抽风 / 5xx / 429 ⇒ 重试有用。
   *   分不出来的话，调用方只能把每一条都当成「下次还能成」⇒ 一条毒丸能堵死整条队列。
   */
    async function postIngest(report) {
    if (!ingestAvailable()) {
      throw new Error('免登录通道没开');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, INGEST_TIMEOUT_MS);
    const startedAt = Date.now();
    let resp = null;
    let text = '';
    try {
      resp = await fetch(state.ingest.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dex-Token': state.ingest.token || '' },
        body: JSON.stringify(report),
        signal: ctrl.signal,
      });
      // ★ 读 body 也要在超时窗口里 —— fetch 收到**响应头**就 resolve 了，
      //   之后 resp.text() 读 body 没有任何超时保护 ⇒ body 迟迟不来时
      //   postIngest 永不 settle ⇒ 按钮被永久卡住（INGESTING 清不掉）。
      text = await resp.text();
    } catch (err) {
      // ★ 超时 / 连不上 都说人话：英文的 AbortError、Failed to fetch
      //   出现在她眼前等于没说 —— 而且这两种的处置完全不同（等一会儿 vs 查网络）。
      const aborted = !!(err && err.name === 'AbortError');
      const e = new Error(aborted
        ? '等了 ' + Math.round(INGEST_TIMEOUT_MS / 1000) + ' 秒还没交上去'
        : '连不上接收端（没网 / 被拦 / DNS）');
      e.kind = aborted ? 'timeout' : 'network';
      e.elapsedMs = Date.now() - startedAt;
      // ★ 诊断钩子是**可选**的（node 探针里没有它）⇒ 用 typeof 守卫，
      //   不许直接调用（那会 ReferenceError，整套客户端测试直接挂）。
      if (typeof diagLine === 'function') {
        diagLine('失败', 'kind=' + e.kind + ' 用时=' + e.elapsedMs + 'ms 原文=' +
          ((err && err.message) ? err.message : ''));
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!resp.ok || !data || data.ok !== true) {
      // ★ 失败要分「永久」与「暂时」：
      //   - 4xx（429 除外）⇒ 服务端说这份报告**本身**有问题 ⇒ 再试一万次也一样；
      //   - 网络抽风 / 5xx / 429 ⇒ 重试有用。
      //   分不出来的话，调用方只能把每一条都当成「下次还能成」⇒ 一条毒丸能堵死整条队列。
      //
      // ★ 文案也在这里就地分好：她截图给我时，一句「HTTP 500」分不出是
      //   「凭证过期」「服务端挂了」还是「这份报告被拒」。
      const cls = (resp.status === 401 || resp.status === 403) ? '凭证不对'
        : (resp.status === 429) ? '服务端正忙'
          : (resp.status >= 500) ? '服务端出错'
            : '服务端拒收';
      const detail = (data && data.error) ? String(data.error) : '';
      const msg = cls + (detail && detail.indexOf(cls) < 0 ? '：' + detail : '') +
        '（HTTP ' + resp.status + '）';
      const err = new Error(msg);
      err.status = resp.status;
      err.permanent = (resp.status >= 400 && resp.status < 500 && resp.status !== 429);
      // ★ 机器可读的分类（auth / busy / client / server）—— 给以后加别的调用方用。
      err.kind = (resp.status === 401 || resp.status === 403) ? 'auth'
        : (resp.status === 429 ? 'busy'
          : (resp.status >= 400 && resp.status < 500 ? 'client' : 'server'));
      err.elapsedMs = Date.now() - startedAt;
      err.raw = text ? text.slice(0, 500) : '';
      if (typeof diagLine === 'function') {
        diagLine('失败', 'kind=' + err.kind + ' status=' + resp.status +
          ' 用时=' + err.elapsedMs + 'ms');
        if (err.raw) diagLine('响应体', err.raw);
      }
      throw err;
    }
    // ★ 成功也把服务端说的东西带回去（id / 收到时刻 / 用时 / 原文）——
    //   「已记录」三个字不够，她截图时得能对上队列里是哪一条。
    data.status = resp.status;
    data.elapsedMs = Date.now() - startedAt;
    data.raw = text ? text.slice(0, 500) : '';
    const rid = String(data.id || '');
    // ★ worker 的 id 形状是 `q:<毫秒>-<6 位随机>` ⇒ **要显示的是最后那段随机码**
    //   （前面那段是时间戳 ⇒ 两条挨着的记录会显示成一样，对不上队列里那一条）。
    const tail = rid.lastIndexOf(':') >= 0 ? rid.slice(rid.lastIndexOf(':') + 1) : rid;
  const short = tail.length > 8 ? tail.slice(0, 8) : tail;
    let when = '';
    try {
      const d = new Date(data.receivedAt || Date.now());
      if (!isNaN(d.getTime())) {
        when = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
      }
    } catch (e) { when = ''; }
    data.receipt = '#' + (short || '-') + (when ? ' · ' + when : '');
    if (typeof diagLine === 'function') {
      diagLine('提交', JSON.stringify(report));
      diagLine('成功', 'status=' + data.status + ' id=' + (data.id || '-') +
        ' 用时=' + data.elapsedMs + 'ms');
      if (data.raw) diagLine('响应体', data.raw);
    }
    return data;
  }

  /**
   * 诊断模式开了吗？（`?diag=1` 或 `#diag`）
   *
   * ★ 为什么不直接在页面上挂一个开关：三个子页的 DOM 各不相同，
   *   多一个按钮就多一处要同步维护；URL 参数不占地方，她截图时也顺手。
   */
  function diagOn() {
    try {
      if (typeof location === 'undefined' || !location) return false;
      return /[?&]diag=1(?:&|$)/.test(location.search || '') || location.hash === '#diag';
    } catch (e) { return false; }
  }

  /**
   * 诊断模式才写：把请求 / 响应原文摊在页面底下（最多留 12 行）。
   * 手机上点一次「交上去」、截一张图，就能看到全链路。
   */
  function diagLine(label, text) {
    if (!diagOn() || typeof document === 'undefined' || !document) return;
    let box = document.getElementById('diagBox');
    if (!box) {
      box = document.createElement('pre');
      box.id = 'diagBox';
      box.style.cssText = 'position:fixed;left:0;right:0;bottom:0;max-height:40vh;' +
        'overflow:auto;margin:0;padding:8px 10px;background:rgba(20,16,12,.92);' +
        'color:#f4e8d0;font:12px/1.5 ui-monospace,monospace;' +
        'white-space:pre-wrap;word-break:break-all;z-index:9999';
      (document.body || document.documentElement).appendChild(box);
    }
    const lines = box.textContent ? box.textContent.split('\n') : [];
    lines.push('[' + label + '] ' + text);
    box.textContent = lines.slice(-12).join('\n');
    box.scrollTop = box.scrollHeight;
  }


  /** 免登录通道现在能不能用？（配置在、开着、有地址） */
  function ingestAvailable() {
    return !!(state.ingest && state.ingest.enabled === true && state.ingest.url);
  }

  /**
   * 写一条**结果提示**（已收进服务端 / 交不上去 / 补发了 N 条）。
   *
   * 结果提示记在 state.lastSubmit 里：页面重画时优先显示它，
   * 她换了数（手动补一天）就把它清掉 ⇒ 状态说明回到前台。
   */
  function setResult(text) {
    state.lastSubmit = { msg: String(text == null ? '' : text) };
    ui.hint(state.lastSubmit.msg);
  }

  /**
   * 结果提示作废（状态说明回到前台），**并把整页重画一遍**。
   *
   * ★ 必须重画，不能只清 state：只清 state 的话，页面上那句「已收进服务端 ✓」
   *   会一直挂到下一次重画为止 —— 她补录了别的天数之后，看到的还是
   *   「已收进服务端 ✓」，而那条提示其实已经过时了。
   *
   * ★ 调用方**不用**再 renderDays() —— 这里已经重画过了。
   */
  function clearResult() {
    state.lastSubmit = null;
    ui.render();
  }

  /**
   * 「现在是什么状态、怎么交」—— **通道开着与关着说法不同**。
   *
   * 这是两条完全不同的路（直投 vs 老办法）⇒ 她看到的话必须不一样，
   * 否则她不知道到底交没交上去。
   */
  function statusHint() {
    if (!Object.keys(state.reportDays || {}).length) {
      return '还没读到时长 —— 重新扫一次带天数的链接，或在下面手动补一天。';
    }
    // ★ 通道配置还没读到 ⇒ **不许**说「会打开 GitHub 的新建 issue 页」
    //   （那是「通道被关了」的话术；注册表还没到的时候说它属于误导）。
    if (!state.registryLoaded) {
      return '正在读通道配置……稍等一下再点「交上去」。';
    }
    return ingestAvailable()
      ? '点「交上去」直接交（不用登录 GitHub）。'
      : '点「交上去」会打开 GitHub 的新建 issue 页，在那个页面上点一下 Submit 才算交上去。';
  }

  /**
   * 补发结果怎么说（各页的提示机制不同 ⇒ 这句话三页一样，喊话的地方不一样）。
   * @param {number} sent 补发成功几条
   * @param {number} dropped 有几条被服务端拒收、丢弃了
   * @returns {string}
   */
  function flushMsg(sent, dropped) {
    const parts = [];
    if (sent > 0) parts.push('补发了 ' + sent + ' 条');
    if (dropped > 0) parts.push('有 ' + dropped + ' 条服务端拒收，已丢弃');
    return parts.join('，');
  }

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
      const u = new URL(String(state.ingest.url || ''));
      u.pathname = '/ping';
      url = u.toString();
    } catch (e) {
      return { ok: false, kind: 'client', message: '通道地址不对 · 先别交报告' };
    }
    const startedAt = Date.now();
    let resp = null;
    let text = '';
    // ★ 自检**也要有超时窗口** —— 不然网络半死不活时按钮永远没反应，
    //   她会以为按钮坏了。窗口跟投递一样（实测首包可能要 7~45 秒）。
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, INGEST_TIMEOUT_MS);
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'X-Dex-Token': state.ingest.token || '' },
        signal: ctrl.signal,
      });
      text = await resp.text();
    } catch (e) {
      clearTimeout(timer);
      const timedOut = !!(e && e.name === 'AbortError');
      return {
        ok: false, kind: timedOut ? 'timeout' : 'network',
        elapsedMs: Date.now() - startedAt,
        message: (timedOut ? '链路不通（超时）' : '链路不通（网络）') + '· 先别交报告',
      };
    }
    clearTimeout(timer);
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

  /** 把上次没交上去的补发掉（页面打开时调一次）。 */
  async function flushPending() {
    if (!ingestAvailable()) return;      // 通道没开 ⇒ 没有可补的（也别把它越攒越多）
    let sent = 0;
    let dropped = 0;
    let report = shiftPending();
    // ★ 存储读不了（隐私模式 / 无痕）⇒ 待发队列根本用不了 ⇒
    //   **必须说出来**（不许假装一切正常 —— 她会以为「报告还在，下次就补上了」）。
    if (!STORAGE_OK) {
      setResult('这台设备的浏览器不让存东西 —— 待发队列用不了，这次没能补发。');
      return;
    }
    while (report) {
      try {
        await postIngest(report);
        sent++;
      } catch (e) {
        if (e && e.permanent) {
          // ★ 服务端说这份报告**本身**有问题（4xx）⇒ 再试一万次也一样 ⇒
          //   丢掉这一条、**继续发下一条**（不许 break ——
          //   否则排在它后面的、本来能交上去的报告会被这一条永久堵死）。
          dropped++;
        } else {
          // 暂时性失败（网络抽风 / 5xx / 429）⇒ **放回队首**（不是队尾！）——
          // 队列是「最老在前」的，放回队尾会把它排到最后，越攒越晚才交上去。
          enqueueReport(report, true);
          break;
        }
      }
      report = shiftPending();
    }
    if (sent || dropped) setResult(flushMsg(sent, dropped));
  }

  /**
   * 提交：点一下就交上去。
   *
   * 三条路：
   *   1. 通道开着 ⇒ 直接 POST 上去；交不上就**存进待发队列**，下次打开补发。
   *   2. 通道没开（还没部署、或被回滚关了）⇒ **退回老办法**：
   *      打开 GitHub 的新建 issue 页（少了这个分支，部署窗口里她点提交只会报错）。
   *   3. 连点两次 ⇒ 只发一个 POST（见 INGESTING）。
   */
  async function doSubmit() {
    // ★ 连点两次「交上去」⇒ 只发一个 POST。
    //   workers.dev 在国内慢，15 秒超时窗口里很容易再点一下 ⇒ 两个 POST 同时在飞；
    //   两个都失败的话，同一份报告会入队两次，白占 50 条上限、还把别的报告挤掉。
    if (INGESTING) { setResult('正在交上去，稍等一下'); return; }
    // ★ 报告要发**夹过单日上限**的那些天（用 state.reportDays，别用 state.days）
    const days = state.reportDays || {};
    if (!Object.keys(days).length) {
      setResult('还没有读到时长 —— 先扫一次带天数的链接。');
      return;
    }
    // ★ 通道配置**还没读到** ⇒ **什么都不做**（不开窗口、不发 POST）。
    //   「还没读到配置」与「通道被关了」是两件事：后者才走老办法。
    //   （以前这两种情况被当成同一件事 ⇒ 她明明能直投，却拿到了 GitHub 新建 issue 页。）
    if (!state.registryLoaded) {
      setResult('还在读通道配置，稍等一下再点');
      return;
    }
    // ★ 通道没开（还没部署、或被回滚关了）⇒ **退回老办法**：
    //   直接开 GitHub 的新建 issue 页。少了这个分支，部署窗口里她点提交只会报错。
    if (!ingestAvailable()) {
      window.open(state.issueUrl || '#', '_blank', 'noopener');
      setResult('已打开提交页 —— 在 GitHub 那个页面上点一下 Submit');
      return;
    }
    const report = buildReport(days);
    INGESTING = true;
    try {
      const data = await postIngest(report);
      setResult(submitOkMsg(Object.keys(days).length, data.receipt));
    } catch (err) {
      // ★ 存不进去的时候**不许说「已存着」** —— 那份报告是真的没了，
      //   她却会以为下次打开就会补上 ⇒ 只能请她走老办法。
      const saved = enqueueReport(report);
      setResult(submitFailMsg(err, saved));
    } finally {
      // ★ 成功、失败、异常都要清 —— 不清的话她再也点不动「交上去」了。
      INGESTING = false;
    }
  }

  /* ---------- 页面状态 ---------- */

  /** 页面当前状态：解出来的天数、额度口径、算出来的额度、issue 链接。
   *
   *  - `days`       —— 短链里解出来的**原始**分钟数（一天一个键）
   *  - `reportDays` —— **夹过单日上限**的分钟数（真正提交给服务端的就是它）
   *  - `clamped`    —— 被夹过的那些天（{day, raw, capped}）—— 页面上要提示
   *  - `dropped`    —— 被剔掉的天（未来的日期 / 假日期 / 超过 30 天）—— 页面上要说明
   *  - `registryLoaded` —— **注册表已经生效**（读到真注册表了，或者兜底口径生效了）
   *  - `ingest`     —— 免登录通道的配置（从 sources.json **顶层**读；没有就是 null ⇒ 走老办法）
   *  - `lastSubmit` —— 提交结果提示（{msg}）：有它就别让「当前状态」的说明盖掉它
   *
   *  `registryLoaded` 为什么要有：页面**第一次**渲染用的是默认口径（per=15），
   *  注册表是之后异步换上去的 ⇒ 「画完了」**不等于**「注册表生效了」。
   *  测试要证明「per 来自注册表」，等的必须是这个标志，不是「页面画完了」。
   */
  const state = {
    days: {}, reportDays: {}, clamped: [], dropped: [],
    per: DEFAULT_PER, cap: DEFAULT_MAX_PER_DAY,
    credits: 0, issueTitle: '', issueUrl: '',
    registryLoaded: false,
    ingest: null,      // 免登录通道的配置（从 sources.json 顶层读）
    lastSubmit: null,  // 提交结果提示（{msg}）
  };

  const API = {
    parseDays, encodeDays, creditsForDay, creditsForDays,
    latestDay, buildReport, buildIssueTitle, buildIssueUrl, clampDays,
    DEFAULT_PER, DEFAULT_MAX_PER_DAY, SOURCE_ID, ISSUE_NEW, REPO, CDN,
    /* 免登录投递通道 —— 一并挂出来，node 探针要能真跑这几段 */
    PENDING_KEY, INGEST_TIMEOUT_MS,
    pendingQueue, savePending, enqueueReport, shiftPending,
    postIngest, ingestAvailable, flushPending, doSubmit, statusHint, pingLink,
    /* 日期与天数的把关 —— 探针要能真跑（也要跟服务端对拍） */
    isRealDate, todayCst, filterReportDays, flushMsg, recompute,
    isIngesting: function () { return INGESTING; },
    loadRegistry,
    ui, state,
  };

  /* node 侧（tests/koreader_landing_spec.js）要 require 这个文件做对拍；
     浏览器侧则把同一份 API 挂到 window 上，方便浏览器测试直接问。 */
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (typeof globalThis !== 'undefined') globalThis.KoreaderLanding = API;

  /* ---------- 页面部分（只在浏览器里跑） ---------- */
  if (typeof document === 'undefined') return;

  const $ = s => document.querySelector(s);

  /** 从链接里取 days 参数。
   *
   * 用 URLSearchParams（表单解码）：%2B ⇒ 「+」、%20 ⇒ 空格 —— 都是**原样还原**。
   * 插件生成的那条短链里只有 ASCII 的「日期:分钟」，不会有歧义。 */
  function readWire() {
    try {
      return new URLSearchParams(window.location.search).get('days') || '';
    } catch (e) {
      return '';
    }
  }

  /** 额度口径：per 与单日上限都从 sources.json 读；拉不到就用默认的 15 分钟 */
  function loadRegistry() {
    return fetch(CDN + 'sources.json', { cache: 'no-cache' })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(d => {
        const src = (d && d.sources && d.sources[SOURCE_ID]) || null;
        if (!src) throw new Error('注册表里没有 ' + SOURCE_ID + ' 源');
        const per = Number(src.per);
        if (!(per >= 1)) throw new Error('per 不对：' + src.per);
        const cap = Number(src.maxPerDay);
        // 免登录通道的配置 —— **同一份 sources.json 的顶层**，不再多发一个请求
        state.ingest = (d && d.ingest && typeof d.ingest === 'object') ? d.ingest : null;
        return { per: per, cap: (cap >= 0) ? cap : DEFAULT_MAX_PER_DAY };
      })
      .catch(err => {
        // 失败原因**不要整个吞掉**：线上注册表挂了会静默退回 15，事后无从查。
        // 打个 warn 就能在浏览器控制台里看到「为什么退回了默认口径」。
        console.warn('[koreader] 读注册表失败，退回默认口径（' + DEFAULT_PER +
          ' 分钟 = 1 个额度）：', err);
        // 拉不到注册表 ⇒ 不知道通道开没开 ⇒ **退回老办法**（老办法不需要配置）
        state.ingest = null;
        return { per: DEFAULT_PER, cap: DEFAULT_MAX_PER_DAY };
      });
  }

  /** 渲染有效天数的那一屏 */
  function renderDays() {
    // 显示的是**要提交给服务端的那份**（夹过单日上限的）——
    // 页面写 1440、报 1440、额度也按 1440 算，三者永远一致。
    const keys = Object.keys(state.reportDays).sort().reverse();   // 日期倒序：最新的一天在前
    const list = $('#dayList');
    // ★ 内容没变就别重写 DOM —— 重画时把行换掉，鼠标按下到松开那一下会点空。
    //   （口径变了 ⇒ 额度变了 ⇒ 内容其实变了 ⇒ 该重写。）
    const rows = keys.map(d => [d, state.reportDays[d],
      creditsForDay(state.reportDays[d], state.per, state.cap)]);
    const rowKey = state.per + '/' + state.cap + '|' + JSON.stringify(rows);
    if (list.dataset.rows !== rowKey) {
      list.innerHTML = '';
      rows.forEach(r => {
        const li = document.createElement('li');
        li.innerHTML = '<span class="d"></span><span class="m"></span><span class="c"></span>';
        li.querySelector('.d').textContent = r[0];
        li.querySelector('.m').textContent = r[1] + ' 分钟';
        li.querySelector('.c').textContent = r[2] + ' 个额度';
        list.appendChild(li);
      });
      list.dataset.rows = rowKey;
    }
    let total = 0;
    keys.forEach(d => { total += state.reportDays[d]; });
    $('#totalMin').textContent = total + ' 分钟';
    $('#creditNum').textContent = state.credits;
    $('#creditCount').textContent = state.credits;
    $('#perNote').textContent = state.per + ' 分钟 = 1 个额度（按天算，零头不计）';

    // 提交按钮：没有可交的天数时禁用（<button> 的原生禁用 + aria-disabled）
    const has = keys.length > 0;
    const submit = $('#submitBtn');
    // ★ 自检按钮同样要等注册表 —— 通道配置没读到时它连「通道有没有开」都不知道，
    //   点下去只会说「通道没开」⇒ 那是在骗她（真机验证时踩到过）。
    var pingBtn = $('#btnPing');
    if (pingBtn) pingBtn.disabled = !state.registryLoaded;
    if (submit) {
      // ★ 通道配置还没读到 ⇒ 按钮也置灰 —— 她一眼就知道「还没准备好」，
      //   不会以为功能没上线，也不会点出一个「已打开提交页」的老办法降级。
      if (has && state.registryLoaded) {
        submit.removeAttribute('aria-disabled');
        submit.disabled = false;
      } else {
        submit.setAttribute('aria-disabled', 'true');
        submit.disabled = true;
      }
    }
    // 老办法的链接（**永远留着** —— workers.dev 在国内可能抽风，这是兜底）
    const old = $('#oldWayBtn');
    if (old) old.href = state.issueUrl || '#';
    // 提示行：**结果提示优先**，没有才说「现在是什么状态、怎么交」
    const hint = $('#submitHint');
    if (hint) {
      const msg = state.lastSubmit ? state.lastSubmit.msg : statusHint();
      // ★ 内容没变就别重写 DOM —— 重写会把那句话的内容换掉。
      if (hint.textContent !== msg) hint.textContent = msg;
    }
    const titleEl = $('#issueTitle');
    if (titleEl) titleEl.textContent = state.issueTitle;
    renderClampNote();
    renderDroppedNote();
  }

  /** 单日超上限时的提示（有夹取才显示，没有就藏起来） */
  function renderClampNote() {
    const note = $('#clampNote');
    if (!note) return;
    if (!state.clamped.length) {
      note.hidden = true;
      note.textContent = '';
      return;
    }
    note.hidden = false;
    note.textContent = '⚠️ ' + state.clamped.map(c =>
      c.day + ' 那天读了 ' + c.raw + ' 分钟，超过单日上限 ' + state.cap +
      ' 分钟 —— 提交时按 ' + c.capped + ' 分钟报（服务端会把超上限的报告整份丢掉）。'
    ).join(' ');
  }

  /**
   * 被剔掉的天（未来的日期 / 假日期 / 一次超过 30 天）—— **必须说明，不许静默丢**。
   *
   * 为什么：服务端是整份拒收 ⇒ 她手动补了一个未来的日期，那份报告就永远交不上；
   * 不说的话她会以为「记上了」，额度却一直不来。
   */
  function renderDroppedNote() {
    const note = $('#droppedNote');
    if (!note) return;
    if (!state.dropped.length) {
      note.hidden = true;
      note.textContent = '';
      return;
    }
    note.hidden = false;
    note.textContent = '⚠️ ' + state.dropped.map(d => d.day + '（' + d.why + '）').join('、') +
      ' 没有算进这份报告 —— 服务端会把带这些日子的报告整份拒收。';
  }

  /* ---------- 补录：手动加一天 ---------- */

  /**
   * 手动加一天（短链里没带的那天，或者补前天忘了报的那天）。
   *
   * ★ 手动加的天**也要过单日上限** —— `recompute()` 里的
   *   `clampDays(state.days, cap)` 会把它夹住（不然能被刷额度）。
   * ★ 之前是「没读出有效时长」那一屏（mainBox 藏着）的话，加完要把主区放出来。
   */
  function addManualDay() {
    var dateEl = document.getElementById('manualDate');
    var minEl = document.getElementById('manualMinutes');
    var hint = document.getElementById('manualHint');
    var day = ((dateEl && dateEl.value) || '').trim();
    var minutes = parseInt((minEl && minEl.value) || '', 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      if (hint) hint.textContent = '先选一个日期。';
      return false;
    }
    if (!(minutes >= 0) || isNaN(minutes)) {
      if (hint) hint.textContent = '填一下那天的分钟数（没有就读 0）。';
      return false;
    }
    state.days[day] = minutes;
    if (hint) hint.textContent = '记下了 ' + day + ' —— ' + minutes + ' 分钟。';
    if (minEl) minEl.value = '';
    // 之前是「没读出有效时长」那一屏 ⇒ 现在有数据了，把主区放出来
    if (!Object.keys(state.reportDays || {}).length) {
      state.per = DEFAULT_PER;
      state.cap = DEFAULT_MAX_PER_DAY;
      var bad = document.getElementById('badBox');
      var main = document.getElementById('mainBox');
      if (bad) bad.hidden = true;
      if (main) main.hidden = false;
    }
    recompute();
    // ★ 补了一天 ⇒ 之前那句「已收进服务端 ✓」作废（数已经变了）⇒ 整页重画。
    //   clearResult() 内部会重画（它把结果提示清掉，再把状态说明放回前台）。
    clearResult();
    // 注册表还没到的时候，等真口径到了再算一遍
    if (!state.registryLoaded) {
      loadRegistry().then(function (reg) {
        state.per = reg.per;
        state.cap = reg.cap;
        recompute();
        renderDays();
        state.registryLoaded = true;
      });
    }
    return true;
  }

  /** 绑定手动补记的表单。 */
  function bindManualDay() {
    var btn = document.getElementById('manualAdd');
    if (btn) btn.addEventListener('click', addManualDay);
  }

  /**
   * 绑定「交上去」按钮。
   *
   * ★ 调用处必须挂 .catch —— doSubmit 是异步的，漏了会在控制台留一条
   *   "Unhandled promise rejection"，页面看着像坏了（浏览器的 console 错误）。
   *   （doSubmit 内部已经把「交不上去」兜成提示了，这里只是最后一道保险。）
   */
  function bindSubmit() {
    var btn = document.getElementById('submitBtn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (btn.getAttribute('aria-disabled') === 'true') return;
      doSubmit().catch(function () { /* 出不了什么岔子，别让控制台红 */ });
    });
    // ★ 自检链路：点一下就知道「能不能交上去」（不用先去扫一段带时长的链接）。
    //   这一页没有 toast() ⇒ 结果写进提示行（setResult）。
    var pingBtn = document.getElementById('btnPing');
    if (pingBtn) {
      pingBtn.addEventListener('click', function () {
        pingLink().then(function (r) { setResult(r.message); });
      });
    }
  }

  /** 渲染「没读出有效时长」那一屏 */
  function renderBad() {
    $('#badBox').hidden = false;
    $('#mainBox').hidden = true;
  }

  /** 按当前口径（per / cap）重算一遍：夹上限后的天数、额度、issue 链接 */
  function recompute() {
    const clamped = clampDays(state.days, state.cap);
    // ★ 服务端会**整份拒收**带「未来的日期 / 假日期 / 超过 30 天」的报告 ⇒
    //   在客户端先剔掉（剔了哪些要在页面上说明），不然整份报告交不上。
    const filtered = filterReportDays(clamped.days);
    state.reportDays = filtered.days;      // 真正提交给服务端的是它
    state.clamped = clamped.clamped;       // 被夹过的天（页面上要提示）
    state.dropped = filtered.dropped;      // 被剔掉的天（页面上要说明）
    // 额度按**夹后**的分钟数算（与提交给服务端的那份完全一致）——
    // 不要用 state.days（原始值）：那样「显示的分钟数 / 额度 / 提交的值」会各说各话。
    state.credits = creditsForDays(state.reportDays, state.per, state.cap);
    // 标题只用**最新的一天**（days 与 reportDays 的键是同一批，取谁都一样）⇒ 跟着 reportDays 走。
    state.issueTitle = buildIssueTitle(state.reportDays);
    state.issueUrl = buildIssueUrl(state.reportDays);
  }

  /** 主流程：解线 → 算额度 → 渲染；然后去拉注册表（拉到了就按真口径重算） */
  function boot() {
    bindManualDay();
    bindSubmit();
    state.days = parseDays(readWire());
    const keys = Object.keys(state.days);
    if (!keys.length) {
      // 一条都没解出来 ⇒ 友好提示，不是空白页、也不是一个空的 0
      // ★ **不许在这里 return** —— 她不带 ?days= 参数打开落地页时
      //   （书签、历史记录、手输网址）上次攒着的待发报告也要补发。
      renderBad();
    } else {
      state.per = DEFAULT_PER;
      state.cap = DEFAULT_MAX_PER_DAY;
      recompute();
      $('#badBox').hidden = true;
      $('#mainBox').hidden = false;
      renderDays();
    }

    // 注册表是唯一的额度口径来源；**拉不到就用默认值 15**（绝不让页面卡在「载入中…」）
    // ★ 不管有没有解出天数都要拉 —— 没解出天数时也得知道通道开没开，
    //   才好把上次攒着的待发报告补发掉。
    loadRegistry().then(reg => {
      state.per = reg.per;
      state.cap = reg.cap;
      recompute();
      // 注册表（真口径或兜底口径）**已经生效** ⇒ 这一行是「可以断言了」的信号。
      // ★ 放在 renderDays **之前**：按钮解禁、提示换成「通道开着 / 关着」的话，
      //   都要靠这个标志 —— 放在之后的话，页面会一直停在「正在读通道配置」。
      //   （数字仍然是新口径的：recompute() 已经在上面跑过了。）
      state.registryLoaded = true;
      renderDays();
      // ★ 上次没交上去的补发掉（注册表到了 ⇒ 知道通道开没开）。
      //   这里必须挂 .catch —— flushPending 是异步的，漏了会在控制台留一条
      //   "Unhandled promise rejection"，页面看着像坏了。
      flushPending().catch(function () { /* 补发失败就下次再说 */ });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

})();
