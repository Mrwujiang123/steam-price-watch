const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { URL } = require("node:url");
const cheerio = require("cheerio");

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 5178);
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, "data"));
const STORE_PATH = path.join(DATA_DIR, "store.json");
const ALIAS_PATH = path.join(ROOT_DIR, "game-aliases.json");
const STEAM_SHOP_ID = 61;
const REQUEST_USER_AGENT = "SteamPriceWatch/0.1 (local Steam price monitor)";
const CHEAPSHARK_USER_AGENT = "SteamPriceWatch/0.1 (price comparison)";
const MAX_JSON_BODY_BYTES = 64 * 1024;
const PUBLIC_READ_ONLY = process.env.PUBLIC_READ_ONLY === "true";
const ALLOW_BROWSER_ITAD_KEY = !PUBLIC_READ_ONLY && process.env.ALLOW_BROWSER_ITAD_KEY !== "false";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon"
};

const DEFAULT_STORE = {
  settings: {
    country: "CN",
    language: "schinese",
    pollMinutes: 30,
    itadApiKey: "",
    lastPollAt: null
  },
  games: [],
  alerts: [],
  weeklyDeals: {
    status: "idle",
    weekKey: null,
    updatedAt: null,
    source: "Steam CN specials",
    candidateCount: 0,
    items: []
  }
};

function loadAliasCatalog() {
  try {
    const raw = fs.readFileSync(ALIAS_PATH, "utf8");
    const aliases = JSON.parse(raw);
    return Array.isArray(aliases) ? aliases : [];
  } catch (error) {
    console.warn(`Unable to load game aliases: ${error.message}`);
    return [];
  }
}

const GAME_ALIASES = loadAliasCatalog();

let store = null;
let pollTimer = null;
let pollInFlight = false;
let pollPromise = null;
let weeklyDealsInFlight = false;
let saveQueue = Promise.resolve();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeStore(raw) {
  return {
    ...clone(DEFAULT_STORE),
    ...raw,
    settings: {
      ...clone(DEFAULT_STORE.settings),
      ...(raw && raw.settings ? raw.settings : {})
    },
    games: Array.isArray(raw && raw.games) ? raw.games : [],
    alerts: Array.isArray(raw && raw.alerts) ? raw.alerts : [],
    weeklyDeals: raw && raw.weeklyDeals && typeof raw.weeklyDeals === "object"
      ? { ...clone(DEFAULT_STORE.weeklyDeals), ...raw.weeklyDeals }
      : clone(DEFAULT_STORE.weeklyDeals)
  };
}

async function loadStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STORE_PATH)) {
    const fresh = clone(DEFAULT_STORE);
    await saveStore(fresh);
    return fresh;
  }

  const content = await fsp.readFile(STORE_PATH, "utf8");
  return mergeStore(JSON.parse(content));
}

async function saveStore(nextStore = store) {
  const content = JSON.stringify(nextStore, null, 2);
  const tempPath = `${STORE_PATH}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const write = saveQueue.then(async () => {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    await fsp.writeFile(tempPath, content, "utf8");
    await fsp.rename(tempPath, STORE_PATH);
  });
  saveQueue = write.catch(() => {});
  return write;
}

function publicSettings(settings) {
  const hasEnvKey = Boolean(process.env.ITAD_API_KEY);
  const hasSavedKey = Boolean(settings.itadApiKey);
  return {
    country: settings.country,
    language: settings.language,
    pollMinutes: settings.pollMinutes,
    lastPollAt: settings.lastPollAt,
    hasItadKey: hasEnvKey || hasSavedKey,
    itadKeySource: hasEnvKey ? "env" : hasSavedKey ? "saved" : "none",
    readOnly: PUBLIC_READ_ONLY,
    allowBrowserItadKey: ALLOW_BROWSER_ITAD_KEY
  };
}

function publicState() {
  const intervalMs = Number(store.settings.pollMinutes || 30) * 60 * 1000;
  const lastPollAt = store.settings.lastPollAt;
  const nextPollAt = lastPollAt
    ? new Date(new Date(lastPollAt).getTime() + intervalMs).toISOString()
    : null;

  return {
    settings: publicSettings(store.settings),
    games: store.games,
    alerts: store.alerts.slice(0, 80),
    weeklyDeals: store.weeklyDeals,
    poll: {
      inFlight: pollInFlight,
      lastPollAt,
      nextPollAt,
      intervalMs
    },
    now: new Date().toISOString()
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function sendError(res, status, message, detail) {
  sendJson(res, status, { error: message, detail: detail ? String(detail) : undefined });
}

async function readJson(req) {
  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
    const error = new Error("Request body is too large");
    error.statusCode = 413;
    throw error;
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_JSON_BODY_BYTES) {
      const error = new Error("Request body is too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (!body.trim()) return {};
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const error = new Error("Request body must be a JSON object");
      error.statusCode = 400;
      throw error;
    }
    return parsed;
  } catch (error) {
    if (error.statusCode) throw error;
    error.statusCode = 400;
    error.message = "Invalid JSON request body";
    throw error;
  }
}

async function fetchJson(url, options = {}) {
  const { attempts = 3, timeoutMs = 25000, preferPowerShell = false, ...fetchOptions } = options;
  let lastError = null;

  if (preferPowerShell && process.platform === "win32") {
    return fetchJsonWithPowerShell(url, fetchOptions, null);
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(String(url), {
        ...fetchOptions,
        signal: controller.signal,
        headers: {
          "accept": "application/json,text/plain,*/*",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.7",
          "user-agent": REQUEST_USER_AGENT,
          ...(fetchOptions.headers || {})
        }
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`${response.status} ${response.statusText}${text ? `: ${text.slice(0, 220)}` : ""}`);
      }

      return response.json();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    } finally {
      clearTimeout(timer);
    }
  }

  if (process.platform === "win32") {
    return fetchJsonWithPowerShell(url, fetchOptions, lastError);
  }

  throw lastError;
}

async function fetchJsonWithPowerShell(url, options = {}, originalError) {
  const method = String(options.method || "GET").toUpperCase();
  const contentType = options.headers && (options.headers["content-type"] || options.headers["Content-Type"])
    ? options.headers["content-type"] || options.headers["Content-Type"]
    : "application/json";
  const script = `
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$headers = @{
  'Accept' = 'application/json,text/plain,*/*'
  'Accept-Language' = 'zh-CN,zh;q=0.9,en;q=0.7'
  'User-Agent' = $env:SPW_USER_AGENT
}
if ($env:SPW_METHOD -eq 'POST') {
  $response = Invoke-WebRequest -Uri $env:SPW_URL -Method Post -Headers $headers -ContentType $env:SPW_CONTENT_TYPE -Body $env:SPW_BODY -UseBasicParsing -TimeoutSec 35
} else {
  $response = Invoke-WebRequest -Uri $env:SPW_URL -Method Get -Headers $headers -UseBasicParsing -TimeoutSec 35
}
$response.Content
`;

  try {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script
    ], {
      timeout: 45000,
      maxBuffer: 12 * 1024 * 1024,
      env: {
        ...process.env,
        SPW_URL: String(url),
        SPW_METHOD: method,
        SPW_CONTENT_TYPE: contentType,
        SPW_USER_AGENT: options.headers && (options.headers["user-agent"] || options.headers["User-Agent"])
          ? options.headers["user-agent"] || options.headers["User-Agent"]
          : REQUEST_USER_AGENT,
        SPW_BODY: typeof options.body === "string" ? options.body : ""
      }
    });
    return JSON.parse(stdout.trim());
  } catch (fallbackError) {
    fallbackError.message = `Node 请求失败：${originalError ? originalError.message : "unknown"}；PowerShell 兜底也失败：${fallbackError.message}`;
    throw fallbackError;
  }
}

function normalizeCountry(value) {
  const normalized = String(value || "CN").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(normalized) ? normalized : "CN";
}

function normalizeLanguage(value) {
  const normalized = String(value || "schinese").trim();
  return /^[a-zA-Z0-9_-]{2,32}$/.test(normalized) ? normalized : "schinese";
}

function normalizePollMinutes(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return 30;
  return Math.max(5, Math.min(1440, Math.round(minutes)));
}

function formatPrice(amountMinor, currency) {
  if (amountMinor === null || amountMinor === undefined || !currency) return "暂无价格";
  if (amountMinor === 0) return "免费";

  try {
    return new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency
    }).format(amountMinor / 100);
  } catch {
    return `${currency} ${(amountMinor / 100).toFixed(2)}`;
  }
}

function formatPriceFromSteam(amountMinor, currency, fallback) {
  if (fallback && String(fallback).trim()) return fallback;
  return formatPrice(amountMinor, currency);
}

function parseTargetAmount(value) {
  if (value === null || value === undefined || value === "") return null;
  const cleaned = String(value).replace(/[^\d.]/g, "");
  if (!cleaned) return null;
  const amount = Number(cleaned);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return Math.round(amount * 100);
}

function extractAppId(input) {
  const text = String(input || "").trim();
  const urlMatch = text.match(/store\.steampowered\.com\/app\/(\d+)/i);
  if (urlMatch) return Number(urlMatch[1]);
  if (/^\d{2,9}$/.test(text)) return Number(text);
  return null;
}

function normalizeSearchText(value) {
  const chineseNumbers = {
    "零": "0",
    "〇": "0",
    "一": "1",
    "二": "2",
    "两": "2",
    "三": "3",
    "四": "4",
    "五": "5",
    "六": "6",
    "七": "7",
    "八": "8",
    "九": "9"
  };

  return Array.from(String(value || "").normalize("NFKC").toLowerCase())
    .map((char) => chineseNumbers[char] || char)
    .join("")
    .replace(/&/g, "and")
    .replace(/[™®©]/g, "")
    .replace(/[^0-9a-z\u3400-\u9fff]/g, "");
}

function textGrams(text) {
  const value = normalizeSearchText(text);
  if (!value) return [];
  if (value.length <= 2) return [value];
  const grams = [];
  for (let index = 0; index < value.length - 1; index += 1) {
    grams.push(value.slice(index, index + 2));
  }
  return grams;
}

function diceScore(left, right) {
  const a = textGrams(left);
  const b = textGrams(right);
  if (!a.length || !b.length) return 0;
  const remaining = new Map();
  for (const gram of b) {
    remaining.set(gram, (remaining.get(gram) || 0) + 1);
  }

  let matches = 0;
  for (const gram of a) {
    const count = remaining.get(gram) || 0;
    if (count > 0) {
      matches += 1;
      remaining.set(gram, count - 1);
    }
  }

  return (2 * matches) / (a.length + b.length);
}

function searchTextScore(query, candidate) {
  const q = normalizeSearchText(query);
  const c = normalizeSearchText(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;

  if (c.includes(q)) {
    const coverage = q.length / c.length;
    return q.length <= 2 ? Math.max(0.7, coverage) : Math.max(0.82, coverage);
  }

  if (q.includes(c)) {
    const coverage = c.length / q.length;
    return c.length <= 2 ? Math.max(0.66, coverage) : Math.max(0.78, coverage);
  }

  return diceScore(q, c);
}

function aliasTerms(alias) {
  return [
    alias.title,
    ...(Array.isArray(alias.aliases) ? alias.aliases : []),
    ...(Array.isArray(alias.search) ? alias.search : [])
  ].filter(Boolean);
}

function rankAliasMatches(query) {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return [];

  const threshold = normalizedQuery.length <= 2 ? 0.86 : normalizedQuery.length <= 4 ? 0.62 : 0.54;
  return GAME_ALIASES.map((alias) => {
    let bestScore = 0;
    let bestTerm = alias.title;

    for (const term of aliasTerms(alias)) {
      const score = searchTextScore(normalizedQuery, term);
      if (score > bestScore) {
        bestScore = score;
        bestTerm = term;
      }
    }

    return { alias, score: bestScore, bestTerm };
  })
    .filter((match) => match.score >= threshold)
    .sort((left, right) => right.score - left.score)
    .slice(0, 10);
}

function resolveQueryToAppId(input) {
  const appid = extractAppId(input);
  if (appid) return appid;

  const match = rankAliasMatches(input)[0];
  return match && match.score >= 0.78 ? Number(match.alias.appid) : null;
}

function searchMatchMeta(match, type = "alias") {
  if (!match) return null;
  const exact = match.score >= 0.98;
  return {
    type,
    score: Number(match.score.toFixed(3)),
    term: match.bestTerm,
    title: match.alias.title,
    label: exact ? `别名匹配：${match.bestTerm}` : `相似匹配：${match.bestTerm}`
  };
}

function detailsToSearchItem(details, match) {
  return {
    appid: details.appid,
    name: details.name,
    image: details.capsuleImage || details.headerImage || "",
    type: details.type,
    price: {
      amountMinor: details.current.amountMinor,
      regularMinor: details.current.regularMinor,
      currency: details.current.currency,
      formatted: details.current.formatted,
      regularFormatted: details.current.regularFormatted,
      discountPercent: details.current.discountPercent
    },
    storeUrl: details.storeUrl,
    match: searchMatchMeta(match, "alias"),
    searchScore: match ? match.score + 1 : 0.5
  };
}

function mergeSearchItem(itemsByAppid, item, score, match) {
  const existing = itemsByAppid.get(item.appid);
  const next = {
    ...item,
    match: item.match || searchMatchMeta(match, match ? "alias" : "steam"),
    searchScore: score
  };

  if (!existing || (existing.searchScore || 0) < score) {
    itemsByAppid.set(item.appid, next);
  }
}

function uniqueSearchTerms(terms) {
  const seen = new Set();
  const unique = [];
  for (const term of terms) {
    const clean = String(term || "").trim();
    const key = normalizeSearchText(clean);
    if (!clean || !key || seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  return unique;
}

function normalizeSteamPrice(data) {
  if (data.is_free) {
    return {
      available: true,
      isFree: true,
      amountMinor: 0,
      regularMinor: 0,
      currency: null,
      formatted: "免费",
      regularFormatted: "免费",
      discountPercent: 0
    };
  }

  const overview = data.price_overview;
  if (!overview) {
    return {
      available: false,
      isFree: false,
      amountMinor: null,
      regularMinor: null,
      currency: null,
      formatted: "暂无价格",
      regularFormatted: "暂无价格",
      discountPercent: 0
    };
  }

  const currency = overview.currency || null;
  const amountMinor = overview.final ?? null;
  const regularMinor = overview.initial ?? amountMinor;
  return {
    available: amountMinor !== null,
    isFree: false,
    amountMinor,
    regularMinor,
    currency,
    formatted: formatPriceFromSteam(amountMinor, currency, overview.final_formatted),
    regularFormatted: formatPriceFromSteam(regularMinor, currency, overview.initial_formatted),
    discountPercent: Number(overview.discount_percent || 0)
  };
}

async function fetchSteamDetails(appid, settings) {
  const url = new URL("https://store.steampowered.com/api/appdetails");
  url.searchParams.set("appids", String(appid));
  url.searchParams.set("cc", normalizeCountry(settings.country));
  url.searchParams.set("l", normalizeLanguage(settings.language));
  url.searchParams.set("filters", "basic,price_overview");

    const payload = await fetchJson(url, { preferPowerShell: true });
  const item = payload[String(appid)];
  if (!item || !item.success || !item.data) {
    throw new Error(`Steam 未返回 AppID ${appid} 的可用商店信息`);
  }

  const data = item.data;
  return {
    appid: Number(data.steam_appid || appid),
    name: data.name || `Steam App ${appid}`,
    type: data.type || "app",
    headerImage: data.header_image || data.capsule_image || "",
    capsuleImage: data.capsule_image || data.header_image || "",
    storeUrl: `https://store.steampowered.com/app/${appid}/`,
    current: {
      ...normalizeSteamPrice(data),
      fetchedAt: new Date().toISOString(),
      source: "Steam"
    }
  };
}

function currentIsoWeekKey(now = new Date()) {
  const date = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

async function fetchDiscountedSearchCandidates(settings) {
  const url = new URL("https://store.steampowered.com/search/results/");
  url.searchParams.set("query", "");
  url.searchParams.set("start", "0");
  url.searchParams.set("count", "80");
  url.searchParams.set("dynamic_data", "");
  url.searchParams.set("sort_by", "Discount_DESC");
  url.searchParams.set("specials", "1");
  url.searchParams.set("supportedlang", normalizeLanguage(settings.language));
  url.searchParams.set("cc", normalizeCountry(settings.country));
  url.searchParams.set("infinite", "1");

  const payload = await fetchJson(url, { preferPowerShell: true });
  if (!payload || !payload.success || typeof payload.results_html !== "string") {
    throw new Error("Steam 未返回可用的特惠候选列表");
  }

  const $ = cheerio.load(payload.results_html);
  const candidates = new Map();
  $("a.search_result_row").each((_, row) => {
    const appid = Number($(row).attr("data-ds-appid"));
    if (!Number.isInteger(appid) || appid <= 0 || candidates.has(appid)) return;
    const discountPercent = Number($(row).find(".search_discount_block").attr("data-discount") || 0);
    const amountMinor = Number($(row).find(".search_discount_block").attr("data-price-final") || 0);
    candidates.set(appid, {
      appid,
      discountPercent: Number.isFinite(discountPercent) ? discountPercent : 0,
      amountMinor: Number.isFinite(amountMinor) ? amountMinor : 0
    });
  });

  return [...candidates.values()]
    .sort((left, right) => right.discountPercent - left.discountPercent || left.amountMinor - right.amountMinor);
}

async function mapWithConcurrency(values, limit, mapper) {
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await mapper(values[index]);
      } catch {
        results[index] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

async function fetchSteamDetailsBatch(appids, settings) {
  const ids = [...new Set(appids.map(Number).filter((appid) => Number.isInteger(appid) && appid > 0))];
  if (!ids.length) return [];

  const details = await mapWithConcurrency(ids, 4, async (appid) => fetchSteamDetails(appid, settings));
  return details.filter(Boolean);
}

async function refreshWeeklyDeals({ force = false } = {}) {
  if (weeklyDealsInFlight) return store.weeklyDeals;
  const previous = store.weeklyDeals || clone(DEFAULT_STORE.weeklyDeals);
  const lastUpdatedAt = previous.updatedAt ? new Date(previous.updatedAt).getTime() : 0;
  const isFresh = lastUpdatedAt && Date.now() - lastUpdatedAt < 6 * 60 * 60 * 1000;
  if (!force && isFresh && previous.status === "ok") return previous;

  weeklyDealsInFlight = true;
  try {
    const candidates = await fetchDiscountedSearchCandidates(store.settings);
    const details = await fetchSteamDetailsBatch(candidates.slice(0, 48).map((candidate) => candidate.appid), store.settings);
    const items = details
      .filter((item) => item.type === "game" && item.current.available && item.current.discountPercent > 0)
      .map((item) => {
        const savedAmountMinor = Math.max(0, item.current.regularMinor - item.current.amountMinor);
        return {
          appid: item.appid,
          name: item.name,
          image: item.capsuleImage || item.headerImage,
          storeUrl: item.storeUrl,
          amountMinor: item.current.amountMinor,
          regularMinor: item.current.regularMinor,
          currency: item.current.currency,
          formatted: item.current.formatted,
          regularFormatted: item.current.regularFormatted,
          discountPercent: item.current.discountPercent,
          savedAmountMinor,
          savedFormatted: formatPrice(savedAmountMinor, item.current.currency)
        };
      })
      .sort((left, right) => right.discountPercent - left.discountPercent
        || right.savedAmountMinor - left.savedAmountMinor
        || left.amountMinor - right.amountMinor)
      .slice(0, 20)
      .map((item, index) => ({ ...item, rank: index + 1 }));

    store.weeklyDeals = {
      status: "ok",
      weekKey: currentIsoWeekKey(),
      updatedAt: new Date().toISOString(),
      source: "Steam CN specials",
      candidateCount: candidates.length,
      items
    };
    await saveStore();
  } catch (error) {
    store.weeklyDeals = {
      ...previous,
      status: previous.items && previous.items.length ? "stale" : "error",
      lastError: error.message,
      updatedAt: previous.updatedAt || null
    };
    await saveStore();
  } finally {
    weeklyDealsInFlight = false;
  }

  return store.weeklyDeals;
}

async function fetchSteamReleaseDate(appid, settings) {
  const url = new URL("https://store.steampowered.com/api/appdetails");
  url.searchParams.set("appids", String(appid));
  url.searchParams.set("cc", normalizeCountry(settings.country));
  url.searchParams.set("l", normalizeLanguage(settings.language));
  url.searchParams.set("filters", "release_date");

  const payload = await fetchJson(url, { preferPowerShell: true });
  const item = payload[String(appid)];
  const releaseDate = item && item.success && item.data ? item.data.release_date : null;
  if (!releaseDate || releaseDate.coming_soon || !releaseDate.date) return null;
  return String(releaseDate.date);
}

async function searchSteam(term, settings) {
  const url = new URL("https://store.steampowered.com/api/storesearch/");
  url.searchParams.set("term", term);
  url.searchParams.set("cc", normalizeCountry(settings.country));
  url.searchParams.set("l", normalizeLanguage(settings.language));

  const payload = await fetchJson(url, { preferPowerShell: true });
  return (payload.items || []).slice(0, 12).map((item) => {
    const currency = item.price && item.price.currency ? item.price.currency : null;
    const amountMinor = item.price && item.price.final !== undefined ? item.price.final : null;
    const regularMinor = item.price && item.price.initial !== undefined ? item.price.initial : amountMinor;
    const discountPercent = regularMinor && amountMinor !== null && regularMinor > amountMinor
      ? Math.round((1 - amountMinor / regularMinor) * 100)
      : 0;

    return {
      appid: item.id,
      name: item.name,
      image: item.tiny_image || "",
      type: item.type || "app",
      price: {
        amountMinor,
        regularMinor,
        currency,
        formatted: amountMinor === null ? "暂无价格" : formatPrice(amountMinor, currency),
        regularFormatted: regularMinor === null ? "暂无价格" : formatPrice(regularMinor, currency),
        discountPercent
      },
      storeUrl: `https://store.steampowered.com/app/${item.id}/`,
      match: null,
      searchTerm: term,
      searchScore: 0.4
    };
  });
}

async function smartSearchSteam(query, settings) {
  const appid = extractAppId(query);
  if (appid) {
    const details = await fetchSteamDetails(appid, settings);
    return [detailsToSearchItem(details, {
      alias: { title: details.name },
      bestTerm: "AppID",
      score: 1
    })];
  }

  const itemsByAppid = new Map();
  const aliasMatches = rankAliasMatches(query);
  const directMatches = aliasMatches.slice(0, 6);

  const directResults = await Promise.allSettled(
    directMatches.map(async (match) => {
      const details = await fetchSteamDetails(match.alias.appid, settings);
      return detailsToSearchItem(details, match);
    })
  );

  for (const result of directResults) {
    if (result.status === "fulfilled") {
      mergeSearchItem(itemsByAppid, result.value, result.value.searchScore || 1, null);
    }
  }

  const searchTerms = uniqueSearchTerms([
    query,
    ...aliasMatches.slice(0, 4).flatMap((match) => [
      match.alias.title,
      ...(Array.isArray(match.alias.search) ? match.alias.search.slice(0, 2) : [])
    ])
  ]).slice(0, 7);

  const searchResults = await Promise.allSettled(
    searchTerms.map(async (term) => ({ term, items: await searchSteam(term, settings) }))
  );

  for (const result of searchResults) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value.items) {
      const aliasMatch = aliasMatches.find((match) => Number(match.alias.appid) === Number(item.appid));
      const nameScore = searchTextScore(query, item.name);
      const termScore = searchTextScore(result.value.term, item.name) * 0.65;
      const score = Math.max(nameScore, termScore, aliasMatch ? aliasMatch.score + 0.8 : 0.25);
      mergeSearchItem(itemsByAppid, item, score, aliasMatch);
    }
  }

  return [...itemsByAppid.values()]
    .sort((left, right) => {
      const scoreDelta = (right.searchScore || 0) - (left.searchScore || 0);
      if (Math.abs(scoreDelta) > 0.001) return scoreDelta;
      return String(left.name).localeCompare(String(right.name), "zh-CN");
    })
    .slice(0, 18)
    .map(({ searchScore, ...item }) => item);
}

function makeHistoryEntry(current) {
  return {
    amountMinor: current.amountMinor,
    regularMinor: current.regularMinor,
    currency: current.currency,
    formatted: current.formatted,
    regularFormatted: current.regularFormatted,
    discountPercent: current.discountPercent,
    fetchedAt: current.fetchedAt,
    source: current.source
  };
}

function updateHistoryAndLow(game, previousLow) {
  if (!game.current || !game.current.available || game.current.amountMinor === null) return;

  if (!Array.isArray(game.history)) game.history = [];
  let last = game.history.length ? game.history[game.history.length - 1] : null;
  if (last && last.currency && game.current.currency && last.currency !== game.current.currency) {
    game.history = [];
    game.localLow = null;
    last = null;
  }

  const lastDate = last ? new Date(last.fetchedAt).getTime() : 0;
  const nowDate = new Date(game.current.fetchedAt).getTime();
  const shouldAppend = !last
    || last.amountMinor !== game.current.amountMinor
    || last.discountPercent !== game.current.discountPercent
    || nowDate - lastDate >= 12 * 60 * 60 * 1000;

  if (shouldAppend) {
    game.history.push(makeHistoryEntry(game.current));
    game.history = game.history.slice(-500);
  } else if (last && last.amountMinor === game.current.amountMinor && last.currency === game.current.currency) {
    last.formatted = game.current.formatted;
    last.regularFormatted = game.current.regularFormatted;
    last.regularMinor = game.current.regularMinor;
    last.discountPercent = game.current.discountPercent;
  }

  const isLower = !game.localLow
    || game.localLow.amountMinor === null
    || game.current.amountMinor < game.localLow.amountMinor;

  if (isLower) {
    game.localLow = {
      amountMinor: game.current.amountMinor,
      regularMinor: game.current.regularMinor,
      currency: game.current.currency,
      formatted: game.current.formatted,
      regularFormatted: game.current.regularFormatted,
      discountPercent: game.current.discountPercent,
      observedAt: game.current.fetchedAt,
      source: "local"
    };
  } else if (game.localLow
    && game.localLow.amountMinor === game.current.amountMinor
    && game.localLow.currency === game.current.currency) {
    game.localLow.formatted = game.current.formatted;
    game.localLow.regularFormatted = game.current.regularFormatted;
    game.localLow.regularMinor = game.current.regularMinor;
    game.localLow.discountPercent = game.current.discountPercent;
  } else if (previousLow && !game.localLow) {
    game.localLow = previousLow;
  }
}

function recentDuplicateAlert(appid, type, amountMinor) {
  const since = Date.now() - 12 * 60 * 60 * 1000;
  return store.alerts.some((alert) => {
    if (alert.appid !== appid || alert.type !== type) return false;
    if (alert.amountMinor !== amountMinor) return false;
    return new Date(alert.createdAt).getTime() > since;
  });
}

function addAlert({ appid, type, title, message, amountMinor, currency }) {
  if (recentDuplicateAlert(appid, type, amountMinor)) return;
  store.alerts.unshift({
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    appid,
    type,
    title,
    message,
    amountMinor,
    currency,
    read: false,
    createdAt: new Date().toISOString()
  });
  store.alerts = store.alerts.slice(0, 160);
}

function checkPriceAlerts(game, previousCurrent, previousLow) {
  if (!game.current || !game.current.available || game.current.amountMinor === null) return;

  const nowAmount = game.current.amountMinor;
  const samePreviousCurrency = previousCurrent
    && previousCurrent.currency
    && previousCurrent.currency === game.current.currency;
  const sameLowCurrency = previousLow
    && previousLow.currency
    && previousLow.currency === game.current.currency;
  const targetCurrency = game.targetCurrency || game.current.currency;
  const targetIsComparable = targetCurrency === game.current.currency;

  if (samePreviousCurrency && previousCurrent.available && previousCurrent.amountMinor !== null && nowAmount < previousCurrent.amountMinor) {
    addAlert({
      appid: game.appid,
      type: "drop",
      title: `${game.name} 降价了`,
      message: `${previousCurrent.formatted} -> ${game.current.formatted}`,
      amountMinor: nowAmount,
      currency: game.current.currency
    });
  }

  if (sameLowCurrency && previousLow.amountMinor !== null && nowAmount < previousLow.amountMinor) {
    addAlert({
      appid: game.appid,
      type: "local-low",
      title: `${game.name} 刷新本地低价`,
      message: `新的本地低价 ${game.current.formatted}`,
      amountMinor: nowAmount,
      currency: game.current.currency
    });
  }

  if (targetIsComparable && game.targetAmountMinor !== null && game.targetAmountMinor !== undefined && nowAmount <= game.targetAmountMinor) {
    const crossedTarget = !previousCurrent
      || previousCurrent.amountMinor === null
      || previousCurrent.amountMinor > game.targetAmountMinor;
    if (crossedTarget) {
      addAlert({
        appid: game.appid,
        type: "target",
        title: `${game.name} 到价了`,
        message: `当前 ${game.current.formatted}，目标 ${formatPrice(game.targetAmountMinor, game.current.currency)}`,
        amountMinor: nowAmount,
        currency: game.current.currency
      });
    }
  }
}

function getItadKey(settings) {
  return process.env.ITAD_API_KEY || settings.itadApiKey || "";
}

function noItadStatus() {
  return { status: "not-configured", updatedAt: new Date().toISOString() };
}

async function lookupItadGame(appid, settings) {
  const key = getItadKey(settings);
  if (!key) {
    return { status: "not-configured", key: "", updatedAt: new Date().toISOString() };
  }

  const lookupUrl = new URL("https://api.isthereanydeal.com/games/lookup/v1");
  lookupUrl.searchParams.set("appid", String(appid));
  lookupUrl.searchParams.set("key", key);

  const lookup = await fetchJson(lookupUrl);
  if (!lookup.found || !lookup.game || !lookup.game.id) {
    return { status: "not-found", key, updatedAt: new Date().toISOString() };
  }

  return {
    status: "ok",
    key,
    game: lookup.game,
    itadGameId: lookup.game.id,
    itadUrl: `https://isthereanydeal.com/game/id:${lookup.game.id}/`,
    updatedAt: new Date().toISOString()
  };
}

async function fetchItadSteamLow(appid, settings, lookupResult = null) {
  const lookup = lookupResult || await lookupItadGame(appid, settings);
  if (lookup.status === "not-configured") return noItadStatus();
  if (lookup.status === "not-found") return { status: "not-found", updatedAt: new Date().toISOString() };
  const key = lookup.key;

  const lowUrl = new URL("https://api.isthereanydeal.com/games/storelow/v2");
  lowUrl.searchParams.set("country", normalizeCountry(settings.country));
  lowUrl.searchParams.set("shops", String(STEAM_SHOP_ID));
  lowUrl.searchParams.set("key", key);

  const lows = await fetchJson(lowUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([lookup.itadGameId])
  });

  const row = Array.isArray(lows) ? lows.find((entry) => entry.id === lookup.itadGameId) : null;
  const steamLow = row && Array.isArray(row.lows)
    ? row.lows.find((low) => low.shop && low.shop.id === STEAM_SHOP_ID)
    : null;

  if (!steamLow) {
    return {
      status: "no-steam-low",
      itadGameId: lookup.itadGameId,
      itadUrl: lookup.itadUrl,
      updatedAt: new Date().toISOString()
    };
  }

  return {
    status: "ok",
    itadGameId: lookup.itadGameId,
    itadUrl: lookup.itadUrl,
    source: "ITAD storelow",
    shop: steamLow.shop,
    amountMinor: steamLow.price.amountInt,
    regularMinor: steamLow.regular.amountInt,
    currency: steamLow.price.currency,
    formatted: formatPrice(steamLow.price.amountInt, steamLow.price.currency),
    regularFormatted: formatPrice(steamLow.regular.amountInt, steamLow.regular.currency),
    discountPercent: steamLow.cut,
    observedAt: steamLow.timestamp,
    updatedAt: new Date().toISOString()
  };
}

function pricePointFromHistory(entry) {
  if (!entry || !entry.deal || !entry.deal.price) return null;
  const amountMinor = entry.deal.price.amountInt;
  if (amountMinor === null || amountMinor === undefined) return null;
  const regularMinor = entry.deal.regular && entry.deal.regular.amountInt !== undefined
    ? entry.deal.regular.amountInt
    : amountMinor;
  const currency = entry.deal.price.currency || (entry.deal.regular && entry.deal.regular.currency) || null;

  return {
    amountMinor,
    regularMinor,
    currency,
    formatted: formatPrice(amountMinor, currency),
    regularFormatted: formatPrice(regularMinor, currency),
    discountPercent: Number(entry.deal.cut || 0),
    observedAt: entry.timestamp,
    shop: entry.shop || { id: STEAM_SHOP_ID, name: "Steam" }
  };
}

function summarizeHistory(points, current) {
  const clean = points
    .filter((point) => point && point.amountMinor !== null && point.amountMinor !== undefined)
    .sort((left, right) => new Date(left.observedAt).getTime() - new Date(right.observedAt).getTime());

  if (!clean.length) {
    return {
      status: "empty",
      updatedAt: new Date().toISOString(),
      points: []
    };
  }

  const byPrice = [...clean].sort((left, right) => left.amountMinor - right.amountMinor);
  const lowest = byPrice[0];
  const highest = byPrice[byPrice.length - 1];
  const promoPoints = clean.filter((point) => point.discountPercent > 0 && point.amountMinor < point.regularMinor);
  const lowestPromo = promoPoints.length
    ? [...promoPoints].sort((left, right) => left.amountMinor - right.amountMinor)[0]
    : null;
  const bestDiscount = promoPoints.length
    ? [...promoPoints].sort((left, right) => right.discountPercent - left.discountPercent)[0]
    : null;
  const latestPromo = promoPoints.length ? promoPoints[promoPoints.length - 1] : null;
  const regularCandidates = clean
    .filter((point) => point.regularMinor !== null && point.regularMinor !== undefined)
    .map((point) => point.regularMinor);
  const regularMinor = regularCandidates.length ? Math.max(...regularCandidates) : highest.amountMinor;
  const currentAmount = current && current.amountMinor !== null && current.amountMinor !== undefined
    ? current.amountMinor
    : null;

  return {
    status: "ok",
    source: "ITAD history",
    updatedAt: new Date().toISOString(),
    currency: lowest.currency || highest.currency,
    range: {
      low: lowest.amountMinor,
      high: highest.amountMinor,
      lowFormatted: lowest.formatted,
      highFormatted: highest.formatted
    },
    regular: {
      amountMinor: regularMinor,
      formatted: formatPrice(regularMinor, lowest.currency || highest.currency)
    },
    lowest,
    highest,
    lowestPromo,
    bestDiscount,
    latestPromo,
    promoCount: promoPoints.length,
    pointCount: clean.length,
    observedFrom: clean[0].observedAt,
    observedTo: clean[clean.length - 1].observedAt,
    currentVsLowPercent: currentAmount !== null && lowest.amountMinor > 0
      ? Math.round(((currentAmount - lowest.amountMinor) / lowest.amountMinor) * 100)
      : null,
    // ITAD emits price-change points, so retain the complete sequence for the
    // release-to-current chart and the auditable timeline below it.
    points: clean
  };
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function isPromotionPoint(point) {
  return Number(point && point.discountPercent || 0) > 0
    && point.amountMinor !== null
    && point.regularMinor !== null
    && point.amountMinor < point.regularMinor;
}

function buildPriceForecast(history, current) {
  if (!history || history.status !== "ok") {
    return {
      status: "unavailable",
      reason: "缺少可用的 ITAD Steam 全量历史数据。",
      updatedAt: new Date().toISOString()
    };
  }

  const points = (history.points || [])
    .filter((point) => point && point.observedAt && point.amountMinor !== null)
    .sort((left, right) => new Date(left.observedAt).getTime() - new Date(right.observedAt).getTime());
  const promotionStarts = [];
  let previousWasPromotion = false;

  for (const point of points) {
    const isPromotion = isPromotionPoint(point);
    if (isPromotion && !previousWasPromotion) promotionStarts.push(point);
    previousWasPromotion = isPromotion;
  }

  if (promotionStarts.length < 3) {
    return {
      status: "insufficient-data",
      reason: "独立促销开始记录少于 3 次，无法可靠估计下一次降价。",
      promotionStartCount: promotionStarts.length,
      updatedAt: new Date().toISOString()
    };
  }

  const intervalDays = [];
  for (let index = 1; index < promotionStarts.length; index += 1) {
    const previous = new Date(promotionStarts[index - 1].observedAt).getTime();
    const next = new Date(promotionStarts[index].observedAt).getTime();
    const days = Math.round((next - previous) / (24 * 60 * 60 * 1000));
    if (Number.isFinite(days) && days >= 7 && days <= 730) intervalDays.push(days);
  }

  const recentIntervals = intervalDays.slice(-8);
  const typicalIntervalDays = median(recentIntervals);
  if (!typicalIntervalDays) {
    return {
      status: "insufficient-data",
      reason: "历史促销间隔无法形成有效样本。",
      promotionStartCount: promotionStarts.length,
      updatedAt: new Date().toISOString()
    };
  }

  const deviationDays = median(recentIntervals.map((days) => Math.abs(days - typicalIntervalDays))) || 0;
  const recentPromotions = promotionStarts.slice(-6);
  const expectedAmountMinor = median(recentPromotions.map((point) => point.amountMinor));
  const expectedDiscountPercent = median(recentPromotions.map((point) => Number(point.discountPercent || 0)));
  const expectedCurrency = recentPromotions[recentPromotions.length - 1].currency || (current && current.currency) || history.currency;
  const lastPromotion = promotionStarts[promotionStarts.length - 1];
  const now = Date.now();
  let nextAt = new Date(lastPromotion.observedAt).getTime() + typicalIntervalDays * 24 * 60 * 60 * 1000;

  while (nextAt <= now) {
    nextAt += typicalIntervalDays * 24 * 60 * 60 * 1000;
  }

  const priceFloor = Math.min(...recentPromotions.map((point) => point.amountMinor));
  const priceCeiling = Math.max(...recentPromotions.map((point) => point.amountMinor));
  const regularity = Math.max(0, 1 - deviationDays / Math.max(typicalIntervalDays, 1));
  const sampleStrength = Math.min(1, promotionStarts.length / 8);
  const confidence = Math.round(Math.max(30, Math.min(75, 30 + sampleStrength * 30 + regularity * 25)));
  const windowDays = Math.max(5, Math.min(60, Math.round(deviationDays + typicalIntervalDays * 0.12)));

  return {
    status: "ready",
    source: "ITAD Steam promotion cadence",
    updatedAt: new Date().toISOString(),
    promotionStartCount: promotionStarts.length,
    intervalSampleCount: recentIntervals.length,
    typicalIntervalDays,
    deviationDays,
    predictedAt: new Date(nextAt).toISOString(),
    windowDays,
    expectedAmountMinor,
    expectedFormatted: formatPrice(expectedAmountMinor, expectedCurrency),
    expectedDiscountPercent,
    expectedPriceRange: {
      low: priceFloor,
      high: priceCeiling,
      lowFormatted: formatPrice(priceFloor, expectedCurrency),
      highFormatted: formatPrice(priceCeiling, expectedCurrency)
    },
    confidence,
    currentPromotion: isPromotionPoint(current),
    latestPromotionAt: lastPromotion.observedAt
  };
}

function summarizeLocalHistory(game) {
  const points = (game.history || []).map((entry) => ({
    amountMinor: entry.amountMinor,
    regularMinor: entry.regularMinor,
    currency: entry.currency,
    formatted: entry.formatted,
    regularFormatted: entry.regularFormatted,
    discountPercent: Number(entry.discountPercent || 0),
    observedAt: entry.fetchedAt,
    shop: { id: STEAM_SHOP_ID, name: "Steam" }
  }));
  const summary = summarizeHistory(points, game.current);
  return {
    ...summary,
    status: summary.status === "ok" ? "local-only" : summary.status,
    source: "local history"
  };
}

async function fetchItadHistoryAnalysis(appid, settings, lookupResult, current) {
  const lookup = lookupResult || await lookupItadGame(appid, settings);
  if (lookup.status === "not-configured") {
    return {
      ...noItadStatus(),
      source: "ITAD Steam history",
      message: "未配置 ITAD API Key，无法获取发售至今的 Steam 历史价格。"
    };
  }
  if (lookup.status === "not-found") {
    return {
      status: "not-found",
      source: "ITAD Steam history",
      message: "ITAD 未找到这个 Steam AppID，无法确认发售至今的历史价格。",
      updatedAt: new Date().toISOString()
    };
  }

  const historyUrl = new URL("https://api.isthereanydeal.com/games/history/v2");
  historyUrl.searchParams.set("id", lookup.itadGameId);
  historyUrl.searchParams.set("country", normalizeCountry(settings.country));
  historyUrl.searchParams.set("shops", String(STEAM_SHOP_ID));
  historyUrl.searchParams.set("since", "2000-01-01T00:00:00Z");
  historyUrl.searchParams.set("key", lookup.key);

  const history = await fetchJson(historyUrl);
  const points = Array.isArray(history)
    ? history
        .filter((entry) => entry.shop && entry.shop.id === STEAM_SHOP_ID)
        .map(pricePointFromHistory)
        .filter(Boolean)
    : [];

  const summary = summarizeHistory(points, current);
  if (summary.status === "empty") {
    summary.message = "ITAD 返回了 0 个 Steam 价格点，不能将本地采样当作全量历史。";
  }

  return {
    ...summary,
    source: "ITAD Steam history",
    country: normalizeCountry(settings.country),
    itadGameId: lookup.itadGameId,
    itadUrl: lookup.itadUrl
  };
}

function normalizeItadDeal(deal) {
  if (!deal || !deal.price) return null;
  const amountMinor = deal.price.amountInt;
  const regularMinor = deal.regular && deal.regular.amountInt !== undefined
    ? deal.regular.amountInt
    : amountMinor;
  const currency = deal.price.currency || (deal.regular && deal.regular.currency) || null;
  return {
    source: "ITAD",
    shop: deal.shop || { id: null, name: "Unknown" },
    amountMinor,
    regularMinor,
    currency,
    formatted: formatPrice(amountMinor, currency),
    regularFormatted: formatPrice(regularMinor, currency),
    discountPercent: Number(deal.cut || 0),
    storeLow: deal.storeLow ? {
      amountMinor: deal.storeLow.amountInt,
      currency: deal.storeLow.currency,
      formatted: formatPrice(deal.storeLow.amountInt, deal.storeLow.currency)
    } : null,
    timestamp: deal.timestamp || null,
    expiry: deal.expiry || null,
    url: deal.url || null,
    drm: Array.isArray(deal.drm) ? deal.drm : []
  };
}

async function fetchItadMarketComparison(appid, settings, lookupResult) {
  const lookup = lookupResult || await lookupItadGame(appid, settings);
  if (lookup.status === "not-configured") return noItadStatus();
  if (lookup.status === "not-found") return { status: "not-found", updatedAt: new Date().toISOString() };

  const pricesUrl = new URL("https://api.isthereanydeal.com/games/prices/v3");
  pricesUrl.searchParams.set("country", normalizeCountry(settings.country));
  pricesUrl.searchParams.set("capacity", "0");
  pricesUrl.searchParams.set("vouchers", "true");
  pricesUrl.searchParams.set("key", lookup.key);

  const rows = await fetchJson(pricesUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([lookup.itadGameId])
  });

  const row = Array.isArray(rows) ? rows.find((entry) => entry.id === lookup.itadGameId) : null;
  const offers = row && Array.isArray(row.deals)
    ? row.deals.map(normalizeItadDeal).filter(Boolean)
    : [];
  offers.sort((left, right) => left.amountMinor - right.amountMinor);

  const steamOffer = offers.find((offer) => offer.shop && offer.shop.id === STEAM_SHOP_ID) || null;
  const cheapest = offers[0] || null;
  const historyLow = row && row.historyLow ? {
    all: row.historyLow.all ? {
      amountMinor: row.historyLow.all.amountInt,
      currency: row.historyLow.all.currency,
      formatted: formatPrice(row.historyLow.all.amountInt, row.historyLow.all.currency)
    } : null,
    y1: row.historyLow.y1 ? {
      amountMinor: row.historyLow.y1.amountInt,
      currency: row.historyLow.y1.currency,
      formatted: formatPrice(row.historyLow.y1.amountInt, row.historyLow.y1.currency)
    } : null,
    m3: row.historyLow.m3 ? {
      amountMinor: row.historyLow.m3.amountInt,
      currency: row.historyLow.m3.currency,
      formatted: formatPrice(row.historyLow.m3.amountInt, row.historyLow.m3.currency)
    } : null
  } : null;

  return {
    status: offers.length ? "ok" : "empty",
    source: "ITAD prices",
    country: normalizeCountry(settings.country),
    itadGameId: lookup.itadGameId,
    itadUrl: lookup.itadUrl,
    updatedAt: new Date().toISOString(),
    offerCount: offers.length,
    cheapest,
    steamOffer,
    historyLow,
    offers: offers.slice(0, 12)
  };
}

function parseUsdMinor(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

function cheapSharkDate(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

async function fetchCheapSharkComparison(appid) {
  const headers = { "user-agent": CHEAPSHARK_USER_AGENT };
  const gameUrl = new URL("https://www.cheapshark.com/api/1.0/games");
  gameUrl.searchParams.set("steamAppID", String(appid));
  const games = await fetchJson(gameUrl, { headers });
  const game = Array.isArray(games) ? games[0] : null;
  if (!game || !game.gameID) {
    return { status: "not-found", source: "CheapShark", updatedAt: new Date().toISOString() };
  }

  const detailUrl = new URL("https://www.cheapshark.com/api/1.0/games");
  detailUrl.searchParams.set("id", String(game.gameID));
  const detail = await fetchJson(detailUrl, { headers });

  const stores = await getCheapSharkStores();
  const offers = Array.isArray(detail.deals)
    ? detail.deals.map((deal) => {
        const amountMinor = parseUsdMinor(deal.price);
        const regularMinor = parseUsdMinor(deal.retailPrice);
        const store = stores[String(deal.storeID)] || { id: String(deal.storeID), name: `Store ${deal.storeID}` };
        return {
          source: "CheapShark",
          shop: store,
          amountMinor,
          regularMinor,
          currency: "USD",
          formatted: formatPrice(amountMinor, "USD"),
          regularFormatted: formatPrice(regularMinor, "USD"),
          discountPercent: Number.parseFloat(deal.savings || "0"),
          dealId: deal.dealID || null,
          url: deal.dealID ? `https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(deal.dealID)}` : null
        };
      }).filter((offer) => offer.amountMinor !== null)
    : [];
  offers.sort((left, right) => left.amountMinor - right.amountMinor);

  const steamOffer = offers.find((offer) => String(offer.shop.id) === "1") || null;
  const cheapest = offers[0] || null;
  const cheapestEverMinor = detail.cheapestPriceEver ? parseUsdMinor(detail.cheapestPriceEver.price) : null;

  return {
    status: offers.length ? "ok" : "empty",
    source: "CheapShark",
    region: "US",
    currency: "USD",
    updatedAt: new Date().toISOString(),
    gameId: game.gameID,
    title: (detail.info && detail.info.title) || game.external || "",
    cheapest,
    steamOffer,
    cheapestEver: cheapestEverMinor !== null ? {
      amountMinor: cheapestEverMinor,
      currency: "USD",
      formatted: formatPrice(cheapestEverMinor, "USD"),
      observedAt: cheapSharkDate(detail.cheapestPriceEver.date)
    } : null,
    offers: offers.slice(0, 12)
  };
}

let cheapSharkStoresCache = null;

async function getCheapSharkStores() {
  if (cheapSharkStoresCache) return cheapSharkStoresCache;

  const storesUrl = new URL("https://www.cheapshark.com/api/1.0/stores");
  const stores = await fetchJson(storesUrl, {
    headers: { "user-agent": CHEAPSHARK_USER_AGENT }
  });
  cheapSharkStoresCache = {};
  if (Array.isArray(stores)) {
    for (const store of stores) {
      cheapSharkStoresCache[String(store.storeID)] = {
        id: String(store.storeID),
        name: store.storeName || `Store ${store.storeID}`,
        active: Boolean(Number(store.isActive))
      };
    }
  }
  return cheapSharkStoresCache;
}

function sourcePoint(source, label, offer) {
  if (!offer || offer.amountMinor === null || offer.amountMinor === undefined) return null;
  return {
    source,
    label,
    amountMinor: offer.amountMinor,
    regularMinor: offer.regularMinor,
    currency: offer.currency,
    formatted: offer.formatted,
    discountPercent: Number(offer.discountPercent || 0),
    shop: offer.shop || null
  };
}

function buildCrossCheck(game) {
  const official = game.current && game.current.available ? {
    amountMinor: game.current.amountMinor,
    regularMinor: game.current.regularMinor,
    currency: game.current.currency,
    formatted: game.current.formatted,
    discountPercent: game.current.discountPercent,
    shop: { id: STEAM_SHOP_ID, name: "Steam" }
  } : null;

  const sources = [
    sourcePoint("Steam", "Steam 官方当前价", official),
    sourcePoint("ITAD", "ITAD Steam 当前价", game.marketComparison && game.marketComparison.steamOffer),
    sourcePoint("ITAD", "ITAD 多商店最低", game.marketComparison && game.marketComparison.cheapest),
    sourcePoint("CheapShark", "CheapShark Steam USD", game.cheapSharkComparison && game.cheapSharkComparison.steamOffer),
    sourcePoint("CheapShark", "CheapShark 多商店 USD", game.cheapSharkComparison && game.cheapSharkComparison.cheapest)
  ].filter(Boolean);

  const comparable = sources.filter((source) => official && source.currency === official.currency);
  const itadSteam = comparable.find((source) => source.label === "ITAD Steam 当前价");
  let consistency = "partial";
  let message = "已收集多来源报价；不同区域/币种不直接比较。";

  if (official && itadSteam) {
    const diff = Math.abs(official.amountMinor - itadSteam.amountMinor);
    consistency = diff <= 1 ? "match" : "mismatch";
    message = diff <= 1
      ? "Steam 官方价与 ITAD Steam 价一致。"
      : `Steam 官方价与 ITAD Steam 价相差 ${formatPrice(diff, official.currency)}。`;
  } else if (official && (!game.marketComparison || game.marketComparison.status === "not-configured")) {
    message = "缺少 ITAD Key，暂时只能用 CheapShark 美元区做辅助参考。";
  }

  return {
    status: sources.length > 1 ? "ok" : "limited",
    consistency,
    message,
    updatedAt: new Date().toISOString(),
    sources
  };
}

async function refreshItadForGame(game) {
  try {
    const lookup = await lookupItadGame(game.appid, store.settings);
    const results = await Promise.allSettled([
      fetchItadSteamLow(game.appid, store.settings, lookup),
      fetchItadHistoryAnalysis(game.appid, store.settings, lookup, game.current),
      fetchItadMarketComparison(game.appid, store.settings, lookup),
      fetchCheapSharkComparison(game.appid)
    ]);
    const resultOrError = (result, source) => result.status === "fulfilled"
      ? result.value
      : {
          status: "error",
          source,
          message: result.reason && result.reason.message ? result.reason.message : "Request failed",
          updatedAt: new Date().toISOString()
        };
    game.itadSteamLow = resultOrError(results[0], "ITAD storelow");
    game.itadHistory = resultOrError(results[1], "ITAD Steam history");
    game.marketComparison = resultOrError(results[2], "ITAD prices");
    game.cheapSharkComparison = resultOrError(results[3], "CheapShark");
  } catch (error) {
    game.itadSteamLow = {
      status: "error",
      message: error.message,
      updatedAt: new Date().toISOString()
    };
    game.itadHistory = {
      status: "error",
      message: error.message,
      updatedAt: new Date().toISOString()
    };
    game.marketComparison = {
      status: "error",
      message: error.message,
      updatedAt: new Date().toISOString()
    };
    try {
      game.cheapSharkComparison = await fetchCheapSharkComparison(game.appid);
    } catch (cheapSharkError) {
      game.cheapSharkComparison = {
        status: "error",
        message: cheapSharkError.message,
        updatedAt: new Date().toISOString()
      };
    }
  } finally {
    game.localHistoryStats = summarizeLocalHistory(game);
    game.priceForecast = buildPriceForecast(game.itadHistory, game.current);
    game.crossCheck = buildCrossCheck(game);
  }
}

async function upsertGame(appid, targetAmountMinor = undefined, { alert = true } = {}) {
  const details = await fetchSteamDetails(appid, store.settings);
  let game = store.games.find((item) => item.appid === details.appid);
  const previousCurrent = game ? clone(game.current) : null;
  const previousLow = game ? clone(game.localLow) : null;
  let releaseDate = game && game.releaseDate ? game.releaseDate : null;

  if (!releaseDate) {
    try {
      releaseDate = await fetchSteamReleaseDate(details.appid, store.settings);
    } catch (error) {
      console.warn(`Unable to load release date for ${details.appid}: ${error.message}`);
    }
  }

  if (!game) {
    game = {
      appid: details.appid,
      name: details.name,
      type: details.type,
      headerImage: details.headerImage,
      capsuleImage: details.capsuleImage,
      storeUrl: details.storeUrl,
      releaseDate,
      targetAmountMinor: targetAmountMinor === undefined ? null : targetAmountMinor,
      targetCurrency: targetAmountMinor === null || targetAmountMinor === undefined ? null : details.current.currency,
      current: details.current,
      localLow: null,
      itadSteamLow: { status: "not-configured" },
      history: [],
      addedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    store.games.unshift(game);
  } else {
    game.name = details.name;
    game.type = details.type;
    game.headerImage = details.headerImage;
    game.capsuleImage = details.capsuleImage;
    game.storeUrl = details.storeUrl;
    if (releaseDate) game.releaseDate = releaseDate;
    if (!game.targetCurrency && game.targetAmountMinor !== null && game.targetAmountMinor !== undefined) {
      game.targetCurrency = previousCurrent && previousCurrent.currency ? previousCurrent.currency : details.current.currency;
    }
    game.current = details.current;
    game.updatedAt = new Date().toISOString();
    if (targetAmountMinor !== undefined) {
      game.targetAmountMinor = targetAmountMinor;
      game.targetCurrency = targetAmountMinor === null ? null : details.current.currency;
    }
  }

  updateHistoryAndLow(game, previousLow);
  if (alert) checkPriceAlerts(game, previousCurrent, previousLow);
  await refreshItadForGame(game);
  return game;
}

async function refreshAllGames({ manual = false, forceWeeklyDeals = false } = {}) {
  if (pollPromise) return pollPromise;
  pollInFlight = true;
  pollPromise = (async () => {
    try {
      for (const game of store.games) {
        try {
          await upsertGame(game.appid, undefined, { alert: true });
        } catch (error) {
          game.lastError = {
            message: error.message,
            at: new Date().toISOString()
          };
        }
      }
      await refreshWeeklyDeals({ force: forceWeeklyDeals });
      store.settings.lastPollAt = new Date().toISOString();
      await saveStore();
    } finally {
      pollInFlight = false;
      if (manual) schedulePolling();
    }
  })();

  try {
    return await pollPromise;
  } finally {
    pollPromise = null;
  }
}

function schedulePolling() {
  if (pollTimer) clearTimeout(pollTimer);
  const intervalMs = Number(store.settings.pollMinutes || 30) * 60 * 1000;
  pollTimer = setTimeout(async () => {
    await refreshAllGames().catch((error) => {
      console.error("background refresh failed:", error);
    });
    schedulePolling();
  }, intervalMs);
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/state") {
    return sendJson(res, 200, publicState());
  }

  if (req.method === "GET" && url.pathname === "/api/search") {
    const query = url.searchParams.get("q") || "";
    if (!query.trim()) return sendJson(res, 200, { items: [] });
    const items = await smartSearchSteam(query.trim(), store.settings);
    return sendJson(res, 200, { items });
  }

  if (PUBLIC_READ_ONLY && req.method !== "GET") {
    return sendError(res, 403, "公共演示为只读模式，不能修改共享关注列表。");
  }

  if (req.method === "POST" && url.pathname === "/api/weekly-deals/refresh") {
    await refreshWeeklyDeals({ force: true });
    return sendJson(res, 200, publicState());
  }

  if (req.method === "POST" && url.pathname === "/api/games") {
    const body = await readJson(req);
    const appid = resolveQueryToAppId(body.appid || body.query);
    if (!appid) return sendError(res, 400, "请输入 Steam AppID 或 Steam 商店链接");
    const targetAmountMinor = parseTargetAmount(body.targetAmount);
    await upsertGame(appid, targetAmountMinor, { alert: false });
    await saveStore();
    return sendJson(res, 200, publicState());
  }

  const gameRefreshMatch = url.pathname.match(/^\/api\/games\/(\d+)\/refresh$/);
  if (req.method === "POST" && gameRefreshMatch) {
    const appid = Number(gameRefreshMatch[1]);
    await upsertGame(appid, undefined, { alert: true });
    await saveStore();
    return sendJson(res, 200, publicState());
  }

  const gameTargetMatch = url.pathname.match(/^\/api\/games\/(\d+)\/target$/);
  if (req.method === "POST" && gameTargetMatch) {
    const appid = Number(gameTargetMatch[1]);
    const body = await readJson(req);
    const game = store.games.find((item) => item.appid === appid);
    if (!game) return sendError(res, 404, "没有找到这个游戏");
    game.targetAmountMinor = parseTargetAmount(body.targetAmount);
    game.targetCurrency = game.targetAmountMinor === null
      ? null
      : game.current && game.current.currency ? game.current.currency : null;
    game.updatedAt = new Date().toISOString();
    await saveStore();
    return sendJson(res, 200, publicState());
  }

  const gameDeleteMatch = url.pathname.match(/^\/api\/games\/(\d+)$/);
  if (req.method === "DELETE" && gameDeleteMatch) {
    const appid = Number(gameDeleteMatch[1]);
    store.games = store.games.filter((item) => item.appid !== appid);
    await saveStore();
    return sendJson(res, 200, publicState());
  }

  if (req.method === "POST" && url.pathname === "/api/refresh") {
    refreshAllGames({ manual: true }).catch((error) => {
      console.error("manual refresh failed:", error);
    });
    return sendJson(res, 202, publicState());
  }

  if (req.method === "POST" && url.pathname === "/api/settings") {
    const body = await readJson(req);
    const storefrontChanged = normalizeCountry(body.country) !== store.settings.country
      || normalizeLanguage(body.language) !== store.settings.language;
    store.settings.country = normalizeCountry(body.country);
    store.settings.language = normalizeLanguage(body.language);
    store.settings.pollMinutes = normalizePollMinutes(body.pollMinutes);
    if (ALLOW_BROWSER_ITAD_KEY && Object.prototype.hasOwnProperty.call(body, "itadApiKey")) {
      store.settings.itadApiKey = String(body.itadApiKey || "").trim();
    }
    await saveStore();
    if (storefrontChanged) {
      const activePoll = pollPromise;
      const refreshForNewStorefront = () => refreshAllGames({ manual: true, forceWeeklyDeals: true })
        .catch((error) => console.error("storefront refresh failed:", error));
      if (activePoll) {
        activePoll.finally(refreshForNewStorefront);
      } else {
        refreshForNewStorefront();
      }
    } else {
      schedulePolling();
    }
    return sendJson(res, 200, publicState());
  }

  if (req.method === "POST" && url.pathname === "/api/alerts/read") {
    store.alerts = store.alerts.map((alert) => ({ ...alert, read: true }));
    await saveStore();
    return sendJson(res, 200, publicState());
  }

  if (req.method === "GET" && url.pathname === "/api/export") {
    return sendJson(res, 200, {
      exportedAt: new Date().toISOString(),
      ...publicState()
    });
  }

  return sendError(res, 404, "未知 API");
}

async function serveStatic(req, res, url) {
  let safePath;
  try {
    safePath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  } catch {
    return sendError(res, 400, "Invalid file path");
  }
  const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  const relativePath = path.relative(PUBLIC_DIR, filePath);
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return sendError(res, 403, "禁止访问");
  }

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return sendError(res, 404, "文件不存在");
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME_TYPES[ext] || "application/octet-stream",
      "cache-control": "no-store"
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    sendError(res, 404, "文件不存在");
  }
}

async function requestHandler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/healthz") {
      return sendJson(res, 200, { status: "ok", now: new Date().toISOString() });
    }
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    await serveStatic(req, res, url);
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 500) console.error(error);
    sendError(res, statusCode, statusCode >= 500 ? "服务器处理失败" : error.message);
  }
}

async function main() {
  store = await loadStore();
  refreshWeeklyDeals().catch((error) => {
    console.error("weekly deals refresh failed:", error);
  });
  schedulePolling();
  http.createServer(requestHandler).listen(PORT, () => {
    console.log(`Steam Price Watch running at http://localhost:${PORT}`);
    console.log(`Data file: ${STORE_PATH}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
