const http = require("node:http");

const SERVICE_NAME = process.env.SERVICE_NAME || "notification-service";
const SERVICE_PORT = Number(process.env.SERVICE_PORT || 5003);
const SERVICE_HOST = process.env.SERVICE_HOST || "notification-service";
const PROVIDER_ID = process.env.PROVIDER_ID || SERVICE_HOST;
const SERVICE_PRIORITY = Number(process.env.SERVICE_PRIORITY || 1);
const SERVICE_DESCRIPTION =
  process.env.SERVICE_DESCRIPTION || `Gui thong bao xac nhan don hang (port ${SERVICE_PORT})`;
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const SELF_URL = `http://${SERVICE_HOST}:${SERVICE_PORT}`;

const MAX_RPS = Number(process.env.MAX_RPS || 4);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 6);
const BASE_DELAY_MS = Number(process.env.BASE_DELAY_MS || 15);
const HIGH_LOAD_DELAY_MS = Number(process.env.HIGH_LOAD_DELAY_MS || 200);
const SCALE_GROUP = process.env.SCALE_GROUP || "base";
const WINDOW_MS = 3000;

const logs = [];
const MAX_LOGS = 50;

const metrics = {
  requestTimestamps: [],
  inFlight: 0,
  totalHandled: 0,
  totalRejected: 0,
  lastOverloadedAt: 0,
  avgLatencyMs: BASE_DELAY_MS,
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneTimestamps(now) {
  const cutoff = now - WINDOW_MS;
  while (metrics.requestTimestamps.length > 0 && metrics.requestTimestamps[0] < cutoff) {
    metrics.requestTimestamps.shift();
  }
}

function getTelemetry() {
  const now = Date.now();
  pruneTimestamps(now);
  const currentRps = Number((metrics.requestTimestamps.length / (WINDOW_MS / 1000)).toFixed(1));
  const rpsRatio = MAX_RPS > 0 ? currentRps / MAX_RPS : 0;
  const concRatio = MAX_CONCURRENT > 0 ? metrics.inFlight / MAX_CONCURRENT : 0;
  const loadPercent = Math.min(150, Math.round(Math.max(rpsRatio, concRatio) * 100));
  const overloaded = now - metrics.lastOverloadedAt < 3500 || loadPercent >= 100;
  return {
    inFlight: metrics.inFlight,
    maxConcurrent: MAX_CONCURRENT,
    currentRps,
    maxRps: MAX_RPS,
    loadPercent,
    overloaded,
    totalHandled: metrics.totalHandled,
    totalRejected: metrics.totalRejected,
    avgLatencyMs: Number(metrics.avgLatencyMs.toFixed(1)),
  };
}

function resetMetrics() {
  metrics.requestTimestamps.length = 0;
  metrics.totalHandled = 0;
  metrics.totalRejected = 0;
  metrics.lastOverloadedAt = 0;
  metrics.avgLatencyMs = BASE_DELAY_MS;
}

function tryAdmitRequest() {
  const now = Date.now();
  pruneTimestamps(now);
  const maxWindowRequests = Math.max(1, Math.round(MAX_RPS * (WINDOW_MS / 1000)));
  const currentRps = Number((metrics.requestTimestamps.length / (WINDOW_MS / 1000)).toFixed(1));
  if (metrics.inFlight >= MAX_CONCURRENT || metrics.requestTimestamps.length >= maxWindowRequests) {
    metrics.totalRejected += 1;
    metrics.lastOverloadedAt = now;
    return {
      admitted: false,
      payload: {
        error: "Service overloaded (vuot nguong tai container)",
        overloaded: true,
        providerId: PROVIDER_ID,
        currentRps,
        maxRps: MAX_RPS,
        inFlight: metrics.inFlight,
        maxConcurrent: MAX_CONCURRENT,
      },
      loadPercent: 100,
      currentRps,
    };
  }
  metrics.requestTimestamps.push(now);
  metrics.inFlight += 1;
  metrics.totalHandled += 1;
  const newRps = metrics.requestTimestamps.length / (WINDOW_MS / 1000);
  const util = Math.max(
    MAX_CONCURRENT > 0 ? metrics.inFlight / MAX_CONCURRENT : 0,
    MAX_RPS > 0 ? newRps / MAX_RPS : 0
  );
  const delayMs =
    util < 0.5
      ? BASE_DELAY_MS
      : BASE_DELAY_MS + Math.round(Math.min(1, (util - 0.5) * 2) * HIGH_LOAD_DELAY_MS);
  return {
    admitted: true,
    delayMs,
    loadPercent: Math.min(150, Math.round(util * 100)),
    currentRps: Number(newRps.toFixed(1)),
  };
}

function finishAdmittedRequest(startedAt) {
  const elapsedMs = Math.max(0, Date.now() - startedAt);
  metrics.inFlight = Math.max(0, metrics.inFlight - 1);
  metrics.avgLatencyMs = 0.7 * metrics.avgLatencyMs + 0.3 * elapsedMs;
}

const CONTRACT = {
  openapi: "3.0.3",
  info: {
    title: "Notification Service API",
    version: "2.0.0",
    description: "Gui va luu lich su thong bao xac nhan don hang co tinh idempotent theo orderId.",
  },
  servers: [{ url: SELF_URL }],
  protocol: "HTTP/REST",
  format: "JSON",
  paths: {
    "/notify": {
      post: {
        operationId: "sendNotification",
        summary: "Gui thong bao don hang (idempotent theo orderId)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["orderId", "customer", "message"],
                properties: {
                  orderId: { type: "string" },
                  transactionId: { type: "string" },
                  customer: { type: "string" },
                  message: { type: "string" },
                  total: { type: "number" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Thong bao da duoc gui hoac phat lai idempotent",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok", "notification"],
                  properties: {
                    ok: { type: "boolean" },
                    notification: { type: "object" },
                    idempotentReplay: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/logs": {
      get: {
        operationId: "listNotifications",
        summary: "Lay lich su thong bao da gui",
        responses: {
          "200": {
            description: "Danh sach thong bao",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["port", "notifications"],
                  properties: {
                    providerId: { type: "string" },
                    port: { type: "integer" },
                    notifications: { type: "array" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/reset": {
      post: {
        operationId: "resetNotifications",
        summary: "Xoa lich su thong bao demo",
        responses: {
          "200": {
            description: "Da dat lai lich su thong bao",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok"],
                },
              },
            },
          },
        },
      },
    },
  },
};

function sendJson(res, statusCode, data, extraHeaders = null) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "X-Provider-Id": PROVIDER_ID,
  };
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers[k] = String(v);
    }
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(data, null, 2));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function registerService() {
  const res = await fetch(`${REGISTRY_URL}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: PROVIDER_ID,
      name: SERVICE_NAME,
      url: SELF_URL,
      priority: SERVICE_PRIORITY,
      language: "Node.js 22",
      format: "JSON",
      description: SERVICE_DESCRIPTION,
      metadata: {
        channel: "in-app",
        port: SERVICE_PORT,
        idempotent: true,
        tier: "core",
        scaleGroup: SCALE_GROUP,
        maxRps: MAX_RPS,
        maxConcurrent: MAX_CONCURRENT,
      },
      telemetry: getTelemetry(),
      contract: CONTRACT,
    }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) {
    throw new Error(`Registry HTTP ${res.status}`);
  }
}

async function deregisterService() {
  try {
    const encodedUrl = encodeURIComponent(SELF_URL);
    await fetch(`${REGISTRY_URL}/register/${encodeURIComponent(PROVIDER_ID)}?url=${encodedUrl}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(2000),
    });
    console.log(`[${PROVIDER_ID}] Deregistered from registry`);
  } catch (err) {
    console.log(`[${PROVIDER_ID}] Deregister skipped: ${err.message}`);
  }
}

let hbTimer = null;

function startHeartbeat() {
  let registeredOnce = false;
  const tick = async () => {
    try {
      await registerService();
      if (!registeredOnce) {
        console.log(`[${PROVIDER_ID}] Registered at ${REGISTRY_URL} as ${SELF_URL}`);
        registeredOnce = true;
      }
      hbTimer = setTimeout(tick, 2000);
    } catch (err) {
      console.log(`[${PROVIDER_ID}] Registry registration failed: ${err.message}`);
      hbTimer = setTimeout(tick, 1500);
    }
  };
  tick();
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname;

  try {
    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        status: "UP",
        service: SERVICE_NAME,
        providerId: PROVIDER_ID,
        port: SERVICE_PORT,
        telemetry: getTelemetry(),
      });
    }
    if (req.method === "GET" && (pathname === "/contract" || pathname === "/openapi.json")) {
      return sendJson(res, 200, CONTRACT);
    }
    if (req.method === "GET" && pathname === "/logs") {
      return sendJson(res, 200, {
        providerId: PROVIDER_ID,
        port: SERVICE_PORT,
        notifications: logs,
      });
    }
    if (req.method === "POST" && pathname === "/reset") {
      logs.length = 0;
      resetMetrics();
      return sendJson(res, 200, { ok: true, providerId: PROVIDER_ID, port: SERVICE_PORT });
    }
    if (req.method === "POST" && pathname === "/reset-metrics") {
      resetMetrics();
      return sendJson(res, 200, { ok: true, providerId: PROVIDER_ID });
    }
    if (req.method === "POST" && pathname === "/notify") {
      const body = await readJsonBody(req);
      if (!body.orderId || !body.customer || !body.message) {
        return sendJson(res, 400, { error: "orderId, customer, and message are required" });
      }
      const orderId = String(body.orderId);
      const txId = body.transactionId ? String(body.transactionId) : null;
      const existing = logs.find(
        (n) => n.orderId === orderId || (txId && n.transactionId && n.transactionId === txId)
      );
      if (existing) {
        return sendJson(res, 200, {
          ok: true,
          notification: existing,
          idempotentReplay: true,
        });
      }

      const admit = tryAdmitRequest();
      if (!admit.admitted) {
        return sendJson(res, 503, admit.payload, {
          "X-Provider-Overloaded": "true",
          "X-Provider-Load": "100",
        });
      }

      const startedAt = Date.now();
      try {
        if (admit.delayMs > 0) {
          await sleep(admit.delayMs);
        }
        const entry = {
          id: `NTF-${Date.now().toString(36).toUpperCase()}`,
          orderId,
          transactionId: txId || undefined,
          customer: String(body.customer),
          message: String(body.message),
          total: Number(body.total || 0),
          handledByProvider: PROVIDER_ID,
          handledByPort: SERVICE_PORT,
          timestamp: new Date().toISOString(),
        };
        logs.unshift(entry);
        if (logs.length > MAX_LOGS) logs.length = MAX_LOGS;
        console.log(`[${PROVIDER_ID}:${SERVICE_PORT}] Sent notification ${entry.id} for ${entry.orderId}`);
        return sendJson(
          res,
          200,
          { ok: true, notification: entry },
          { "X-Provider-Load": admit.loadPercent, "X-Provider-Rps": admit.currentRps }
        );
      } finally {
        finishAdmittedRequest(startedAt);
      }
    }
    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 400, { error: err.message || "Bad request" });
  }
});

async function shutdown(sig) {
  console.log(`[${PROVIDER_ID}] Received ${sig}, shutting down...`);
  if (hbTimer) clearTimeout(hbTimer);
  await deregisterService();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(SERVICE_PORT, "0.0.0.0", () => {
  console.log(`[${PROVIDER_ID}] Listening on 0.0.0.0:${SERVICE_PORT}`);
  startHeartbeat();
});
