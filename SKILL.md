---
name: cn-search
description: Aggregate Chinese web retrieval across Metaso (random+failover accounts), Bocha, and Anspire with unified schema, reranking, optional fulltext extraction (Jina-first), caching, and report-pack output for high-quality research/report writing.
---

# cn-search

Use this skill for China-focused retrieval and report prep.

It is optimized for **searcher/report workflows**: multi-source search, quality rerank, optional fulltext, and structured report payload.

## Setup

1. Credentials file:
   - `/home/ubuntu/.openclaw/credentials/cn-search.json`
2. MCP servers config:
   - `/home/ubuntu/.mcporter/mcporter.json`
3. Required MCP server names:
   - `metaso-1`, `metaso-2`
   - `bocha-http`
   - `anspire-http`
   - `jina-http` (for URL→markdown fulltext)

## Primary command

```bash
node /home/ubuntu/.openclaw/skills/cn-search/scripts/search.js "你的查询"
```

## Atomic commands (recommended for Searcher flexibility)

```bash
# 1) retrieve only
node /home/ubuntu/.openclaw/skills/cn-search/scripts/retrieve.js "你的查询" --size 8

# 2) rerank existing result set (from file)
node /home/ubuntu/.openclaw/skills/cn-search/scripts/rerank.js --input /tmp/retrieve.json --rerank fresh

# 3) fulltext enrich existing result set (file or stdin)
node /home/ubuntu/.openclaw/skills/cn-search/scripts/fulltext.js --input /tmp/rerank.json --fulltext-topk 3
cat /tmp/rerank.json | node /home/ubuntu/.openclaw/skills/cn-search/scripts/fulltext.js --input-stdin --fulltext-topk 3

# 4) report only (deterministic structured pack)
node /home/ubuntu/.openclaw/skills/cn-search/scripts/report.js --input /tmp/fulltext.json
```

## Recommended command (for report writing)

```bash
node /home/ubuntu/.openclaw/skills/cn-search/scripts/search.js "你的查询" \
  --size 8 \
  --scope webpage \
  --profile auto \
  --fulltext \
  --fulltext-topk 3 \
  --fulltext-maxchars 12000 \
  --cache-ttl-hours 12 \
  --report-pack
```

## Arguments

- `--size <n>`: number of output results
- `--scope <webpage|document|paper|image|video|podcast>`: metaso scope
- `--freshness <noLimit|oneDay|oneWeek|oneMonth|oneYear>`: optional, auto-inferred from query if omitted
- `--profile <auto|tech|edu_hss>`: domain profile for source weighting and fulltext priority
- `--rerank <none|default|fresh>`: rerank mode
- `--debug-score`: include per-item rerank breakdown
- `--retrieval-only`: shortcut equivalent to `--stage retrieve`
- `--site <domain>`: include only this site/domain (repeatable)
- `--site-exclude <domain>`: exclude this site/domain (repeatable)
- `--url <url>`: explicit URL input (repeatable)
- `--urls-file <path>`: explicit URL list file (one URL per line)
- `--stage <search|retrieve|rerank|fulltext|report>`: run one stage only
- `--input <json-file>`: stage input payload (for rerank/fulltext/report)
- `--input-stdin`: read stage input payload from stdin (for piping)
- `--fulltext`: enrich top results with full text
- `--fulltext-topk <n>`: number of results to enrich with full text
- `--fulltext-maxchars <n>`: truncate fulltext length per item
- `--cache-ttl-hours <n>`: fulltext cache TTL
- `--report-pack`: include structured report payload (auto-on in `--stage report`)
- `--output <path>`: optional output file (stdout always printed)

## Routing and fallback

- Metaso:
  - random account selection across `metaso-1` / `metaso-2`
  - failover on retryable errors
- Bocha:
  - additional web search source
- Anspire:
  - additional source (soft-fail)
- Fulltext chain:
  1. Profile-aware candidate selection (authoritative domains by `--profile` first)
  2. `jina-http.read_url`
  3. `crawl4ai` CLI (`crwl`) fallback
  4. metaso raw content (`includeRawContent`)
  5. `metaso_web_reader`

## Quality pipeline

1. URL normalization + dedupe
2. Timeliness-aware rerank (query intent aware)
3. Domain quality scoring
4. Topic clustering to reduce near-duplicate headlines
5. Source reliability scoring (host + source + recency)
6. Optional fulltext enrichment + cache (authoritative domains first)

## Output schema (core)

Result item fields:

- `title`
- `url`
- `snippet`
- `source`
- `score`
- `time`
- `fulltext` (when enabled and available)
- `fulltextProvider` (when fulltext exists)

Top-level quality metadata:

- `quality.timelinessBoost`
- `quality.fulltext.fulltextFetched`
- `quality.fulltext.fulltextFailed`
- `quality.fulltext.fulltextFromCache`

## Report-pack schema (`--report-pack`)

`report_pack` includes:

- `executive_summary`
- `key_facts` (with reliability)
- `timeline`
- `citations` (with reliability)
- `top_citations` (推荐优先引用，按 reliability+时效排序)
- `consensus_claims`
- `disputed_claims`
- `fulltext_items`

This payload is designed for direct downstream report writing.

> Note: `report.js` is deterministic (rule-based) report structuring, not LLM generation.

## Searcher writing guidance

When writing a report from `report_pack`:

1. Start from `executive_summary`
2. Use `key_facts` as evidence bullets
3. Cite `citations` inline (URL + source)
4. Explicitly mention `disputed_claims` as uncertainty/risk
5. Use `fulltext_items` only for deep sections, not all sections

## Examples

See `examples.md` in this skill folder for copy-paste command sets.

## Notes

- Keep API keys only in credentials/config files, never in markdown docs.
- Prefer this skill over editing built-in OpenClaw web-search config.
- If a provider fails, keep output flowing with remaining providers (soft-fail principle).
