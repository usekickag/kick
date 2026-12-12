import assert from "node:assert/strict";
import test from "node:test";
import { searchWeb, webSearchInput } from "../src/web-search.ts";

test("DuckDuckGo returns compact organic results and reuses a search across result counts", async (t) => {
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (address: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(address));
      assert.equal(url.origin + url.pathname, "https://html.duckduckgo.com/html/");
      assert.equal(url.searchParams.get("q"), "fixture query");
      assert.equal(url.searchParams.get("kl"), "uk-en");
      assert.equal(new Headers(init?.headers).get("authorization"), null);
      assert.equal(init?.redirect, "error");
      return new Response(`
      <div class="result result--ad"><a class="result__a" href="https://ads.example/">Sponsored</a></div>
      <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2F">Tools &amp; <b>docs</b></a>
        <a class="result__snippet">Read the <b>reference</b>. ${"x".repeat(400)}</a></div>
      <div class="result"><a class="result__a" href="https://docs.example/">Duplicate listing</a></div>
      <div class="result"><a class="result__a" href="javascript:alert(1)">Invalid result</a></div>
      <div class="result"><a class="result__a" href="https://guide.example/">Guide</a></div>`);
    },
  );
  const signal = new AbortController().signal;
  const query = webSearchInput.parse({ query: " fixture query ", region: "UK-EN", count: 1 });
  const first = await searchWeb(query, signal);
  assert.equal(first.source, "duckduckgo");
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0]?.url, "https://docs.example/");
  assert.equal(first.results[0]?.title, "Tools & docs");
  assert.match(first.results[0]?.snippet ?? "", /^Read the reference\./);
  assert.equal(first.results[0]?.snippet.length, 300);
  const second = await searchWeb({ ...query, count: 5 }, signal);
  assert.deepEqual(
    second.results.map(({ url }) => url),
    ["https://docs.example/", "https://guide.example/"],
  );
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("DuckDuckGo reports verification separately from an empty search", async (t) => {
  t.mock.method(globalThis, "fetch", async (address: Parameters<typeof fetch>[0]) => {
    const query = new URL(String(address)).searchParams.get("q");
    return query === "fixture challenge"
      ? new Response('<form id="challenge-form" action="/anomaly.js"></form>', { status: 202 })
      : new Response('<div class="no-results">No results found</div>');
  });
  const signal = new AbortController().signal;
  await assert.rejects(
    () => searchWeb(webSearchInput.parse({ query: "fixture challenge" }), signal),
    /temporarily blocked/,
  );
  assert.deepEqual(await searchWeb(webSearchInput.parse({ query: "fixture empty" }), signal), {
    source: "duckduckgo",
    results: [],
  });
});
