const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 8090);
const FALLBACK_ESB_URL = (process.env.ESB_URL || "http://esb:3000").replace(/\/+$/, "");
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const INDEX_PATH = path.join(__dirname, "public", "index.html");

let cachedEsbUrl = null;
let cachedEsbAt = 0;

async function resolveEsbUrl() {
  const now = Date.now();
  if (cachedEsbUrl && now - cachedEsbAt < 2000) {
    return cachedEsbUrl;
  }
  try {
    const res = await fetch(`${REGISTRY_URL}/discover/esb-gateway`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.url) {
        cachedEsbUrl = String(data.url).replace(/\/+$/, "");
        cachedEsbAt = now;
        return cachedEsbUrl;
      }
    }
  } catch {
    // Fallback to configured ESB_URL if registry discovery temporarily unavailable
  }
  return FALLBACK_ESB_URL;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function proxyRequest(req, res, targetBase, stripPrefix) {
  const suffix = req.url.slice(stripPrefix.length) || "/";
  const targetUrl = `${targetBase}${suffix}`;
  try {
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const headers = {};
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    if (req.headers["x-soa-debug"]) headers["x-soa-debug"] = req.headers["x-soa-debug"];
    if (req.headers["idempotency-key"]) headers["idempotency-key"] = req.headers["idempotency-key"];

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: body && body.length > 0 ? body : undefined,
      signal: AbortSignal.timeout(6000),
    });
    const text = await upstream.text();
    const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
    res.writeHead(upstream.status, { "Content-Type": contentType });
    res.end(text);
  } catch (err) {
    res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `Proxy error to ${targetUrl}: ${err.message}` }));
  }
}

async function handleWsdlProxy(req, res, providerId) {
  try {
    const regRes = await fetch(`${REGISTRY_URL}/services`, { signal: AbortSignal.timeout(3000) });
    if (!regRes.ok) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: `Registry HTTP ${regRes.status}` }));
      return;
    }
    const regData = await regRes.json();
    const svc = (regData.services || []).find(
      (s) => s.providerId === providerId || s.name === providerId
    );
    if (!svc) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: `Provider '${providerId}' not found` }));
      return;
    }
    const wsdlUrl = svc.wsdlUrl || svc.contract?.wsdlUrl;
    if (!wsdlUrl) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: `Provider '${providerId}' does not expose WSDL` }));
      return;
    }
    const wsdlRes = await fetch(wsdlUrl, { signal: AbortSignal.timeout(3000) });
    const xml = await wsdlRes.text();
    res.writeHead(wsdlRes.status, { "Content-Type": "application/xml; charset=utf-8" });
    res.end(xml);
  } catch (err) {
    res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `WSDL proxy error: ${err.message}` }));
  }
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname;

  if (pathname === "/esb" || pathname.startsWith("/esb/")) {
    const esbUrl = await resolveEsbUrl();
    return proxyRequest(req, res, esbUrl, "/esb");
  }
  if (pathname === "/registry" || pathname.startsWith("/registry/")) {
    return proxyRequest(req, res, REGISTRY_URL, "/registry");
  }
  if (req.method === "GET" && pathname.startsWith("/wsdl/")) {
    const providerId = decodeURIComponent(pathname.slice("/wsdl/".length));
    return handleWsdlProxy(req, res, providerId);
  }
  if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/" || pathname === "/index.html")) {
    const html = fs.readFileSync(INDEX_PATH, "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : html);
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[web-ui] Consumer Web UI listening on 0.0.0.0:${PORT} (Registry: ${REGISTRY_URL})`);
});
