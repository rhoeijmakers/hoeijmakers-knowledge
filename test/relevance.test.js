import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { searchBlog, handleSearch } from "../src/read.js";
import {
  DEFAULT_MIN_KEYWORD_COVERAGE, DEFAULT_VECTORIZE_MIN_SCORE, keywordCoverage, minKeywordCoverage, passesCoverage,
  queryTermCount, suggestScoreThreshold, vectorizeMinScore,
  DEFAULT_RECENCY_BOOST, recencyBoost, recencyFactor,
} from "../src/relevance.js";

const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const { queries } = load("../eval/queries.json");
const baseline = load("../eval/algolia-baseline.json").queries;

const kept = (id, min) => baseline[id].hits.filter(([, words]) =>
  passesCoverage(keywordCoverage({ words }, baseline[id].terms), min)).map(([slug]) => slug);

test("eval set covers every category and has a recorded baseline for each query", () => {
  assert.deepEqual(
    [...new Set(queries.map((q) => q.category))].sort(),
    ["ambiguous", "near_domain_out", "out_of_domain", "paraphrase", "relevant"],
  );
  for (const q of queries) assert.ok(baseline[q.id], `no recorded baseline for ${q.id}`);
});

test("threshold 0 reproduces the Algolia-only baseline", () => {
  for (const q of queries) assert.deepEqual(kept(q.id, 0), baseline[q.id].hits.map(([slug]) => slug));
});

test("default coverage threshold rejects every out-of-domain query and keeps every answerable one", () => {
  for (const q of queries.filter((q) => q.expect === "none")) {
    assert.deepEqual(kept(q.id, DEFAULT_MIN_KEYWORD_COVERAGE), [], `should be empty: ${q.query}`);
  }
  for (const q of queries.filter((q) => q.expect === "results")) {
    const slugs = kept(q.id, DEFAULT_MIN_KEYWORD_COVERAGE);
    assert.ok(slugs.length > 0, `should not be rejected: ${q.query}`);
    // recall may not drop below the baseline
    const before = kept(q.id, 0).some((s) => q.relevant.includes(s));
    if (before) assert.ok(slugs.some((s) => q.relevant.includes(s)), `lost the expected article: ${q.query}`);
  }
});

test("the default sits inside the plateau, not on an edge of it", () => {
  // Any threshold from just above the worst out-of-domain hit (0.5) to just
  // below the weakest genuine partial match (4 of 6 = 0.667) behaves the same.
  for (const min of [0.55, 0.6, 0.66]) {
    const rejected = queries.filter((q) => q.expect === "none").every((q) => kept(q.id, min).length === 0);
    const kept_ = queries.filter((q) => q.expect === "results").every((q) => kept(q.id, min).length > 0);
    assert.ok(rejected && kept_, `threshold ${min} should be clean`);
  }
});

test("helpers", () => {
  assert.equal(queryTermCount("medieval japanese submarine navigation"), 4);
  assert.equal(queryTermCount(undefined), 0);
  assert.equal(keywordCoverage({ words: 1 }, 4), 0.25);
  assert.equal(keywordCoverage({ words: 6 }, 4), 1); // synonyms can push words above the term count
  assert.equal(keywordCoverage(undefined, 4), null);
  assert.equal(passesCoverage(null, 0.6), true); // no ranking info: keep the hit
  assert.equal(minKeywordCoverage({}), DEFAULT_MIN_KEYWORD_COVERAGE);
  assert.equal(minKeywordCoverage({ MIN_KEYWORD_COVERAGE: "0" }), 0);
  assert.equal(minKeywordCoverage({ MIN_KEYWORD_COVERAGE: "banana" }), DEFAULT_MIN_KEYWORD_COVERAGE);
  assert.equal(vectorizeMinScore({}), DEFAULT_VECTORIZE_MIN_SCORE);
  assert.equal(vectorizeMinScore({ VECTORIZE_MIN_SCORE: "0.55" }), 0.55);
});

test("suggestScoreThreshold: gap midpoint when separable, fewest errors when not", () => {
  const clean = suggestScoreThreshold([0.7, 0.8], [0.4, 0.5]);
  assert.equal(clean.separable, true);
  assert.ok(Math.abs(clean.threshold - 0.6) < 1e-9);
  const messy = suggestScoreThreshold([0.5, 0.7, 0.8], [0.45, 0.55]);
  assert.equal(messy.separable, false);
  assert.equal(messy.falseRejects + messy.falseAccepts, 1);
});

test("the recency boost halves each year and ignores missing dates", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(recencyFactor("2026-01-01T00:00:00Z", 0.1, now), 1.1);
  assert.equal(recencyFactor("2025-01-01T00:00:00Z", 0.1, now), 1.05);
  assert.equal(recencyFactor("2027-01-01T00:00:00Z", 0.1, now), 1.1); // clock skew: no extra
  assert.equal(recencyFactor(undefined, 0.1, now), 1);
  assert.equal(recencyBoost({}), DEFAULT_RECENCY_BOOST);
  assert.equal(recencyBoost({ RECENCY_BOOST: "0" }), 0);
});

test("a newer article overtakes a slightly better ranked old one, unless the boost is off", async () => {
  const mockFetch = mock.method(globalThis, "fetch", async () => Response.json({ hits: [
    { objectID: "old", title: "Old", publishedAt: "2020-01-01T00:00:00Z" },
    { objectID: "new", title: "New", publishedAt: new Date().toISOString() },
  ] }));
  const env = {
    ALGOLIA_APP_ID: "test", ALGOLIA_SEARCH_KEY: "test",
    AI: { run: async () => ({ data: [[0.1]] }) },
    VECTORIZE: { query: async () => ({ matches: [] }) },
  };
  try {
    const titles = async (extra) => (await searchBlog("rubrics", 5, { ...env, ...extra })).map((r) => r.title);
    assert.deepEqual(await titles(), ["New", "Old"]);
    assert.deepEqual(await titles({ RECENCY_BOOST: "0" }), ["Old", "New"]);
  } finally {
    mockFetch.mock.restore();
  }
});

// searchBlog end to end with a mocked Algolia, using the Vectorize-down situation.
// Like Algolia: the strict query (all words required) finds nothing, the partial one returns `hits`.
function mockAlgolia(hits, parsedQuery) {
  return mock.method(globalThis, "fetch", async (_, { body }) =>
    Response.json(JSON.parse(body).removeWordsIfNoResults ? { hits, parsedQuery } : { hits: [] }));
}
const downEnv = (extra = {}) => ({
  ALGOLIA_APP_ID: "test", ALGOLIA_SEARCH_KEY: "test",
  AI: { run: async () => { throw new Error("4006: daily free allocation used up"); } },
  ...extra,
});
const hit = (id, words) => ({ objectID: id, title: id, _rankingInfo: { words } });

test("partial keyword matches covering too little of the query are dropped", async () => {
  // the original adversarial query: every hit matched one of four words
  const fetchMock = mockAlgolia([hit("a", 1), hit("b", 1), hit("c", 1)], "medieval japanese submarine navigation");
  try {
    assert.deepEqual(await searchBlog("medieval Japanese submarine navigation", 5, downEnv()), []);
    // baseline switch restores the old behaviour
    const old = await searchBlog("medieval Japanese submarine navigation", 5, downEnv({ MIN_KEYWORD_COVERAGE: "0" }));
    assert.equal(old.length, 3);
  } finally {
    fetchMock.mock.restore();
  }
});

test("partial matches that cover most of the query survive, and the request asks for ranking info", async () => {
  const bodies = [];
  const fetchMock = mock.method(globalThis, "fetch", async (_, { body }) => {
    const request = JSON.parse(body);
    bodies.push(request);
    return Response.json(request.removeWordsIfNoResults
      ? { hits: [hit("strong", 5), hit("weak", 2)], parsedQuery: "keeping companys knowledge outside ai model" }
      : { hits: [] });
  });
  try {
    const results = await searchBlog("keeping a company's knowledge outside the AI model", 5, downEnv());
    assert.deepEqual(results.map((r) => r.title), ["strong"]);
    assert.equal(bodies[0].getRankingInfo, undefined, "the strict query needs no ranking info");
    assert.equal(bodies[1].getRankingInfo, true);
  } finally {
    fetchMock.mock.restore();
  }
});

test("an empty result says so explicitly instead of returning weak matches", async () => {
  const fetchMock = mockAlgolia([hit("a", 1)], "best sourdough bread recipe");
  try {
    const response = await handleSearch(new Request("https://x/search?q=best+sourdough+bread+recipe"), downEnv());
    const body = await response.text();
    assert.match(body, /^No relevant articles found for "best sourdough bread recipe"/);
    assert.match(body, /list_tags/);
    assert.doesNotMatch(body, /Search results for/);
  } finally {
    fetchMock.mock.restore();
  }
});

test("the Vectorize floor comes from the environment, with the calibrated default", async () => {
  const env = (extra) => ({
    ...extra,
    AI: { run: async () => ({ data: [[0.1]] }) },
    VECTORIZE: { query: async () => ({ matches: [{ id: "p#0", score: 0.5, metadata: { title: "T" } }] }) },
  });
  assert.equal((await searchBlog("anything at all", 5, env({}))).length, 0);
  assert.equal((await searchBlog("anything at all", 5, env({ VECTORIZE_MIN_SCORE: "0.4" }))).length, 1); // the old floor
});

// Replay both recorded backends through both gates, as searchBlog() fuses them.
const vectorize = load("../eval/vectorize-baseline.json").queries;
function fused(id, vmin, cmin = DEFAULT_MIN_KEYWORD_COVERAGE) {
  const semantic = vectorize[id].filter(([, score]) => score > vmin).map(([slug]) => slug);
  return new Set([...semantic, ...kept(id, cmin)]);
}

test("Vectorize floor: the previous 0.4 rejected no out-of-domain query, the calibrated default rejects all", () => {
  const unanswerable = queries.filter((q) => q.expect === "none");
  assert.equal(unanswerable.filter((q) => fused(q.id, 0.4).size === 0).length, 0);
  for (const q of unanswerable) assert.equal(fused(q.id, DEFAULT_VECTORIZE_MIN_SCORE).size, 0, `should be empty: ${q.query}`);
});

test("Vectorize floor: every answerable query still returns, and the expected article is still found", () => {
  for (const q of queries.filter((q) => q.expect === "results")) {
    const slugs = fused(q.id, DEFAULT_VECTORIZE_MIN_SCORE);
    assert.ok(slugs.size > 0, `should not be rejected: ${q.query}`);
    if (q.relevant.length) assert.ok(q.relevant.some((s) => slugs.has(s)), `lost the expected article: ${q.query}`);
  }
});

test("Vectorize floor: the default sits inside its clean range, and the edges are where they were measured", () => {
  const clean = (vmin) => queries.every((q) => {
    const size = fused(q.id, vmin).size;
    return q.expect === "none" ? size === 0 : q.expect === "results" ? size > 0 : true;
  });
  for (const vmin of [0.64, 0.65, 0.66]) assert.ok(clean(vmin), `floor ${vmin} should be clean`);
  assert.ok(!clean(0.62), "0.62 lets out-of-domain queries through");
});

test("a floor of 0.64 drops the weak tail of a good query", () => {
  const messenger = vectorize.messenger.filter(([, score]) => score > DEFAULT_VECTORIZE_MIN_SCORE).map(([slug]) => slug);
  assert.deepEqual(messenger, ["simplex-the-messenger-without-accounts", "google-account-without-gmail"]);
});
