# cn-search

China-focused multi-source retrieval pipeline for report writing.

It aggregates search results from **Metaso + Bocha + Anspire**, then applies:
- URL dedupe
- rerank
- optional fulltext enrichment (Jina first, with fallbacks)
- deterministic `report_pack` output

---

## 1) Prerequisites checklist

Before using this project, make sure all prerequisites are ready:

- [ ] Node.js >= 18 (tested on Node 22)
- [ ] `mcporter` CLI installed and usable in PATH
- [ ] Optional fulltext fallback tool: `crwl` (crawl4ai CLI)
- [ ] Valid API keys:
  - Metaso (**supports 1 or multiple accounts**; recommended 2 for random+failover)
  - Bocha
  - Anspire
  - Jina (for `read_url` fulltext)
- [ ] MCP server config prepared and loaded by mcporter

Quick check:

```bash
node -v
mcporter --help
```

---

## 2) Configuration files

> `.env` is **optional**.  
> If your team already manages fixed JSON configs, you can skip `.env` entirely.

### 2.1 Option A (recommended for internal fixed deployment): direct JSON config only

Copy and edit:

```bash
cp config/cn-search.credentials.example.json config/cn-search.credentials.json
```

Set runtime path (optional if using default path):

```bash
export CN_SEARCH_CRED_PATH=$(pwd)/config/cn-search.credentials.json
export CN_SEARCH_CACHE_DIR=$(pwd)/.cache/cn-search
```

### 2.2 Option B (optional): use `.env` as a source of truth

Copy:

```bash
cp .env.example .env
```

Then fill your keys/server aliases in `.env`.

**Important:** `.env` values are **not auto-injected** into JSON by current scripts.  
If you want `.env -> JSON` propagation, render template files explicitly, for example:

```bash
set -a; source .env; set +a
envsubst < config/cn-search.credentials.example.json > config/cn-search.credentials.json
envsubst < config/mcporter.example.json > ~/.mcporter/mcporter.json
```

### 2.3 MCP config template

Copy and merge into your mcporter config:

```bash
cp config/mcporter.example.json ~/.mcporter/mcporter.json
```

> If you already have servers in `~/.mcporter/mcporter.json`, merge manually (do not overwrite blindly).  
> If your file contains `${VAR}` placeholders, render it first with `envsubst`.

---

## 3) MCP server names and Metaso account behavior

By default scripts use these aliases:

- Metaso: `metaso-1`, `metaso-2`
- Bocha: `bocha-http`
- Anspire: `anspire-http`
- Jina: `jina-http`

### Metaso behavior (important)

- If `metaso.accounts` has **multiple enabled accounts**, cn-search will:
  - randomize account order per request
  - try failover by `maxAttemptsPerRequest`
- If `metaso.accounts` has **only one enabled account**, cn-search will still work normally (no cross-account failover).

You can override aliases by environment variables in `.env`:

- `METASO_SERVER_NAMES` (fallback aliases when `metaso.accounts` is empty)
- `BOCHA_SERVER_NAME`
- `ANSPIRE_SERVER_NAME`
- `JINA_SERVER_NAME`

---

## 4) Usage

### Full pipeline (recommended)

```bash
node scripts/search.js "中国 教育 政策 执行 协同" \
  --size 8 \
  --scope webpage \
  --profile auto \
  --fulltext \
  --fulltext-topk 3 \
  --fulltext-maxchars 12000 \
  --cache-ttl-hours 12 \
  --report-pack
```

### Atomic stages

```bash
# retrieve
node scripts/retrieve.js "你的查询" --size 8 --output /tmp/retrieve.json

# rerank
node scripts/rerank.js --input /tmp/retrieve.json --rerank fresh --output /tmp/rerank.json

# fulltext
node scripts/fulltext.js --input /tmp/rerank.json --fulltext-topk 3 --output /tmp/fulltext.json

# report
node scripts/report.js --input /tmp/fulltext.json --output /tmp/report.json
```

---

## 5) Health check (recommended before production)

```bash
node --check scripts/search.js
node --check scripts/retrieve.js
node --check scripts/rerank.js
node --check scripts/fulltext.js
node --check scripts/report.js

node scripts/search.js "中国 教育 政策" --size 5 --report-pack
```

Expected:
- output JSON has `ok: true`
- `routing.providersUsed` includes at least 1 provider
- when `--fulltext` enabled: `quality.fulltext.fulltextFetched` should be >= 1 in most normal cases

---

## 6) Security notes (important)

- Never commit real keys to GitHub.
- Keep `.env` local only.
- Keep credential JSON local only.
- Rotate any leaked key immediately.
- In CI/CD, inject keys via secret manager, not plaintext files.

---

## 7) Repository layout

```text
cn-search/
├── SKILL.md
├── examples.md
├── scripts/
│   ├── search.js
│   ├── retrieve.js
│   ├── rerank.js
│   ├── fulltext.js
│   └── report.js
├── config/
│   ├── cn-search.credentials.example.json
│   └── mcporter.example.json
├── .env.example
└── README.md
```

---

## 8) License

Set your license before publishing (MIT/Apache-2.0/etc).
