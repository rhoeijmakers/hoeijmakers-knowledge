# Usage events

This is the contract between the public MCP server, which writes usage events, and the private usage dashboard, which reads them. The writer is `src/usage-events.js`; `test/usage-events.test.js` pins the layout. Change all three together. Positions are never reused or reordered: add new fields at the end.

## Storage

- Cloudflare Workers Analytics Engine, dataset `hoeijmakers_mcp_usage`, Worker binding `MCP_USAGE`.
- Retention: up to three months (Analytics Engine's own limit). Single rows cannot be deleted.
- Analytics Engine may sample when many points share an index and arrive close together.
- Writing is best effort. A failed write is logged as `mcp_usage_write_failed` and never fails the request.

## Index (`index1`)

One sampling key per row, so bursts of one kind do not push another out of the sample.

| Value | Rows |
| --- | --- |
| `tool` | A tool call |
| `article` | An `article_results` row (older data: `article_result` rows) |
| `protocol` | Everything else |

## Actions and outcomes

| Kind | `blob1` (action) | `blob2` (outcome) |
| --- | --- | --- |
| Tool call | `search_blog`, `browse_articles`, `fetch_article`, `list_tags`, `about_server`, `about_author`, `about_collection` | `ok`, `empty` or `error` |
| Article results | `article_results` | The tool that returned them: `search_blog`, `browse_articles` or `fetch_article` |
| Article result (until 16 Dec 2026) | `article_result` | As above; one row per article. Analytics Engine sampled these when a response held many articles, so per-article counts from them are incomplete |
| Protocol | `initialize`, `notifications/initialized`, `ping`, `server/discover`, `tools/list`, `tools/call rejected`, `http/get`, `http/options`, `http/forbidden`, `other/invalid` | `ok` or `error` |

Rows written before the labels became English use `overig/ongeldig` for `other/invalid`.

## Blobs

Strings have control characters replaced by spaces, are trimmed and are cut to the maximum length. An unknown value is an empty string unless stated otherwise.

| Field | Holds | Max |
| --- | --- | --- |
| `blob1` | Action, see above | |
| `blob2` | Outcome, or for `article_result` the source tool | |
| `blob3` | Client category, see below | |
| `blob4` | Country code from Cloudflare, `--` if unknown | 2 |
| `blob5` | Subject. `search_blog`: `article:<title>` or `profile:<title>` of the top result. `fetch_article`: `article:<title>`. `browse_articles`: the filters used (Dutch labels). `article_results`: the title of the first article listed (`article_result`: the article title) | 160 |
| `blob6` | Search term, for `search_blog` and its `article_results` rows | 240 |
| `blob7` | Article URL without query or fragment: the first article listed on `article_results` rows (the article on `article_result` rows); empty elsewhere | 300 |
| `blob8` | Client IP address (`CF-Connecting-IP`) | 64 |
| `blob9` | `User-Agent` header | 500 |
| `blob10` | `Origin` header | 256 |
| `blob11` | City (approximate, from IP) | 120 |
| `blob12` | Region | 120 |
| `blob13` | Region code | 12 |
| `blob14` | Time zone | 80 |
| `blob15` | Cloudflare data centre (`colo`) | 8 |
| `blob16` | Network name (`asOrganization`) | 160 |
| `blob17` | HTTP method | 12 |
| `blob18` | Request path, without query string | 160 |
| `blob19` | Detail: why a call or request failed, or `semantic-only` when a search had no keyword match | 240 |
| `blob20` | On `article_results` rows: every returned article, one line each as `<url>` TAB `<title>`, in result order (position = line number). Lines that would push it past 6000 characters are left out whole. Empty elsewhere, and absent on rows written before 16 Dec 2026 | 6000 |

## Doubles

| Field | Holds |
| --- | --- |
| `double1` | Number of results. On `article_results` rows: the number of articles in `blob20`. On older `article_result` rows: the article's position, starting at 1. `0` on protocol rows |
| `double2` | Duration in milliseconds; `0` where not measured |
| `double3` | Network number (ASN), `0` if unknown |
| `double4` | Latitude, `0` if unknown |
| `double5` | Longitude, `0` if unknown |

## Client category

The first rule that matches wins:

1. A recognised monitor or probe, by `User-Agent`: `Monitor · <name>` (`botCategory`).
2. A `?source=` label on the endpoint URL (`EXPLICIT_CLIENTS`): `chatgpt_business` → `ChatGPT Business`, `chatgpt_plus` → `ChatGPT Plus`, `claude` → `Claude (owned)`. Only these count as owned traffic.
3. By `User-Agent` or `Origin`: `Claude`, `OpenAI`, `Python client`, `curl`, `Node client`, `Browser`.
4. `Other / unknown`.

These are labels from request headers; they do not verify identity.

## Not recorded

`Authorization` headers and raw request bodies.
