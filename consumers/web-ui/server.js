const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 8090);
const FALLBACK_ESB_URL = (process.env.ESB_URL || "http://esb:3000").replace(/\/+$/, "");
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const PUBLIC_DIR = path.join(__dirname, "public");
const STATIC_ASSETS = new Map([
  ["/styles.css", { file: "styles.css", contentType: "text/css; charset=utf-8" }],
  ["/login.js", { file: "login.js", contentType: "application/javascript; charset=utf-8" }],
  ["/user.js", { file: "user.js", contentType: "application/javascript; charset=utf-8" }],
  ["/admin.js", { file: "admin.js", contentType: "application/javascript; charset=utf-8" }],
]);

const VALID_ROLES = new Set(["user", "admin"]);
const DEFAULT_NAMES = {
  user: "Nguyễn Văn A",
  admin: "Quản trị viên",
};

let cachedEsbUrl = null;
let cachedEsbAt = 0;

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      cookies[key] = val;
    }
  }
  return cookies;
}

function sanitizeDisplayName(rawName, role) {
  const fallback = DEFAULT_NAMES[role] || "Người dùng";
  if (typeof rawName !== "string") return fallback;
  const trimmed = rawName.trim().slice(0, 60);
  return trimmed || fallback;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const rawRole = cookies.soa_role || "";
  const role = VALID_ROLES.has(rawRole) ? rawRole : null;
  let decodedName = "";
  if (cookies.soa_user) {
    try {
      decodedName = decodeURIComponent(cookies.soa_user);
    } catch {
      decodedName = "";
    }
  }
  const name = role ? sanitizeDisplayName(decodedName, role) : "";
  return { role, name };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
  });
  res.end();
}

function serveHtml(req, res, filename) {
  const filePath = path.join(PUBLIC_DIR, filename);
  try {
    const content = fs.readFileSync(filePath, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : content);
  } catch (err) {
    sendJson(res, 404, { error: `HTML page not found: ${err.message}` });
  }
}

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

async function handleAuthLogin(req, res) {
  let body = {};
  try {
    const buf = await readBody(req);
    if (buf.length > 0) {
      body = JSON.parse(buf.toString("utf8"));
    }
  } catch {
    return sendJson(res, 400, { error: "Payload JSON khong hop le" });
  }

  const role = typeof body.role === "string" ? body.role.trim().toLowerCase() : "";
  if (!VALID_ROLES.has(role)) {
    return sendJson(res, 400, { error: "Vai tro khong hop le (chi chap nhan user hoac admin)" });
  }

  const existing = getSession(req);
  const rawName =
    typeof body.name === "string" && body.name.trim()
      ? body.name
      : role === "user" && existing.role === "user"
        ? existing.name
        : "";
  const displayName = sanitizeDisplayName(rawName, role);
  const redirect = role === "admin" ? "/admin" : "/user";

  return sendJson(
    res,
    200,
    { ok: true, role, name: displayName, redirect },
    {
      "Cache-Control": "no-store",
      "Set-Cookie": [
        `soa_role=${role}; Path=/; SameSite=Lax; Max-Age=86400`,
        `soa_user=${encodeURIComponent(displayName)}; Path=/; SameSite=Lax; Max-Age=86400`,
      ],
    }
  );
}

function handleAuthLogout(req, res) {
  return sendJson(
    res,
    200,
    { ok: true, redirect: "/login" },
    {
      "Cache-Control": "no-store",
      "Set-Cookie": [
        "soa_role=; Path=/; SameSite=Lax; Max-Age=0",
        "soa_user=; Path=/; SameSite=Lax; Max-Age=0",
      ],
    }
  );
}

function handleAuthMe(req, res) {
  const session = getSession(req);
  return sendJson(
    res,
    200,
    {
      authenticated: Boolean(session.role),
      role: session.role,
      name: session.name,
    },
    { "Cache-Control": "no-store" }
  );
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

  if (req.method === "POST" && pathname === "/auth/login") {
    return handleAuthLogin(req, res);
  }
  if (req.method === "POST" && pathname === "/auth/logout") {
    return handleAuthLogout(req, res);
  }
  if (req.method === "GET" && pathname === "/auth/me") {
    return handleAuthMe(req, res);
  }

  if (req.method === "GET" || req.method === "HEAD") {
    const session = getSession(req);

    if (pathname === "/" || pathname === "/index.html") {
      if (session.role === "admin") {
        return sendRedirect(res, "/admin");
      }
      if (session.role === "user") {
        return sendRedirect(res, "/user");
      }
      return serveHtml(req, res, "login.html");
    }

    if (pathname === "/login") {
      return serveHtml(req, res, "login.html");
    }

    if (pathname === "/user") {
      if (session.role !== "user") {
        return sendRedirect(res, "/login?required=user");
      }
      return serveHtml(req, res, "user.html");
    }

    if (pathname === "/admin") {
      if (session.role !== "admin") {
        return sendRedirect(res, "/login?required=admin");
      }
      return serveHtml(req, res, "admin.html");
    }

    if (STATIC_ASSETS.has(pathname)) {
      const asset = STATIC_ASSETS.get(pathname);
      const filePath = path.join(PUBLIC_DIR, asset.file);
      try {
        const content = fs.readFileSync(filePath, "utf8");
        res.writeHead(200, {
          "Content-Type": asset.contentType,
          "Cache-Control": "no-cache",
        });
        res.end(req.method === "HEAD" ? undefined : content);
      } catch (err) {
        sendJson(res, 404, { error: `Static asset not found: ${err.message}` });
      }
      return;
    }
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[web-ui] Consumer Web UI listening on 0.0.0.0:${PORT} (Registry: ${REGISTRY_URL})`);
});
