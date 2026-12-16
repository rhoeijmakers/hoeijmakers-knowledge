#!/usr/bin/env node
// Score retrieval against eval/queries.json: does the search return something
// relevant when it should, and nothing when the collection has no answer?
//
//   node scripts/eval-retrieval.mjs                  replay the recorded Algolia baseline offline,
//                                                    sweeping the keyword-coverage threshold
//   node scripts/eval-retrieval.mjs --min=0.6        replay at one threshold, listing every query
//   node scripts/eval-retrieval.mjs --source=fused   replay Algolia + Vectorize together, sweeping the Vectorize floor
//   ALGOLIA_APP_ID=... ALGOLIA_SEARCH_KEY=... [ALGOLIA_INDEX=...] \
//     node scripts/eval-retrieval.mjs --source=live  run the real searchBlog() against Algolia
//                                                    (Vectorize is not reachable from Node, so this is
//                                                    Algolia-only), gate off vs. gate on
//
// `--min=0` is the baseline: no coverage filtering, as before this change.

import { readFileSync } from "node:fs";
import { keywordCoverage, passesCoverage, DEFAULT_MIN_KEYWORD_COVERAGE, DEFAULT_VECTORIZE_MIN_SCORE } from "../src/relevance.js";

const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")));
const queries = load("../eval/queries.json").queries;

// Replay: the baseline hits that survive the coverage gate at `min`.
function replay(min) {
  const baseline = load("../eval/algolia-baseline.json").queries;
  return Object.fromEntries(queries.map((q) => {
    const { terms, hits } = baseline[q.id];
    const kept = hits.filter(([, words]) => passesCoverage(keywordCoverage({ words }, terms), min));
    return [q.id, kept.map(([slug]) => slug)];
  }));
}

// Replay both recorded backends as searchBlog() fuses them: Vectorize matches
// above `vmin`, plus the Algolia hits that pass the coverage gate.
function replayFused(vmin) {
  const vectorize = load("../eval/vectorize-baseline.json").queries;
  const keyword = replay(DEFAULT_MIN_KEYWORD_COVERAGE);
  return Object.fromEntries(queries.map((q) => {
    const semantic = vectorize[q.id].filter(([, score]) => score > vmin).map(([slug]) => slug);
    return [q.id, [...new Set([...semantic, ...keyword[q.id]])]];
  }));
}

async function live(min) {
  const { searchBlog } = await import("../src/read.js");
  const env = {
    ALGOLIA_APP_ID: process.env.ALGOLIA_APP_ID,
    ALGOLIA_SEARCH_KEY: process.env.ALGOLIA_SEARCH_KEY,
    ALGOLIA_INDEX: process.env.ALGOLIA_INDEX,
    MIN_KEYWORD_COVERAGE: String(min),
  };
  if (!env.ALGOLIA_APP_ID || !env.ALGOLIA_SEARCH_KEY) throw new Error("Set ALGOLIA_APP_ID and ALGOLIA_SEARCH_KEY for --source=live");
  const out = {};
  for (const q of queries) out[q.id] = (await searchBlog(q.query, 5, env)).map((r) => r.slug);
  return out;
}

// pass/fail for one query given the slugs returned
function judge(q, slugs) {
  if (q.expect === "either") return { ok: true };
  if (q.expect === "none") return { ok: slugs.length === 0, falseAccept: slugs.length > 0 };
  const ok = slugs.length > 0;
  const recall = q.relevant.length ? slugs.some((s) => q.relevant.includes(s)) : null;
  return { ok, falseReject: !ok, recall };
}

function summarize(results) {
  const rows = queries.map((q) => ({ q, slugs: results[q.id], ...judge(q, results[q.id]) }));
  const count = (f) => rows.filter(f).length;
  const answerable = rows.filter((r) => r.q.expect === "results");
  const unanswerable = rows.filter((r) => r.q.expect === "none");
  const withGold = answerable.filter((r) => r.recall !== null);
  return {
    rows,
    falseRejects: count((r) => r.falseReject),
    answerable: answerable.length,
    falseAccepts: count((r) => r.falseAccept),
    unanswerable: unanswerable.length,
    recall: withGold.filter((r) => r.recall).length,
    gold: withGold.length,
  };
}

const pad = (v, n) => String(v).padEnd(n);
function row(label, s) {
  console.log(`${pad(label, 10)} false rejects ${s.falseRejects}/${s.answerable}   false accepts ${s.falseAccepts}/${s.unanswerable}   recall@5 ${s.recall}/${s.gold}`);
}

function detail(s) {
  for (const r of s.rows) {
    const verdict = r.q.expect === "either" ? "n/a " : r.ok ? "ok  " : r.falseAccept ? "JUNK" : "MISS";
    const recall = r.recall === null || r.recall === undefined ? "" : r.recall ? " gold✓" : " gold✗";
    console.log(`${verdict} ${pad(r.q.category, 16)} ${pad(r.slugs.length + " hit(s)", 9)}${recall}  ${r.q.query}`);
  }
}

const source = args.source || "replay";
const run = source === "live" ? live : source === "fused" ? async (vmin) => replayFused(vmin) : async (min) => replay(min);

if (args.min !== undefined) {
  const min = Number(args.min);
  const s = summarize(await run(min));
  detail(s);
  console.log();
  row(`min=${min}`, s);
} else {
  const fused = source === "fused";
  console.log(`source: ${source}   (default ${fused ? `Vectorize floor ${DEFAULT_VECTORIZE_MIN_SCORE}, keyword coverage` : "keyword coverage"} ${DEFAULT_MIN_KEYWORD_COVERAGE})\n`);
  const sweep = source === "live" ? [0, DEFAULT_MIN_KEYWORD_COVERAGE]
    : fused ? [0.4, 0.55, 0.6, 0.62, 0.64, 0.66, 0.7, 0.75]
    : [0, 0.3, 0.4, 0.5, 0.6, 0.67, 0.7, 0.8, 1];
  for (const min of sweep) row(fused ? `floor ${min}` : min === 0 ? "baseline" : `min=${min}`, summarize(await run(min)));
}
