// ==UserScript==
// @name         百词斩 · 训练家图鉴
// @namespace    https://lilia-shound.github.io/pokemon-dex/
// @version      1.1.0
// @description  在百词斩网页版读出「今天背了多少词」，一键带进训练家图鉴的记数页（只带数，不代提交）
// @author       Mavis
// @match        https://baicizhan.com/*
// @match        https://www.baicizhan.com/*
// @match        https://*.baicizhan.com/*
// @updateURL    https://lilia-shound.github.io/pokemon-dex/bcz-dex.user.js
// @downloadURL  https://lilia-shound.github.io/pokemon-dex/bcz-dex.user.js
// @grant        none
// @run-at       document-start
// ==/UserScript==

/* ============================================================
   百词斩 · 训练家图鉴（油猴脚本）
   —— 在百词斩网页版上认出「今天背了多少词」，给一个小浮层：
      默认填上认出来的数 → 点「打开记数页」把它带进
      https://lilia-shound.github.io/pokemon-dex/words/?words=N
   —— **只带数，绝不自动提交**：最后那一下由她点（抽卡权只在服务端）。
   —— **不读也不发任何 Cookie / 凭证**：只读页面上的文字与页面自己请求回来的 JSON。
   —— 口径：今天背的词数 = **新学 + 复习**（百词斩首页/学习日历展示的就是这个口径）。
   —— ★ 百词斩按「**组**」说话（真机文案：「复习 0/109 组」），**1 组 = 10 个单词**
   ——   ⇒ 认到组会换算成词（浮层里会写「12 组 × 10 = 120 个词」给你核对）。
   ——   「X/Y 组」这种进度形式只取**斜杠前**那个数（今天已完成的那部分），
   ——   斜杠后的是待背的总量，**不算今天的成果**。
   —— ⚠️ 百词斩 App 左上角的「需新学 15 / 需复习 1」是**剩余量**，
      不是今天的成果 ⇒ 脚本把它们当**排除项**，绝不会把「还要背多少」
      当成「今天背了多少」。
   —— 零外部依赖：不引 jQuery、不引 CDN。
   ============================================================ */
(() => {
  "use strict";

  /* ---------- 纯逻辑（浏览器与 node 都跑得起来） ---------- */

  /** 记数页地址（带上今天背了多少个词） */
  const LANDING_BASE = "https://lilia-shound.github.io/pokemon-dex/words/";

  /**
   * 单日词数的「防呆天花板」。
   *
   * 注册表里 words 源的 maxPerDay 是 500 ⇒ 一天真背了 800 词都算离谱。
   * 这个天花板用来挡掉两类误读：
   *   - 累计总量（「累计学会 12000 个词」这种）；
   *   - 词书总量（「本词书共 3200 词」这种）。
   * 超了就当**没认出来**（宁可让她手填，也不填一个错的数）。
   */
  const SANITY_MAX = 2000;

  /**
   * 「**组**」= 10 个单词（百词斩按组排词）。
   *
   * ★ 这是**最容易记错 10 倍**的地方：百词斩的界面按「组」说话
   *   （真机文案：「复习 0/109 组」），而我们的口径是「个词」
   *   （注册表 words.per = 100 个 = 1 个额度）⇒ 认到组必须换算成词。
   *   少记 10 倍的后果很隐蔽：她明明背够了，却一直显示「1 / 2 个额度」。
   */
  const GROUP_WORDS = 10;

  /** 单位 → 换算成「个词」的系数（没有单位就按 1 算，浮层上会说清楚） */
  const UNIT_FACTORS = {
    "组": GROUP_WORDS,
    "单词": 1,
    "词": 1,
    "个": 1,
  };

  /**
   * 关键词清单 —— **总数**类（数字本身就是「今天背了多少」）。
   * 长的排前面（匹配时先试长的）。
   */
  const TOTAL_LABELS = [
    "今日学习量", "今日已学习", "今日已学", "今日学习", "今日单词", "今日完成",
    "今日已背", "今日背", "今日完成量", "今日记住了", "今日学习词数",
    "今天学习量", "今天已学习", "今天已学", "今天学习", "今天单词", "今天完成", "今天已背",
    "本日学习量", "本日已学", "本日学习",
    "学习量", "完成量", "已学习", "已学", "已完成", "已背", "完成", "学完", "已掌握",
    "背了", "记住了", "已斩",
  ];

  // ──────────────────────────────────────────────────────────────
  // 备用区：真机上发现新写法，就加进上面那个数组（**加完不用改别处**）。
  // 匹配时 labelRegex() 会按长度自动重排，长的优先 —— 所以不用手工维护顺序。
  // 唯一的规矩：别把「还要背多少」的写法加成正面标签（那是 REMAINING_LABELS 的事）。
  //
  // 例（确实见到再取消注释）：
  //   "今日词数", "今日累计", "今日扫词",
  // ──────────────────────────────────────────────────────────────


  /**
   * 关键词清单 —— **分量**类（新学 / 复习）。
   * 两个都有 ⇒ 相加（口径就是「新学 + 复习」）；只有一个 ⇒ 当成半个口径，会在浮层上说清楚。
   */
  const NEW_LABELS = [
    "今日新学", "今天新学", "本日新学", "新学单词", "新学", "新词",
  ];

  // ──────────────────────────────────────────────────────────────
  // 备用区：真机上发现新写法，就加进上面那个数组（**加完不用改别处**）。
  // 匹配时 labelRegex() 会按长度自动重排，长的优先 —— 所以不用手工维护顺序。
  // 唯一的规矩：别把「还要背多少」的写法加成正面标签（那是 REMAINING_LABELS 的事）。
  //
  // 例（确实见到再取消注释）：
  //   "今日词数", "今日累计", "今日扫词",
  // ──────────────────────────────────────────────────────────────

  const REVIEW_LABELS = [
    "今日复习", "今天复习", "本日复习", "已复习", "复习了", "复习",
  ];

  // ──────────────────────────────────────────────────────────────
  // 备用区：真机上发现新写法，就加进上面那个数组（**加完不用改别处**）。
  // 匹配时 labelRegex() 会按长度自动重排，长的优先 —— 所以不用手工维护顺序。
  // 唯一的规矩：别把「还要背多少」的写法加成正面标签（那是 REMAINING_LABELS 的事）。
  //
  // 例（确实见到再取消注释）：
  //   "今日词数", "今日累计", "今日扫词",
  // ──────────────────────────────────────────────────────────────


  /**
   * **排除清单** —— 这些标签后面的数字是「**还要**背多少」，不是今天的成果。
   *
   * 匹配时先扫这一份：只要某个数字落在排除项的数字范围里，
   * 那个数字就**不算数**（哪怕它同时被「新学 / 复习」这些正面标签命中）。
   *
   * ⚠️ 这份清单是本脚本最容易搞反的地方：
   * 「需新学 15 / 需复习 1」= 剩下要背的 ⇒ 绝不能当成今天的成果。
   */
  const REMAINING_LABELS = [
    "需新学", "需复习", "需背", "需学习", "需单词", "需完成", "需记忆",
    "还剩", "剩余", "剩余量", "还需", "还有",
    "待复习", "待新学", "待学习", "待背", "待完成",
    "未学习", "未学", "未背", "未完成", "未掌握",
  ];

  // ──────────────────────────────────────────────────────────────
  // 备用区：真机上发现新写法，就加进上面那个数组（**加完不用改别处**）。
  // 匹配时 labelRegex() 会按长度自动重排，长的优先 —— 所以不用手工维护顺序。
  // 唯一的规矩：别把「还要背多少」的写法加成正面标签（那是 REMAINING_LABELS 的事）。
  //
  // 例（确实见到再取消注释）：
  //   "今日词数", "今日累计", "今日扫词",
  // ──────────────────────────────────────────────────────────────


  /** 「新学 30 复习 107」这种挨着的算一组（字符距离上限） */
  const PAIR_WINDOW = 80;

  /** 转义正则里的特殊字符 */
  function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /** 关键词 → 正则（长的排前面，匹配时先试长的） */
  function labelRegex(labels) {
    const sorted = labels.slice().sort((a, b) => b.length - a.length);
    return new RegExp("(" + sorted.map(escapeRe).join("|") + ")(\\s*[:：]?\\s*)(\\d{1,6})", "g");
  }

  /**
   * 数字后面的单位（没有就是空串）。
   *
   * ★ 「12/109 组」这种进度形式：单位在**斜杠那一段的末尾**，不在数字紧后面。
   *   百词斩的「复习 0/109 组」就是这么写的 ⇒ 单位探测要能跨过斜杠。
   *
   * @param {string} text
   * @param {number} numEnd 数字结束的位置
   * @returns {string} 单位（组/单词/词/个），认不出就是空串
   */
  function unitAfter(text, numEnd) {
    const tail = text.slice(numEnd, numEnd + 24);
    const slash = /^\s*\/\s*\d{1,6}\s*(单词|组|词|个)/.exec(tail);
    if (slash) return slash[1];
    const direct = /^\s*(单词|组|词|个)/.exec(tail);
    return direct ? direct[1] : "";
  }

  /**
   * 在一段文字里找出所有「标签 + 数字」。
   * @param {string} text
   * @param {string[]} labels 关键词清单
   * @returns {Array<{label: string, value: number, unit: string, factor: number,
   *                  start: number, numStart: number, numEnd: number}>}
   */
  function findLabelMatches(text, labels) {
    const re = labelRegex(labels);
    const out = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      const label = m[1];
      const gap = m[2] || "";
      const digits = m[3];
      const numStart = m.index + label.length + gap.length;
      const numEnd = numStart + digits.length;
      const unit = unitAfter(text, numEnd);
      out.push({
        label: label,
        value: Number(digits),
        unit: unit,
        // ★ 组要换算成词（1 组 = 10 个词）；其余单位 1:1；没单位按 1 算。
        factor: unit ? (UNIT_FACTORS[unit] || 1) : 1,
        start: m.index,
        numStart: numStart,
        numEnd: numEnd,
      });
    }
    return out;
  }

  /**
   * 这个数字是不是落在某个「剩余量」的范围里？
   * （「需新学 15」里的 15 ⇒ 是；「今日学习 137」里的 137 ⇒ 不是）
   */
  function isRemaining(cand, remainingList) {
    return remainingList.some((r) => r.numStart <= cand.numStart && cand.numEnd <= r.numEnd);
  }

  /** 标签前面不远处有没有「今日 / 今天 / 本日」？ */
  function hasTodayNear(text, pos) {
    const before = text.slice(Math.max(0, pos - 12), pos);
    return /今日|今天|本日/.test(before);
  }

  /** 标签本身的可信度：带「今日」的最可信，其次是「已学/完成」，最后是「…量」 */
  function labelScore(label) {
    if (/^(今日|今天|本日)/.test(label)) return 50;
    if (/^(已|完成|学完|背了|记住)/.test(label)) return 30;
    if (/量$/.test(label)) return 20;
    return 10;
  }

  /** 挑一个最可信的候选（分数高的赢；同分取文档里靠前的那个） */
  function pickBest(cands, text) {
    let best = null;
    let bestScore = -1;
    for (const c of cands) {
      const s = labelScore(c.label) + (hasTodayNear(text, c.start) ? 20 : 0);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    return best;
  }

  /**
   * 找「新学 + 复习」这一组（挨在一起的两个数）。
   * 多个候选时：带「今日」的那组赢；都没有就取最靠前的一组。
   */
  function findPair(news, reviews, text) {
    let best = null;
    let bestScore = -1;
    for (const n of news) {
      for (const r of reviews) {
        const gap = Math.max(n.numStart, r.numStart) - Math.min(n.numEnd, r.numEnd);
        if (gap > PAIR_WINDOW) continue;
        const score =
          (hasTodayNear(text, n.start) ? 20 : 0) +
          (hasTodayNear(text, r.start) ? 20 : 0) -
          gap * 0.01;
        if (score > bestScore) {
          bestScore = score;
          best = { neu: n, rev: r, gap: gap };
        }
      }
    }
    return best;
  }

  /**
   * 取候选附近的一小段原文（浮层上给她看：这个数是从哪句话读来的）。
   *
   * 两头都**避开半个数字**：切出来的片段里出现「…需新学 1」（其实是 15 的一半）
   * 会让她以为脚本读错了 ⇒ 切完之后把首尾残缺的数字串去掉。
   */
  function snippetAround(text, cand) {
    const before = text.slice(Math.max(0, cand.start - 12), cand.start).replace(/^\s*\d+\s*/, "");
    const after = text.slice(cand.numEnd, Math.min(text.length, cand.numEnd + 10)).replace(/\s*\d+\s*$/, "");
    return (before + (before && !/\s$/.test(before) ? " " : "") + cand.label + " " + cand.value + after)
      .replace(/\s+/g, " ")
      .trim();
  }

  /** 一组候选（两个挨着的数）跨着的那一小段原文 */
  function snippetAcross(text, first, last) {
    const from = Math.max(0, first.start - 10);
    const to = Math.min(text.length, last.numEnd + 8);
    return text.slice(from, to).replace(/\s+/g, " ").trim();
  }

  /**
   * 从**页面文字**里认「今天背了多少词」。
   *
   * 优先级：总数标签 > 新学 + 复习 > 单个分量。
   * 「需新学 / 需复习 / 还剩 / 剩余」这类**剩余量**一律排除。
   *
   * @param {string} text 页面可见文字（document.body.innerText）
   * @returns {?{value: number, kind: string, label: string, snippet: string}}
   *   kind: total（总数）| sum（新学+复习）| partial（只读到一半）
   *   认不出来 ⇒ null（**绝不瞎猜一个数填进去**）
   */
  function parseCountsFromText(text) {
    if (typeof text !== "string" || !text.trim()) return null;

    const remaining = findLabelMatches(text, REMAINING_LABELS);
    const totals = findLabelMatches(text, TOTAL_LABELS).filter((c) => !isRemaining(c, remaining));
    const news = findLabelMatches(text, NEW_LABELS).filter((c) => !isRemaining(c, remaining));
    const revs = findLabelMatches(text, REVIEW_LABELS).filter((c) => !isRemaining(c, remaining));

    // ★ 一律换算成「个词」之后再判断合理性：组要先 ×10。
    //   防呆上限（2000 词）卡的是**词数**，不是组数。
    const words = (c) => c.value * c.factor;
    const sane = (list) => list.filter((c) => words(c) > 0 && words(c) <= SANITY_MAX);

    if (sane(totals).length) {
      const best = pickBest(sane(totals), text);
      return {
        value: words(best),
        raw: best.value,
        unit: best.unit,
        kind: "total",
        label: best.label,
        snippet: snippetAround(text, best),
      };
    }

    const pair = findPair(sane(news), sane(revs), text);
    if (pair) {
      const value = words(pair.neu) + words(pair.rev);
      if (value > 0 && value <= SANITY_MAX) {
        return {
          value: value,
          raw: pair.neu.value + pair.rev.value,
          // 两个数单位一致才报单位（不一致时别把两个数相加说成「N 组」）
          unit: (pair.neu.unit === pair.rev.unit) ? pair.neu.unit : "",
          kind: "sum",
          label: pair.neu.label + " + " + pair.rev.label,
          snippet: snippetAcross(text, pair.neu, pair.rev),
        };
      }
    }

    if (sane(news).length) {
      const best = pickBest(sane(news), text);
      return {
        value: words(best),
        raw: best.value,
        unit: best.unit,
        kind: "partial",
        label: best.label,
        snippet: snippetAround(text, best),
      };
    }
    if (sane(revs).length) {
      const best = pickBest(sane(revs), text);
      return {
        value: words(best),
        raw: best.value,
        unit: best.unit,
        kind: "partial",
        label: best.label,
        snippet: snippetAround(text, best),
      };
    }
    return null;
  }


  /* ---------- 认不出时的自诊断（**不参与认数**，只解释「为什么没认出来」） ---------- */

  /**
   * 「像数字但不是词数」的噪声形态。
   *
   * ★ 这份清单只给**诊断**用（告诉她「这些数字我看到了，但没敢当成词数」），
   *   绝不参与认数 —— 认数只认关键词表。宁可认不出，也不要认错。
   */
  const NOISE_PATTERNS = [
    { name: "时间", re: /\d{1,2}\s*[:：]\s*\d{2}/ },
    { name: "百分比", re: /\d+(?:\.\d+)?\s*[%％]/ },
    { name: "等级", re: /(?:Lv|LV|lv)\s*\.?\s*\d+/ },
    { name: "排名", re: /第\s*\d+\s*[名位]/ },
    { name: "连续天数", re: /连续\s*\d+\s*天/ },
    { name: "页码", re: /\d+\s*\/\s*\d+/ },
    { name: "日期", re: /20\d{2}\s*[-/年]\s*\d{1,2}(?:\s*[-/月]\s*\d{1,2})?/ },
  ];

  /** 取数字附近的一小段原文（诊断用，最长 18 字） */
  function noiseFreeContext(text, start, end) {
    const before = text.slice(Math.max(0, start - 8), start);
    const after = text.slice(end, Math.min(text.length, end + 8));
    return (before + text.slice(start, end) + after).replace(/\s+/g, " ").trim().slice(0, 24);
  }

  /**
   * 页面上「像数量」的数字（**已排除时间 / 百分比 / 等级 / 排名 / 页码 / 日期**）。
   *
   * ★ 只用于诊断输出，不会自动填进输入框 ——
   *   看不出百词斩的真实 DOM 时，「猜一个数」很容易把「还需背 1 个」变成
   *   「今天背了 1 个」，那比没认出来糟得多。
   *
   * @param {string} text 页面可见文字
   * @param {number} [limit] 最多返回几个（默认 12）
   * @returns {Array<{value: number, context: string}>}
   */
  function collectNumberCandidates(text, limit) {
    const spans = [];
    for (const p of NOISE_PATTERNS) {
      const re = new RegExp(p.re.source, "g");
      let m;
      while ((m = re.exec(text)) !== null) {
        const at = m[0].search(/\d/);
        if (at < 0) continue;
        // 整段匹配都算噪声覆盖（「12:30」里的 12 和 30 都被盖住）
        spans.push({ start: m.index + at, end: m.index + m[0].length });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    const out = [];
    const re = /\d{1,6}/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (out.length >= (limit || 12)) break;
      const value = Number(m[0]);
      const start = m.index;
      const end = start + m[0].length;
      if (!(value > 0 && value <= SANITY_MAX)) continue;
      if (spans.some((s) => start < s.end && s.start < end)) continue;
      out.push({ value: value, context: noiseFreeContext(text, start, end) });
    }
    return out;
  }

  /** 把候选列表拼成「137（今日学习 137 词）、15（需新学 15）」这样的一行 */
  function describeCandidates(list) {
    if (!list.length) return "没有";
    return list.map((c) => c.value + "（" + c.context + "）").join("、");
  }

  /**
   * 认不出来时**自己说清楚为什么**（控制台 + 浮层共用同一段文字）。
   *
   * @param {string} text 页面可见文字（与 parseCountsFromText 同一个入参）
   * @returns {{ok: boolean, reason: string, lines: string[],
   *            totals: Array, news: Array, reviews: Array,
   *            remaining: Array, numbers: Array}}
   */
  function diagnoseText(text) {
    const src = typeof text === "string" ? text : "";
    const diag = {
      ok: false, reason: "", lines: [],
      totals: [], news: [], reviews: [], remaining: [], numbers: [],
    };
    const head = "[图鉴] ";

    if (!src.trim()) {
      diag.reason = "页面文字是空的（可能还没渲染完）";
      diag.lines = [head + "没认出今天的词数：页面文字是空的（可能还没渲染完）"];
      return diag;
    }

    const remaining = findLabelMatches(src, REMAINING_LABELS);
    const totals = findLabelMatches(src, TOTAL_LABELS);
    const news = findLabelMatches(src, NEW_LABELS);
    const reviews = findLabelMatches(src, REVIEW_LABELS);
    const ok = (c) => c.value > 0 && c.value <= SANITY_MAX && !isRemaining(c, remaining);

    diag.totals = totals.filter(ok);
    diag.news = news.filter(ok);
    diag.reviews = reviews.filter(ok);
    diag.remaining = remaining;
    diag.numbers = collectNumberCandidates(src);
    diag.ok = diag.totals.length > 0 || diag.news.length > 0 || diag.reviews.length > 0;
    diag.reason = diag.ok ? "认出来了" : "没有命中任何可用的关键词";

    const fmtHits = (list) => list.length
      ? list.map((c) => c.label + " " + c.value + (c.unit ? " " + c.unit : "")).join("、")
      : "0 个";
    const tooBig = totals.concat(news, reviews).filter((c) => c.value > SANITY_MAX);

    const lines = [
      head + "没认出今天的词数（页面文字 " + src.length + " 字）",
      "  · 总数类命中 " + diag.totals.length + " 个；新学 " + diag.news.length +
        " 个；复习 " + diag.reviews.length + " 个",
      "  · 剩余量标签 " + remaining.length + " 个（" + fmtHits(remaining) +
        "）—— 这些是「还要背多少」，已排除",
      "  · 超过防呆上限 " + SANITY_MAX + " 的 " + tooBig.length + " 个（累计总量 / 词书总量）",
      "  · 页面上像数量的数字（已排除时间/百分比/等级/排名/页码/日期）：" +
        describeCandidates(diag.numbers),
      "  · 接下来：把上面这些原文截图给维护者（关键词表就在 plugin/bcz-dex.user.js 顶部）；" +
        "现在也可以直接在浮层里手填今天的数",
    ];
    diag.lines = lines;
    return diag;
  }

  /* ---------- 接口兜底（页面自己请求回来的 JSON） ---------- */

  /**
   * 明确表示「**已完成**」的键（名字里带 today / learned / studied / finished / completed）。
   * 只有这类键才敢直接用。
   */
  const KEY_TOTAL_DONE = [
    "todaywordcount", "todaylearncount", "todaystudiedcount", "todaylearnedcount",
    "todaydonecount", "learnedwordcount", "studiedwordcount", "finishedwordcount",
    "completedwordcount", "learnedcount", "studiedcount", "finishedcount", "donewordcount",
  ];
  const KEY_NEW_DONE = [
    "todaynewwordcount", "todaynewcount", "todaynewwords", "learnednewcount", "finishednewcount",
  ];
  const KEY_REVIEW_DONE = [
    "todayreviewwordcount", "todayreviewcount", "todayreviewwords",
    "learnedreviewcount", "finishedreviewcount",
  ];

  /**
   * 语义**不明确**的键 —— 百词斩接口里这几个名字很可能就是
   * 「还需新学多少 / 还需复习多少」（App 左上角那两个数）⇒
   * **只有在明确是「今天」的节点里才敢用**；拿不准就不用。
   */
  const KEY_TOTAL_MAYBE = ["wordcount", "learncount", "totalwordcount"];
  const KEY_NEW_MAYBE = ["newwordcount", "newcount", "newwords"];
  const KEY_REVIEW_MAYBE = ["reviewcount", "reviewwords", "reviewwordcount"];

  /** 递归把 JSON 拆成一堆「对象节点」，记下每个节点的路径 */
  function walkPayload(node, path, out) {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walkPayload(node[i], path.concat("[" + i + "]"), out);
      return;
    }
    out.push({ path: path, obj: node });
    for (const k of Object.keys(node)) walkPayload(node[k], path.concat(k), out);
  }

  /** 在一个对象里找第一个能用的键（返回 {key, value}，键名用原样大小写） */
  function pickKey(obj, keys) {
    for (const want of keys) {
      for (const k of Object.keys(obj)) {
        if (k.toLowerCase() !== want) continue;
        const v = Number(obj[k]);
        if (!Number.isFinite(v) || v <= 0 || v > SANITY_MAX) continue;
        return { key: k, value: Math.floor(v) };
      }
    }
    return null;
  }

  /** 这个节点是不是「明确属于今天」的？ */
  function nodeIsToday(node, todayKey) {
    for (const seg of node.path) {
      const s = String(seg).toLowerCase();
      if (s.indexOf("today") >= 0 || s.indexOf("daily") >= 0) return true;
    }
    if (!todayKey) return false;
    const compact = String(todayKey).replace(/-/g, "");
    for (const k of Object.keys(node.obj)) {
      const lk = k.toLowerCase();
      if (lk.indexOf("date") < 0 && lk !== "day") continue;
      const v = String(node.obj[k]);
      if (v === String(todayKey) || v === compact) return true;
    }
    return false;
  }

  /**
   * 从接口 JSON 里认「今天背了多少词」。
   *
   * 规矩：
   *   - 只认「已完成」语义的键；语义不明确的键（newWordCount / reviewCount /
   *     wordCount / learnCount）**只在明确是「今天」的节点里**才用；
   *   - 认不出来 ⇒ null（不猜）。
   *
   * @param {*} payload 接口回来的 JSON
   * @param {string} todayKey 今天（YYYY-MM-DD），用来判断节点是不是今天的
   * @returns {?{value: number, kind: string, label: string, snippet: string}}
   */
  function parseCountsFromPayload(payload, todayKey) {
    if (payload === null || typeof payload !== "object") return null;
    const nodes = [];
    walkPayload(payload, [], nodes);

    let best = null;
    let bestScore = -1;
    for (const node of nodes) {
      const scoped = nodeIsToday(node, todayKey);
      const total = pickKey(node.obj, KEY_TOTAL_DONE) || (scoped ? pickKey(node.obj, KEY_TOTAL_MAYBE) : null);
      const neu = pickKey(node.obj, KEY_NEW_DONE) || (scoped ? pickKey(node.obj, KEY_NEW_MAYBE) : null);
      const rev = pickKey(node.obj, KEY_REVIEW_DONE) || (scoped ? pickKey(node.obj, KEY_REVIEW_MAYBE) : null);
      if (!total && !neu && !rev) continue;

      let cand = null;
      if (total) {
        cand = { value: total.value, kind: "total", label: total.key, snippet: total.key + " = " + total.value };
      } else if (neu && rev) {
        const value = neu.value + rev.value;
        if (value > 0 && value <= SANITY_MAX) {
          cand = {
            value: value,
            kind: "sum",
            label: neu.key + " + " + rev.key,
            snippet: neu.key + " = " + neu.value + "，" + rev.key + " = " + rev.value,
          };
        }
      } else if (neu) {
        cand = { value: neu.value, kind: "partial", label: neu.key, snippet: neu.key + " = " + neu.value };
      } else if (rev) {
        cand = { value: rev.value, kind: "partial", label: rev.key, snippet: rev.key + " = " + rev.value };
      }
      if (!cand) continue;

      const quality = cand.kind === "total" ? 3 : cand.kind === "sum" ? 2 : 1;
      const score = quality * 10 + (scoped ? 5 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best;
  }

  /**
   * 记数页链接（带上今天背了多少个词）。
   * @param {number} n
   * @returns {string}
   */
  function landingUrl(n) {
    const v = Math.max(0, Math.floor(Number(n) || 0));
    return LANDING_BASE + "?words=" + v;
  }

  /* ---------- 导出（node 侧要单测这些纯函数） ---------- */
  const API = {
    parseCountsFromText: parseCountsFromText,
    parseCountsFromPayload: parseCountsFromPayload,
    diagnoseText: diagnoseText,
    collectNumberCandidates: collectNumberCandidates,
    landingUrl: landingUrl,
    TOTAL_LABELS: TOTAL_LABELS,
    NEW_LABELS: NEW_LABELS,
    REVIEW_LABELS: REVIEW_LABELS,
    REMAINING_LABELS: REMAINING_LABELS,
    SANITY_MAX: SANITY_MAX,
    LANDING_BASE: LANDING_BASE,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  if (typeof globalThis !== "undefined") globalThis.BczDex = API;

  /* ---------- 页面部分（只在浏览器里跑） ---------- */
  if (typeof document === "undefined") return;

  /**
   * 接口钩子**立刻**装上（不等 DOMContentLoaded）。
   *
   * 为什么：页面自己的第一个接口请求往往在 DOM 就绪之前就发出去了
   * ⇒ 等到 document-idle 再装钩子，那份响应已经错过（接口兜底就白干了）。
   * 钩子只是旁路读一份响应，**不改变页面自己的请求**。
   */
  installFetchHook();
  installXhrHook();

  const CSS = `
  /* [hidden] 必须真的藏起来：类选择器里的 display 会盖掉浏览器默认的
     [hidden]{display:none} ⇒ 这里写死。 */
  .bcz-fab[hidden],.bcz-panel[hidden]{display:none !important}
  .bcz-fab{position:fixed;right:14px;bottom:14px;z-index:2147483000;
    display:flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;
    background:rgba(255,253,248,.95);border:1px solid #e3d8c6;color:#2f2823;cursor:pointer;
    box-shadow:0 6px 20px rgba(90,64,40,.18);user-select:none;
    font:13px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  .bcz-fab:hover{transform:translateY(-1px)}
  .bcz-fab .bcz-n{font-weight:600;font-variant-numeric:tabular-nums}
  .bcz-fab .bcz-q{font-size:11px;color:#9a8d80}

  .bcz-panel{position:fixed;right:14px;bottom:14px;z-index:2147483001;width:264px;
    padding:11px 12px 10px;border-radius:14px;background:#fffdf8;border:1px solid #e3d8c6;
    box-shadow:0 12px 32px rgba(90,64,40,.22);color:#2f2823;
    font:13px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  .bcz-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
  .bcz-head b{font-size:13px}
  .bcz-head .bcz-btns{display:flex;gap:6px}
  .bcz-head button{border:1px solid #e3d8c6;background:#f6f1e7;color:#9a8d80;border-radius:8px;
    padding:1px 7px;font:12px/1.6 inherit;cursor:pointer}
  .bcz-head button:hover{color:#2f2823}
  .bcz-row{display:flex;align-items:center;gap:6px}
  .bcz-row input{flex:1 1 auto;min-width:0;width:100%;padding:6px 9px;border-radius:9px;
    border:1px solid #e3d8c6;background:#fff;color:#2f2823;font:15px/1.4 inherit;
    font-variant-numeric:tabular-nums}
  .bcz-row input:focus{outline:none;border-color:#c8623a}
  .bcz-row span{color:#9a8d80;font-size:12px}
  .bcz-src{margin:7px 0 0;font-size:12px;color:#9a8d80;word-break:break-all;line-height:1.5}
  .bcz-src b{color:#c8623a}
  .bcz-open{display:block;margin-top:9px;text-align:center;padding:7px 10px;border-radius:10px;
    background:#2f2823;color:#f6f1e7;text-decoration:none;font-size:13px;font-weight:600}
  .bcz-open:hover{background:#c8623a;color:#fff}
  .bcz-open.off{background:#e9e0d0;color:#9a8d80;pointer-events:none}
  .bcz-tip{margin:7px 0 0;font-size:11px;color:#b3a693;line-height:1.5}
  .bcz-diag-tip{margin:7px 0 0;font-size:11px;color:#c8623a;line-height:1.5}
  .bcz-diag-tip button{border:0;background:none;padding:0;margin-left:2px;cursor:pointer;
    color:#c8623a;text-decoration:underline;font:inherit}
  .bcz-diag{margin:6px 0 0;max-height:160px;overflow:auto;padding:7px 8px;border-radius:8px;
    background:#f6f1e7;border:1px solid #e3d8c6;color:#5b4f45;
    font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;
    white-space:pre-wrap;word-break:break-all}
  `;

  /** 认数结果的「可信度」：总数 > 新学+复习 > 半个口径 */
  function qualityOf(kind) {
    return kind === "total" ? 3 : kind === "sum" ? 2 : 1;
  }

  const state = {
    value: null,       // 认出来的词数（null = 没认出来）
    kind: "none",      // total / sum / partial / none
    source: "none",    // text（页面文字）/ api（接口）/ manual（手填）
    detail: "",        // 来源细节（标签、键名、原文片段）
    manual: false,     // 她自己改过数
    quality: 0,
    diagnosis: null,   // 最近一次「没认出来」的诊断（浮层里给她看）
    hidden: false,     // 整个藏起来了
  };

  let PANEL = null;
  let FAB = null;
  let lastDiagText = "";   // 上一次写进控制台的诊断（同一段文字不重复刷屏）

  function pad(n) { return String(n).padStart(2, "0"); }
  function todayKey() {
    const d = new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  /** 装样式 */
  function injectStyle() {
    const style = document.createElement("style");
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  /** 建浮层（只建一次，之后只更新内容） */
  function buildUI() {
    if (PANEL) return;
    FAB = document.createElement("div");
    FAB.className = "bcz-fab";
    FAB.id = "bcz-fab";
    FAB.hidden = true;
    FAB.title = "训练家图鉴 · 背单词";
    FAB.innerHTML = '<span>🔤</span><span class="bcz-n"></span><span class="bcz-q"></span>';
    FAB.addEventListener("click", () => {
      if (state.hidden) return;
      PANEL.hidden = false;
      FAB.hidden = true;
    });

    PANEL = document.createElement("div");
    PANEL.className = "bcz-panel";
    PANEL.id = "bcz-panel";
    PANEL.innerHTML =
      '<div class="bcz-head"><b>背单词 · 训练家图鉴</b>' +
      '<span class="bcz-btns"><button type="button" data-act="collapse" title="收起来">收起</button>' +
      '<button type="button" data-act="hide" title="藏起来">×</button></span></div>' +
      '<div class="bcz-row"><input id="bcz-count" type="number" inputmode="numeric" min="0" step="1" ' +
      'placeholder="0" autocomplete="off" aria-label="今天背了多少个词"><span>个</span></div>' +
      '<p class="bcz-src" id="bcz-src"></p>' +
      '<p class="bcz-diag-tip" id="bcz-diag-tip" hidden>没认出来？' +
      '<button type="button" data-act="diag">看诊断</button></p>' +
      '<pre class="bcz-diag" id="bcz-diag" hidden></pre>' +
      '<a class="bcz-open" id="bcz-open" target="_blank" rel="noopener noreferrer">打开记数页</a>' +
      '<p class="bcz-tip">只把数带过去 —— 最后那一下由你点。</p>';

    PANEL.querySelector('[data-act="collapse"]').addEventListener("click", () => {
      PANEL.hidden = true;
      FAB.hidden = false;
    });
    PANEL.querySelector('[data-act="diag"]').addEventListener("click", () => {
      const pre = PANEL.querySelector("#bcz-diag");
      const btn = PANEL.querySelector('[data-act="diag"]');
      // ★ 用 textContent 写：页面文字可能带尖括号，拼 innerHTML 会当标签解析。
      pre.textContent = state.diagnosis
        ? state.diagnosis.lines.join("\n")
        : "还没有诊断信息 —— 等页面变一下再点。";
      pre.hidden = !pre.hidden;
      btn.textContent = pre.hidden ? "看诊断" : "收起诊断";
    });

    PANEL.querySelector('[data-act="hide"]').addEventListener("click", () => {
      state.hidden = true;
      PANEL.hidden = true;
      FAB.hidden = true;
    });

    const input = PANEL.querySelector("#bcz-count");
    input.addEventListener("input", () => {
      // 她自己改数 ⇒ 来源标成「手填」（她一眼知道这个数不是机器读的了）
      state.manual = true;
      state.source = "manual";
      state.detail = "手填的数";
      paint();
    });

    document.body.appendChild(FAB);
    document.body.appendChild(PANEL);
  }

  /** 来源说明那一行 */
  function sourceText() {
    if (state.source === "text") {
      const partial = state.kind === "partial"
        ? "（只读到「" + state.detail + "」，口径是「新学 + 复习」）"
        : "";
      return "从页面文字读到：<b>" + state.detail + "</b>" + partial;
    }
    if (state.source === "api") {
      return "从接口读到：<b>" + state.detail + "</b>";
    }
    if (state.source === "manual") {
      return "手填的数 —— <b>没认出来就自己填</b>";
    }
    return "没认出来，手动填一下（我不会瞎猜一个数）";
  }

  /** 把状态画到浮层上 */
  function paint() {
    if (!PANEL) return;
    const input = PANEL.querySelector("#bcz-count");
    const link = PANEL.querySelector("#bcz-open");
    const src = PANEL.querySelector("#bcz-src");

    if (!state.manual && state.value !== null && state.value > 0) {
      input.value = String(state.value);
    }
    src.innerHTML = sourceText();
    // 没认出来时才露出「看诊断」—— 认出来了就别打扰她
    const diagTip = PANEL.querySelector("#bcz-diag-tip");
    if (diagTip) {
      diagTip.hidden = !(state.source === "none" && state.diagnosis);
      if (diagTip.hidden) {
        const pre = PANEL.querySelector("#bcz-diag");
        if (pre) pre.hidden = true;   // 认出来了 ⇒ 把摊开的诊断也收回去
      }
    }

    const n = Math.max(0, Math.floor(Number(input.value) || 0));
    if (n > 0) {
      link.href = landingUrl(n);
      link.classList.remove("off");
    } else {
      link.href = "#";
      link.classList.add("off");
    }

    if (FAB) {
      FAB.hidden = state.hidden || !PANEL.hidden;
      const num = FAB.querySelector(".bcz-n");
      const q = FAB.querySelector(".bcz-q");
      num.textContent = n > 0 ? String(n) : "?";
      q.textContent = state.source === "none" ? "" : (state.source === "text" ? "读到的" : "");
    }
  }

  /** 用一个新认出来的结果更新状态（只在新结果更可信时才覆盖） */
  function applyResult(result, source) {
    if (!result) return false;
    // 她已经自己改过数了 ⇒ **不要盖掉她填的**（她填的才是她要的）
    if (state.manual) return false;
    const q = qualityOf(result.kind);
    if (q < state.quality) return false;
    if (q === state.quality && state.source !== "none" && source !== state.source) {
      // 同样可信 ⇒ 先来的赢（页面文字比接口更稳）
      if (source !== "text") return false;
    }
    state.value = result.value;
    state.kind = result.kind;
    state.quality = q;
    state.source = source;
    state.detail = result.kind === "partial"
      ? result.label + "（" + result.snippet + "）"
      : (result.snippet || result.label);
    // ★ 组 → 词的换算要**明说**（她一眼能核对「12 组 = 120 个词」）
    if (result.unit === "组" && result.raw) {
      state.detail += " → " + result.raw + " 组 × " + GROUP_WORDS + " = " + result.value + " 个词";
    }
    state.manual = false;
    state.diagnosis = null;   // 认出来了 ⇒ 之前的「没认出来」诊断作废
    lastDiagText = "";
    paint();
    return true;
  }

  /** 扫一遍页面可见文字 */
  function scanText() {
    if (!document.body) return;
    const text = document.body.innerText || "";
    const result = parseCountsFromText(text);
    if (result) { applyResult(result, "text"); return; }
    // ★ 没认出来 ⇒ **当场说清楚为什么**（控制台一份、浮层里一份）。
    //   没有这段的话，她只能看到「没认出来」四个字，截图给我也读不出线索。
    state.diagnosis = diagnoseText(text);
    const report = state.diagnosis.lines.join("\n");
    if (report !== lastDiagText) {
      lastDiagText = report;
      try { console.log(report); } catch (e) { /* 控制台被禁就算了 */ }
    }
    if (!state.manual) paint();
  }

  /** 页面自己请求回来的 JSON —— 只读，不发任何请求 */
  function handlePayloadText(text) {
    if (typeof text !== "string" || !text || text.length > 200000) return;
    const trimmed = text.trim();
    if (trimmed.charAt(0) !== "{" && trimmed.charAt(0) !== "[") return;
    let obj = null;
    try {
      obj = JSON.parse(trimmed);
    } catch (e) {
      return;
    }
    const result = parseCountsFromPayload(obj, todayKey());
    if (result) applyResult(result, "api");
  }

  /** hook fetch（只旁路读一份响应，**不改**页面自己的请求） */
  function installFetchHook() {
    if (typeof window.fetch !== "function") return;
    const orig = window.fetch;
    if (orig.__bczHooked) return;
    const wrapped = function () {
      const p = orig.apply(this, arguments);
      return p.then(function (res) {
        try {
          if (res && typeof res.clone === "function") {
            res.clone().text().then(handlePayloadText, function () { /* 读不到就算了 */ });
          }
        } catch (e) { /* 读不到就算了 */ }
        return res;
      });
    };
    wrapped.__bczHooked = true;
    window.fetch = wrapped;
  }

  /** hook XMLHttpRequest（同上：只旁路读一份响应） */
  function installXhrHook() {
    if (typeof XMLHttpRequest === "undefined") return;
    const proto = XMLHttpRequest.prototype;
    if (proto.__bczHooked) return;
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function () {
      this.__bczUrl = String(arguments[1] || "");
      return origOpen.apply(this, arguments);
    };
    proto.send = function () {
      try {
        this.addEventListener("load", function () {
          try {
            const type = this.responseType;
            if (type && type !== "text" && type !== "json") return;
            const body = type === "json" ? JSON.stringify(this.response) : this.responseText;
            handlePayloadText(body);
          } catch (e) { /* 读不到就算了 */ }
        });
      } catch (e) { /* 读不到就算了 */ }
      return origSend.apply(this, arguments);
    };
    proto.__bczHooked = true;
  }

  /** 页面变了就再扫一遍（她背完词，页面上的数字会变） */
  function watchPage() {
    if (typeof MutationObserver === "undefined" || !document.body) return;
    let timer = null;
    const mo = new MutationObserver(function (records) {
      let onlyOurs = true;
      for (const r of records) {
        const t = r.target;
        if (t && PANEL && (t === PANEL || PANEL.contains(t))) continue;
        if (t && FAB && (t === FAB || FAB.contains(t))) continue;
        onlyOurs = false;
        break;
      }
      if (onlyOurs) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(scanText, 400);
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function boot() {
    injectStyle();
    if (!document.body) return;
    buildUI();
    scanText();
    paint();
    watchPage();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
