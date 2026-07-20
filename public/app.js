const els = {
  searchForm: document.querySelector("#searchForm"),
  searchInput: document.querySelector("#searchInput"),
  targetInput: document.querySelector("#targetInput"),
  quickAddButton: document.querySelector("#quickAddButton"),
  settingsForm: document.querySelector("#settingsForm"),
  countryInput: document.querySelector("#countryInput"),
  languageInput: document.querySelector("#languageInput"),
  pollInput: document.querySelector("#pollInput"),
  itadKeyInput: document.querySelector("#itadKeyInput"),
  refreshButton: document.querySelector("#refreshButton"),
  notifyButton: document.querySelector("#notifyButton"),
  readAlertsButton: document.querySelector("#readAlertsButton"),
  statusStrip: document.querySelector("#statusStrip"),
  searchResults: document.querySelector("#searchResults"),
  weeklyDeals: document.querySelector("#weeklyDeals"),
  weeklyDealsStatus: document.querySelector("#weeklyDealsStatus"),
  weeklyDealsRefreshButton: document.querySelector("#weeklyDealsRefreshButton"),
  watchlist: document.querySelector("#watchlist"),
  alerts: document.querySelector("#alerts"),
  emptyTemplate: document.querySelector("#emptyTemplate")
};

let state = null;
let hasSyncedExistingAlerts = false;
let currentSearchItems = [];

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function dateText(iso) {
  if (!iso) return "暂无";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "暂无";
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}

function shortDate(iso) {
  if (!iso) return "暂无";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "暂无";
  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
}

function amountInputValue(amountMinor, currency) {
  if (amountMinor === null || amountMinor === undefined) return "";
  const fractionDigits = currency
    ? new Intl.NumberFormat("zh-CN", { style: "currency", currency }).resolvedOptions().maximumFractionDigits
    : 2;
  return (amountMinor / 100).toFixed(fractionDigits).replace(/\.00$/, "");
}

function amountLabel(amountMinor, currency) {
  if (amountMinor === null || amountMinor === undefined) return "暂无";
  if (amountMinor === 0) return "免费";
  try {
    return new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency: currency || "CNY"
    }).format(amountMinor / 100);
  } catch {
    return `${currency || ""} ${(amountMinor / 100).toFixed(2)}`;
  }
}

function getSeenAlerts() {
  try {
    return new Set(JSON.parse(localStorage.getItem("steam-price-watch.seen-alerts") || "[]"));
  } catch {
    return new Set();
  }
}

function setSeenAlerts(ids) {
  localStorage.setItem("steam-price-watch.seen-alerts", JSON.stringify([...ids].slice(-300)));
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "请求失败");
  }
  return payload;
}

function toast(message) {
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = message;
  document.body.append(node);
  window.setTimeout(() => node.remove(), 3200);
}

function setBusy(isBusy) {
  document.body.classList.toggle("is-busy", isBusy);
}

function syncFormSettings() {
  if (!state) return;
  const readOnly = Boolean(state.settings.readOnly);
  els.countryInput.value = state.settings.country || "CN";
  els.languageInput.value = state.settings.language || "schinese";
  els.pollInput.value = state.settings.pollMinutes || 30;
  els.settingsForm.hidden = readOnly;
  els.quickAddButton.hidden = readOnly;
  els.targetInput.disabled = readOnly;
  els.refreshButton.hidden = readOnly;
  els.readAlertsButton.hidden = readOnly;
  els.weeklyDealsRefreshButton.hidden = readOnly;
  els.itadKeyInput.disabled = !state.settings.allowBrowserItadKey;
  els.itadKeyInput.placeholder = state.settings.hasItadKey
    ? state.settings.itadKeySource === "env" ? "已从环境变量读取" : "已保存"
    : "全量历史必填";
}

function renderStatus() {
  const games = state.games || [];
  const saleCount = games.filter((game) => game.current && game.current.discountPercent > 0).length;
  const localLowCount = games.filter((game) => game.localLow).length;
  const unreadCount = (state.alerts || []).filter((alert) => !alert.read).length;
  const itadText = state.settings.hasItadKey ? "已启用" : "未配置";
  const pollText = state.poll.inFlight
    ? "刷新中"
    : state.poll.nextPollAt ? dateText(state.poll.nextPollAt) : "等待首次刷新";

  const metrics = [
    ["关注", `${games.length} 个游戏`],
    ["打折中", `${saleCount} 个`],
    ["本地低价", `${localLowCount} 条记录`],
    ["未读提醒", `${unreadCount} 条`],
    ["下次轮询", pollText],
    ["ITAD", itadText]
  ];

  els.statusStrip.innerHTML = metrics.map(([label, value]) => `
    <div class="metric">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(value)}</strong>
    </div>
  `).join("");
}

function renderSearchResults(items) {
  currentSearchItems = items || [];
  const readOnly = Boolean(state && state.settings && state.settings.readOnly);
  if (!currentSearchItems.length) {
    els.searchResults.innerHTML = "";
    return;
  }

  els.searchResults.innerHTML = currentSearchItems.map((item) => {
    const discount = item.price.discountPercent > 0 ? `<span class="discount">-${item.price.discountPercent}%</span>` : "";
    const match = item.match && item.match.label
      ? `<span class="match-pill">${escapeHtml(item.match.label)}</span>`
      : "";
    return `
      <article class="result-card">
        <img src="${escapeHtml(item.image)}" alt="">
        <div class="result-content">
          <div class="result-title">${escapeHtml(item.name)}</div>
          <div class="result-meta">AppID ${escapeHtml(item.appid)} · ${escapeHtml(item.price.formatted)} ${discount} ${match}</div>
          <div class="result-actions">
            <a href="${escapeHtml(item.storeUrl)}" target="_blank" rel="noreferrer">Steam</a>
            ${readOnly ? "" : `<button class="ghost-button" data-action="add-result" data-appid="${escapeHtml(item.appid)}" type="button">添加</button>`}
          </div>
        </div>
      </article>
    `;
  }).join("");
}

function renderWeeklyDeals() {
  const deals = state.weeklyDeals || { status: "idle", items: [] };
  const items = Array.isArray(deals.items) ? deals.items : [];
  const status = deals.status === "ok"
    ? `${deals.weekKey || "本周"} · ${dateText(deals.updatedAt)}`
    : deals.status === "stale"
      ? `沿用上次榜单 · ${dateText(deals.updatedAt)}`
      : deals.status === "error"
        ? "榜单更新失败"
        : "正在获取特惠";
  els.weeklyDealsStatus.textContent = status;

  if (!items.length) {
    els.weeklyDeals.innerHTML = `
      <div class="weekly-deals-empty">
        <strong>暂无可用的本周特惠榜单</strong>
        <span>${escapeHtml(deals.lastError || "正在等待 Steam 国区特惠数据。")}</span>
      </div>
    `;
    return;
  }

  els.weeklyDeals.innerHTML = `
    <div class="weekly-deals-table" role="table" aria-label="Steam 国区本周促销榜">
      <div class="weekly-deal-row weekly-deal-head" role="row">
        <span role="columnheader">排名</span>
        <span role="columnheader">游戏</span>
        <span role="columnheader">现价</span>
        <span role="columnheader">折扣</span>
        <span class="weekly-saving" role="columnheader">直降</span>
      </div>
      ${items.map((item) => `
        <a class="weekly-deal-row" role="row" href="${escapeHtml(item.storeUrl)}" target="_blank" rel="noreferrer">
          <strong class="weekly-rank rank-${escapeHtml(Math.min(item.rank, 4))}" role="cell">${escapeHtml(item.rank)}</strong>
          <span class="weekly-game" role="cell">
            <img src="${escapeHtml(item.image)}" alt="">
            <span>
              <b>${escapeHtml(item.name)}</b>
              <small>AppID ${escapeHtml(item.appid)}</small>
            </span>
          </span>
          <span class="weekly-price" role="cell">
            <b>${escapeHtml(item.formatted)}</b>
            <small>${escapeHtml(item.regularFormatted)}</small>
          </span>
          <span class="weekly-discount" role="cell">-${escapeHtml(item.discountPercent)}%</span>
          <span class="weekly-saving" role="cell">${escapeHtml(item.savedFormatted)}</span>
        </a>
      `).join("")}
    </div>
  `;
}

function itadTile(game) {
  const low = game.itadSteamLow || { status: "not-configured" };
  if (low.status === "ok") {
    return `
      <div class="info-tile">
        <span>全量历史最低价</span>
        <strong>${escapeHtml(low.formatted)}</strong>
        <div class="low-source">${escapeHtml(shortDate(low.observedAt))} · ITAD</div>
      </div>
    `;
  }

  const labels = {
    "not-configured": "未配置 ITAD",
    "not-found": "ITAD 未收录",
    "no-steam-low": "暂无 Steam 历史",
    "error": "查询失败"
  };
  const label = labels[low.status] || "暂无";
  return `
    <div class="info-tile">
      <span>全量历史最低价</span>
      <strong>${escapeHtml(label)}</strong>
      <div class="low-source">${escapeHtml(low.message || "无法确认发售至今的最低价")}</div>
    </div>
  `;
}

function fullHistoryStats(game) {
  return game.itadHistory || { status: "not-configured" };
}

function historySourceText(stats) {
  if (!stats) return "暂无历史数据";
  if (stats.status === "ok") return `ITAD Steam · ${stats.country || "CN"}`;
  if (stats.status === "not-configured") return "历史数据授权未配置";
  if (stats.status === "not-found") return "ITAD 未收录";
  if (stats.status === "empty") return "暂无历史价格点";
  if (stats.status === "error") return "历史查询失败";
  return "暂无历史数据";
}

function historyBlockerText(history) {
  if (!history) return "尚未取得历史数据状态。";
  if (history.message) return history.message;
  if (history.status === "not-configured") return "未配置 ITAD API Key，无法获取发售至今的 Steam 历史价格。";
  if (history.status === "not-found") return "ITAD 未找到此游戏，无法确认发售至今的历史价格。";
  if (history.status === "empty") return "ITAD 未返回 Steam 价格点，不能将本地采样当作全量历史。";
  if (history.status === "error") return "历史数据请求失败。";
  return "全量历史价格当前不可用。";
}

function localRecordText(game) {
  const local = game.localHistoryStats;
  if (!local || !local.observedFrom) return "本地记录尚未开始。";
  return `本地记录仅覆盖 ${shortDate(local.observedFrom)} 至 ${shortDate(local.observedTo)}，共 ${local.pointCount || 0} 个采样点。`;
}

function fullHistoryAvailabilityText(history) {
  if (history && history.status === "ok") return `${history.pointCount || 0} 个价格点`;
  return historySourceText(history);
}

function addDays(iso, days) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

function forecastWindowText(forecast) {
  const start = addDays(forecast.predictedAt, -forecast.windowDays);
  const end = addDays(forecast.predictedAt, forecast.windowDays);
  if (!start || !end) return "暂无预测窗口";
  return `${shortDate(start)} 至 ${shortDate(end)}`;
}

function forecastLevel(forecast) {
  if (!forecast || !Number.isFinite(forecast.confidence)) return { label: "数据不足", className: "forecast-low" };
  if (forecast.confidence >= 70) return { label: "较高", className: "forecast-high" };
  if (forecast.confidence >= 50) return { label: "中等", className: "forecast-medium" };
  return { label: "较低", className: "forecast-low" };
}

function forecastPanel(game) {
  const forecast = game.priceForecast || { status: "unavailable" };
  if (forecast.status !== "ready") {
    const detail = forecast.reason || "等待 ITAD 全量历史数据。";
    return `
      <section class="forecast-panel forecast-blocked" aria-label="降价预测">
        <div class="forecast-title">
          <strong>下一次降价预测</strong>
          <span>暂不可用</span>
        </div>
        <p>${escapeHtml(detail)}</p>
      </section>
    `;
  }

  const level = forecastLevel(forecast);
  const expectedDiscount = Number(forecast.expectedDiscountPercent || 0) > 0
    ? `-${forecast.expectedDiscountPercent}%`
    : "暂无折扣样本";
  const currentSaleText = forecast.currentPromotion
    ? "当前正在促销，预测为下一轮促销窗口。"
    : "当前未促销，预测为下一轮促销窗口。";

  return `
    <section class="forecast-panel" aria-label="降价预测">
      <div class="forecast-title">
        <strong>下一次降价预测</strong>
        <span class="forecast-badge ${escapeHtml(level.className)}">置信度 ${escapeHtml(forecast.confidence)}% · ${escapeHtml(level.label)}</span>
      </div>
      <div class="forecast-grid">
        <div>
          <span>预计时间</span>
          <strong>${escapeHtml(shortDate(forecast.predictedAt))}</strong>
          <small>${escapeHtml(forecastWindowText(forecast))}</small>
        </div>
        <div>
          <span>预计价格</span>
          <strong>${escapeHtml(forecast.expectedFormatted || "暂无")}</strong>
          <small>${escapeHtml(expectedDiscount)}</small>
        </div>
        <div>
          <span>近期价格带</span>
          <strong>${escapeHtml(forecast.expectedPriceRange ? `${forecast.expectedPriceRange.lowFormatted} - ${forecast.expectedPriceRange.highFormatted}` : "暂无")}</strong>
          <small>最近 ${escapeHtml(forecast.intervalSampleCount || 0)} 个间隔</small>
        </div>
      </div>
      <div class="forecast-meta">
        <span>典型间隔 ${escapeHtml(forecast.typicalIntervalDays)} 天</span>
        <span>促销开始记录 ${escapeHtml(forecast.promotionStartCount)} 次</span>
        <span>${escapeHtml(currentSaleText)}</span>
        <span>仅基于历史间隔，不代表官方活动安排。</span>
      </div>
    </section>
  `;
}

function fullPriceChart(history) {
  const points = (history.points || []).filter((point) => point && point.amountMinor !== null && point.observedAt);
  if (!points.length) return "";

  const width = 720;
  const height = 230;
  const padding = { top: 20, right: 18, bottom: 42, left: 62 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const values = points.map((point) => point.amountMinor);
  const times = points.map((point) => new Date(point.observedAt).getTime());
  const minValue = Math.min(...values);
  const maxValue = Math.max(...values);
  const minTime = Math.min(...times);
  const maxTime = Math.max(...times);
  const timeSpan = Math.max(1, maxTime - minTime);
  const valueSpan = Math.max(1, maxValue - minValue);
  const coords = points.map((point, index) => {
    const x = padding.left + ((times[index] - minTime) / timeSpan) * plotWidth;
    const y = padding.top + ((maxValue - point.amountMinor) / valueSpan) * plotHeight;
    return { point, x, y };
  });
  const line = coords.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${padding.left},${padding.top + plotHeight} ${line} ${padding.left + plotWidth},${padding.top + plotHeight}`;
  const low = history.lowest || null;
  const lowMatches = (point) => low
    && point.amountMinor === low.amountMinor
    && point.observedAt === low.observedAt;

  return `
    <div class="price-history-chart" role="img" aria-label="Steam 全量历史价格图">
      <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
        <line class="price-chart-grid" x1="${padding.left}" x2="${padding.left + plotWidth}" y1="${padding.top}" y2="${padding.top}"></line>
        <line class="price-chart-grid" x1="${padding.left}" x2="${padding.left + plotWidth}" y1="${padding.top + plotHeight / 2}" y2="${padding.top + plotHeight / 2}"></line>
        <line class="price-chart-grid" x1="${padding.left}" x2="${padding.left + plotWidth}" y1="${padding.top + plotHeight}" y2="${padding.top + plotHeight}"></line>
        <text class="price-chart-axis" x="${padding.left - 8}" y="${padding.top + 4}" text-anchor="end">${escapeHtml(history.highest ? history.highest.formatted : "")}</text>
        <text class="price-chart-axis" x="${padding.left - 8}" y="${padding.top + plotHeight + 4}" text-anchor="end">${escapeHtml(history.lowest ? history.lowest.formatted : "")}</text>
        <polygon class="price-chart-area" points="${area}"></polygon>
        <polyline class="price-chart-line" points="${line}"></polyline>
        ${coords.map(({ point, x, y }) => `
          <circle class="price-chart-point${lowMatches(point) ? " is-low" : ""}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${lowMatches(point) ? "3.5" : "1.7"}">
            <title>${escapeHtml(`${dateText(point.observedAt)} · ${point.formatted}${point.discountPercent > 0 ? ` · -${point.discountPercent}%` : ""}`)}</title>
          </circle>
        `).join("")}
        <text class="price-chart-axis" x="${padding.left}" y="${height - 12}" text-anchor="start">${escapeHtml(shortDate(points[0].observedAt))}</text>
        <text class="price-chart-axis" x="${padding.left + plotWidth}" y="${height - 12}" text-anchor="end">${escapeHtml(shortDate(points[points.length - 1].observedAt))}</text>
      </svg>
    </div>
  `;
}

function historyTimeline(history) {
  const points = [...(history.points || [])].filter((point) => point && point.amountMinor !== null && point.observedAt).reverse();
  const low = history.lowest || null;
  if (!points.length) return "";

  return `
    <details class="history-timeline">
      <summary>价格时间点 ${escapeHtml(points.length)} 个</summary>
      <div class="timeline-table" role="table" aria-label="历史价格时间点">
        <div class="timeline-row timeline-head" role="row">
          <span role="columnheader">时间</span>
          <span role="columnheader">价格</span>
          <span role="columnheader">折扣</span>
          <span role="columnheader">标记</span>
        </div>
        ${points.map((point) => {
          const isLow = low && point.amountMinor === low.amountMinor && point.observedAt === low.observedAt;
          return `
            <div class="timeline-row${isLow ? " is-low" : ""}" role="row">
              <time role="cell" datetime="${escapeHtml(point.observedAt)}">${escapeHtml(dateText(point.observedAt))}</time>
              <strong role="cell">${escapeHtml(point.formatted)}</strong>
              <span role="cell">${escapeHtml(point.discountPercent > 0 ? `-${point.discountPercent}%` : "-")}</span>
              <span role="cell">${isLow ? "历史最低" : ""}</span>
            </div>
          `;
        }).join("")}
      </div>
    </details>
  `;
}

function promoText(point, emptyText) {
  if (!point) return emptyText;
  const cut = Number(point.discountPercent || 0) > 0 ? ` · -${point.discountPercent}%` : "";
  return `${point.formatted}${cut}`;
}

function promoDate(point) {
  return point && point.observedAt ? shortDate(point.observedAt) : "暂无";
}

function historyAnalysis(game, stats) {
  const history = stats || fullHistoryStats(game);
  const source = historySourceText(history);
  if (!history || history.status !== "ok") {
    return `
      <div class="history-analysis history-blocked">
        <div class="history-title">
          <strong>Steam 全量历史价格</strong>
          <span>${escapeHtml(source)}</span>
        </div>
        <p class="history-empty">${escapeHtml(historyBlockerText(history))}</p>
        <p class="history-empty">${escapeHtml(localRecordText(game))}</p>
        ${history && history.status === "not-configured"
          ? `<a class="history-help-link" href="https://docs.isthereanydeal.com/" target="_blank" rel="noreferrer">获取并配置 ITAD Key</a>`
          : ""}
      </div>
    `;
  }

  const rangeText = history.range
    ? `${history.range.lowFormatted} - ${history.range.highFormatted}`
    : "暂无";
  const fromTo = history.observedFrom && history.observedTo
    ? `${shortDate(history.observedFrom)} 至 ${shortDate(history.observedTo)}`
    : "暂无时间范围";
  const vsLow = history.currentVsLowPercent === null || history.currentVsLowPercent === undefined
    ? "暂无"
    : history.currentVsLowPercent <= 0 ? "当前约等于低价" : `当前高于低价约 ${history.currentVsLowPercent}%`;
  const bestDiscount = history.bestDiscount
    ? `-${history.bestDiscount.discountPercent}% · ${history.bestDiscount.formatted}`
    : "暂无促销记录";

  return `
    <div class="history-analysis">
      <div class="history-title">
        <strong>Steam 全量历史价格</strong>
        <span>${escapeHtml(source)} · 数据覆盖 ${escapeHtml(fromTo)}</span>
      </div>
      <div class="history-subtitle">发售日期 ${escapeHtml(game.releaseDate || "Steam 未返回")} · 数据源返回 ${escapeHtml(history.pointCount || 0)} 个价格变动点</div>
      ${fullPriceChart(history)}
      <div class="history-grid">
        <div class="history-metric">
          <span>历史价格区间</span>
          <strong>${escapeHtml(rangeText)}</strong>
          <small>${escapeHtml(vsLow)}</small>
        </div>
        <div class="history-metric">
          <span>历史最低价</span>
          <strong>${escapeHtml(history.lowest ? history.lowest.formatted : "暂无")}</strong>
          <small>${escapeHtml(promoDate(history.lowest))}</small>
        </div>
        <div class="history-metric">
          <span>最近促销价</span>
          <strong>${escapeHtml(promoText(history.latestPromo, "暂无促销记录"))}</strong>
          <small>${escapeHtml(promoDate(history.latestPromo))}</small>
        </div>
        <div class="history-metric">
          <span>最低促销 / 最大折扣</span>
          <strong>${escapeHtml(promoText(history.lowestPromo, "暂无促销记录"))}</strong>
          <small>${escapeHtml(bestDiscount)}</small>
        </div>
      </div>
      <div class="promo-list">
        <span>促销记录 ${escapeHtml(history.promoCount || 0)} 次</span>
        <span>价格点 ${escapeHtml(history.pointCount || 0)} 个</span>
        <span>常规价 ${escapeHtml(history.regular ? history.regular.formatted : "暂无")}</span>
      </div>
      ${historyTimeline(history)}
    </div>
  `;
}

function sourceDetail(source) {
  const parts = [];
  if (source.source) parts.push(source.source);
  if (source.shop && source.shop.name) parts.push(source.shop.name);
  if (source.currency) parts.push(source.currency);
  if (Number(source.discountPercent || 0) > 0) parts.push(`-${Math.round(source.discountPercent)}%`);
  return parts.join(" · ");
}

function offerRows(offers) {
  const rows = (offers || []).slice(0, 5);
  if (!rows.length) return `<div class="offer-empty">暂无报价</div>`;
  return rows.map((offer) => `
    <div class="offer-row">
      <span>${escapeHtml(offer.shop && offer.shop.name ? offer.shop.name : "未知商店")}</span>
      <strong>${escapeHtml(offer.formatted || "暂无")}</strong>
      <small>${escapeHtml(Number(offer.discountPercent || 0) > 0 ? `-${Math.round(offer.discountPercent)}%` : offer.currency || "")}</small>
    </div>
  `).join("");
}

function crossCheckPanel(game) {
  const check = game.crossCheck || null;
  const sources = check && Array.isArray(check.sources) ? check.sources : [];
  const statusText = check
    ? check.consistency === "match" ? "一致"
      : check.consistency === "mismatch" ? "有差异"
      : "部分可比"
    : "待刷新";
  const statusClass = check ? `check-${check.consistency || "partial"}` : "check-partial";
  const message = check && check.message ? check.message : "刷新游戏后会生成多平台核对结果。";
  const itadOffers = game.marketComparison && game.marketComparison.status === "ok" ? game.marketComparison.offers : [];
  const cheapOffers = game.cheapSharkComparison && game.cheapSharkComparison.status === "ok" ? game.cheapSharkComparison.offers : [];

  return `
    <div class="cross-check">
      <div class="history-title">
        <strong>多平台价格核对</strong>
        <span class="check-badge ${escapeHtml(statusClass)}">${escapeHtml(statusText)}</span>
      </div>
      <p class="history-empty">${escapeHtml(message)}</p>
      <div class="source-list">
        ${sources.length ? sources.map((source) => `
          <div class="source-row">
            <div>
              <strong>${escapeHtml(source.label || source.source || "来源")}</strong>
              <span>${escapeHtml(sourceDetail(source))}</span>
            </div>
            <b>${escapeHtml(source.formatted || "暂无")}</b>
          </div>
        `).join("") : `<div class="offer-empty">暂无可核对来源</div>`}
      </div>
      <div class="platform-offers">
        <div>
          <div class="offer-title">ITAD 多商店 ${escapeHtml(game.marketComparison && game.marketComparison.country ? game.marketComparison.country : "")}</div>
          ${offerRows(itadOffers)}
        </div>
        <div>
          <div class="offer-title">CheapShark USD 辅助</div>
          ${offerRows(cheapOffers)}
        </div>
      </div>
    </div>
  `;
}

function renderWatchlist() {
  const games = state.games || [];
  const readOnly = Boolean(state && state.settings && state.settings.readOnly);
  if (!games.length) {
    els.watchlist.innerHTML = "";
    els.watchlist.append(els.emptyTemplate.content.cloneNode(true));
    return;
  }

  els.watchlist.innerHTML = games.map((game) => {
    const current = game.current || {};
    const low = game.localLow || {};
    const historyStats = fullHistoryStats(game);
    const isDiscounted = Number(current.discountPercent || 0) > 0;
    const target = game.targetAmountMinor === null || game.targetAmountMinor === undefined
      ? "未设置"
      : amountLabel(game.targetAmountMinor, game.targetCurrency || current.currency);
    const lastError = game.lastError
      ? `<div class="game-meta">上次错误：${escapeHtml(game.lastError.message)}</div>`
      : "";

    return `
      <article class="game-card${isDiscounted ? " is-on-sale" : ""}" data-appid="${escapeHtml(game.appid)}">
        <a class="game-media" href="${escapeHtml(game.storeUrl)}" target="_blank" rel="noreferrer">
          <img src="${escapeHtml(game.headerImage || game.capsuleImage)}" alt="">
        </a>
        <div class="game-body">
          <div class="game-head">
            <div>
              <a class="game-title" href="${escapeHtml(game.storeUrl)}" target="_blank" rel="noreferrer">${escapeHtml(game.name)}</a>
              <div class="game-meta">AppID ${escapeHtml(game.appid)} · 更新 ${escapeHtml(dateText(game.updatedAt))}</div>
              ${lastError}
            </div>
            <div class="price-block">
              <strong class="current-price">${escapeHtml(current.formatted || "暂无价格")}</strong>
              <div class="regular-price ${isDiscounted ? "strike" : ""}">${escapeHtml(current.regularFormatted || "")}</div>
              ${isDiscounted ? `<span class="discount">-${escapeHtml(current.discountPercent)}%</span>` : ""}
            </div>
          </div>

          <div class="game-grid">
            <div class="info-tile">
              <span>本地最低</span>
              <strong>${escapeHtml(low.formatted || "暂无")}</strong>
              <div class="low-source">${escapeHtml(low.observedAt ? shortDate(low.observedAt) : "从添加后开始记录")}</div>
            </div>
            ${itadTile(game)}
            <div class="info-tile">
              <span>目标价</span>
              <strong>${escapeHtml(target)}</strong>
              <div class="low-source">${current.available ? "当前可比价" : "当前无价格"}</div>
            </div>
            <div class="info-tile">
              <span>全量历史</span>
              <strong>${escapeHtml(fullHistoryAvailabilityText(historyStats))}</strong>
              <div class="low-source">${escapeHtml(historyStats && historyStats.status === "ok" ? `发售 ${game.releaseDate || "日期未知"}` : "本地记录不参与全量历史")}</div>
            </div>
          </div>

          ${forecastPanel(game)}

          ${historyAnalysis(game, historyStats)}

          ${crossCheckPanel(game)}

          ${readOnly ? "" : `
            <div class="game-footer">
              <div class="target-editor">
                <input class="target-input" data-appid="${escapeHtml(game.appid)}" inputmode="decimal" placeholder="目标价" value="${escapeHtml(amountInputValue(game.targetAmountMinor, game.targetCurrency || current.currency))}">
                <button class="ghost-button" data-action="save-target" data-appid="${escapeHtml(game.appid)}" type="button">保存目标</button>
              </div>
              <div class="card-actions">
                <button class="ghost-button" data-action="refresh-game" data-appid="${escapeHtml(game.appid)}" type="button">刷新</button>
                <button class="danger-button" data-action="remove-game" data-appid="${escapeHtml(game.appid)}" type="button">移除</button>
              </div>
            </div>
          `}
        </div>
      </article>
    `;
  }).join("");
}

function renderAlerts() {
  const alerts = state.alerts || [];
  if (!alerts.length) {
    els.alerts.innerHTML = `
      <div class="empty-state">
        <strong>暂无提醒</strong>
        <span>降价、到价和新低价会出现在这里。</span>
      </div>
    `;
    return;
  }

  els.alerts.innerHTML = alerts.slice(0, 30).map((alert) => `
    <article class="alert-item ${alert.read ? "" : "unread"}">
      <div class="alert-title">${escapeHtml(alert.title)}</div>
      <p class="alert-message">${escapeHtml(alert.message)}</p>
      <div class="alert-time">${escapeHtml(dateText(alert.createdAt))}</div>
    </article>
  `).join("");
}

function browserNotify(alert) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const notification = new Notification(alert.title, {
    body: alert.message,
    tag: alert.id
  });
  notification.onclick = () => window.focus();
}

function syncNotifications() {
  const alerts = state.alerts || [];
  const seen = getSeenAlerts();
  if (!hasSyncedExistingAlerts) {
    alerts.forEach((alert) => seen.add(alert.id));
    setSeenAlerts(seen);
    hasSyncedExistingAlerts = true;
    return;
  }

  for (const alert of alerts) {
    if (seen.has(alert.id)) continue;
    seen.add(alert.id);
    if (!alert.read) browserNotify(alert);
  }
  setSeenAlerts(seen);
}

function render() {
  if (!state) return;
  syncFormSettings();
  renderStatus();
  renderWeeklyDeals();
  renderWatchlist();
  renderAlerts();
  syncNotifications();
}

async function loadState() {
  state = await api("/api/state", { headers: {} });
  render();
}

async function searchGames(query) {
  const payload = await api(`/api/search?q=${encodeURIComponent(query)}`, { headers: {} });
  renderSearchResults(payload.items || []);
}

async function addGame(query, targetAmount) {
  setBusy(true);
  try {
    state = await api("/api/games", {
      method: "POST",
      body: JSON.stringify({ query, targetAmount })
    });
    renderSearchResults([]);
    render();
    toast("已添加关注");
  } finally {
    setBusy(false);
  }
}

els.searchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = els.searchInput.value.trim();
  if (!query) return;
  setBusy(true);
  try {
    await searchGames(query);
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
});

els.quickAddButton.addEventListener("click", async () => {
  const query = els.searchInput.value.trim();
  if (!query) return toast("请输入 AppID 或 Steam 链接");
  try {
    await addGame(query, els.targetInput.value);
  } catch (error) {
    toast(error.message);
  }
});

els.searchResults.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action='add-result']");
  if (!button) return;
  try {
    await addGame(button.dataset.appid, els.targetInput.value);
  } catch (error) {
    toast(error.message);
  }
});

els.watchlist.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const appid = button.dataset.appid;
  const action = button.dataset.action;

  try {
    setBusy(true);
    if (action === "save-target") {
      const input = els.watchlist.querySelector(`.target-input[data-appid="${CSS.escape(appid)}"]`);
      state = await api(`/api/games/${appid}/target`, {
        method: "POST",
        body: JSON.stringify({ targetAmount: input ? input.value : "" })
      });
      toast("目标价已保存");
    }

    if (action === "refresh-game") {
      state = await api(`/api/games/${appid}/refresh`, { method: "POST" });
      toast("已刷新");
    }

    if (action === "remove-game") {
      const game = state.games.find((item) => String(item.appid) === String(appid));
      if (!window.confirm(`移除 ${game ? game.name : appid}？`)) return;
      state = await api(`/api/games/${appid}`, { method: "DELETE" });
      toast("已移除");
    }
    render();
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
});

els.refreshButton.addEventListener("click", async () => {
  try {
    setBusy(true);
    state = await api("/api/refresh", { method: "POST" });
    render();
    toast("开始刷新");
    window.setTimeout(loadState, 1800);
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
});

els.weeklyDealsRefreshButton.addEventListener("click", async () => {
  try {
    setBusy(true);
    state = await api("/api/weekly-deals/refresh", { method: "POST" });
    render();
    toast("榜单已更新");
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
});

els.settingsForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = {
    country: els.countryInput.value,
    language: els.languageInput.value,
    pollMinutes: els.pollInput.value
  };
  if (els.itadKeyInput.value.trim()) {
    body.itadApiKey = els.itadKeyInput.value.trim();
  }

  try {
    setBusy(true);
    state = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify(body)
    });
    els.itadKeyInput.value = "";
    render();
    toast("设置已保存");
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
});

els.readAlertsButton.addEventListener("click", async () => {
  try {
    state = await api("/api/alerts/read", { method: "POST" });
    render();
  } catch (error) {
    toast(error.message);
  }
});

els.notifyButton.addEventListener("click", async () => {
  if (!("Notification" in window)) {
    toast("当前浏览器不支持通知");
    return;
  }

  const permission = await Notification.requestPermission();
  toast(permission === "granted" ? "通知已开启" : "通知未授权");
});

loadState().catch((error) => toast(error.message));
window.setInterval(() => {
  loadState().catch(() => {});
}, 60 * 1000);

window.setInterval(() => {
  if (state && state.poll && state.poll.inFlight) {
    loadState().catch(() => {});
  }
}, 2500);
