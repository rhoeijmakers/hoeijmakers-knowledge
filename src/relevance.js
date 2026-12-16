// src/relevance.js
//
// Relevance gates and the recency boost for the read path. Pure functions, no I/O, so the decisions
// can be replayed offline against recorded backend responses (see
// eval/algolia-baseline.json and test/relevance.test.js).
//
// Why these signals
// -----------------
// Algolia does not expose a relevance score. `getRankingInfo` returns the
// ranking criteria a hit matched (`words`, `nbTypos`, `proximityDistance`,
// `firstMatchedWord`, ...) and `userScore`, which is an internal composite
// that also folds in the customRanking (publication date), so it measures
// freshness as much as relevance and cannot be thresholded.
// `words` — how many query words the hit matched — is the one criterion that
// can reject a weak match. Compared with the number of words Algolia actually
// searched for (`parsedQuery`, after stop words are removed) it gives a
// coverage ratio that does not depend on the corpus or on query length.
//
// Vectorize returns a cosine similarity per chunk. It is thresholded per
// backend, before fusion, because Reciprocal Rank Fusion throws scores away:
// fusing first would rank a backend's best-of-a-bad-bunch result as highly as
// a good one.

// A hit must match at least this share of the query's words when the keyword
// search had to drop words to find anything. Measured on the eval set
// (docs/RELEVANCE.md): out-of-domain queries top out at 0.50, genuine
// partial matches start at 0.67. 0.6 sits between the two.
export const DEFAULT_MIN_KEYWORD_COVERAGE = 0.6;

// Cosine similarity a Vectorize match must exceed. Calibrated on the eval set
// with scripts/calibrate-vectorize.mjs (docs/RELEVANCE.md): out-of-domain
// queries score up to 0.626, the weakest answer found by Vectorize alone is
// 0.656, so the floor sits in the middle of that gap. The previous value, 0.4,
// rejected none of the out-of-domain queries (they scored 0.457 and up).
// VECTORIZE_MIN_SCORE=0.4 restores it.
export const DEFAULT_VECTORIZE_MIN_SCORE = 0.64;

// Newer articles get up to this much extra on their fused score, halving every
// year of age. Kept small on purpose: reciprocal rank scores are flat (rank 1
// and rank 10 differ by about 15%), so a large boost would let date override
// relevance (docs/RELEVANCE.md). RECENCY_BOOST=0 switches it off.
export const DEFAULT_RECENCY_BOOST = 0.1;
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function numberSetting(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

// `MIN_KEYWORD_COVERAGE=0` switches the gate off, which reproduces the
// Algolia-only baseline exactly.
export function minKeywordCoverage(env) {
  return numberSetting(env?.MIN_KEYWORD_COVERAGE, DEFAULT_MIN_KEYWORD_COVERAGE);
}

export function vectorizeMinScore(env) {
  return numberSetting(env?.VECTORIZE_MIN_SCORE, DEFAULT_VECTORIZE_MIN_SCORE);
}

export function recencyBoost(env) {
  return numberSetting(env?.RECENCY_BOOST, DEFAULT_RECENCY_BOOST);
}

// Factor to multiply a fused score by. A missing or unreadable date gets none.
export function recencyFactor(publishedAt, boost, now = Date.now()) {
  const published = Date.parse(publishedAt);
  if (!Number.isFinite(published)) return 1;
  return 1 + boost * 0.5 ** (Math.max(0, now - published) / YEAR_MS);
}

// Words Algolia searched for. `parsedQuery` is the query after stop-word
// removal and normalisation. Returns 0 when it is missing.
export function queryTermCount(parsedQuery) {
  return String(parsedQuery || "").split(/\s+/).filter(Boolean).length;
}

// Share of the query's words a hit matched, 0..1. `null` when the response
// carried no ranking info — callers keep such hits rather than guessing.
export function keywordCoverage(rankingInfo, termCount) {
  const words = rankingInfo?.words;
  if (!Number.isFinite(words) || termCount < 1) return null;
  return Math.min(1, words / termCount);
}

export function passesCoverage(coverage, min) {
  return min <= 0 || coverage === null || coverage >= min;
}

// Pick a cosine-similarity floor from measured top scores. `answerable` holds
// the best relevant score for queries the collection can answer; `unanswerable`
// the top score for queries it cannot. If every answerable score beats every
// unanswerable one, the floor goes in the middle of the gap. If they overlap
// no floor is clean, so choose the one with the fewest total errors and, on a
// tie, the lowest — a missed answer costs more than one extra weak result.
export function suggestScoreThreshold(answerable, unanswerable) {
  const hi = Math.max(...unanswerable);
  const lo = Math.min(...answerable);
  if (lo > hi) {
    return { separable: true, threshold: (lo + hi) / 2, margin: lo - hi, falseRejects: 0, falseAccepts: 0 };
  }
  let best = null;
  for (const t of [...new Set([...answerable, ...unanswerable])].sort((a, b) => a - b)) {
    // a score must exceed the floor to be returned, as in queryVectorize()
    const falseRejects = answerable.filter((s) => s <= t).length;
    const falseAccepts = unanswerable.filter((s) => s > t).length;
    const errors = falseRejects + falseAccepts;
    if (!best || errors < best.errors) best = { errors, threshold: t, falseRejects, falseAccepts };
  }
  return { separable: false, threshold: best.threshold, margin: lo - hi, falseRejects: best.falseRejects, falseAccepts: best.falseAccepts };
}
