"use strict";
const { timingSafeEqual } = require("node:crypto");

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRODUCT = /^[a-zA-Z0-9_.:-]{1,90}$/;
const ROUTE = "/array-sandbox/preflight";

// An authenticated, read-only diagnostic, not a generic relay. Never expose
// the upstream response body, synthetic user ID or credentials in the result.
function mountArraySandboxPreflight(app, { axios, fixieUrl, secret, buildAgents }) {
  app.post(ROUTE, async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (secret.length < 32 || !fixieUrl) {
      return res.status(503).json({ ok: false, code: "ARRAY_PROXY_NOT_CONFIGURED" });
    }
    const presented = Buffer.from(String(req.get("x-c2c-array-proxy-secret") || ""));
    const expected = Buffer.from(secret);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return res.status(401).json({ ok: false, code: "ARRAY_PROXY_UNAUTHORIZED" });
    }
    if (req.originalUrl !== ROUTE || !req.is("application/json") ||
        Object.keys(req.body || {}).length !== 1 ||
        typeof req.body?.userId !== "string" || !UUID.test(req.body.userId)) {
      return res.status(400).json({ ok: false, code: "ARRAY_PROXY_INVALID_REQUEST" });
    }
    const token = req.get("x-array-server-token");
    if (typeof token !== "string" || token.length < 16 || token.length > 1024 || /\s/.test(token)) {
      return res.status(400).json({ ok: false, code: "ARRAY_PROXY_INVALID_AUTH" });
    }
    try {
      const agents = buildAgents();
      if (!agents.proxyEnabled || !agents.httpsAgent) {
        return res.status(503).json({ ok: false, code: "ARRAY_PROXY_NOT_CONFIGURED" });
      }
      const target = new URL("https://sandbox.array.io/api/user/v2");
      target.searchParams.set("userId", req.body.userId);
      const upstream = await axios.request({
        url: target.href, method: "GET",
        headers: { "x-array-server-token": token, accept: "application/json" },
        httpsAgent: agents.httpsAgent, proxy: false, maxRedirects: 0,
        timeout: 12000, maxContentLength: 512 * 1024, validateStatus: () => true
      });
      const body = upstream.data?.data || upstream.data;
      const ok = upstream.status === 200 &&
        typeof body?.userId === "string" && body.userId.toLowerCase() === req.body.userId.toLowerCase();
      const catalog = ok && Array.isArray(body.availableProductCodes)
        ? body.availableProductCodes.filter((code) => typeof code === "string" && PRODUCT.test(code)).slice(0, 50)
        : null;
      return res.status(200).json({ ok, via: "render-fixie", providerStatus: upstream.status, catalog });
    } catch {
      return res.status(502).json({ ok: false, code: "ARRAY_PROXY_UPSTREAM_FAILED" });
    }
  });
}
module.exports = { mountArraySandboxPreflight };
