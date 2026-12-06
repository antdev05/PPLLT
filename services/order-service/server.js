const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const SERVICE_NAME = process.env.SERVICE_NAME || "order-service";
const SERVICE_PORT = Number(process.env.SERVICE_PORT || 5005);
const SERVICE_HOST = process.env.SERVICE_HOST || "order-service";
const PROVIDER_ID = process.env.PROVIDER_ID || SERVICE_HOST;
const SERVICE_PRIORITY = Number(process.env.SERVICE_PRIORITY || 1);
const SERVICE_DESCRIPTION =
  process.env.SERVICE_DESCRIPTION || "Quan ly va luu tru don hang nghiep vu (Order Service)";
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const DB_PATH = process.env.DB_PATH || "/data/orders.db";
const SELF_URL = `http://${SERVICE_HOST}:${SERVICE_PORT}`;

const MAX_RPS = Number(process.env.MAX_RPS || 4);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 6);
const BASE_DELAY_MS = Number(process.env.BASE_DELAY_MS || 15);
const HIGH_LOAD_DELAY_MS = Number(process.env.HIGH_LOAD_DELAY_MS || 200);
const SCALE_GROUP = process.env.SCALE_GROUP || "base";
const WINDOW_MS = 3000;

let db = null;

function initDb() {
  const dir = path.dirname(DB_PATH);
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
  }
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec("PRAGMA synchronous=NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT UNIQUE,
      transaction_id TEXT UNIQUE,
      customer TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      subtotal REAL NOT NULL,
      vat_rate REAL NOT NULL,
      vat_amount REAL NOT NULL,
      service_fee REAL NOT NULL,
      total REAL NOT NULL,
      currency TEXT NOT NULL,
      notification_status TEXT NOT NULL,
      handled_by_provider TEXT NOT NULL,
      created_at TEXT NOT NULL,
      notification_updated_at TEXT
    );
  `);
}

function rowToOrder(row) {
  if (!row) return null;
  const order = {
    orderId: row.order_id,
    transactionId: row.transaction_id || undefined,
    customer: row.customer,
    productId: row.product_id,
    productName: row.product_name,
    quantity: row.quantity,
    unitPrice: row.unit_price,
    subtotal: row.subtotal,
    vatRate: row.vat_rate,
    vatAmount: row.vat_amount,
    serviceFee: row.service_fee,
    total: row.total,
    currency: row.currency,
    notificationStatus: row.notification_status,
    handledByProvider: row.handled_by_provider,
    createdAt: row.created_at,
  };
  if (row.notification_updated_at) {
    order.notificationUpdatedAt = row.notification_updated_at;
  }
  return order;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDbWithRetry(fn, maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn();
    } catch (err) {
      const msg = String(err && err.message ? err.message : "").toLowerCase();
      if ((msg.includes("locked") || msg.includes("busy")) && attempt < maxAttempts) {
        await sleep(25 * attempt);
        continue;
      }
      throw err;
    }
  }
}

const metrics = {
  requestTimestamps: [],
  inFlight: 0,
  totalHandled: 0,
  totalRejected: 0,
  lastOverloadedAt: 0,
  avgLatencyMs: BASE_DELAY_MS,
};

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
    title: "Order Service API",
    version: "1.0.0",
    description: "Dich vu luu tru va quan ly trang thai don hang doc lap voi ESB.",
  },
  servers: [{ url: SELF_URL }],
  protocol: "HTTP/REST",
  format: "JSON",
  paths: {
    "/orders": {
      get: {
        operationId: "listOrders",
        summary: "Lay danh sach don hang",
        responses: {
          "200": {
            description: "Danh sach don hang",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["orders"],
                  properties: {
                    orders: { type: "array", items: { $ref: "#/components/schemas/Order" } },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        operationId: "createOrder",
        summary: "Tao don hang moi (idempotent theo transactionId)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: [
                  "customer",
                  "productId",
                  "productName",
                  "quantity",
                  "unitPrice",
                  "subtotal",
                  "vatRate",
                  "vatAmount",
                  "serviceFee",
                  "total",
                  "currency",
                ],
                properties: {
                  transactionId: { type: "string" },
                  customer: { type: "string" },
                  productId: { type: "string" },
                  productName: { type: "string" },
                  quantity: { type: "integer", minimum: 1 },
                  unitPrice: { type: "number" },
                  subtotal: { type: "number" },
                  vatRate: { type: "number" },
                  vatAmount: { type: "number" },
                  serviceFee: { type: "number" },
                  total: { type: "number" },
                  currency: { type: "string" },
                  notificationStatus: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Don hang da duoc tao",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["order"],
                  properties: {
                    order: { $ref: "#/components/schemas/Order" },
                    idempotentReplay: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/orders/{orderId}/notification": {
      patch: {
        operationId: "updateOrderNotification",
        summary: "Cap nhat trang thai thong bao cua don hang",
        parameters: [
          {
            name: "orderId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["notificationStatus"],
                properties: {
                  notificationStatus: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Da cap nhat trang thai thong bao",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok", "order"],
                  properties: {
                    ok: { type: "boolean" },
                    order: { $ref: "#/components/schemas/Order" },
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
        operationId: "resetOrders",
        summary: "Xoa toan bo don hang demo",
        responses: {
          "200": {
            description: "Da dat lai don hang",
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
  components: {
    schemas: {
      Order: {
        type: "object",
        required: [
          "orderId",
          "customer",
          "productId",
          "productName",
          "quantity",
          "unitPrice",
          "subtotal",
          "vatRate",
          "vatAmount",
          "serviceFee",
          "total",
          "currency",
          "notificationStatus",
          "createdAt",
        ],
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
        storage: "sqlite-shared",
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

    if (req.method === "GET" && pathname === "/orders") {
      const result = await runDbWithRetry(() => {
        const rows = db.prepare("SELECT * FROM orders ORDER BY seq DESC LIMIT 100").all();
        const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM orders").get();
        return {
          orders: rows.map(rowToOrder),
          totalCount: Number(countRow?.cnt || 0),
        };
      });
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/orders") {
      const body = await readJsonBody(req);
      const txId = body.transactionId ? String(body.transactionId).trim() : null;
      if (!body.productId || !body.productName || !Number.isInteger(Number(body.quantity))) {
        return sendJson(res, 400, { error: "productId, productName and integer quantity are required" });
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

        const result = await runDbWithRetry(() => {
          db.exec("BEGIN IMMEDIATE");
          try {
            if (txId) {
              const existingRow = db
                .prepare("SELECT * FROM orders WHERE transaction_id = ?")
                .get(txId);
              if (existingRow) {
                db.exec("COMMIT");
                return { status: 200, payload: { order: rowToOrder(existingRow), idempotentReplay: true } };
              }
            }

            const nextSeqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM orders").get();
            const nextSeq = Number(nextSeqRow?.nextSeq || 1);
            const orderId = `ORD-${String(nextSeq).padStart(4, "0")}`;
            const createdAt = new Date().toISOString();

            db.prepare(`
              INSERT INTO orders (
                seq, order_id, transaction_id, customer, product_id, product_name,
                quantity, unit_price, subtotal, vat_rate, vat_amount, service_fee,
                total, currency, notification_status, handled_by_provider, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              nextSeq,
              orderId,
              txId,
              String(body.customer || "Khach le"),
              String(body.productId),
              String(body.productName),
              Number(body.quantity),
              Number(body.unitPrice || 0),
              Number(body.subtotal || 0),
              Number(body.vatRate || 0),
              Number(body.vatAmount || 0),
              Number(body.serviceFee || 0),
              Number(body.total || 0),
              String(body.currency || "VND"),
              String(body.notificationStatus || "PENDING"),
              PROVIDER_ID,
              createdAt
            );

            const insertedRow = db.prepare("SELECT * FROM orders WHERE order_id = ?").get(orderId);
            db.exec("COMMIT");
            return { status: 201, payload: { order: rowToOrder(insertedRow) } };
          } catch (err) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // ignore rollback errors
            }
            throw err;
          }
        });

        return sendJson(res, result.status, result.payload, {
          "X-Provider-Load": admit.loadPercent,
          "X-Provider-Rps": admit.currentRps,
        });
      } finally {
        finishAdmittedRequest(startedAt);
      }
    }

    if (
      req.method === "PATCH" &&
      pathname.startsWith("/orders/") &&
      pathname.endsWith("/notification")
    ) {
      const rawId = pathname.slice("/orders/".length, -"/notification".length);
      const orderId = decodeURIComponent(rawId);
      const body = await readJsonBody(req);
      if (!body.notificationStatus) {
        return sendJson(res, 400, { error: "notificationStatus is required" });
      }

      const updated = await runDbWithRetry(() => {
        const existing = db.prepare("SELECT * FROM orders WHERE order_id = ?").get(orderId);
        if (!existing) return null;
        const updatedAt = new Date().toISOString();
        db.prepare(
          "UPDATE orders SET notification_status = ?, notification_updated_at = ? WHERE order_id = ?"
        ).run(String(body.notificationStatus), updatedAt, orderId);
        const refreshed = db.prepare("SELECT * FROM orders WHERE order_id = ?").get(orderId);
        return rowToOrder(refreshed);
      });

      if (!updated) {
        return sendJson(res, 404, { error: `Order '${orderId}' not found` });
      }
      return sendJson(res, 200, { ok: true, order: updated });
    }

    if (req.method === "POST" && pathname === "/reset") {
      resetMetrics();
      await runDbWithRetry(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec("DELETE FROM orders");
          db.exec("DELETE FROM sqlite_sequence WHERE name='orders'");
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore rollback errors
          }
          throw err;
        }
      });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/reset-metrics") {
      resetMetrics();
      return sendJson(res, 200, { ok: true, providerId: PROVIDER_ID });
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

initDb();

server.listen(SERVICE_PORT, "0.0.0.0", () => {
  console.log(`[${PROVIDER_ID}] Order Service listening on 0.0.0.0:${SERVICE_PORT} (SQLite: ${DB_PATH})`);
  startHeartbeat();
});
