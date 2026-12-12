import test from "node:test";
import assert from "node:assert/strict";
import { deepMerge, parseClientVersion, patchCatalog } from "../src/catalog.js";
import { createWorker } from "../src/index.js";
import { RULES } from "../src/patch-rules.js";

function model(slug, extra = {}) {
  return {
    slug, display_name: slug, supported_reasoning_levels: [], shell_type: "unified_exec",
    visibility: "list", supported_in_api: true, priority: 0, support_verbosity: false,
    truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
    context_window: 272000, max_context_window: 872000,
    model_messages: { instructions_template: "Original instructions", tools: { enabled: true } },
    ...extra,
  };
}

function request(version = "0.162.1", options = {}) {
  return new Request(`https://catalog.example/backend-api/codex/models?client_version=${version}`, options);
}

test("requested field changes preserve prompts, capabilities, unknown fields, and original input", () => {
  const input = { extra_top_level: "keep", models: [
    model("gpt-6.1-sol", { context_window: 500000, use_responses_lite: true, future_field: { keep: 1 } }),
    model("gpt-6-astra", { use_responses_lite: true }),
    model("gpt-5.6-sol", { use_responses_lite: false }),
    model("other", { use_responses_lite: true }),
    model("legacy"),
  ] };
  const snapshot = structuredClone(input);
  const { catalog, patchedModels } = patchCatalog(input, "0.162.1", RULES);
  assert.deepEqual(input, snapshot);
  assert.equal(catalog.extra_top_level, "keep");
  for (const original of input.models) {
    const output = catalog.models.find((entry) => entry.slug === original.slug);
    const expected = structuredClone(original);
    if (expected.use_responses_lite === true) expected.use_responses_lite = false;
    if (["gpt-6-astra", "gpt-5.6-sol"].includes(original.slug)) expected.context_window = 300000;
    assert.deepEqual(output, expected);
  }
  assert.deepEqual(patchedModels, ["gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-sol", "other"]);
  assert.equal(Object.hasOwn(catalog.models[4], "use_responses_lite"), false);
});

test("only eligible GPT models get a larger context window", () => {
  const input = { models: [
    model("gpt-6.3-astra"),
    model("gpt-new", { max_context_window: 300000 }),
    model("gpt-5.5", { max_context_window: 272000 }),
    model("gpt-unknown", { max_context_window: undefined }),
    model("gpt-null", { max_context_window: null }),
    model("gpt-6-astra", { context_window: 400000 }),
    model("gpt-6.1-sol", { context_window: 600000 }),
    model("codex-auto-review"),
    model("deepseek-example"),
  ] };
  const { catalog, patchedModels } = patchCatalog(input, "0.177.3", RULES);
  assert.deepEqual(patchedModels, ["gpt-6.3-astra", "gpt-new"]);
  assert.deepEqual(catalog.models.map((entry) => entry.context_window),
    [300000, 300000, 272000, 272000, 272000, 400000, 600000, 272000, 272000]);
});

test("window adjustment can be disabled, omitted, or overridden per model", () => {
  const input = { models: [model("gpt-new")] };
  const disabled = { ...RULES.contextWindowRules, enabled: false };
  for (const contextWindowRules of [disabled, undefined]) {
    const result = patchCatalog(input, "0.177.3", { ...RULES, contextWindowRules });
    assert.deepEqual(result.catalog, input);
  }
  const rules = { ...RULES, models: { "gpt-new": { context_window: 320000 } } };
  const { catalog } = patchCatalog(input, "0.177.3", rules);
  assert.equal(catalog.models[0].context_window, 320000);
});

test("nested objects merge, arrays replace, and explicit null remains null", () => {
  assert.deepEqual(deepMerge(
    { nested: { a: 1, b: 2 }, items: [1, 2], nullable: { a: 1 }, keep: true },
    { nested: { a: 5 }, items: [3], nullable: null },
  ), { nested: { a: 5, b: 2 }, items: [3], nullable: null, keep: true });
  assert.throws(() => deepMerge({}, JSON.parse('{"__proto__":{"polluted":true}}')));
  assert.equal({}.polluted, undefined);
});

test("version-specific rules apply last without adding missing models", () => {
  const rules = { ...RULES, versions: { "0.162.1": { models: { "gpt-6.1-sol": { context_window: 600000 } } } } };
  const { catalog } = patchCatalog({ models: [model("gpt-6.1-sol")] }, "0.162.1", rules);
  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].context_window, 600000);
  assert.equal(catalog.models[0].max_context_window, 872000);
});

test("main is the default source and does not receive request credentials", async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: async function (url, options) {
    assert.equal(this, undefined);
    calls.push({ url, options });
    return Response.json({ models: [model("gpt-6.1-sol", { context_window: 500000, use_responses_lite: true })] });
  } });
  const response = await worker.fetch(request("0.162.1", {
    headers: { Authorization: "Bearer client-test-token", Cookie: "private=client-value" },
  }));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://raw.githubusercontent.com/openai/codex/refs/heads/main/codex-rs/models-manager/models.json");
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[0].options.headers.Cookie, undefined);
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(calls[0].options.cf.cacheTtlByStatus["200-299"], 300);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-catalog-source-ref"), "main");
  assert.equal(response.headers.get("x-catalog-fallback"), "false");
  assert.match(response.headers.get("etag"), /^"[a-f0-9]{64}"$/);
  const body = await response.json();
  assert.equal(body.models[0].context_window, 500000);
  assert.equal(body.models[0].use_responses_lite, false);
});

test("old releases use core/models.json before falling back to main", async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: async (url) => {
    calls.push(url);
    if (url.endsWith("models-manager/models.json")) return new Response(null, { status: 404 });
    return Response.json({ models: [model("legacy-model")] });
  } });
  const response = await worker.fetch(request("0.100.0"), { CATALOG_REF: "client" });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("refs/tags/rust-v0.100.0/codex-rs/core/models.json"));
  assert.equal(response.headers.get("x-catalog-source-ref"), "rust-v0.100.0");
  assert.equal(response.headers.get("x-catalog-fallback"), "false");
});

test("missing release paths fall back to main and identify the source", async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.includes("/refs/tags/")) return new Response(null, { status: 404 });
    return Response.json({ models: [model("gpt-6-astra")] });
  } });
  const response = await worker.fetch(request("0.999.0"), { CATALOG_REF: "client" });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
  assert.equal(response.headers.get("x-catalog-source-ref"), "main");
  assert.equal(response.headers.get("x-catalog-fallback"), "true");
  assert.equal(calls[2].options.cf.cacheTtlByStatus["200-299"], 300);
  assert.equal((await response.json()).models[0].context_window, 300000);
});

test("an explicitly mapped prerelease ref overrides a pinned tag", async () => {
  const calls = [];
  const worker = createWorker({
    rules: { ...RULES, versionRefs: { "0.163.0": "rust-v0.163.0-alpha.1" } },
    fetchImpl: async (url) => { calls.push(url); return Response.json({ models: [model("other")] }); },
  });
  const response = await worker.fetch(request("0.163.0"), { CATALOG_REF: "rust-v0.163.0" });
  assert.equal(response.status, 200);
  assert.ok(calls[0].includes("rust-v0.163.0-alpha.1/"));
});

test("a fixed fallback tag can replace the client tag when main is missing", async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: async (url) => {
    calls.push(url);
    return url.includes("/heads/main/")
      ? new Response(null, { status: 404 }) : Response.json({ models: [model("other")] });
  } });
  const response = await worker.fetch(request("0.999.0"), { FALLBACK_REF: "rust-v0.162.1" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-catalog-source-ref"), "rust-v0.162.1");
  assert.equal(calls.length, 3);
});

test("transient errors and malformed successful responses do not trigger fallback", async () => {
  for (const upstream of [new Response(null, { status: 503 }), new Response("not json"), Response.json({ data: [] })]) {
    const calls = [];
    const worker = createWorker({ fetchImpl: async (url) => { calls.push(url); return upstream; } });
    const response = await worker.fetch(request());
    assert.equal(response.status, 502);
    assert.equal(calls.length, 1);
  }
});

test("invalid/duplicate versions and wrong authorization do not reach GitHub", async () => {
  let calls = 0;
  const worker = createWorker({ fetchImpl: async () => { calls++; throw new Error("unexpected fetch"); } });
  for (const suffix of ["", "?client_version=../../main", "?client_version=0.162.1&client_version=0.162.0"]) {
    const response = await worker.fetch(new Request(`https://catalog.example/backend-api/codex/models${suffix}`));
    assert.equal(response.status, 400);
  }
  const response = await worker.fetch(request(), { CATALOG_BEARER_TOKEN: "worker-test-token" });
  assert.equal(response.status, 401);
  assert.equal(calls, 0);
  assert.equal(parseClientVersion(new URLSearchParams("client_version=0.163.0-alpha.1")), "0.163.0");
});

test("route and method checks isolate the catalog endpoint", async () => {
  let calls = 0;
  const worker = createWorker({ fetchImpl: async () => { calls++; return new Response("origin response"); } });
  const unrelated = new Request("https://catalog.example/v1/responses");
  assert.equal((await worker.fetch(unrelated)).status, 404);
  assert.equal((await worker.fetch(request("0.162.1", { method: "POST" }))).status, 405);
  assert.equal(calls, 0);
  assert.equal(await (await worker.fetch(unrelated, { PASSTHROUGH_OTHER_PATHS: "true" })).text(), "origin response");
  assert.equal(calls, 1);
});

test("oversized catalogs fail before returning an incompatible response", async () => {
  const worker = createWorker({ fetchImpl: async () => Response.json({ models: [
    model("large", { base_instructions: "x".repeat(1024 * 1024) }),
  ] }) });
  const response = await worker.fetch(request());
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, "catalog_too_large");
});

test("main can supply new models while preserving the client version and its patches", async () => {
  const calls = [];
  const worker = createWorker({
    rules: { ...RULES, versions: { "0.177.1": { allModels: { context_window: 123456 } } } },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const slug = url.includes("/heads/main/") ? "new-model" : "old-model";
      return Response.json({ models: [model(slug, { minimal_client_version: "0.178.0" })] });
    },
  });
  const response = await worker.fetch(request("0.177.1"), { CATALOG_REF: "main", MAIN_CACHE_TTL: "60" });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cf.cacheTtlByStatus["200-299"], 60);
  assert.equal(response.headers.get("x-catalog-client-version"), "0.177.1");
  assert.equal(response.headers.get("x-catalog-source-ref"), "main");
  assert.equal(response.headers.get("x-catalog-fallback"), "false");
  const { models } = await response.json();
  assert.equal(models[0].slug, "new-model");
  assert.equal(models[0].minimal_client_version, "0.178.0");
  assert.equal(models[0].context_window, 123456);
});

test("a missing main catalog falls back to the actual client tag", async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.includes("/heads/main/")) return new Response(null, { status: 404 });
    return Response.json({ models: [model("original")] });
  } });
  const response = await worker.fetch(request("0.177.1"));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
  assert.ok(calls[1].url.endsWith("/heads/main/codex-rs/core/models.json"));
  assert.ok(calls[2].url.endsWith("/tags/rust-v0.177.1/codex-rs/models-manager/models.json"));
  assert.equal(calls[2].options.cf.cacheTtlByStatus["200-299"], 86400);
  assert.equal(response.headers.get("x-catalog-source-ref"), "rust-v0.177.1");
  assert.equal(response.headers.get("x-catalog-fallback"), "true");
});

test("a client mapping takes precedence over the configured main branch", async () => {
  const worker = createWorker({
    rules: { ...RULES, versionRefs: { "0.177.1": "rust-v0.177.3" } },
    fetchImpl: async () => Response.json({ models: [model("pinned")] }),
  });
  const response = await worker.fetch(request("0.177.1"), { CATALOG_REF: "main" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-catalog-source-ref"), "rust-v0.177.3");
});
