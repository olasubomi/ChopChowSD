# Performance baseline
Tracking: https://github.com/olasubomi/CCNext/issues/292

Run `node scripts/performance-baseline.js` with Node 24. The script makes three sequential unauthenticated GET requests per endpoint in each environment, prints timing and decoded response size, and writes performance-baseline.json. No secrets or response bodies are logged. First sample is not guaranteed cold; subsequent samples are not guaranteed warm. Three samples are diagnostic, not a reliable p95. HTML fetch is not browser rendering or LCP. HTTP errors are reported and fail the run; HTTP 200 alone does not establish correct business data. Production requests are read-only; no database changes.

## Initial production DB baseline (2026-11-29)
Items 428; items/inventories/suppliers have only _id indexes; categories also category_name. Limit 10 explains: public meals for sale 94 documents examined / 1 ms; products 181 / 0 ms rounded; rice name search 255 / 1 ms. All COLLSCAN. These exclude population and network. Render HTTP latency and count metrics returned empty.

## Next measurements
Browser mobile/desktop waterfall, LCP, request counts, image transfer size, duplicate requests, API payload shape, actual cold/warm samples, DB explain for full query patterns. Compare equivalent data and network conditions. Verify public visibility and pricing correctness before optimization. No Redis or paid service without approval.

## HTTP baseline — 2026-11-29 22:51 UTC
[Successful run 46320011997](https://github.com/olasubomi/ChopChowSD/actions/runs/46320011997), job 141525994184. Three sequential requests per endpoint. Total milliseconds (all samples) and decoded bytes:

| Endpoint | Production ms | Production bytes | Staging ms | Staging bytes |
|---|---|---:|---|---:|
| Homepage HTML | 513, 53, 47 | 9422 | 250, 86, 132 | 4173 |
| Marketplace HTML | 47, 44, 40 | 10159 | 20, 18, 18 | 4910 |
| Meals | 348, 247, 263 | 25306 | 336, 280, 280 | 14909 |
| Products | 278, 253, 245 | 18409 | 280, 278, 254 | 10403 |
| Rice search | 276, 281, 255 | 72506 | 276, 285, 269 | 28082 |

HTML HTTP 200; APIs HTTP 202 JSON. All checks passed, but payload correctness not verified. Staging HTML could differ due to deployment protection or content; validate actual rendered page before comparing. Catalog sizes differ, so payload differences are not optimization gains. No verified cold starts, browser metrics or p95. Prioritize browser waterfall and search response projection, preserve search semantics and visibility. No production changes.
