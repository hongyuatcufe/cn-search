# cn-search examples

## 1) Retrieve only
```bash
node ./scripts/retrieve.js "教育部 职业教育 教学关键要素 改革" --size 8
```

## 2) Retrieve + site filter
```bash
node ./scripts/retrieve.js "教育强国 规划纲要" --site moe.gov.cn --site gov.cn --size 10
```

## 3) Rerank from previous output
```bash
node ./scripts/rerank.js --input /tmp/retrieve.json --rerank fresh --size 8
```

## 4) Fulltext from stdin pipeline
```bash
cat /tmp/rerank.json | node ./scripts/fulltext.js --input-stdin --fulltext-topk 3 --fulltext-maxchars 6000
```

## 5) Fulltext for explicit URLs
```bash
node ./scripts/fulltext.js \
  --url https://www.moe.gov.cn/srcsite/A07/zcs_zhgg/202602/t20260212_1428773.html \
  --url https://www.thepaper.cn/newsDetail_forward_30913255 \
  --fulltext-topk 2 --fulltext-maxchars 4000
```

## 6) Report pack only (deterministic)
```bash
node ./scripts/report.js --input /tmp/fulltext.json
```

## 7) One-shot search compatibility mode
```bash
node ./scripts/search.js "中国教育 新闻" --size 8 --fulltext --report-pack
```

## 8) Stage mode via search.js
```bash
node ./scripts/search.js --stage retrieve "中国教育 新闻" --size 8 > /tmp/r1.json
node ./scripts/search.js --stage rerank --input /tmp/r1.json --rerank default > /tmp/r2.json
node ./scripts/search.js --stage fulltext --input /tmp/r2.json --fulltext-topk 3 > /tmp/r3.json
node ./scripts/search.js --stage report --input /tmp/r3.json > /tmp/r4.json
```
