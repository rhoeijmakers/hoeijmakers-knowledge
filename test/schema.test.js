import test from "node:test";
import assert from "node:assert/strict";
import { ALGOLIA_RECORD_BYTES, toAlgoliaRecords, toVectorizeChunks } from "../lib/schema.js";

test("both search indexes omit Ghost bookmark cards and retain article text", () => {
  const post = {
    id: "post-1",
    html: `<p>First paragraph.</p>
      <figure class="kg-card kg-image-card"><figcaption>Image caption.</figcaption></figure>
      <figure class='kg-card kg-bookmark-card'><a href="/elsewhere/">
        <div>Unrelated title</div><div>Rob Hoeijmakers Rob Hoeijmakers</div>
      </a></figure>
      <p>Last paragraph.</p>`,
  };
  const expected = "First paragraph. Image caption. Last paragraph.";
  assert.equal(toAlgoliaRecords(post)[0].content, expected);
  const [chunk] = toVectorizeChunks(post);
  assert.equal(chunk.text, expected);
  assert.equal(chunk.metadata.text, expected);
});

test("a long post is split into Algolia records that fit the size limit and lose no text", () => {
  const words = Array.from({ length: 4000 }, (_, i) => `wörd"${i}`);
  words.push("x".repeat(30000));
  const records = toAlgoliaRecords({ id: "post-1", title: "Long", html: `<p>${words.join(" ")}</p>` });

  assert.ok(records.length > 1);
  assert.deepEqual(records.slice(0, 2).map((r) => r.objectID), ["post-1", "post-1#1"]);
  for (const record of records) {
    assert.ok(Buffer.byteLength(JSON.stringify(record)) <= ALGOLIA_RECORD_BYTES);
    assert.equal(record.postId, "post-1");
    assert.equal(record.totalRecords, records.length);
  }
  assert.equal(records.map((r) => r.content).join("").replace(/ /g, ""), words.join(""));
});

test("a post without text still gets one Algolia record", () => {
  const records = toAlgoliaRecords({ id: "post-1", html: "" });
  assert.equal(records.length, 1);
  assert.equal(records[0].content, "");
});

test("embedded styles and scripts are left out of both indexes", () => {
  const post = {
    id: "post-1",
    html: `<p>Before.</p><style type="text/css">.a { color: red }</style>
      <script>const x = 1;</script><p>After &lt;style&gt; stays.</p>`,
  };
  const expected = "Before. After <style> stays.";
  assert.equal(toAlgoliaRecords(post)[0].content, expected);
  assert.equal(toVectorizeChunks(post)[0].text, expected);
});

test("each chunk is embedded with the title and public tags, but stored without them", () => {
  const words = Array.from({ length: 650 }, (_, i) => `w${i}`);
  const chunks = toVectorizeChunks({
    id: "post-1",
    title: "Rubrics",
    tags: [{ name: "Education" }, { name: "#Etymology" }],
    html: `<p>${words.join(" ")}</p>`,
  });
  assert.equal(chunks.length, 3);
  for (const chunk of chunks) {
    assert.ok(chunk.text.startsWith("Rubrics. Education\n"));
    assert.ok(!chunk.metadata.text.startsWith("Rubrics"));
    assert.ok(chunk.text.split("\n")[1].split(" ").length <= 300);
  }
});

test("post records carry no type; page records are marked as pages", async () => {
  const { toAlgoliaRecords, PAGE_TYPE } = await import("../lib/schema.js");
  const item = { id: "x", slug: "x", title: "X", url: "https://hoeijmakers.net/x/", html: "<p>x</p>" };
  assert.equal("type" in toAlgoliaRecords(item)[0], false);
  assert.equal(toAlgoliaRecords(item, { type: PAGE_TYPE })[0].type, "page");
});
