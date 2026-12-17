"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mountArraySandboxPreflight } = require("./array-sandbox-preflight.cjs");
const id = "12345678-1234-1234-1234-123456789abc";
const secret = "test-secret-fixture-only-32-characters";
const token = "test-upstream-token-fixture-only";

function fixture({ configured = true, proxyEnabled = true, status = 200, wrongId = false } = {}) {
  let handler;
  const calls = [];
  mountArraySandboxPreflight({ post(path, h) { assert.equal(path, "/array-sandbox/preflight"); handler = h; } }, {
    axios: { async request(opts) {
      calls.push(opts);
      return { status, data: { data: { userId: wrongId ? "other" : id, availableProductCodes: ["tui1bReportScore", "<invalid>"], extra: "private fixture" } } };
    } },
    fixieUrl: configured ? "configured-only-fixture" : "",
    secret,
    buildAgents: () => ({ proxyEnabled, httpsAgent: {} })
  });
  const invoke = async ({ givenSecret = secret, path = "/array-sandbox/preflight", body = { userId: id } } = {}) => {
    const req = { originalUrl: path, body, is: () => true,
      get: name => name === "x-c2c-array-proxy-secret" ? givenSecret : token };
    const out = {};
    const res = { set(k, v) { out[k] = v; return this; }, status(code) { out.status = code; return this; },
      json(value) { out.value = value; return this; } };
    await handler(req, res);
    return out;
  };
  return { invoke, calls };
}

test("valid request uses Fixie, pinned sandbox GET and no redirects; only product metadata comes back", async () => {
  const f = fixture(), out = await f.invoke();
  const call = f.calls[0], url = new URL(call.url);
  assert.equal(url.origin, "https://sandbox.array.io");
  assert.equal(url.pathname, "/api/user/v2");
  assert.equal(url.searchParams.get("userId"), id);
  assert.equal(call.method, "GET");
  assert.equal(call.maxRedirects, 0);
  assert.ok(call.httpsAgent);
  assert.deepEqual(call.headers, { "x-array-server-token": token, accept: "application/json" });
  assert.equal(out["Cache-Control"], "no-store");
  assert.deepEqual(out.value, { ok: true, via: "render-fixie", providerStatus: 200, catalog: ["tui1bReportScore"] });
});

test("bad authentication, disallowed payload, and alternate path never call upstream", async () => {
  const f = fixture();
  assert.equal((await f.invoke({ givenSecret: "" })).status, 401);
  assert.equal((await f.invoke({ body: { userId: id, origin: "invalid" } })).status, 400);
  assert.equal((await f.invoke({ path: "/array-sandbox/preflight?extra=1" })).status, 400);
  assert.equal(f.calls.length, 0);
});

test("missing Fixie or disabled proxy has no direct fallback", async () => {
  for (const config of [{ configured: false }, { proxyEnabled: false }]) {
    const f = fixture(config);
    assert.equal((await f.invoke()).status, 503);
    assert.equal(f.calls.length, 0);
  }
});

test("a provider denial or wrong identity does not count as success", async () => {
  for (const config of [{ status: 403 }, { wrongId: true }, { status: 301 }]) {
    const f = fixture(config), out = await f.invoke();
    assert.equal(out.value.ok, false);
    assert.equal(out.value.catalog, null);
  }
});
