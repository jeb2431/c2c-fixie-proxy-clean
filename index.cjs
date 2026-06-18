// index.cjs  (FULL REPLACEMENT)
// Render proxy for ConsumerDirect/SmartCredit + PWS + Dispute Desk calls via Fixie static IP
//
// Purpose:
// - Keep Base44 outbound calls going through Render
// - Render sends outbound through Fixie static IP
// - ConsumerDirect / SmartCredit sees the whitelisted Fixie IP
//
// Main routes:
// - /cd/*            -> ConsumerDirect PAPI
// - /smartcredit/*   -> SmartCredit session/API route used by old working debugger Step 5
// - /pws/*           -> ConsumerDirect/PWS report-ordering routes used before first 3B pull
// - /oauth/*         -> fallback auth/token route for older Base44 PWS login code
// - /disputedesk/*   -> Dispute Desk
//
// Required Render env vars:
// - CD_PROXY_INTERNAL_SHARED_SECRET
// - FIXIE_URL
// - CD_PAPI_BASE_URL
// - DISPUTE_DESK_BASE_URL
// - DISPUTE_DESK_API_KEY
//
// Optional Render env vars:
// - SMARTCREDIT_BASE_URL
// - CD_SMARTCREDIT_BASE_URL
// - PWS_BASE_URL
// - CD_PWS_BASE_URL
// - CONSUMERDIRECT_PWS_BASE_URL

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const { HttpProxyAgent } = require("http-proxy-agent");
const { HttpsProxyAgent } = require("https-proxy-agent");

const app = express();

// ---------- Config ----------
const PORT = process.env.PORT || 10000;

// ConsumerDirect PAPI base
const CD_BASE_URL = (
  process.env.CD_PAPI_BASE_URL || "https://papi.consumerdirect.io"
).replace(/\/+$/, "");

// SmartCredit base used by old working debugger Step 5
const SMARTCREDIT_BASE_URL = (
  process.env.SMARTCREDIT_BASE_URL ||
  process.env.CD_SMARTCREDIT_BASE_URL ||
  "https://api.smartcredit.com"
).replace(/\/+$/, "");

// ConsumerDirect/PWS base used to order a fresh 3B report when /current is missing.
// Defaulting to CD_BASE_URL keeps old /pws/login and /pws/customer/credit/3bs calls routed
// instead of returning local Render NOT_FOUND. If ConsumerDirect uses a different PWS host,
// set PWS_BASE_URL/CD_PWS_BASE_URL in Render without changing code.
const PWS_BASE_URL = (
  process.env.PWS_BASE_URL ||
  process.env.CD_PWS_BASE_URL ||
  process.env.CONSUMERDIRECT_PWS_BASE_URL ||
  CD_BASE_URL
).replace(/\/+$/, "");

// Dispute Desk base
const DISPUTE_DESK_BASE_URL = (
  process.env.DISPUTE_DESK_BASE_URL || "https://api.disputedesk.com"
).replace(/\/+$/, "");

// Dispute Desk API key
const DISPUTE_DESK_API_KEY = (process.env.DISPUTE_DESK_API_KEY || "").trim();

// Secret between Base44 and Render proxy
const SHARED_SECRET = (process.env.CD_PROXY_INTERNAL_SHARED_SECRET || "").trim();

// Fixie proxy URL
const FIXIE_URL = (
  process.env.FIXIE_URL ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  ""
).trim();

// ---------- Middleware ----------
app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.text({ type: ["text/*"], limit: "10mb" }));

// ---------- Helpers ----------
function requireSharedSecret(req, res) {
  if (!SHARED_SECRET) return true;

  const got = String(
    req.headers["x-shared-secret"] ||
      req.headers["x-cd-proxy-secret"] ||
      req.headers["x-c2c-proxy-secret"] ||
      req.headers["x-proxy-api-key"] ||
      ""
  ).trim();

  if (!got || got !== SHARED_SECRET) {
    res.status(401).json({
      ok: false,
      error: "UNAUTHORIZED",
      message: "Missing/invalid shared secret",
    });
    return false;
  }

  return true;
}

function buildAgents() {
  if (!FIXIE_URL) {
    return {
      httpAgent: undefined,
      httpsAgent: undefined,
      proxyEnabled: false,
    };
  }

  return {
    httpAgent: new HttpProxyAgent(FIXIE_URL),
    httpsAgent: new HttpsProxyAgent(FIXIE_URL),
    proxyEnabled: true,
  };
}

function cleanForwardHeaders(req) {
  const headers = { ...req.headers };

  delete headers.host;
  delete headers.connection;
  delete headers["content-length"];

  // Do not forward internal proxy auth headers upstream
  delete headers["x-shared-secret"];
  delete headers["x-cd-proxy-secret"];
  delete headers["x-c2c-proxy-secret"];
  delete headers["x-proxy-api-key"];

  return headers;
}

function safeError(e) {
  return {
    message: String(e?.message || e),
    status: e?.response?.status || null,
    data: e?.response?.data || null,
  };
}

async function testOutbound(url) {
  const agents = buildAgents();

  const r = await axios.get(url, {
    timeout: 15000,
    httpAgent: agents.httpAgent,
    httpsAgent: agents.httpsAgent,
    proxy: false,
    validateStatus: () => true,
  });

  return {
    proxyEnabled: agents.proxyEnabled,
    status: r.status,
    data: r.data,
  };
}

async function axiosForward({ method, url, headers, data, timeout = 45000 }) {
  const agents = buildAgents();

  return axios.request({
    method,
    url,
    headers,
    data,
    timeout,
    httpAgent: agents.httpAgent,
    httpsAgent: agents.httpsAgent,
    proxy: false,
    validateStatus: () => true,
  });
}

function sendAxiosResponse(res, axRes) {
  const passthroughHeaders = {};
  const allowList = ["content-type", "cache-control", "pragma", "expires"];

  for (const [k, v] of Object.entries(axRes.headers || {})) {
    if (allowList.includes(k.toLowerCase())) {
      passthroughHeaders[k] = v;
    }
  }

  res.status(axRes.status).set(passthroughHeaders).send(axRes.data);
}

async function forwardRequest(req, res, { baseUrl, prefix, requireAuthorization }) {
  try {
    if (!requireSharedSecret(req, res)) return;

    const forwardPath = req.originalUrl.replace(new RegExp(`^\\/${prefix}`), "") || "/";
    const targetUrl = `${baseUrl}${forwardPath}`;

    if (requireAuthorization) {
      const auth = req.headers["authorization"];
      if (!auth) {
        return res.status(400).json({
          ok: false,
          error: "MISSING_AUTHORIZATION",
          message:
            "Base44 must send Authorization: Bearer <token> to the proxy so we can forward it.",
        });
      }
    }

    const headers = cleanForwardHeaders(req);

    let data = undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      data = req.body;
    }

    const axRes = await axiosForward({
      method: req.method,
      url: targetUrl,
      headers,
      data,
    });

    return sendAxiosResponse(res, axRes);
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: `${String(prefix || "UNKNOWN").toUpperCase()}_PROXY_FAILED`,
      ...safeError(e),
    });
  }
}

async function forwardDisputeDesk(req, res, { method, path, body }) {
  try {
    if (!requireSharedSecret(req, res)) return;

    if (!DISPUTE_DESK_API_KEY) {
      return res.status(500).json({
        ok: false,
        error: "MISSING_DISPUTE_DESK_API_KEY",
        message: "DISPUTE_DESK_API_KEY is not set on Render.",
      });
    }

    const targetUrl = `${DISPUTE_DESK_BASE_URL}${path}`;

    const headers = cleanForwardHeaders(req);
    headers.accept = "application/json";
    headers["x-api-key"] = DISPUTE_DESK_API_KEY;

    if (method !== "GET" && method !== "HEAD") {
      headers["content-type"] = "application/json";
    }

    const axRes = await axiosForward({
      method,
      url: targetUrl,
      headers,
      data: body,
    });

    return sendAxiosResponse(res, axRes);
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: "DISPUTE_DESK_PROXY_FAILED",
      ...safeError(e),
    });
  }
}

// ---------- Base Routes ----------
app.get("/", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "c2c-fixie-proxy-clean",
    message: "proxy alive",
  });
});

// ---------- ConsumerDirect Routes ----------
app.get("/cd/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "c2c-fixie-proxy-clean",
    route: "cd",
    cdBaseUrl: CD_BASE_URL,
    hasSharedSecret: !!SHARED_SECRET,
    hasFixieUrl: !!FIXIE_URL,
    hasHttpsProxyEnv: !!process.env.HTTPS_PROXY,
    hasHttpProxyEnv: !!process.env.HTTP_PROXY,
  });
});

app.get("/cd/ip", async (_req, res) => {
  try {
    const result = await testOutbound("https://api.ipify.org?format=json");
    res.status(200).json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: "OUTBOUND_FETCH_FAILED",
      ...safeError(e),
    });
  }
});

// Generic ConsumerDirect PAPI route.
// PAPI calls normally require Authorization: Bearer <PAPI token>.
app.all("/cd/*", async (req, res) => {
  return forwardRequest(req, res, {
    baseUrl: CD_BASE_URL,
    prefix: "cd",
    requireAuthorization: true,
  });
});

// ---------- SmartCredit Session/API Routes ----------
app.get("/smartcredit/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "c2c-fixie-proxy-clean",
    route: "smartcredit",
    smartCreditBaseUrl: SMARTCREDIT_BASE_URL,
    hasSharedSecret: !!SHARED_SECRET,
    hasFixieUrl: !!FIXIE_URL,
    hasHttpsProxyEnv: !!process.env.HTTPS_PROXY,
    hasHttpProxyEnv: !!process.env.HTTP_PROXY,
  });
});

app.get("/smartcredit/ip", async (_req, res) => {
  try {
    const result = await testOutbound("https://api.ipify.org?format=json");
    res.status(200).json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: "OUTBOUND_FETCH_FAILED",
      ...safeError(e),
    });
  }
});

// Do NOT require Authorization here. Old Step 5 only sent OTC code + internal proxy secret.
app.all("/smartcredit/*", async (req, res) => {
  return forwardRequest(req, res, {
    baseUrl: SMARTCREDIT_BASE_URL,
    prefix: "smartcredit",
    requireAuthorization: false,
  });
});

// ---------- PWS Report Ordering Routes ----------
// These routes are needed when a SmartCredit member exists but has no current 3B report yet.
// Base44 calls /pws/login to obtain a PWS token, then /pws/customer/credit/3bs to order a fresh report.
app.get("/pws/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "c2c-fixie-proxy-clean",
    route: "pws",
    pwsBaseUrl: PWS_BASE_URL,
    cdBaseUrl: CD_BASE_URL,
    hasSharedSecret: !!SHARED_SECRET,
    hasFixieUrl: !!FIXIE_URL,
    hasHttpsProxyEnv: !!process.env.HTTPS_PROXY,
    hasHttpProxyEnv: !!process.env.HTTP_PROXY,
  });
});

app.get("/pws/ip", async (_req, res) => {
  try {
    const result = await testOutbound("https://api.ipify.org?format=json");
    res.status(200).json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: "OUTBOUND_FETCH_FAILED",
      ...safeError(e),
    });
  }
});

// Generic PWS route. Do not require Authorization at proxy level because /pws/login has no bearer yet.
// If Base44 sends Authorization for /pws/customer/credit/3bs, it is forwarded upstream.
app.all("/pws/*", async (req, res) => {
  return forwardRequest(req, res, {
    baseUrl: PWS_BASE_URL,
    prefix: "pws",
    requireAuthorization: false,
  });
});

// Older Base44 PWS login code may fall back to /oauth/token. Forward it to the same PWS base.
app.all("/oauth/*", async (req, res) => {
  return forwardRequest(req, res, {
    baseUrl: PWS_BASE_URL,
    prefix: "oauth",
    requireAuthorization: false,
  });
});

// ---------- Dispute Desk Health ----------
app.get("/disputedesk/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "c2c-fixie-proxy-clean",
    route: "disputedesk",
    disputeDeskBaseUrl: DISPUTE_DESK_BASE_URL,
    hasDisputeDeskApiKey: !!DISPUTE_DESK_API_KEY,
    hasSharedSecret: !!SHARED_SECRET,
    hasFixieUrl: !!FIXIE_URL,
    hasHttpsProxyEnv: !!process.env.HTTPS_PROXY,
    hasHttpProxyEnv: !!process.env.HTTP_PROXY,
  });
});

app.get("/disputedesk/ip", async (_req, res) => {
  try {
    const result = await testOutbound("https://api.ipify.org?format=json");
    res.status(200).json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({
      ok: false,
      error: "OUTBOUND_FETCH_FAILED",
      ...safeError(e),
    });
  }
});

// ---------- Explicit Dispute Desk Routes ----------
app.post("/disputedesk/clients/create", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "POST",
    path: "/clients/create",
    body: req.body,
  });
});

app.post("/disputedesk/clients/link", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "POST",
    path: "/clients/link",
    body: req.body,
  });
});

app.put("/disputedesk/clients/link", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "PUT",
    path: "/clients/link",
    body: req.body,
  });
});

app.get("/disputedesk/clients/:token/LoginToken", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "GET",
    path: `/clients/${encodeURIComponent(req.params.token)}/LoginToken`,
  });
});

app.put("/disputedesk/clients/GrantPortalAccess/:token", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "PUT",
    path: `/clients/GrantPortalAccess/${encodeURIComponent(req.params.token)}`,
    body: req.body || {},
  });
});

app.delete("/disputedesk/clients/:token/PortalAccess", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "DELETE",
    path: `/clients/${encodeURIComponent(req.params.token)}/PortalAccess`,
  });
});

app.get("/disputedesk/clients/:token/Provider/Status", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "GET",
    path: `/clients/${encodeURIComponent(req.params.token)}/Provider/Status`,
  });
});

app.put("/disputedesk/clients/:token/Provider/Status", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "PUT",
    path: `/clients/${encodeURIComponent(req.params.token)}/Provider/Status`,
    body: req.body || {},
  });
});

app.get("/disputedesk/clients/AccountOverview/:token", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "GET",
    path: `/clients/AccountOverview/${encodeURIComponent(req.params.token)}`,
  });
});

app.post("/disputedesk/clients/:token/CreditReports/retrievereport", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "POST",
    path: `/clients/${encodeURIComponent(req.params.token)}/CreditReports/retrievereport`,
    body: req.body || {},
  });
});

app.post("/disputedesk/clients/:token/Dispute/Mode", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "POST",
    path: `/clients/${encodeURIComponent(req.params.token)}/Dispute/Mode`,
    body: req.body || {},
  });
});

app.put("/disputedesk/clients/:token", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "PUT",
    path: `/clients/${encodeURIComponent(req.params.token)}`,
    body: req.body || {},
  });
});

app.put("/disputedesk/clients/close/:token", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "PUT",
    path: `/clients/close/${encodeURIComponent(req.params.token)}`,
    body: req.body || {},
  });
});

app.put("/disputedesk/clients/open/:token", async (req, res) => {
  return forwardDisputeDesk(req, res, {
    method: "PUT",
    path: `/clients/open/${encodeURIComponent(req.params.token)}`,
    body: req.body || {},
  });
});

// Generic Dispute Desk fallback.
// This keeps old Base44 functions working for routes not listed above.
app.all("/disputedesk/*", async (req, res) => {
  return forwardRequest(req, res, {
    baseUrl: DISPUTE_DESK_BASE_URL,
    prefix: "disputedesk",
    requireAuthorization: false,
  });
});

// ---------- 404 ----------
app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: "NOT_FOUND",
    method: req.method,
    path: req.originalUrl,
  });
});

// ---------- Start ----------
app.listen(PORT, () => {
  console.log("[proxy] listening", {
    port: PORT,
    cdBaseUrl: CD_BASE_URL,
    smartCreditBaseUrl: SMARTCREDIT_BASE_URL,
    pwsBaseUrl: PWS_BASE_URL,
    disputeDeskBaseUrl: DISPUTE_DESK_BASE_URL,
    hasDisputeDeskApiKey: !!DISPUTE_DESK_API_KEY,
    hasSharedSecret: !!SHARED_SECRET,
    hasFixieUrl: !!FIXIE_URL,
    fixiePreview: FIXIE_URL ? FIXIE_URL.slice(0, 18) + "…" : null,
  });
});
