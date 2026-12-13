import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createWorker } from "../src/index.js";
import { RULES } from "../src/patch-rules.js";

const template = JSON.parse(await readFile(new URL("../../examples/model.catalog.json", import.meta.url), "utf8")).models[0];
const official = { models: [{ ...template, slug: "gpt-example", use_responses_lite: true,
  context_window: 272000, max_context_window: 400000 }] };
const env = { EXTRA_CATALOG_REPOSITORY: "test/repo", EXTRA_CATALOG_FAILURE_MODE: "error" };
const path = "/v1/models?client_version=0.177.1";
const codex = { originator: "codex_cli_rs" };
function request(resource = path, headers = codex, method = "GET") {
  return new Request("https://gateway.example" + resource, { headers, method });
}

test("either Codex header selects the patched official catalog without any extra request", async () => {
  const calls = [];
  const worker = createWorker({ fetchImpl: async (url, options) => {
    calls.push(url);
    assert.equal(options.headers.Authorization, undefined);
    return Response.json(official);
  } });
  for (const headers of [codex, { originator: "Codex Desktop" }, { originator: "CODEX_VSCODE" },
    { "User-Agent": "codex_cli_rs/0.177.1" }, { "user-agent": "Codex Desktop/0.177.1 (macOS)" },
    { "User-Agent": "Codex/0.177.1", originator: "other" }]) {
    calls.length = 0;
    const response = await worker.fetch(request(path, { ...headers, Authorization: "Bearer test" }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(calls, ["https://raw.githubusercontent.com/openai/codex/refs/heads/main/codex-rs/models-manager/models.json"]);
    assert.equal(response.headers.get("X-Catalog-Extras-Status"), "disabled");
    assert.equal(response.headers.get("X-Catalog-Extra-Models"), "0");
    assert.equal(response.headers.get("X-Catalog-Extra-Files"), "0");
    assert.equal(response.headers.has("X-Catalog-Extra-Revision"), false);
    assert.deepEqual((await response.json()).models, [
      { ...official.models[0], context_window: 300000, use_responses_lite: false },
    ]);
  }
});

test("other requests under /v1/models* preserve the request and upstream response", async () => {
  for (const req of [
    request("/v1/models", { Authorization: "Bearer upstream-only" }),
    request(path, { "User-Agent": "openai-python/1.0" }),
    request(path, { originator: "codextra", "User-Agent": "not-codex" }),
    request("/v1/models"), request("/v1/models?client_version=abc"),
    request(path + "&client_version=0.177.1"), request("/v1/models/gpt-example?client_version=0.177.1"),
    request("/v1/models/?client_version=0.177.1"), request(path, codex, "HEAD"),
    request(path, codex, "OPTIONS"), new Request("https://gateway.example" + path, {
      method: "POST", headers: codex, body: "unchanged",
    }),
  ]) {
    const upstream = Response.json({ object: "list", data: [{ id: "example" }] });
    const calls = [];
    const worker = createWorker({ fetchImpl: async (input) => { calls.push(input); return upstream; } });
    const response = await worker.fetch(req, { ...env, CATALOG_BEARER_TOKEN: "catalog-only" });
    assert.equal(calls.length, 1);
    assert.strictEqual(calls[0], req);
    assert.strictEqual(response, upstream);
  }
});

test("Codex requests use catalog authorization, version mappings and version patches", async () => {
  const calls = [];
  const worker = createWorker({
    rules: { ...RULES, versionRefs: { "0.177.1": "rust-v0.177.3" },
      versions: { "0.177.1": { allModels: { context_window: 310000 } } } },
    fetchImpl: async (url) => { calls.push(url); return Response.json(official); },
  });
  const authEnv = { ...env, CATALOG_BEARER_TOKEN: "catalog-only" };
  assert.equal((await worker.fetch(request(), authEnv)).status, 401);
  assert.equal(calls.length, 0);
  const response = await worker.fetch(request(path + "-alpha.1", {
    ...codex, Authorization: "Bearer catalog-only",
  }), authEnv);
  assert.equal(response.headers.get("X-Catalog-Source-Ref"), "rust-v0.177.3");
  assert.equal((await response.json()).models[0].context_window, 310000);
});

test("the legacy route still appends extra models and uses the same official patches", async () => {
  const sha = "a".repeat(40);
  const worker = createWorker({ fetchImpl: async (url) => {
    if (url.includes("/trees/")) return Response.json({ sha, truncated: false, tree: [
      { type: "blob", mode: "100644", path: "catalogs/extra.json", sha },
    ] });
    if (url.includes("/blobs/")) return Response.json({ models: [{ ...template, slug: "extra" }] });
    return Response.json(official);
  } });
  const oldRoute = await worker.fetch(request("/backend-api/codex/models?client_version=0.177.1", {}), env);
  const newRoute = await worker.fetch(request(), env);
  const legacy = await oldRoute.json();
  assert.equal(legacy.models[1].slug, "extra");
  assert.deepEqual((await newRoute.json()).models, legacy.models.slice(0, 1));
  assert.notEqual(newRoute.headers.get("etag"), oldRoute.headers.get("etag"));
});
