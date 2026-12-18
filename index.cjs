// index.cjs
// Render proxy for ConsumerDirect/SmartCredit/PWS/Dispute Desk via Fixie static IP

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const { HttpProxyAgent } = require("http-proxy-agent");
const { HttpsProxyAgent } = require("https-proxy-agent");

const app = express();
const PORT = process.env.PORT || 10000;

const CD_BASE_URL = (process.env.CD_PAPI_BASE_URL || "https://papi.consumerdirect.io").replace(/\/+$/, "");
const SMARTCREDIT_BASE_URL = (
  process.env.SMARTCREDIT_BASE_URL ||
  process.env.CD_SMARTCREDIT_BASE_URL ||
  "https://api.smartcredit.com"
).replace(/\/+$/, "");
const PWS_BASE_URL = (
  process.env.PWS_BASE_URL ||
  process.env.CD_PWS_BASE_URL ||
  process.env.CONSUMERDIRECT_PWS_BASE_URL ||
  CD_BASE_URL
).replace(/\/+$/, "");
const DISPUTE_DESK_BASE_URL = (process.env.DISPUTE_DESK_BASE_URL || "https://api.disputedesk.com").replace(/\/+$/, "");
const DISPUTE_DESK_API_KEY = (process.env.DISPUTE_DESK_API_KEY || "").trim();
const SHARED_SECRET = (process.env.CD_PROXY_INTERNAL_SHARED_SECRET || "").trim();
const FIXIE_URL = (process.env.FIXIE_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.text({ type: ["text/*"], limit: "10mb" }));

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
    res.status(401).json({ ok: false, error: "UNAUTHORIZED", message: "Missing/invalid shared secret" });
    return false;
  }
  return true;
}

function buildAgents() {
  if (!FIXIE_URL) return { httpAgent: undefined, httpsAgent: undefined, proxyEnabled: false };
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

function normalizeBody(headers, body) {
  const contentType = String(headers["content-type"] || headers["Content-Type"] || "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded") && body && typeof body === "object" && !(body instanceof String)) {
    return new URLSearchParams(body).toString();
  }
  return body;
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
  for (const [k, v] of Object.entries(axRes.headers || {})) {
    if (["content-type", "cache-control", "pragma", "expires"].includes(k.toLowerCase())) passthroughHeaders[k] = v;
  }
  res.status(axRes.status).set(passthroughHeaders).send(axRes.data);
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
  return { proxyEnabled: agents.proxyEnabled, status: r.status, data: r.data };
}

async function forwardRequest(req, res, { baseUrl, stripPrefix = "", keepFullPath = false, requireAuthorization = false, addHeaders = {} }) {
  try {
    if (!requireSharedSecret(req, res)) return;

    if (requireAuthorization && !req.headers.authorization) {
      return res.status(400).json({
        ok: false,
        error: "MISSING_AUTHORIZATION",
        message: "Base44 must send Authorization: Bearer <token> to the proxy so we can forward it.",
      });
    }

    const forwardPath = keepFullPath
      ? req.originalUrl
      : req.originalUrl.replace(new RegExp(`^\\/${stripPrefix}`), "") || "/";
    const targetUrl = `${baseUrl}${forwardPath}`;
    const headers = { ...cleanForwardHeaders(req), ...addHeaders };
    const data = req.method === "GET" || req.method === "HEAD" ? undefined : normalizeBody(headers, req.body);

    const axRes = await axiosForward({ method: req.method, url: targetUrl, headers, data });
    return sendAxiosResponse(res, axRes);
  } catch (e) {
    return res.status(500).json({ ok: false, error: "PROXY_FORWARD_FAILED", ...safeError(e) });
  }
}

app.get("/", (_req, res) => res.status(200).json({ ok: true, service: "c2c-fixie-proxy-clean", message: "proxy alive" }));

app.get("/cd/health", (_req, res) => res.status(200).json({
  ok: true,
  route: "cd",
  cdBaseUrl: CD_BASE_URL,
  hasSharedSecret: !!SHARED_SECRET,
  hasFixieUrl: !!FIXIE_URL,
}));
app.get("/cd/ip", async (_req, res) => {
  try { res.status(200).json({ ok: true, ...(await testOutbound("https://api.ipify.org?format=json")) }); }
  catch (e) { res.status(500).json({ ok: false, error: "OUTBOUND_FETCH_FAILED", ...safeError(e) }); }
});
app.all("/cd/*", (req, res) => forwardRequest(req, res, { baseUrl: CD_BASE_URL, stripPrefix: "cd", requireAuthorization: true }));

app.get("/smartcredit/health", (_req, res) => res.status(200).json({
  ok: true,
  route: "smartcredit",
  smartCreditBaseUrl: SMARTCREDIT_BASE_URL,
  hasSharedSecret: !!SHARED_SECRET,
  hasFixieUrl: !!FIXIE_URL,
}));
app.get("/smartcredit/ip", async (_req, res) => {
  try { res.status(200).json({ ok: true, ...(await testOutbound("https://api.ipify.org?format=json")) }); }
  catch (e) { res.status(500).json({ ok: false, error: "OUTBOUND_FETCH_FAILED", ...safeError(e) }); }
});
app.all("/smartcredit/*", (req, res) => forwardRequest(req, res, { baseUrl: SMARTCREDIT_BASE_URL, stripPrefix: "smartcredit" }));

app.get("/pws/health", (_req, res) => res.status(200).json({
  ok: true,
  route: "pws",
  pwsBaseUrl: PWS_BASE_URL,
  cdBaseUrl: CD_BASE_URL,
  hasSharedSecret: !!SHARED_SECRET,
  hasFixieUrl: !!FIXIE_URL,
}));
app.get("/pws/ip", async (_req, res) => {
  try { res.status(200).json({ ok: true, ...(await testOutbound("https://api.ipify.org?format=json")) }); }
  catch (e) { res.status(500).json({ ok: false, error: "OUTBOUND_FETCH_FAILED", ...safeError(e) }); }
});

// Critical: PWS paths must NOT strip /pws. Base44 calls /pws/login and /pws/customer/credit/3bs.
app.all("/pws/*", (req, res) => forwardRequest(req, res, { baseUrl: PWS_BASE_URL, keepFullPath: true }));

// Critical: OAuth fallback must NOT strip /oauth. Base44 calls /oauth/token.
app.all("/oauth/*", (req, res) => forwardRequest(req, res, { baseUrl: PWS_BASE_URL, keepFullPath: true }));

app.get("/disputedesk/health", (_req, res) => res.status(200).json({
  ok: true,
  route: "disputedesk",
  disputeDeskBaseUrl: DISPUTE_DESK_BASE_URL,
  hasDisputeDeskApiKey: !!DISPUTE_DESK_API_KEY,
  hasSharedSecret: !!SHARED_SECRET,
  hasFixieUrl: !!FIXIE_URL,
}));
app.get("/disputedesk/ip", async (_req, res) => {
  try { res.status(200).json({ ok: true, ...(await testOutbound("https://api.ipify.org?format=json")) }); }
  catch (e) { res.status(500).json({ ok: false, error: "OUTBOUND_FETCH_FAILED", ...safeError(e) }); }
});
app.all("/disputedesk/*", (req, res) => forwardRequest(req, res, {
  baseUrl: DISPUTE_DESK_BASE_URL,
  stripPrefix: "disputedesk",
  addHeaders: DISPUTE_DESK_API_KEY ? { "x-api-key": DISPUTE_DESK_API_KEY, accept: "application/json" } : { accept: "application/json" },
}));

// Dedicated, fail-closed Array sandbox transport. Never route production hosts.
const ARRAY_SANDBOX_SECRET=(process.env.ARRAY_SANDBOX_PROXY_SHARED_SECRET || "").trim();
const arraySandboxMethods = new Map([
  ["/api/user/v2", { GET:["userId"] }],
  ["/api/monitoring/v2", { GET:["userId"] }],
  ["/api/authenticate/v2/usertoken", { POST:[] }],
  ["/api/report/v2", { GET:["reportKey","displayToken"],POST:[],PUT:[] }],
  ["/api/report/v2/pdf", { GET:["reportKey","displayToken"] }],
]);
app.get("/array-sandbox/health", (_req,res)=>{
  const ready=!!FIXIE_URL&&/^[a-f0-9]{64}$/i.test(ARRAY_SANDBOX_SECRET);
  res.set("Cache-Control","no-store").status(ready?200:503).json({ok:ready,environment:"sandbox"});
});
app.all("/array-sandbox/*", async(req,res)=>{
  res.set("Cache-Control","no-store");
  if(!FIXIE_URL||!/^[a-f0-9]{64}$/i.test(ARRAY_SANDBOX_SECRET))
    return res.status(503).json({error:"sandbox_proxy_unavailable"});
  const supplied=String(req.headers["x-array-proxy-secret"]||"");
  if(!/^[a-f0-9]{64}$/i.test(supplied)||
     !require("node:crypto").timingSafeEqual(Buffer.from(supplied),Buffer.from(ARRAY_SANDBOX_SECRET)))
    return res.status(401).json({error:"unauthorized"});
  try {
    const uri=new URL(req.originalUrl,"https://sandbox.array.io");
    const path=uri.pathname.slice("/array-sandbox".length);
    const permitted=arraySandboxMethods.get(path)?.[req.method];
    const entries=[...uri.searchParams.entries()];
    if(uri.origin!=="https://sandbox.array.io"||uri.pathname!=="/array-sandbox"+path||
       !permitted||entries.some(([k,v])=>!permitted.includes(k)||!v||v.length>2048)||
       new Set(entries.map(([k])=>k)).size!==entries.length)
      return res.status(404).json({error:"sandbox_route_unavailable"});
    const server=String(req.headers["x-array-server-token"]||"").trim();
    const user=String(req.headers["x-array-user-token"]||"").trim();
    if((!server&&!user)||(server&&user))return res.status(401).json({error:"sandbox_token_required"});
    const target=new URL(path,"https://sandbox.array.io");
    target.search=uri.search;
    const headers={accept:path.endsWith("/pdf")?"application/pdf":"application/json",
      "content-type":"application/json",...(user?{"x-array-user-token":user}:{"x-array-server-token":server})};
    const {httpsAgent}=buildAgents();
    const out=await axios.request({url:target.href,method:req.method,headers,httpsAgent,proxy:false,
      data:req.method==="GET"?undefined:req.body,timeout:22000,maxRedirects:0,responseType:"arraybuffer",
      maxContentLength:12*1024*1024,maxBodyLength:64*1024,validateStatus:()=>true});
    if(out.status>=300&&out.status<400)return res.status(502).json({error:"sandbox_redirect_refused"});
    for (const [key,value] of Object.entries(out.headers||{})) {
      if (key==="content-type"||/^x-array-(tui|exp|efx)-(error|report-status)$/.test(key))
        res.set(key,value);
    }
    return res.status(out.status).send(out.status===204?undefined:Buffer.from(out.data));
  } catch {
    return res.status(502).json({error:"sandbox_proxy_transport_failed"});
  }
});

app.use((req, res) => res.status(404).json({ ok: false, error: "NOT_FOUND", method: req.method, path: req.originalUrl }));

app.listen(PORT, () => {
  console.log("[proxy] listening", {
    port: PORT,
    cdBaseUrl: CD_BASE_URL,
    smartCreditBaseUrl: SMARTCREDIT_BASE_URL,
    pwsBaseUrl: PWS_BASE_URL,
    disputeDeskBaseUrl: DISPUTE_DESK_BASE_URL,
    hasSharedSecret: !!SHARED_SECRET,
    hasFixieUrl: !!FIXIE_URL,
  });
});
