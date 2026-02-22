#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { execFile } = require('child_process');

const CRED_PATH = process.env.CN_SEARCH_CRED_PATH || '/home/ubuntu/.openclaw/credentials/cn-search.json';
const CACHE_DIR = process.env.CN_SEARCH_CACHE_DIR || '/home/ubuntu/.openclaw/workspace/memory/cn-search-cache';
const DEFAULT_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

const MCP_SERVER_METASO_NAMES = String(process.env.METASO_SERVER_NAMES || 'metaso-1,metaso-2')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
const MCP_SERVER_BOCHA = process.env.BOCHA_SERVER_NAME || 'bocha-http';
const MCP_SERVER_ANSPIRE = process.env.ANSPIRE_SERVER_NAME || 'anspire-http';
const MCP_SERVER_JINA = process.env.JINA_SERVER_NAME || 'jina-http';

function parseArgs(argv) {
  const out = {
    q: '',
    size: undefined,
    scope: 'webpage',
    freshness: undefined,
    profile: 'auto',
    rerank: 'default', // none | default | fresh
    debugScore: false,
    retrievalOnly: false,
    input: '',
    output: '',
    siteInclude: [],
    siteExclude: [],
    urls: [],
    urlsFile: '',
    fulltext: false,
    fulltextTopK: 3,
    fulltextMaxChars: 6000,
    reportPack: false,
    cacheTtlHours: 12,
    stage: 'search', // search|retrieve|rerank|fulltext|report
    inputStdin: false
  };
  const rest = [...argv];
  if (rest.length > 0 && !rest[0].startsWith('--')) out.q = rest.shift();

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--size') out.size = Number(rest[++i]);
    else if (a === '--scope') out.scope = rest[++i];
    else if (a === '--freshness') out.freshness = rest[++i];
    else if (a === '--profile') out.profile = rest[++i];
    else if (a === '--rerank') out.rerank = String(rest[++i] || 'default');
    else if (a === '--q') out.q = rest[++i];
    else if (a === '--input') out.input = rest[++i] || '';
    else if (a === '--output') out.output = rest[++i] || '';
    else if (a === '--site') out.siteInclude.push(String(rest[++i] || '').trim());
    else if (a === '--site-exclude') out.siteExclude.push(String(rest[++i] || '').trim());
    else if (a === '--url') out.urls.push(String(rest[++i] || '').trim());
    else if (a === '--urls-file') out.urlsFile = String(rest[++i] || '').trim();
    else if (a === '--debug-score') out.debugScore = true;
    else if (a === '--retrieval-only') out.retrievalOnly = true;
    else if (a === '--fulltext') out.fulltext = true;
    else if (a === '--fulltext-topk') out.fulltextTopK = Number(rest[++i]);
    else if (a === '--fulltext-maxchars') out.fulltextMaxChars = Number(rest[++i]);
    else if (a === '--report-pack') out.reportPack = true;
    else if (a === '--cache-ttl-hours') out.cacheTtlHours = Number(rest[++i]);
    else if (a === '--stage') out.stage = String(rest[++i] || 'search').toLowerCase();
    else if (a === '--input-stdin') out.inputStdin = true;
    else if (!a.startsWith('--') && !out.q) out.q = a;
  }

  if (!['none', 'default', 'fresh'].includes(String(out.rerank).toLowerCase())) {
    out.rerank = 'default';
  } else {
    out.rerank = String(out.rerank).toLowerCase();
  }

  return out;
}

function readConfig() {
  const raw = fs.readFileSync(CRED_PATH, 'utf8');
  return JSON.parse(raw);
}

function loadInputPayload(inputPath) {
  const p = String(inputPath || '').trim();
  if (!p) throw new Error('Missing --input path');
  const raw = fs.readFileSync(p, 'utf8');
  return JSON.parse(raw);
}

function loadInputPayloadFromStdin() {
  const raw = fs.readFileSync(0, 'utf8');
  return JSON.parse(String(raw || '{}'));
}

function pickInputResults(payload) {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.results)) return payload.results;
  if (payload.data && Array.isArray(payload.data.results)) return payload.data.results;
  return [];
}

function pickInputMeta(payload = {}) {
  return {
    query: String(payload?.query || ''),
    profile: String(payload?.profile || ''),
    freshness: String(payload?.freshness || ''),
    routing: payload?.routing || null,
    schema_version: String(payload?.schema_version || ''),
    stage: String(payload?.stage || '')
  };
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function isRetryableFailure(stderrOrOut) {
  const s = String(stderrOrOut || '').toLowerCase();
  return (
    s.includes('429') ||
    s.includes('500') ||
    s.includes('502') ||
    s.includes('503') ||
    s.includes('504') ||
    s.includes('timeout') ||
    s.includes('network') ||
    s.includes('econnreset') ||
    s.includes('etimedout')
  );
}

function execMcporter(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      'mcporter',
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 * 8 },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

async function callMetaso(serverName, argsJson, timeoutMs = 15000) {
  const { stdout } = await execMcporter(
    ['call', `${serverName}.metaso_web_search`, '--args', JSON.stringify(argsJson), '--output', 'json'],
    timeoutMs
  );
  try {
    return JSON.parse(stdout);
  } catch (e) {
    const pe = new Error('Failed to parse metaso JSON output');
    pe.stdout = stdout;
    throw pe;
  }
}

async function callMetasoReader(serverName, url, format = 'markdown', timeoutMs = 20000) {
  const { stdout } = await execMcporter(
    ['call', `${serverName}.metaso_web_reader`, '--args', JSON.stringify({ url, format }), '--output', 'json'],
    timeoutMs
  );
  try {
    return JSON.parse(stdout);
  } catch (e) {
    const pe = new Error('Failed to parse metaso reader JSON output');
    pe.stdout = stdout;
    throw pe;
  }
}

async function callMetasoReaderWithRetry(serverName, url, format = 'markdown', timeoutMs = 20000, retries = 1) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await callMetasoReader(serverName, url, format, timeoutMs + i * 5000);
    } catch (e) {
      lastErr = e;
      const blob = `${e?.message || ''}\n${e?.stdout || ''}\n${e?.stderr || ''}`;
      if (!isRetryableFailure(blob) || i === retries) break;
    }
  }
  throw lastErr || new Error('metaso reader retry exhausted');
}

function parseLooseJsonLike(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // 1) strict JSON
  try {
    return JSON.parse(raw);
  } catch {}

  // 2) JS object literal printed by Node util.inspect (single quotes, unquoted keys)
  try {
    const wrapped = `(${raw})`;
    return vm.runInNewContext(wrapped, Object.create(null), { timeout: 200 });
  } catch {}

  return null;
}

async function callJinaReadUrl(url, timeoutMs = 25000) {
  const { stdout } = await execMcporter(
    ['call', `${MCP_SERVER_JINA}.read_url`, '--args', JSON.stringify({ url }), '--output', 'json'],
    timeoutMs
  );
  const parsed = parseLooseJsonLike(stdout);
  if (parsed && typeof parsed === 'object') return parsed;

  const pe = new Error('Failed to parse jina read_url JSON output');
  pe.stdout = stdout;
  throw pe;
}

async function callJinaReadUrlWithRetry(url, timeoutMs = 25000, retries = 1) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await callJinaReadUrl(url, timeoutMs + i * 5000);
    } catch (e) {
      lastErr = e;
      const blob = `${e?.message || ''}\n${e?.stdout || ''}\n${e?.stderr || ''}`;
      if (!isRetryableFailure(blob) || i === retries) break;
    }
  }
  throw lastErr || new Error('jina read_url retry exhausted');
}

function isLikelyToolErrorText(text) {
  const s = String(text || '').toLowerCase();
  return (
    s.includes('command not found') ||
    s.includes('crawl4ai unavailable')
  );
}

async function callCrawl4aiCli(url, timeoutMs = 35000) {
  return await new Promise((resolve, reject) => {
    execFile(
      'crwl',
      [String(url), '-o', 'markdown'],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024 * 8,
        env: { ...process.env, PATH: `${process.env.HOME || '/home/ubuntu'}/.local/bin:${process.env.PATH || ''}` }
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error(`crawl4ai cli error: ${String(stderr || err.message || 'unknown')}`);
          e.stdout = stdout;
          e.stderr = stderr;
          return reject(e);
        }

        const text = String(stdout || '').trim();
        if (text && !isLikelyHttpErrorText(text) && !isLikelyToolErrorText(text)) {
          return resolve({ markdown: text });
        }

        return reject(new Error('crawl4ai cli returned empty/invalid markdown'));
      }
    );
  });
}

async function callCrawl4aiWithFallback(url, timeoutMs = 35000) {
  return await callCrawl4aiCli(url, timeoutMs);
}

async function callBocha(query, count, freshness, timeoutMs = 15000) {
  // Bocha output is plain text sections; parse below.
  const { stdout } = await execMcporter(
    ['call', `${MCP_SERVER_BOCHA}.bocha_web_search`, `query=${query}`, `count:${count}`, `freshness=${freshness}`],
    timeoutMs
  );
  return stdout;
}

function normalizeMetaso(data, serverName) {
  const pages = Array.isArray(data?.webpages) ? data.webpages : [];
  return pages.map((it) => ({
    title: it?.title || '',
    url: it?.link || '',
    snippet: it?.snippet || '',
    source: `metaso:${serverName}`,
    score: it?.score || '',
    time: it?.date || '',
    _metasoRawContent: it?.content || ''
  }));
}

function parseBochaText(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];

  const blocks = cleaned
    .split(/\n\s*\n(?=Title:\s*)/g)
    .map((x) => x.trim())
    .filter(Boolean);

  return blocks.map((b) => {
    const title = (b.match(/^Title:\s*(.*)$/m) || [])[1] || '';
    const url = (b.match(/^URL:\s*(.*)$/m) || [])[1] || '';
    const description = (b.match(/^Description:\s*([\s\S]*?)(?:\nPublished date:|\nSite name:|$)/m) || [])[1] || '';
    const published = (b.match(/^Published date:\s*(.*)$/m) || [])[1] || '';
    const siteName = (b.match(/^Site name:\s*(.*)$/m) || [])[1] || '';

    return {
      title: title.trim(),
      url: url.trim(),
      snippet: description.trim(),
      source: siteName ? `bocha:${siteName.trim()}` : 'bocha',
      score: '',
      time: published.trim()
    };
  });
}

function isTimelinessQuery(q) {
  const s = String(q || '').toLowerCase();
  return /(最新|今日|今天|刚刚|实时|快讯|新闻|本周|本月|最近|近一周|近一月|recent|latest|today|breaking)/i.test(s);
}

function inferFreshnessFromQuery(q) {
  const s = String(q || '').toLowerCase();
  if (/(刚刚|今天|今日|实时|快讯|today|breaking)/i.test(s)) return 'oneDay';
  if (/(最新|本周|近一周|这一周|week|weekly)/i.test(s)) return 'oneWeek';
  if (/(本月|近一月|这个月|month|monthly|最近)/i.test(s)) return 'oneMonth';
  if (/(近一年|一年内|year|yearly)/i.test(s)) return 'oneYear';
  return 'noLimit';
}

function normalizeUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const hostMap = {
      'm.163.com': 'www.163.com',
      '3g.163.com': 'www.163.com',
      'c.m.163.com': 'www.163.com'
    };

    const host = (hostMap[u.hostname.toLowerCase()] || u.hostname.toLowerCase()).replace(/^m\./, 'www.');
    u.hostname = host;

    const dropParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from'];
    for (const k of dropParams) u.searchParams.delete(k);

    u.hash = '';
    let normalized = u.toString();
    normalized = normalized.replace(/\/$/, '');
    return normalized;
  } catch {
    return raw.replace(/\/$/, '').toLowerCase();
  }
}

function extractHost(rawUrl) {
  try {
    return new URL(normalizeUrl(rawUrl)).hostname;
  } catch {
    return '';
  }
}

function normalizeDomainInput(s) {
  return String(s || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
}

function hostMatchesDomain(host, domain) {
  const h = normalizeDomainInput(host);
  const d = normalizeDomainInput(domain);
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

function applySiteFilters(items, includeDomains = [], excludeDomains = []) {
  const includes = (includeDomains || []).map(normalizeDomainInput).filter(Boolean);
  const excludes = (excludeDomains || []).map(normalizeDomainInput).filter(Boolean);
  if (includes.length === 0 && excludes.length === 0) return items;

  return (items || []).filter((it) => {
    const host = extractHost(it?.url || '');
    if (!host) return includes.length === 0; // unknown host passes only if no include filter

    if (includes.length > 0 && !includes.some((d) => hostMatchesDomain(host, d))) {
      return false;
    }
    if (excludes.length > 0 && excludes.some((d) => hostMatchesDomain(host, d))) {
      return false;
    }
    return true;
  });
}

function loadUrlsFromFile(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return [];
  const content = fs.readFileSync(p, 'utf8');
  return content
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith('#'));
}

function collectExplicitUrls(args) {
  const fromArgs = Array.isArray(args?.urls) ? args.urls : [];
  const fromFile = args?.urlsFile ? loadUrlsFromFile(args.urlsFile) : [];
  const all = [...fromArgs, ...fromFile]
    .map((u) => normalizeUrl(u))
    .filter(Boolean);
  return Array.from(new Set(all));
}

function parseTimeToDate(timeStr) {
  const s = String(timeStr || '').trim();
  if (!s) return null;

  let d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    // support 2026年02月19日 / 2026年02月19日 16:01:20
    const m = s.match(/(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (m) {
      const [, y, mo, da, hh = '0', mm = '0', ss = '0'] = m;
      d = new Date(Number(y), Number(mo) - 1, Number(da), Number(hh), Number(mm), Number(ss));
    }
  }

  return Number.isNaN(d.getTime()) ? null : d;
}

function ageDays(timeStr) {
  const d = parseTimeToDate(timeStr);
  if (!d) return null;
  return (Date.now() - d.getTime()) / (1000 * 60 * 60 * 24);
}

function recencyScore(timeStr) {
  const diffDays = ageDays(timeStr);
  if (diffDays === null) return 0;
  if (diffDays <= 1) return 0.45;
  if (diffDays <= 7) return 0.3;
  if (diffDays <= 30) return 0.18;
  if (diffDays <= 180) return 0.08;
  return 0;
}

function hostInList(host, list) {
  return list.some((d) => host === d || host.endsWith(`.${d}`));
}

const PROFILE_RULES = {
  tech: {
    high: [
      'openclaw.ai', 'docs.openclaw.ai', 'github.com', 'anthropic.com', 'openai.com', 'arxiv.org', 'nature.com', 'science.org',
      'gov.cn', 'edu.cn', 'people.com.cn', 'news.cn', 'gmw.cn', 'qstheory.cn'
    ],
    medium: [
      'cnn.com', 'bbc.com', 'reuters.com', 'nytimes.com', 'theverge.com', 'wired.com', 'ithome.com', 'infoq.cn', 'jiqizhixin.com', 'aliyun.com'
    ],
    low: [
      'baijiahao.baidu.com', 'sohu.com', 'toutiao.com', 'csdn.net'
    ],
    timelinessWeight: 1
  },
  edu_hss: {
    high: [
      // wildcard-like suffix matching is supported by hostInList:
      // 'gov.cn' => *.gov.cn, 'edu.cn' => *.edu.cn
      'gov.cn', 'edu.cn', 'moe.gov.cn',
      'people.com.cn', 'news.cn', 'gmw.cn', 'qstheory.cn',
      'cnki.net', 'cssn.cn', 'cass.cn', 'pku.edu.cn', 'tsinghua.edu.cn', 'fudan.edu.cn', 'ruc.edu.cn', 'wikipedia.org'
    ],
    medium: [
      'thepaper.cn', 'caixin.com', 'bbc.com', 'reuters.com', 'nytimes.com', 'guancha.cn'
    ],
    low: [
      'baijiahao.baidu.com', 'sohu.com', 'toutiao.com', '36kr.com', 'csdn.net'
    ],
    timelinessWeight: 0.6
  }
};

function detectProfile(query, requested = 'auto') {
  const req = String(requested || 'auto').toLowerCase();
  if (req === 'tech' || req === 'edu_hss') return req;
  const q = String(query || '').toLowerCase();
  if (/(教育|高校|大学|学术|论文|社科|人文|历史|哲学|社会学|心理学|政策|课题|期刊|文献|教育部|edu|academic|journal|humanities|social\s*science)/i.test(q)) {
    return 'edu_hss';
  }
  return 'tech';
}

function getProfileRules(profile) {
  return PROFILE_RULES[profile] || PROFILE_RULES.tech;
}

function isLowTrustAggregatorHost(host, profile = 'tech') {
  const rules = getProfileRules(profile);
  return hostInList(host, rules.low || []);
}

function isHighTrustHost(host, profile = 'tech') {
  const rules = getProfileRules(profile);
  return hostInList(host, rules.high || []);
}

function isMediumTrustHost(host, profile = 'tech') {
  const rules = getProfileRules(profile);
  return hostInList(host, rules.medium || []);
}

function domainQualityScore(url, profile = 'tech') {
  const host = extractHost(url);
  if (!host) return 0;

  if (isHighTrustHost(host, profile)) return 0.22;
  if (isMediumTrustHost(host, profile)) return 0.08;
  if (isLowTrustAggregatorHost(host, profile)) return -0.14;
  return 0;
}

function dedupeByUrl(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const key = normalizeUrl(it?.url || '');
    if (!key) {
      out.push(it);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...it, url: key });
  }
  return out;
}

function normalizeTextForTopic(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeTopic(s) {
  const text = normalizeTextForTopic(s);
  const cjk = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const latin = text.match(/[a-z0-9]{3,}/g) || [];
  return new Set([...cjk, ...latin]);
}

function calcTokenOverlap(aSet, bSet) {
  if (!aSet.size || !bSet.size) return 0;
  let common = 0;
  for (const t of aSet) if (bSet.has(t)) common += 1;
  return common / Math.max(aSet.size, bSet.size);
}

function clusterByTopic(items, threshold = 0.42) {
  const clusters = [];
  for (const item of items) {
    const tokens = tokenizeTopic(`${item.title || ''} ${item.snippet || ''}`);
    let placed = false;
    for (const c of clusters) {
      const overlap = calcTokenOverlap(tokens, c.tokens);
      if (overlap >= threshold) {
        c.items.push(item);
        // merge tokens conservatively
        for (const t of tokens) c.tokens.add(t);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push({ tokens, items: [item] });
  }
  return clusters;
}

function flattenClusters(clusters, { keepPerCluster = 2 } = {}) {
  // keep only top-k per cluster to reduce near-duplicate flood
  const out = [];
  for (const c of clusters) {
    out.push(...c.items.slice(0, Math.max(1, keepPerCluster)));
  }
  return out;
}

function computeQueryRelevance(query, item) {
  const q = tokenizeTopic(query);
  const doc = tokenizeTopic(`${item?.title || ''} ${item?.snippet || ''}`);
  if (!q.size || !doc.size) return 0;
  let hit = 0;
  for (const t of q) if (doc.has(t)) hit += 1;
  return hit / Math.max(1, q.size);
}

function rerankResults(items, query, { debug = false, profile = 'tech', mode = 'default' } = {}) {
  const normalizedMode = ['none', 'default', 'fresh'].includes(mode) ? mode : 'default';
  if (normalizedMode === 'none') {
    return [...items];
  }

  const timely = isTimelinessQuery(query);
  const rules = getProfileRules(profile);
  const timelinessWeight = Number(rules.timelinessWeight || 1);

  // Keep source prior intentionally tiny to avoid overfitting to provider behavior.
  const sourcePrior = timely
    ? { metaso: 0.01, bocha: 0.02, anspire: 0.015 }
    : { metaso: 0.02, bocha: 0.01, anspire: 0.008 };

  return [...items]
    .map((it, idx) => {
      const source = String(it?.source || '');
      const provider = source.startsWith('bocha') ? 'bocha' : source.startsWith('anspire') ? 'anspire' : 'metaso';

      const relevance = computeQueryRelevance(query, it); // 0..1
      const sourceBase = sourcePrior[provider] || 0;
      const positionBonus = Math.max(0, 0.06 - idx * 0.004); // mild stabilization only
      const rec = normalizedMode === 'fresh' ? recencyScore(it?.time) * timelinessWeight * 0.6 : 0;

      const rankingScore = relevance + sourceBase + positionBonus + rec;
      const debugInfo = {
        mode: normalizedMode,
        provider,
        relevance,
        sourceBase,
        position: positionBonus,
        recency: rec,
        total: rankingScore
      };

      return debug ? { ...it, _rankingScore: rankingScore, _debugScore: debugInfo } : { ...it, _rankingScore: rankingScore };
    })
    .sort((a, b) => b._rankingScore - a._rankingScore)
    .map((it) => {
      const { _rankingScore, _debugScore, ...rest } = it;
      return debug ? { ...rest, debugScore: _debugScore } : rest;
    });
}

async function callAnspire(query, cnt, timeoutMs = 15000) {
  const { stdout } = await execMcporter(
    ['call', `${MCP_SERVER_ANSPIRE}.search_tool`, '--args', JSON.stringify({ query, mode: '0', cnt: String(cnt) }), '--output', 'json'],
    timeoutMs
  );
  try {
    return JSON.parse(stdout);
  } catch (e) {
    const pe = new Error('Failed to parse anspire JSON output');
    pe.stdout = stdout;
    throw pe;
  }
}

function extractMcpTextContent(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') return obj;
  if (Array.isArray(obj)) return obj.map(extractMcpTextContent).filter(Boolean).join('\n\n');
  if (obj.content && Array.isArray(obj.content)) {
    return obj.content
      .map((x) => (x && typeof x === 'object' && x.type === 'text' ? x.text : extractMcpTextContent(x)))
      .filter(Boolean)
      .join('\n\n');
  }
  if (typeof obj.text === 'string') return obj.text;
  return '';
}

function truncateText(s, maxChars = 6000) {
  const text = String(s || '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return text;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[truncated:${text.length - maxChars} chars]`;
}

function isLikelyHttpErrorText(text) {
  const s = String(text || '').trim();
  if (!s) return true;

  // Common plain-text error pages / gateway failures returned by crawlers
  if (/^HTTP\s+4\d\d\b/i.test(s) || /^HTTP\s+5\d\d\b/i.test(s)) return true;
  if (/^\d{3}\s+(Not Found|Forbidden|Unauthorized|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i.test(s)) return true;
  if (/\b(404\s+Not\s+Found|403\s+Forbidden|401\s+Unauthorized|500\s+Internal\s+Server\s+Error|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout)\b/i.test(s)) return true;

  // Typical minimal server error pages
  if (/^\s*(<title>)?\s*404\s+Not\s+Found/i.test(s)) return true;
  if (/^\s*404\s+Not\s+Found\s*$/i.test(s) || /^\s*nginx\s*$/i.test(s)) return true;

  return false;
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function cacheKeyForUrl(url) {
  return crypto.createHash('sha1').update(String(url || '')).digest('hex');
}

function cachePathForUrl(url) {
  return path.join(CACHE_DIR, `${cacheKeyForUrl(url)}.json`);
}

function readFulltextCache(url, ttlMs = DEFAULT_CACHE_TTL_MS) {
  try {
    const p = cachePathForUrl(url);
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!raw || !raw.fulltext) return null;
    if (Date.now() - Number(raw.cachedAt || 0) > ttlMs) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeFulltextCache(url, data) {
  try {
    ensureDir(CACHE_DIR);
    const p = cachePathForUrl(url);
    fs.writeFileSync(
      p,
      JSON.stringify({
        url,
        cachedAt: Date.now(),
        ...data
      })
    );
  } catch {
    // noop
  }
}

function safeDateValue(s) {
  const d = new Date(String(s || '').replace(/年|月/g, '-').replace(/日/g, ''));
  const t = d.getTime();
  return Number.isNaN(t) ? null : t;
}

function extractVersionTag(text) {
  const s = String(text || '');
  const m = s.match(/\b(20\d{2}\.\d{1,2}\.\d{1,2})\b/);
  return m ? m[1] : '';
}

function normalizeClaimKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function extractUrlPathStem(url) {
  try {
    const u = new URL(normalizeUrl(url));
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length === 0) return '';
    return parts.slice(0, 2).join('/');
  } catch {
    return '';
  }
}

function titleFingerprint(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36);
}

function citationNearDupKey(c) {
  const host = extractHost(c?.url || '') || '';
  const stem = extractUrlPathStem(c?.url || '');
  const fp = titleFingerprint(c?.title || '');
  return `${host}|${stem}|${fp}`;
}

function sourceReliability(item, profile = 'tech') {
  const host = extractHost(item?.url || '');
  const src = String(item?.source || '');
  const t = String(item?.title || '');
  const s = String(item?.snippet || '');

  let score = 0.52;
  if (src.startsWith('metaso')) score += 0.08;
  if (src.startsWith('bocha')) score += 0.06;
  if (src.startsWith('anspire')) score += 0.03;

  if (host && isHighTrustHost(host, profile)) score += 0.25;
  else if (host && isMediumTrustHost(host, profile)) score += 0.1;
  else if (host && isLowTrustAggregatorHost(host, profile)) score -= 0.16;

  if ((t + s).length > 140) score += 0.03;
  if (!t || !item?.url) score -= 0.08;

  const days = ageDays(item?.time || '');
  if (days !== null) {
    if (days <= 7) score += 0.04;
    else if (days > 365 * 2) score -= 0.05;
  }

  score = Math.max(0, Math.min(1, score));
  const level = score >= 0.8 ? 'high' : score >= 0.64 ? 'medium' : 'low';
  return { score: Number(score.toFixed(2)), level };
}

function detectDisputedClaims(items) {
  const disputes = [];
  const versionMap = new Map();

  for (const r of items) {
    const text = `${r?.title || ''} ${r?.snippet || ''}`;
    const v = extractVersionTag(text);
    if (!v) continue;
    if (!versionMap.has(v)) versionMap.set(v, []);
    versionMap.get(v).push({ time: r?.time || '', url: r?.url || '', source: r?.source || '' });
  }

  if (versionMap.size > 1) {
    disputes.push({
      type: 'multi_version_detected',
      details: Array.from(versionMap.entries()).map(([version, refs]) => ({ version, count: refs.length }))
    });
  }

  for (const [version, refs] of versionMap.entries()) {
    const days = new Set(refs.map((x) => String(x.time || '').slice(0, 10)).filter(Boolean));
    if (days.size > 1) {
      disputes.push({
        type: 'version_date_inconsistency',
        version,
        observedDates: Array.from(days),
        refs: refs.slice(0, 5)
      });
    }
  }

  const now = Date.now();
  const oldOrAnomalous = (Array.isArray(items) ? items : [])
    .map((r) => {
      const d = parseTimeToDate(r?.time || '');
      if (!d) return null;
      const years = (now - d.getTime()) / (1000 * 60 * 60 * 24 * 365);
      if (years >= 2) {
        return { time: r?.time || '', title: r?.title || '', url: r?.url || '', source: r?.source || '' };
      }
      return null;
    })
    .filter(Boolean)
    .slice(0, 5);

  if (oldOrAnomalous.length > 0) {
    disputes.push({
      type: 'stale_timestamp_outliers',
      details: oldOrAnomalous
    });
  }

  return disputes;
}

function sortCitationCandidates(citations) {
  return [...citations].sort((a, b) => {
    if (b.reliability.score !== a.reliability.score) return b.reliability.score - a.reliability.score;
    const ad = ageDays(a.time || '');
    const bd = ageDays(b.time || '');
    const an = ad === null ? Number.POSITIVE_INFINITY : ad;
    const bn = bd === null ? Number.POSITIVE_INFINITY : bd;
    return an - bn;
  });
}

function isSuspiciousCitation(citation) {
  const host = extractHost(citation?.url || '');
  const title = String(citation?.title || '');
  if (/(加拿大28|pc28|预测|彩票|博彩|下注|开奖结果|开奖)/i.test(title)) return true;
  if (/(28|bet|casino|lottery)/i.test(host)) return true;
  return false;
}

function selectTopCitations(citations, profile = 'tech', topN = 5) {
  const sorted = sortCitationCandidates(citations);
  const pool = profile === 'edu_hss'
    ? (sorted.filter((x) => x.reliability?.level !== 'low' && !isSuspiciousCitation(x)).length >= 3
      ? sorted.filter((x) => x.reliability?.level !== 'low' && !isSuspiciousCitation(x))
      : sorted)
    : sorted;

  const selected = [];
  const usedHosts = new Set();
  const usedNearDup = new Set();

  // Pass 1: diversify domains (one per host)
  for (const c of pool) {
    const host = extractHost(c.url || '') || c.source || 'unknown';
    const dupKey = citationNearDupKey(c);
    if (usedHosts.has(host)) continue;
    if (usedNearDup.has(dupKey)) continue;
    selected.push(c);
    usedHosts.add(host);
    usedNearDup.add(dupKey);
    if (selected.length >= topN) break;
  }

  // Pass 2: backfill if not enough items
  if (selected.length < topN) {
    for (const c of pool) {
      const dupKey = citationNearDupKey(c);
      if (selected.find((x) => x.id === c.id)) continue;
      if (usedNearDup.has(dupKey)) continue;
      selected.push(c);
      usedNearDup.add(dupKey);
      if (selected.length >= topN) break;
    }
  }

  // edu_hss guardrail: try to keep at least 2 high-reliability citations in top list.
  if (profile === 'edu_hss') {
    const countHigh = () => selected.filter((x) => x.reliability?.level === 'high').length;
    const highCandidates = pool.filter((x) => x.reliability?.level === 'high' && !selected.find((y) => y.id === x.id));
    let ptr = 0;
    while (countHigh() < 2 && ptr < highCandidates.length) {
      const incoming = highCandidates[ptr++];
      const replaceIdx = selected.findIndex((x) => x.reliability?.level !== 'high');
      if (replaceIdx >= 0) selected[replaceIdx] = incoming;
      else if (selected.length < topN) selected.push(incoming);
      else break;
    }
  }

  return selected.slice(0, topN).map((c) => ({
    id: c.id,
    title: c.title,
    url: c.url,
    reliability: c.reliability,
    time: c.time
  }));
}

function buildReportPack(query, results, profile = 'tech') {
  const items = Array.isArray(results) ? results : [];
  const top = items.slice(0, 6);

  const executive_summary = top.map((r, i) => {
    const t = (r.title || '').trim();
    const s = (r.snippet || '').replace(/\s+/g, ' ').trim();
    return `${i + 1}. ${t}${s ? `：${s.slice(0, 120)}` : ''}`;
  });

  const key_facts = top.map((r) => ({
    claim: (r.snippet || r.title || '').replace(/\s+/g, ' ').trim().slice(0, 220),
    source: r.source || '',
    url: r.url || '',
    time: r.time || '',
    reliability: sourceReliability(r, profile)
  }));

  const timeline = [...items]
    .map((r) => ({ title: r.title || '', time: r.time || '', url: r.url || '', _t: safeDateValue(r.time) }))
    .filter((x) => x._t !== null)
    .sort((a, b) => b._t - a._t)
    .slice(0, 10)
    .map(({ _t, ...rest }) => rest);

  const citations = items.map((r, i) => ({
    id: `C${i + 1}`,
    title: r.title || '',
    url: r.url || '',
    source: r.source || '',
    time: r.time || '',
    reliability: sourceReliability(r, profile)
  }));

  const claimBuckets = new Map();
  for (const r of items) {
    const key = normalizeClaimKey(r.title || r.snippet || '');
    if (!key) continue;
    if (!claimBuckets.has(key)) claimBuckets.set(key, new Set());
    claimBuckets.get(key).add(extractHost(r.url || '') || r.source || 'unknown');
  }
  const consensus_claims = Array.from(claimBuckets.entries())
    .filter(([, s]) => s.size >= 2)
    .slice(0, 8)
    .map(([claimKey, s]) => ({ claimKey, sourceCount: s.size }));

  const rankedCitations = selectTopCitations(citations, profile, 5);

  const fulltext_items = items
    .filter((r) => r.fulltext)
    .map((r, i) => ({
      id: `F${i + 1}`,
      title: r.title || '',
      url: r.url || '',
      provider: r.fulltextProvider || '',
      fulltext: r.fulltext
    }));

  const disputed_claims = detectDisputedClaims(items);

  return {
    query,
    generatedAt: new Date().toISOString(),
    executive_summary,
    key_facts,
    timeline,
    citations,
    top_citations: rankedCitations,
    consensus_claims,
    disputed_claims,
    fulltext_items
  };
}

async function attachFulltext(results, metasoAccount, { topK = 3, maxChars = 6000, timeoutMs = 20000, cacheTtlMs = DEFAULT_CACHE_TTL_MS, profile = 'tech' } = {}) {
  if (!Array.isArray(results) || results.length === 0) return { results, fulltextFetched: 0, fulltextFailed: 0, fulltextFromCache: 0, fulltextFailReasons: [] };

  const k = Math.max(1, Math.min(Number(topK) || 3, results.length));
  let ok = 0;
  let fail = 0;
  let hit = 0;
  const failReasons = [];

  // Prefer authoritative domains first, then metaso-origin (higher reader success), then others.
  const highTrustIdx = [];
  const metasoIdx = [];
  const othersIdx = [];
  for (let i = 0; i < results.length; i++) {
    const src = String(results[i]?.source || '');
    const host = extractHost(results[i]?.url || '');
    if (host && isHighTrustHost(host, profile)) highTrustIdx.push(i);
    else if (src.startsWith('metaso')) metasoIdx.push(i);
    else othersIdx.push(i);
  }
  const targetIdx = [...highTrustIdx, ...metasoIdx, ...othersIdx].slice(0, k);
  const targetSet = new Set(targetIdx);

  const enriched = results.map((x) => ({ ...x }));

  const tasks = targetIdx.map(async (idx) => {
    const item = enriched[idx];
    if (!item || !item.url) return;

    const stageErrors = [];

    // 0) Cache
    const cached = readFulltextCache(item.url, cacheTtlMs);
    if (cached?.fulltext) {
      item.fulltext = truncateText(cached.fulltext, maxChars);
      item.fulltextProvider = cached.fulltextProvider || 'cache';
      hit += 1;
      return;
    }

    // 1) Prefer Jina read_url
    if (!item.fulltext && item.url) {
      try {
        const rawJina = await callJinaReadUrlWithRetry(item.url, Math.max(timeoutMs, 25000), 1);
        const text = extractMcpTextContent(rawJina);
        if (text && !isLikelyHttpErrorText(text)) {
          item.fulltext = truncateText(text, maxChars);
          item.fulltextProvider = 'jina_read_url';
          ok += 1;
          writeFulltextCache(item.url, { fulltext: text, fulltextProvider: item.fulltextProvider });
          return;
        }
        stageErrors.push('jina_empty_or_402');
      } catch (e) {
        stageErrors.push(`jina_error:${String(e?.message || '').slice(0, 80)}`);
      }
    }

    // 2) Crawl4AI fallback (general crawler)
    if (!item.fulltext && item.url) {
      try {
        const crawled = await callCrawl4aiWithFallback(item.url, Math.max(timeoutMs, 30000));
        const text = String(crawled?.markdown || '').trim();
        if (text && !isLikelyHttpErrorText(text)) {
          item.fulltext = truncateText(text, maxChars);
          item.fulltextProvider = 'crawl4ai';
          ok += 1;
          writeFulltextCache(item.url, { fulltext: text, fulltextProvider: item.fulltextProvider });
          return;
        }
        stageErrors.push('crawl4ai_empty');
      } catch (e) {
        stageErrors.push(`crawl4ai_error:${String(e?.message || '').slice(0, 80)}`);
      }
    }

    // 3) Metaso raw content
    if (!item.fulltext && item._metasoRawContent) {
      item.fulltext = truncateText(item._metasoRawContent, maxChars);
      item.fulltextProvider = 'metaso_search_raw_content';
      ok += 1;
      writeFulltextCache(item.url, { fulltext: item._metasoRawContent, fulltextProvider: item.fulltextProvider });
      return;
    }
    if (!item.fulltext) stageErrors.push('metaso_raw_missing');

    // 4) Metaso web reader fallback
    if (!item.fulltext && item.url) {
      if (!metasoAccount) {
        stageErrors.push('metaso_reader_skipped_no_account');
      } else {
        try {
          const raw = await callMetasoReaderWithRetry(metasoAccount, item.url, 'markdown', timeoutMs, 1);
          const text = extractMcpTextContent(raw);
          if (text) {
            item.fulltext = truncateText(text, maxChars);
            item.fulltextProvider = `metaso_reader:${metasoAccount}`;
            ok += 1;
            writeFulltextCache(item.url, { fulltext: text, fulltextProvider: item.fulltextProvider });
            return;
          }
          stageErrors.push('metaso_reader_empty');
        } catch (e) {
          stageErrors.push(`metaso_reader_error:${String(e?.message || '').slice(0, 80)}`);
        }
      }
    }

    fail += 1;
    failReasons.push({ url: item.url, source: item.source || '', reasons: stageErrors });
  });

  await Promise.all(tasks);

  for (let i = 0; i < enriched.length; i++) {
    delete enriched[i]._metasoRawContent;
    if (!targetSet.has(i)) delete enriched[i].fulltext;
  }

  return { results: enriched, fulltextFetched: ok, fulltextFailed: fail, fulltextFromCache: hit, fulltextFailReasons: failReasons.slice(0, 8) };
}

function normalizeAnspire(data) {
  if (!data || typeof data !== 'object') return [];
  // Current anspire MCP shape observed in test: single object.
  if (data.title || data.url || data.content) {
    return [{
      title: data.title || '',
      url: data.url || '',
      snippet: data.content || '',
      source: 'anspire',
      score: data.score ?? '',
      time: data.date || ''
    }];
  }
  // Fallback for potential array/object variants in future.
  const arr = Array.isArray(data) ? data : (Array.isArray(data.results) ? data.results : []);
  return arr.map((it) => ({
    title: it?.title || '',
    url: it?.url || it?.link || '',
    snippet: it?.content || it?.snippet || it?.description || '',
    source: 'anspire',
    score: it?.score ?? '',
    time: it?.date || it?.time || ''
  }));
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const schemaVersion = 'cn-search.v0.2';
  const explicitUrls = collectExplicitUrls(args);
  const stage = ['search', 'retrieve', 'rerank', 'fulltext', 'report'].includes(args.stage) ? args.stage : 'search';

  let inputPayload = null;
  if (args.inputStdin) {
    inputPayload = loadInputPayloadFromStdin();
  } else if (args.input) {
    inputPayload = loadInputPayload(args.input);
  }

  const requiresQueryStages = new Set(['search', 'retrieve']);
  if (requiresQueryStages.has(stage) && !args.q && explicitUrls.length === 0) {
    console.error('Usage: search.js "query" [--stage search|retrieve|rerank|fulltext|report] [--size 8] [--scope webpage|document|paper|image|video|podcast] [--freshness noLimit|oneDay|oneWeek|oneMonth|oneYear] [--profile auto|tech|edu_hss] [--rerank none|default|fresh] [--site domain] [--site-exclude domain] [--input in.json|--input-stdin] [--retrieval-only] [--fulltext] [--url <u>] [--urls-file urls.txt] [--debug-score] [--fulltext-topk 3] [--fulltext-maxchars 6000] [--cache-ttl-hours 12] [--report-pack] [--output /tmp/out.json]');
    process.exit(2);
  }

  const cfg = readConfig();
  const metasoCfg = cfg?.metaso || {};
  const bochaCfg = cfg?.bocha || {};
  const anspireCfg = cfg?.anspire || {};
  const defaults = cfg?.defaults || {};

  const size = Number.isFinite(args.size) ? args.size : Number(defaults.maxResults || 8);
  const timeoutMs = Number(defaults.timeoutMs || 12000);
  const inputMeta = pickInputMeta(inputPayload || {});
  const inheritedQuery = String(inputMeta.query || '');
  const queryText = String(args.q || inheritedQuery || '').trim();
  const freshness = args.freshness || inferFreshnessFromQuery(queryText);
  const activeProfile = detectProfile(queryText, args.profile);

  const configuredAccounts = (metasoCfg.accounts || [])
    .filter((x) => x && x.enabled !== false)
    .map((x) => x.name)
    .filter(Boolean);

  // Prefer accounts declared in credential JSON.
  // If absent, fall back to METASO_SERVER_NAMES env aliases.
  const enabledAccounts = configuredAccounts.length > 0
    ? configuredAccounts
    : [...MCP_SERVER_METASO_NAMES];

  const metasoOrder = shuffle(enabledAccounts);
  const metasoFallbackAccount = metasoOrder[0] || null;
  const metasoMaxAttempts = Math.min(
    Number(metasoCfg?.failover?.maxAttemptsPerRequest || 2),
    metasoOrder.length
  );

  const metasoPayload = {
    q: queryText,
    size,
    scope: args.scope || 'webpage',
    includeSummary: true,
    includeRawContent: !!args.fulltext
  };

  const providersUsed = [];
  const warnings = [];

  // 1) metaso random + failover
  let metasoResults = [];
  let metasoAccount = null;
  let lastMetasoErr = null;

  // explicit URL mode: skip provider search, operate on provided links only
  const explicitItems = explicitUrls.map((u, idx) => ({
    title: `指定链接 ${idx + 1}`,
    url: u,
    snippet: '',
    source: 'input:url',
    score: '',
    time: ''
  }));

  let mergedRaw = [];

  if (['rerank', 'fulltext', 'report'].includes(stage)) {
    if (!inputPayload) throw new Error(`--stage ${stage} requires --input <json> or --input-stdin`);
    mergedRaw = pickInputResults(inputPayload).map((x) => ({ ...x }));
    if (mergedRaw.length === 0) throw new Error(`--stage ${stage}: input has no results[]`);
    metasoAccount = inputPayload?.routing?.metasoAccount || metasoFallbackAccount;
    providersUsed.push(`input:${stage}`);
    if (metasoAccount) providersUsed.push(`metaso:fallback:${metasoAccount}`);
  } else if (explicitItems.length === 0) {
    if (metasoCfg.enabled !== false && metasoOrder.length > 0) {
      for (let i = 0; i < metasoMaxAttempts; i++) {
        const serverName = metasoOrder[i];
        try {
          const raw = await callMetaso(serverName, metasoPayload, timeoutMs);
          metasoResults = normalizeMetaso(raw, serverName);
          metasoAccount = serverName;
          providersUsed.push(`metaso:${serverName}`);
          break;
        } catch (err) {
          lastMetasoErr = err;
          const blob = `${err?.message || ''}\n${err?.stderr || ''}\n${err?.stdout || ''}`;
          const retryable = isRetryableFailure(blob);
          if (!retryable || i === metasoMaxAttempts - 1) {
            warnings.push(`metaso failed: ${err?.message || 'unknown error'}`);
            break;
          }
        }
      }
    }

    // 2) bocha as fallback/fusion
    let bochaResults = [];
    if (bochaCfg.enabled !== false) {
      try {
        const rawText = await callBocha(queryText, size, freshness, timeoutMs);
        bochaResults = parseBochaText(rawText);
        if (bochaResults.length > 0) providersUsed.push('bocha:http');
      } catch (err) {
        warnings.push(`bocha failed: ${err?.message || 'unknown error'}`);
      }
    }

    // 3) anspire as additional source (soft-fail)
    let anspireResults = [];
    if (anspireCfg.enabled !== false) {
      try {
        const rawAnspire = await callAnspire(queryText, size, timeoutMs);
        anspireResults = normalizeAnspire(rawAnspire);
        if (anspireResults.length > 0) providersUsed.push('anspire:http');
      } catch (err) {
        warnings.push(`anspire failed: ${err?.message || 'unknown error'}`);
      }
    }

    mergedRaw = [...metasoResults, ...bochaResults, ...anspireResults];
  } else {
    providersUsed.push('input:urls');
    // still keep one metaso account for reader fallback in explicit URL mode
    metasoAccount = metasoFallbackAccount;
    if (metasoAccount) providersUsed.push(`metaso:fallback:${metasoAccount}`);
    mergedRaw = explicitItems;
  }

  const merged = applySiteFilters(dedupeByUrl(mergedRaw), args.siteInclude, args.siteExclude);

  // Stage: retrieve (raw deduped)
  if (stage === 'retrieve' || args.retrievalOnly) {
    const retrievalOutput = {
      schema_version: schemaVersion,
      generatedAt: new Date().toISOString(),
      ok: merged.length > 0,
      stage: 'retrieve',
      query: queryText,
      size,
      scope: args.scope || 'webpage',
      freshness,
      profile: activeProfile,
      layer: 'retrieval',
      input_context: {
        input_stage: inputMeta.stage || null,
        input_schema_version: inputMeta.schema_version || null
      },
      routing: {
        metasoStrategy: metasoCfg?.strategy || 'random_failover',
        metasoAccount,
        providersUsed
      },
      total: merged.length,
      warnings,
      quality: {
        dedupe: 'normalized-url',
        rerankMode: 'none',
        topicCluster: false,
        fulltext: { fulltextEnabled: false }
      },
      results: merged.slice(0, size)
    };

    const text = JSON.stringify(retrievalOutput, null, 2);
    if (args.output) {
      fs.writeFileSync(args.output, text);
    }
    console.log(text);
    if (!retrievalOutput.ok) process.exit(4);
    return;
  }

  // Layer 2: rerank + topic clustering
  const rerankedBase = rerankResults(merged, queryText, {
    debug: args.debugScore,
    profile: activeProfile,
    mode: args.rerank
  });
  const clustered = clusterByTopic(rerankedBase);
  let reranked = flattenClusters(clustered, { keepPerCluster: args.rerank === 'none' ? 3 : 2 }).slice(0, size);

  if (stage === 'rerank') {
    const rerankOutput = {
      schema_version: schemaVersion,
      generatedAt: new Date().toISOString(),
      ok: reranked.length > 0,
      stage: 'rerank',
      query: queryText,
      size,
      freshness,
      profile: activeProfile,
      input_context: {
        input_stage: inputMeta.stage || null,
        input_schema_version: inputMeta.schema_version || null
      },
      routing: {
        metasoStrategy: metasoCfg?.strategy || 'random_failover',
        metasoAccount,
        providersUsed
      },
      total: reranked.length,
      warnings,
      quality: {
        dedupe: 'normalized-url',
        rerankMode: args.rerank,
        topicCluster: true,
        debugScore: !!args.debugScore,
        fulltext: { fulltextEnabled: false }
      },
      results: reranked
    };
    const text = JSON.stringify(rerankOutput, null, 2);
    if (args.output) fs.writeFileSync(args.output, text);
    console.log(text);
    if (!rerankOutput.ok) process.exit(4);
    return;
  }

  // Layer 3: optional fulltext
  let fulltextMeta = { fulltextEnabled: false, fulltextFetched: 0, fulltextFailed: 0, fulltextTopK: 0, fulltextMaxChars: 0, fulltextFailReasons: [] };
  if (args.fulltext || stage === 'fulltext') {
    const full = await attachFulltext(reranked, metasoAccount, {
      topK: args.fulltextTopK,
      maxChars: args.fulltextMaxChars,
      timeoutMs: Math.max(timeoutMs, 20000),
      cacheTtlMs: Math.max(1, Number(args.cacheTtlHours || 12)) * 60 * 60 * 1000,
      profile: activeProfile
    });
    reranked = full.results;
    fulltextMeta = {
      fulltextEnabled: true,
      fulltextFetched: full.fulltextFetched,
      fulltextFailed: full.fulltextFailed,
      fulltextFromCache: full.fulltextFromCache || 0,
      fulltextTopK: args.fulltextTopK,
      fulltextMaxChars: args.fulltextMaxChars,
      cacheTtlHours: Number(args.cacheTtlHours || 12),
      fulltextFailReasons: full.fulltextFailReasons || []
    };
  }

  if (stage === 'fulltext') {
    const fulltextOnlyOutput = {
      schema_version: schemaVersion,
      generatedAt: new Date().toISOString(),
      ok: reranked.length > 0,
      stage: 'fulltext',
      query: queryText,
      size,
      freshness,
      profile: activeProfile,
      input_context: {
        input_stage: inputMeta.stage || null,
        input_schema_version: inputMeta.schema_version || null
      },
      routing: {
        metasoStrategy: metasoCfg?.strategy || 'random_failover',
        metasoAccount,
        providersUsed
      },
      total: reranked.length,
      warnings,
      quality: {
        dedupe: 'normalized-url',
        rerankMode: args.rerank,
        topicCluster: true,
        debugScore: !!args.debugScore,
        fulltext: fulltextMeta
      },
      results: reranked
    };
    const text = JSON.stringify(fulltextOnlyOutput, null, 2);
    if (args.output) fs.writeFileSync(args.output, text);
    console.log(text);
    if (!fulltextOnlyOutput.ok) process.exit(4);
    return;
  }

  // Layer 4: optional report pack
  const reportPack = (args.reportPack || stage === 'report') ? buildReportPack(queryText, reranked, activeProfile) : undefined;

  const eduHssPriorityHosts = [
    'qstheory.cn', 'news.cn', 'people.com.cn', 'gmw.cn', 'moe.gov.cn', 'www.moe.gov.cn'
  ];

  const output = {
    schema_version: schemaVersion,
    generatedAt: new Date().toISOString(),
    ok: reranked.length > 0,
    stage: stage,
    query: queryText,
    size,
    scope: args.scope || 'webpage',
    freshness,
    profile: activeProfile,
    input_context: {
      input_stage: inputMeta.stage || null,
      input_schema_version: inputMeta.schema_version || null
    },
    routing: {
      metasoStrategy: metasoCfg?.strategy || 'random_failover',
      metasoAccount,
      providersUsed
    },
    total: reranked.length,
    warnings,
    quality: {
      timelinessBoost: isTimelinessQuery(queryText),
      dedupe: 'normalized-url',
      priorityHosts: activeProfile === 'edu_hss' ? eduHssPriorityHosts : [],
      rerankMode: args.rerank,
      rerank: args.rerank === 'none' ? 'disabled' : args.rerank === 'fresh' ? 'relevance+light-source+position+recency' : 'relevance+light-source+position',
      topicCluster: true,
      debugScore: !!args.debugScore,
      fulltext: fulltextMeta
    },
    results: reranked,
    ...(reportPack ? { report_pack: reportPack } : {})
  };

  const outputText = JSON.stringify(output, null, 2);
  if (args.output) fs.writeFileSync(args.output, outputText);
  console.log(outputText);

  if (!output.ok) process.exit(4);
}

run().catch((e) => {
  console.error(e?.stack || e?.message || String(e));
  process.exit(5);
});
