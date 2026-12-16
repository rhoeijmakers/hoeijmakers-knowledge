#!/usr/bin/env node
// Measure Vectorize cosine scores on the eval set and suggest a minimum score.
// Needs Workers AI credits (one embedding per query) and a Cloudflare API token
// with Workers AI and Vectorize read access. Nothing is written anywhere.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... [VECTORIZE_INDEX=hoeijmakers-content] \
//     node scripts/calibrate-vectorize.mjs [--out=eval/vectorize-baseline.json]
//
// --out also records the best score per article for every query, so rules can
// be replayed offline (test/relevance.test.js) without spending credits.
//
// For queries the collection can answer it takes the best score among the
// expected articles (or the top score when none are listed); for queries it
// cannot answer, the top score overall. A good floor lies between the two
// groups. Vectorize's floor is chosen here, independently of Algolia's
// coverage threshold (scripts/eval-retrieval.mjs), before the two are fused.

import { readFileSync, writeFileSync } from "node:fs";
import { EMBEDDING_MODEL, QUERY_PREFIX } from "../lib/schema.js";
import { suggestScoreThreshold } from "../src/relevance.js";

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, VECTORIZE_INDEX: index = "hoeijmakers-content" } = process.env;
if (!account || !token) throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
const queries = JSON.parse(readFileSync(new URL("../eval/queries.json", import.meta.url), "utf8")).queries;

async function cf(path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok || json.success === false) throw new Error(`${path}: ${JSON.stringify(json.errors || res.status)}`);
  return json.result;
}

const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
const recorded = {};
const answerable = [];
const unanswerable = [];
for (const q of queries) {
  const embedding = await cf(`ai/run/${EMBEDDING_MODEL}`, { text: [QUERY_PREFIX + q.query] });
  const { matches = [] } = await cf(`vectorize/v2/indexes/${index}/query`, { vector: embedding.data[0], topK: 20, returnMetadata: "all" });
  const top = matches[0]?.score ?? 0;
  const bestPerPost = new Map();
  for (const m of matches) {
    const id = m.id.split("#")[0];
    if (!bestPerPost.has(id)) bestPerPost.set(id, [m.metadata?.slug ?? id, Number(m.score.toFixed(4))]);
  }
  recorded[q.id] = [...bestPerPost.values()].slice(0, 10);
  const gold = matches.filter((m) => q.relevant.includes(m.metadata?.slug)).map((m) => m.score);
  const score = q.expect === "results" ? (q.relevant.length ? Math.max(0, ...gold) : top) : top;
  if (q.expect === "results") answerable.push(score);
  if (q.expect === "none") unanswerable.push(score);
  console.log(`${score.toFixed(3)}  ${q.expect.padEnd(7)} ${q.category.padEnd(16)} ${q.query}`);
}

if (out) writeFileSync(new URL(`../${out}`, import.meta.url), JSON.stringify({
  description: "Recorded Vectorize responses (index hoeijmakers-content) for each eval query: best cosine score per article, top 10, as [slug, score]. Refresh with scripts/calibrate-vectorize.mjs --out=eval/vectorize-baseline.json.",
  recordedAt: new Date().toISOString().slice(0, 10),
  queries: recorded,
}, null, 1) + "\n");

const s = suggestScoreThreshold(answerable, unanswerable);
console.log(`\nanswerable ${Math.min(...answerable).toFixed(3)}–${Math.max(...answerable).toFixed(3)}   unanswerable ${Math.min(...unanswerable).toFixed(3)}–${Math.max(...unanswerable).toFixed(3)}`);
console.log(s.separable
  ? `separable, gap ${s.margin.toFixed(3)}; suggested VECTORIZE_MIN_SCORE=${s.threshold.toFixed(3)}`
  : `overlap ${(-s.margin).toFixed(3)}; best single floor ${s.threshold.toFixed(3)} still has ${s.falseRejects} false reject(s), ${s.falseAccepts} false accept(s) — treat the score alone as insufficient`);
