# Retrieval relevance and rejection

Question: how does `search_blog` know when the collection has nothing relevant, instead of returning the least-bad matches? Prompted by an adversarial query, "medieval Japanese submarine navigation", that returned three unrelated articles.

Measured on 2026-12-12 against the live `hoeijmakers` Algolia index and the `hoeijmakers-content` Vectorize index. Algolia was measured first, on its own, while Workers AI credits were exhausted; Vectorize after they returned. The eval set is small (31 queries) and both thresholds were chosen on it, so this is a calibration, not a validation.

## Why the junk came back

Not from Algolia's normal search. A normal query requires every word, and that query found nothing. The junk came from the fallback added in #24: when both backends return nothing, repeat the Algolia query with every word optional. Any article containing one common word ("navigation", "Japanese") then qualifies. With Vectorize healthy the same path fires whenever Vectorize correctly returns nothing, so the fallback would undo Vectorize's rejection too.

## What signals exist

**Algolia** has no relevance score. `getRankingInfo` returns, per hit:

| field | usable for rejection? |
|---|---|
| `words` — query words matched | **Yes.** Divided by the words Algolia searched for (`parsedQuery`, after stop words) it is a coverage ratio, independent of corpus and query length. |
| `nbTypos`, `proximityDistance`, `firstMatchedWord`, `nbExactWords` | Ordering signals, not absolute. Junk and good hits overlap on all of them (e.g. `proximityDistance` is 24 for both). |
| `userScore` | No. It folds in `customRanking` (`desc(publishedAt)`), so it measures freshness; unrelated hits scored 396, 468 and 536. |
| `nbHits` | No. 459 for a paraphrase that had a right answer, 286 for "sourdough". |

**Vectorize** returns a cosine `score` per chunk, a real absolute signal. The code skipped scores at or below 0.4, which rejected nothing: unrelated queries scored 0.457–0.626.

## Result: Algolia coverage

Top-hit coverage (`words` / query words) on the recorded responses:

| group | top-hit coverage |
|---|---|
| answerable (18 queries) | 0.67 – 1.00 (single words are 1/1; the lowest is a paraphrase matching 4 of 6 words) |
| out of domain (8) | 0.25 – 0.50 |
| near domain, sharing generic words like "europe", "tax", "techniques" (4) | 0.50 |

`scripts/eval-retrieval.mjs` sweeps the threshold over the recorded baseline:

```
baseline   false rejects 0/18   false accepts 12/12   recall@5 12/15
min=0.4    false rejects 0/18   false accepts 5/12    recall@5 12/15
min=0.5    false rejects 0/18   false accepts 5/12    recall@5 12/15
min=0.6    false rejects 0/18   false accepts 0/12    recall@5 12/15
min=0.67   false rejects 0/18   false accepts 0/12    recall@5 11/15
min=1      false rejects 3/18   false accepts 0/12    recall@5 9/15
```

Every threshold from just above 0.5 to just below 0.67 is equally clean. The default **0.6** sits in the middle of that plateau. The margin is real but thin: one more word of overlap in an out-of-domain query would reach 0.5, and a 3-of-6 paraphrase would be rejected.

The gate applies **only to the partial-match fallback**. A strict match already contains every word, so strict results are never filtered, which is why recall on the 18 answerable queries is unchanged.

## Result: Vectorize floor

Best score per query (`scripts/calibrate-vectorize.mjs`, recorded in `eval/vectorize-baseline.json`):

| group | top score |
|---|---|
| answerable (19, incl. 4 single broad words) | 0.618 – 0.859 |
| out of domain and near domain (12) | 0.457 – 0.626 |

The groups overlap by 0.008, entirely because of one single-word query ("security", 0.618). Single words embed poorly, but Algolia matches them strictly, so after fusion they are not lost. Replaying both backends together (`node scripts/eval-retrieval.mjs --source=fused`):

```
floor 0.4    junk 12/12   (previous default: rejected nothing)
floor 0.6    junk 3/12
floor 0.62   junk 2/12
floor 0.64   junk 0/12   false rejects 0/18   gold 15/15
floor 0.66   junk 0/12   false rejects 0/18   gold 15/15
floor 0.7    junk 0/12   false rejects 0/18   gold 14/15
```

The clean range is 0.64–0.66; the default is **0.64**, the middle of the gap between the highest out-of-domain score (0.626) and the weakest answer Vectorize finds alone (0.656, "what happens to my business if the AI vendor cuts me off"). That is thin: scores move by a few hundredths with wording, so expect borderline queries to land either way. The same floor also trims the weak tail of good queries (the SimpleX search keeps 2 of its 5 results).

A two-tier rule (a lower floor when Algolia also found the article) and a relative cutoff (drop results far below the top one) were tried on the recording. Neither changed any outcome on this set, so neither was added.

## What this does not fix

- **Algolia's recall misses are not rejection problems.** With Algolia alone, three paraphrases returned results but not the right article (`a messenger that does not need an account` → not SimpleX; `keeping a company's knowledge outside the AI model` → not "The company does not live in the LLM"; `why does moving research into production fail` → not "From lab to fab"). Lexical search cannot bridge those. Vectorize does: fused, all 15 expected articles are found (gold 15/15), against 12/15 for Algolia alone.
- **Coverage cannot tell a rare word from a common one.** "Roman aqueduct construction techniques" matched 2 of 4 words, both generic. It is rejected only because 2/4 < 0.6. A query where generic words form the majority would pass. Weighting by term rarity needs per-word document frequencies, i.e. extra Algolia requests per search, and is not done.
- **Mixed queries lose their in-domain half.** "Mongolia quantum" matches 1 of 2 words and is rejected, though quantum is covered. The gate trades this for rejecting "capital of Mongolia".

## Calibrating the two backends independently

1. **Algolia:** `node scripts/eval-retrieval.mjs` (offline replay, sweep). Refresh the recording with `--source=live` after reindexing or changing index settings; the threshold is tied to the corpus and the ranking settings.
2. **Vectorize:** `CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… node scripts/calibrate-vectorize.mjs --out=eval/vectorize-baseline.json` (token needs Workers AI and Vectorize read access; one embedding per query). It prints the best-relevant score for answerable queries and the top score for unanswerable ones, and either a gap midpoint or the best single floor with its error count. If the groups overlap, a floor alone is insufficient and a second signal is needed.
3. **Only then fuse.** Each backend filters its own results before Reciprocal Rank Fusion, because RRF discards scores. After fusion, an empty list is the "no relevant results" answer.

## Configuration

| variable | default | effect |
|---|---|---|
| `MIN_KEYWORD_COVERAGE` | `0.6` | Minimum share of query words a partial keyword hit must match. **`0` restores the previous behaviour exactly (the baseline).** |
| `VECTORIZE_MIN_SCORE` | `0.64` | Cosine floor a Vectorize match must exceed. **`0.4` restores the previous behaviour.** |
| `RECENCY_BOOST` | `0.1` | Extra score for a just-published article, halving each year. **`0` switches it off.** |

Both are plain environment variables, not secrets. An invalid or out-of-range value falls back to the default. A response with no ranking info is never filtered.

## Recency and author questions

Keyword ranking sorts by publication date only to break ties, and neither semantic search nor the fusion looked at dates. After fusion, each score is now multiplied by up to `1 + RECENCY_BOOST` (default `0.1`), the extra halving with every year of age. It is an ordering change only: it never adds or removes a match.

Tried on 2026-12-12 against a private set of real queries, top five results each:

| | no boost | 0.1 |
|---|---|---|
| expected article first (of 23) | 10 | 10 |
| expected article in top 3 | 13 | 15 |
| expected article in top 5 | 17 | 19 |
| results from before 2025 (of 124) | 19 | 9 |

A 0.2 boost, simulated offline, found one more expected article in the top 3 and left fewer old results. 0.1 was chosen to keep relevance in charge.

That set is a draft and favours recent articles, so read this as a small gain, not a validation.

A recognised question about the author (`who is Rob Hoeijmakers`) now returns the author profile alone and searches neither index. So does a bare name search (`Hoeijmakers`, `Rob Hoeijmakers`, `hoeijmakers.net`), which is a brand search rather than a topic. The articles that used to follow it matched mostly because older excerpts contain the name. The website's own search is not affected by either change.

## The empty response

`search_blog` and `GET /search` now say `No relevant articles found for "…". The collection does not appear to cover this topic, so no weak matches are shown…` and point to `list_tags` and `browse_articles`. A `search_blog` call is still recorded as `empty` in usage analytics, so rejected queries can be reviewed for gaps in coverage.

## Files

- `eval/queries.json` — the eval set: relevant, paraphrase, ambiguous, out-of-domain and near-domain queries, with expected slugs.
- `eval/algolia-baseline.json`, `eval/vectorize-baseline.json` — recorded backend responses for each query. The Algolia file is the preserved Algolia-only baseline.
- `src/relevance.js` — thresholds and pure gating functions.
- `test/relevance.test.js` — replays the baseline offline and fails if a threshold change loses recall or lets junk through.
