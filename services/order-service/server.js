const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const SERVICE_NAME = process.env.SERVICE_NAME || "order-service";
const SERVICE_PORT = Number(process.env.SERVICE_PORT || 5005);
const SERVICE_HOST = process.env.SERVICE_HOST || "order-service";
const PROVIDER_ID = process.env.PROVIDER_ID || SERVICE_HOST;
const SERVICE_PRIORITY = Number(process.env.SERVICE_PRIORITY || 1);
const SERVICE_DESCRIPTION =
  process.env.SERVICE_DESCRIPTION || "Dich vu dat hang tron goi - Composite (kho, gia, luu don, thong bao, Saga/Outbox)";
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const ESB_URL = (process.env.ESB_URL || "http://esb:3000").replace(/\/+$/, "");
const DB_PATH = process.env.DB_PATH || "/data/orders.db";
const SELF_URL = `http://${SERVICE_HOST}:${SERVICE_PORT}`;

const MAX_RPS = Number(process.env.MAX_RPS || 4);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 6);
const BASE_DELAY_MS = Number(process.env.BASE_DELAY_MS || 15);
const HIGH_LOAD_DELAY_MS = Number(process.env.HIGH_LOAD_DELAY_MS || 200);
const SCALE_GROUP = process.env.SCALE_GROUP || "base";
const WINDOW_MS = 3000;

let db = null;
const completedDebugByTx = new Map();
const MAX_DEBUG_CACHE = 200;
const esbCache = { url: ESB_URL, expiresAt: 0 };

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

    CREATE TABLE IF NOT EXISTS saga_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id TEXT UNIQUE NOT NULL,
      order_id TEXT,
      product_id TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      customer TEXT NOT NULL,
      total REAL,
      status TEXT NOT NULL,
      failed_step TEXT,
      error TEXT,
      compensation_detail TEXT,
      compensated_at TEXT,
      notification_status TEXT,
      notification_delivered_at TEXT,
      notification_provider TEXT,
      pricing_provider TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS compensation_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id TEXT UNIQUE NOT NULL,
      product_id TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_attempt_at TEXT,
      queued_at TEXT NOT NULL,
      locked_until INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS notification_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT UNIQUE NOT NULL,
      transaction_id TEXT NOT NULL,
      customer TEXT NOT NULL,
      message TEXT NOT NULL,
      total REAL NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_attempt_at TEXT,
      queued_at TEXT NOT NULL,
      locked_until INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function setCompletedDebug(txId, debugMeta) {
  if (!txId || !debugMeta) return;
  if (!completedDebugByTx.has(txId) && completedDebugByTx.size >= MAX_DEBUG_CACHE) {
    const oldest = completedDebugByTx.keys().next().value;
    if (oldest !== undefined) completedDebugByTx.delete(oldest);
  }
  completedDebugByTx.set(txId, debugMeta);
}

function rowToSagaEntry(row) {
  if (!row) return null;
  const entry = {
    transactionId: row.transaction_id,
    productId: row.product_id,
    quantity: row.quantity,
    customer: row.customer,
    status: row.status,
    createdAt: row.created_at,
  };
  if (row.order_id) entry.orderId = row.order_id;
  if (row.total !== null && row.total !== undefined) entry.total = row.total;
  if (row.failed_step) entry.failedStep = row.failed_step;
  if (row.error) entry.error = row.error;
  if (row.compensation_detail) entry.compensationDetail = row.compensation_detail;
  if (row.compensated_at) entry.compensatedAt = row.compensated_at;
  if (row.notification_status) entry.notificationStatus = row.notification_status;
  if (row.notification_delivered_at) entry.notificationDeliveredAt = row.notification_delivered_at;
  if (row.notification_provider) entry.notificationProvider = row.notification_provider;
  if (row.pricing_provider) entry.pricingProvider = row.pricing_provider;
  return entry;
}

function rowToCompensationJob(row) {
  if (!row) return null;
  return {
    transactionId: row.transaction_id,
    productId: row.product_id,
    quantity: row.quantity,
    attempts: row.attempts,
    lastError: row.last_error || undefined,
    lastAttemptAt: row.last_attempt_at || undefined,
    queuedAt: row.queued_at,
  };
}

function rowToOutboxJob(row) {
  if (!row) return null;
  return {
    orderId: row.order_id,
    transactionId: row.transaction_id,
    customer: row.customer,
    message: row.message,
    total: row.total,
    attempts: row.attempts,
    lastError: row.last_error || undefined,
    lastAttemptAt: row.last_attempt_at || undefined,
    queuedAt: row.queued_at,
  };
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
    title: "Composite Order Service API",
    version: "2.0.0",
    description:
      "Dich vu dat hang tron goi (Coarse-grained Composite Service): dong goi giu kho, tinh gia, luu don, gui thong bao, Idempotency, Saga va Outbox.",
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
        summary: "Dat hang tron goi trong 1 endpoint (kho, tinh gia, luu don, thong bao, Saga/Outbox)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["productId", "quantity"],
                properties: {
                  transactionId: { type: "string" },
                  customer: { type: "string" },
                  productId: { type: "string" },
                  quantity: { type: "integer", minimum: 1 },
                  pricingPolicy: { type: "string" },
                  maxFee: { type: "number" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Don hang dat thanh cong",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["transactionId", "order", "notificationStatus"],
                  properties: {
                    transactionId: { type: "string" },
                    order: { $ref: "#/components/schemas/Order" },
                    notificationStatus: { type: "string" },
                    idempotentReplay: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/transactions": {
      get: {
        operationId: "listTransactions",
        summary: "Lay nhat ky giao dich Saga va hang doi bu tru/Outbox",
        responses: {
          "200": {
            description: "Danh sach giao dich Saga va hang doi",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["transactions", "compensationQueue", "notificationOutbox"],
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
        composite: true,
        sagaOrchestrator: true,
        outbox: true,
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
let workersTimer = null;

function isDebugRequested(req, parsedUrl) {
  const hdr = String(req.headers["x-soa-debug"] || "").toLowerCase();
  const qry = String(parsedUrl.searchParams.get("debug") || "").toLowerCase();
  return hdr === "true" || hdr === "1" || qry === "true" || qry === "1";
}

async function resolveEsbUrl() {
  const now = Date.now();
  if (esbCache.url && now < esbCache.expiresAt) {
    return esbCache.url;
  }
  try {
    const res = await fetch(`${REGISTRY_URL}/discover/esb-gateway`, {
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.url) {
        esbCache.url = String(data.url).replace(/\/+$/, "");
        esbCache.expiresAt = now + 5000;
        return esbCache.url;
      }
    }
  } catch {
    // fallback to ESB_URL
  }
  esbCache.url = ESB_URL;
  esbCache.expiresAt = now + 2000;
  return esbCache.url;
}

async function invokeViaEsb(service, operationId, payload = null, options = {}) {
  const esbUrl = await resolveEsbUrl();
  const body = {
    service,
    operationId,
    payload,
    ...(options.criteria ? { criteria: options.criteria } : {}),
    ...(options.pricingPolicy ? { pricingPolicy: options.pricingPolicy } : {}),
    ...(options.maxFee !== undefined ? { maxFee: options.maxFee } : {}),
    ...(options.pathParams ? { pathParams: options.pathParams } : {}),
  };

  const res = await fetch(`${esbUrl}/bus/invoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(options.timeoutMs || 8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    const err = new Error(data.error || `ESB bus HTTP ${res.status}`);
    err.statusCode = data.statusCode || res.status || 502;
    err.noFailover = Boolean(data.noFailover);
    err.overloaded = Boolean(data.overloaded || err.statusCode === 503);
    err.durationMs = data.durationMs || 0;
    err.service = data.service || null;
    err.criteria = data.criteria || null;
    throw err;
  }
  return data;
}

async function compensateInventory(transactionId, productId, quantity, maxAttempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await invokeViaEsb("inventory-service", "restockInventory", {
        productId,
        quantity,
        transactionId,
      });
      return {
        ok: true,
        attempts: attempt,
        providerId: res.service?.providerId || "inventory-service",
        result: res.data,
      };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await sleep(attempt * 150);
      }
    }
  }
  return {
    ok: false,
    attempts: maxAttempts,
    error: lastError ? lastError.message : "Restock failed",
  };
}

function upsertSagaLedger(entry) {
  db.prepare(`
    INSERT INTO saga_ledger (
      transaction_id, order_id, product_id, quantity, customer, total, status,
      failed_step, error, compensation_detail, compensated_at,
      notification_status, notification_delivered_at, notification_provider,
      pricing_provider, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(transaction_id) DO UPDATE SET
      order_id = COALESCE(excluded.order_id, saga_ledger.order_id),
      total = COALESCE(excluded.total, saga_ledger.total),
      status = excluded.status,
      failed_step = excluded.failed_step,
      error = excluded.error,
      compensation_detail = excluded.compensation_detail,
      compensated_at = excluded.compensated_at,
      notification_status = COALESCE(excluded.notification_status, saga_ledger.notification_status),
      notification_delivered_at = COALESCE(excluded.notification_delivered_at, saga_ledger.notification_delivered_at),
      notification_provider = COALESCE(excluded.notification_provider, saga_ledger.notification_provider),
      pricing_provider = COALESCE(excluded.pricing_provider, saga_ledger.pricing_provider)
  `).run(
    entry.transactionId,
    entry.orderId || null,
    entry.productId,
    Number(entry.quantity),
    entry.customer,
    entry.total !== undefined && entry.total !== null ? Number(entry.total) : null,
    entry.status,
    entry.failedStep || null,
    entry.error || null,
    entry.compensationDetail || null,
    entry.compensatedAt || null,
    entry.notificationStatus || null,
    entry.notificationDeliveredAt || null,
    entry.notificationProvider || null,
    entry.pricingProvider || null,
    entry.createdAt
  );
}

function enqueueCompensationJob(job) {
  db.prepare(`
    INSERT INTO compensation_queue (
      transaction_id, product_id, quantity, attempts, last_error, queued_at, locked_until
    ) VALUES (?, ?, ?, 0, ?, ?, 0)
    ON CONFLICT(transaction_id) DO NOTHING
  `).run(job.transactionId, job.productId, Number(job.quantity), job.lastError || null, job.queuedAt);
}

function enqueueOutboxJob(job) {
  db.prepare(`
    INSERT INTO notification_outbox (
      order_id, transaction_id, customer, message, total, attempts, last_error, queued_at, locked_until
    ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0)
    ON CONFLICT(order_id) DO NOTHING
  `).run(
    job.orderId,
    job.transactionId,
    job.customer,
    job.message,
    Number(job.total || 0),
    job.lastError || null,
    job.queuedAt
  );
}

async function processCompensationQueue() {
  const nowMs = Date.now();
  const lockUntil = nowMs + 15000;
  const jobs = await runDbWithRetry(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const due = db
        .prepare("SELECT * FROM compensation_queue WHERE locked_until <= ? ORDER BY id ASC LIMIT 5")
        .all(nowMs);
      for (const row of due) {
        db.prepare("UPDATE compensation_queue SET locked_until = ? WHERE id = ?").run(lockUntil, row.id);
      }
      db.exec("COMMIT");
      return due;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  });

  for (const job of jobs) {
    const attemptAt = new Date().toISOString();
    try {
      const res = await invokeViaEsb("inventory-service", "restockInventory", {
        productId: job.product_id,
        quantity: job.quantity,
        transactionId: job.transaction_id,
      });
      const providerId = res.service?.providerId || "inventory-service";
      await runDbWithRetry(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM compensation_queue WHERE id = ?").run(job.id);
          db.prepare(
            "UPDATE saga_ledger SET status = ?, compensated_at = ?, compensation_detail = ? WHERE transaction_id = ?"
          ).run(
            "COMPENSATED_ASYNC",
            attemptAt,
            `Async restock succeeded via ${providerId}`,
            job.transaction_id
          );
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
      });
      console.log(`[${PROVIDER_ID}] Async compensation succeeded for ${job.transaction_id} via ${providerId}`);
    } catch (err) {
      await runDbWithRetry(() => {
        db.prepare(
          "UPDATE compensation_queue SET attempts = attempts + 1, last_error = ?, last_attempt_at = ?, locked_until = 0 WHERE id = ?"
        ).run(err.message, attemptAt, job.id);
      }).catch(() => {});
    }
  }
}

async function processNotificationOutbox() {
  const nowMs = Date.now();
  const lockUntil = nowMs + 15000;
  const jobs = await runDbWithRetry(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const due = db
        .prepare("SELECT * FROM notification_outbox WHERE locked_until <= ? ORDER BY id ASC LIMIT 8")
        .all(nowMs);
      for (const row of due) {
        db.prepare("UPDATE notification_outbox SET locked_until = ? WHERE id = ?").run(lockUntil, row.id);
      }
      db.exec("COMMIT");
      return due;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  });

  for (const job of jobs) {
    const attemptAt = new Date().toISOString();
    try {
      const ntfRes = await invokeViaEsb("notification-service", "sendNotification", {
        orderId: job.order_id,
        transactionId: job.transaction_id,
        customer: job.customer,
        message: job.message,
        total: job.total,
      });
      const providerId = ntfRes.service?.providerId || "notification-service";
      await runDbWithRetry(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM notification_outbox WHERE id = ?").run(job.id);
          db.prepare(
            "UPDATE orders SET notification_status = ?, notification_updated_at = ? WHERE order_id = ?"
          ).run("SENT_ON_RETRY", attemptAt, job.order_id);
          db.prepare(
            "UPDATE saga_ledger SET notification_status = ?, notification_delivered_at = ?, notification_provider = ? WHERE transaction_id = ?"
          ).run("SENT_ON_RETRY", attemptAt, providerId, job.transaction_id);
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
      });
      console.log(`[${PROVIDER_ID}] Outbox delivered notification for ${job.order_id} via ${providerId}`);
    } catch (err) {
      await runDbWithRetry(() => {
        db.prepare(
          "UPDATE notification_outbox SET attempts = attempts + 1, last_error = ?, last_attempt_at = ?, locked_until = 0 WHERE id = ?"
        ).run(err.message, attemptAt, job.id);
      }).catch(() => {});
    }
  }
}

function startBackgroundTasks() {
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

  workersTimer = setInterval(() => {
    processCompensationQueue().catch(() => {});
    processNotificationOutbox().catch(() => {});
  }, 5000);
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;
  const debug = isDebugRequested(req, parsedUrl);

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

    if (req.method === "GET" && pathname === "/transactions") {
      const result = await runDbWithRetry(() => {
        const txRows = db.prepare("SELECT * FROM saga_ledger ORDER BY id DESC LIMIT 200").all();
        const compRows = db.prepare("SELECT * FROM compensation_queue ORDER BY id ASC").all();
        const outboxRows = db.prepare("SELECT * FROM notification_outbox ORDER BY id ASC").all();
        return {
          transactions: txRows.map(rowToSagaEntry),
          compensationQueue: compRows.map(rowToCompensationJob),
          notificationOutbox: outboxRows.map(rowToOutboxJob),
        };
      });
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/orders") {
      const body = await readJsonBody(req);
      const productId = typeof body.productId === "string" ? body.productId.trim() : "";
      const quantity = Number(body.quantity);
      const customer =
        typeof body.customer === "string" && body.customer.trim()
          ? body.customer.trim()
          : "Khach le";
      const pricingPolicy = body.pricingPolicy || "priority";

      if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
        return sendJson(
          res,
          400,
          { error: "productId and positive integer quantity are required" },
          { "X-Order-Workflow-Handled": "true" }
        );
      }

      const headerKey =
        typeof req.headers["idempotency-key"] === "string"
          ? req.headers["idempotency-key"].trim()
          : "";
      const bodyKey = typeof body.transactionId === "string" ? body.transactionId.trim() : "";
      const txId = headerKey || bodyKey || `TX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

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

        // Step 0: Idempotency check in shared SQLite WAL
        const existingOrder = await runDbWithRetry(() => {
          const row = db.prepare("SELECT * FROM orders WHERE transaction_id = ?").get(txId);
          return rowToOrder(row);
        });
        if (existingOrder) {
          const cachedDebug = completedDebugByTx.get(txId);
          const replayPayload = {
            transactionId: txId,
            order: existingOrder,
            notificationStatus: existingOrder.notificationStatus,
            idempotentReplay: true,
          };
          if (debug) {
            replayPayload._debug = {
              ...(cachedDebug || { pricingPolicy, sagaStatus: "COMMITTED", trace: [] }),
              idempotentReplay: true,
            };
          }
          return sendJson(res, 200, replayPayload, {
            "X-Provider-Load": admit.loadPercent,
            "X-Provider-Rps": admit.currentRps,
          });
        }

        const trace = [];

        // Step 1: Reserve inventory via ESB mediation bus
        let reserved;
        try {
          const invRes = await invokeViaEsb("inventory-service", "reserveStock", {
            productId,
            quantity,
            transactionId: txId,
          });
          reserved = invRes.data;
          trace.push({
            step: 1,
            service: "inventory-service",
            providerId: invRes.service?.providerId || "inventory-service",
            priority: invRes.service?.priority,
            operation: "reserveStock",
            action: `${invRes.binding?.method || "POST"} ${invRes.binding?.resolvedPath || "/reserve"}`,
            discoveredUrl: invRes.service?.url,
            language: invRes.service?.language,
            format: invRes.service?.format || "JSON",
            status: "OK",
            durationMs: invRes.durationMs,
            detail: `Giu ${quantity} x ${reserved.productName} (ton con: ${reserved.remainingStock})`,
          });
        } catch (err) {
          if (err.noFailover && err.service) {
            trace.push({
              step: 1,
              service: "inventory-service",
              providerId: err.service.providerId || "inventory-service",
              priority: err.service.priority,
              operation: "reserveStock",
              action: "POST /reserve",
              discoveredUrl: err.service.url,
              language: err.service.language,
              format: "JSON",
              status: "FAILED",
              durationMs: err.durationMs,
              detail: err.message,
            });
            return sendJson(
              res,
              err.statusCode || 400,
              {
                transactionId: txId,
                error: err.message,
                ...(debug ? { _debug: { trace } } : {}),
              },
              { "X-Order-Workflow-Handled": "true" }
            );
          }
          return sendJson(
            res,
            503,
            {
              transactionId: txId,
              error: `Inventory step failed: ${err.message}`,
              overloaded: Boolean(err.overloaded || err.statusCode === 503),
              ...(debug ? { _debug: { trace } } : {}),
            },
            { "X-Order-Workflow-Handled": "true" }
          );
        }

        // Step 2: Contract-driven Dynamic Pricing via ESB mediation bus
        let pricingRes;
        try {
          pricingRes = await invokeViaEsb(
            "pricing-service",
            "calculatePrice",
            { unitPrice: reserved.unitPrice, quantity },
            { pricingPolicy, maxFee: body.maxFee }
          );
          const q = pricingRes.data;
          trace.push({
            step: 2,
            service: "pricing-service",
            providerId: pricingRes.service?.providerId || "pricing-service",
            priority: pricingRes.service?.priority,
            operation: "calculatePrice",
            action: `${pricingRes.binding?.method || "POST"} ${
              pricingRes.binding?.resolvedPath || "/calculate"
            } (${pricingRes.service?.format || "JSON"})`,
            discoveredUrl: pricingRes.service?.url,
            language: pricingRes.service?.language,
            format: pricingRes.service?.format || "JSON",
            protocol: pricingRes.service?.protocol || pricingRes.binding?.standard,
            metadata: pricingRes.service?.metadata || {},
            status: "OK",
            durationMs: pricingRes.durationMs,
            detail: `Tong: ${q.total} VND (Phi: ${q.serviceFee}, VAT ${Math.round(
              Number(q.vatRate || 0) * 100
            )}%)`,
            transformation: pricingRes.transformation || null,
          });
        } catch (err) {
          const comp = await compensateInventory(txId, productId, quantity, 3);
          const sagaStatus = comp.ok ? "COMPENSATED" : "COMPENSATION_FAILED";
          const compNote = comp.ok
            ? `Restock succeeded via ${comp.providerId} (${comp.attempts} attempt(s))`
            : `Restock FAILED after ${comp.attempts} attempts (${comp.error}); queued for async retry`;
          const nowIso = new Date().toISOString();

          await runDbWithRetry(() => {
            db.exec("BEGIN IMMEDIATE");
            try {
              if (!comp.ok) {
                enqueueCompensationJob({
                  transactionId: txId,
                  productId,
                  quantity,
                  lastError: comp.error,
                  queuedAt: nowIso,
                });
              }
              upsertSagaLedger({
                transactionId: txId,
                productId,
                quantity,
                customer,
                status: sagaStatus,
                failedStep: "pricing-service",
                error: err.message,
                compensationDetail: compNote,
                compensatedAt: comp.ok ? nowIso : null,
                createdAt: nowIso,
              });
              db.exec("COMMIT");
            } catch (dbErr) {
              try {
                db.exec("ROLLBACK");
              } catch {
                // ignore
              }
              throw dbErr;
            }
          });

          trace.push({
            step: 2,
            service: "pricing-service",
            operation: "calculatePrice",
            action: "calculatePrice",
            status: "FAILED",
            detail: `${err.message}. Compensation: ${compNote}`,
          });

          return sendJson(
            res,
            err.overloaded || err.statusCode === 503 ? 503 : 502,
            {
              transactionId: txId,
              error: `Pricing service failed: ${err.message}`,
              overloaded: Boolean(err.overloaded || err.statusCode === 503),
              compensated: comp.ok,
              sagaStatus,
              ...(debug ? { _debug: { pricingPolicy, criteria: err.criteria || {}, trace } } : {}),
            },
            { "X-Order-Workflow-Handled": "true" }
          );
        }

        // Step 3: Persist order locally in shared SQLite WAL
        let order;
        let dbReplay = false;
        const step3Start = Date.now();
        try {
          const saveResult = await runDbWithRetry(() => {
            db.exec("BEGIN IMMEDIATE");
            try {
              const dupRow = db.prepare("SELECT * FROM orders WHERE transaction_id = ?").get(txId);
              if (dupRow) {
                db.exec("COMMIT");
                return { order: rowToOrder(dupRow), replay: true };
              }

              const nextSeqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM orders").get();
              const nextSeq = Number(nextSeqRow?.nextSeq || 1);
              const orderId = `ORD-${String(nextSeq).padStart(4, "0")}`;
              const createdAt = new Date().toISOString();
              const q = pricingRes.data;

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
                customer,
                String(reserved.productId || productId),
                String(reserved.productName || productId),
                quantity,
                Number(reserved.unitPrice || 0),
                Number(q.subtotal || 0),
                Number(q.vatRate || 0),
                Number(q.vatAmount || 0),
                Number(q.serviceFee || 0),
                Number(q.total || 0),
                String(q.currency || "VND"),
                "PENDING",
                PROVIDER_ID,
                createdAt
              );

              const insertedRow = db.prepare("SELECT * FROM orders WHERE order_id = ?").get(orderId);
              db.exec("COMMIT");
              return { order: rowToOrder(insertedRow), replay: false };
            } catch (dbErr) {
              try {
                db.exec("ROLLBACK");
              } catch {
                // ignore
              }
              throw dbErr;
            }
          });
          order = saveResult.order;
          dbReplay = saveResult.replay;
        } catch (err) {
          const comp = await compensateInventory(txId, productId, quantity, 3);
          const sagaStatus = comp.ok ? "COMPENSATED" : "COMPENSATION_FAILED";
          const compNote = comp.ok
            ? `Restock succeeded via ${comp.providerId}`
            : `Restock FAILED (${comp.error}); queued for async retry`;
          const nowIso = new Date().toISOString();

          await runDbWithRetry(() => {
            db.exec("BEGIN IMMEDIATE");
            try {
              if (!comp.ok) {
                enqueueCompensationJob({
                  transactionId: txId,
                  productId,
                  quantity,
                  lastError: comp.error,
                  queuedAt: nowIso,
                });
              }
              upsertSagaLedger({
                transactionId: txId,
                productId,
                quantity,
                customer,
                status: sagaStatus,
                failedStep: "order-service",
                error: err.message,
                compensationDetail: compNote,
                compensatedAt: comp.ok ? nowIso : null,
                createdAt: nowIso,
              });
              db.exec("COMMIT");
            } catch {
              try {
                db.exec("ROLLBACK");
              } catch {
                // ignore
              }
            }
          }).catch(() => {});

          trace.push({
            step: 3,
            service: "order-service",
            providerId: PROVIDER_ID,
            operation: "createOrder",
            action: "POST /orders (local SQLite)",
            status: "FAILED",
            detail: `${err.message}. Compensation: ${compNote}`,
          });

          return sendJson(
            res,
            502,
            {
              transactionId: txId,
              error: `Order persistence failed: ${err.message}`,
              overloaded: false,
              compensated: comp.ok,
              sagaStatus,
              ...(debug ? { _debug: { pricingPolicy, criteria: pricingRes.criteria || {}, trace } } : {}),
            },
            { "X-Order-Workflow-Handled": "true" }
          );
        }

        if (dbReplay) {
          const cachedDebug = completedDebugByTx.get(txId);
          const replayPayload = {
            transactionId: txId,
            order,
            notificationStatus: order.notificationStatus,
            idempotentReplay: true,
          };
          if (debug) {
            replayPayload._debug = {
              ...(cachedDebug || { pricingPolicy, sagaStatus: "COMMITTED", trace: [] }),
              idempotentReplay: true,
            };
          }
          return sendJson(res, 200, replayPayload, {
            "X-Provider-Load": admit.loadPercent,
            "X-Provider-Rps": admit.currentRps,
          });
        }

        trace.push({
          step: 3,
          service: "order-service",
          providerId: PROVIDER_ID,
          priority: SERVICE_PRIORITY,
          operation: "createOrder",
          action: "POST /orders (local SQLite)",
          discoveredUrl: SELF_URL,
          language: "Node.js 22",
          format: "JSON",
          status: "OK",
          durationMs: Date.now() - step3Start,
          detail: `Luu don ${order.orderId} (${order.total} VND)`,
        });

        // Step 4: Best-effort notification via ESB mediation bus + SQLite Outbox
        let notificationStatus = "SENT";
        let ntfProviderId = null;
        const notifMessage = `Don hang ${order.orderId}: ${order.quantity} x ${order.productName}`;
        const step4Iso = new Date().toISOString();

        try {
          const ntfRes = await invokeViaEsb("notification-service", "sendNotification", {
            orderId: order.orderId,
            transactionId: txId,
            customer: order.customer,
            message: notifMessage,
            total: order.total,
          });
          ntfProviderId = ntfRes.service?.providerId || "notification-service";
          order.notificationStatus = "SENT";
          order.notificationUpdatedAt = step4Iso;

          await runDbWithRetry(() => {
            db.prepare(
              "UPDATE orders SET notification_status = ?, notification_updated_at = ? WHERE order_id = ?"
            ).run("SENT", step4Iso, order.orderId);
          });

          trace.push({
            step: 4,
            service: "notification-service",
            providerId: ntfProviderId,
            priority: ntfRes.service?.priority,
            operation: "sendNotification",
            action: `${ntfRes.binding?.method || "POST"} ${ntfRes.binding?.resolvedPath || "/notify"}`,
            discoveredUrl: ntfRes.service?.url,
            language: ntfRes.service?.language,
            format: ntfRes.service?.format || "JSON",
            status: "OK",
            durationMs: ntfRes.durationMs,
            detail: `Da gui thong bao qua ${ntfProviderId}`,
          });
        } catch (err) {
          notificationStatus = "DEFERRED_RETRY_PENDING";
          order.notificationStatus = notificationStatus;
          order.notificationUpdatedAt = step4Iso;

          await runDbWithRetry(() => {
            db.exec("BEGIN IMMEDIATE");
            try {
              db.prepare(
                "UPDATE orders SET notification_status = ?, notification_updated_at = ? WHERE order_id = ?"
              ).run(notificationStatus, step4Iso, order.orderId);
              enqueueOutboxJob({
                orderId: order.orderId,
                transactionId: txId,
                customer: order.customer,
                message: notifMessage,
                total: order.total,
                lastError: err.message,
                queuedAt: step4Iso,
              });
              db.exec("COMMIT");
            } catch (dbErr) {
              try {
                db.exec("ROLLBACK");
              } catch {
                // ignore
              }
              throw dbErr;
            }
          });

          trace.push({
            step: 4,
            service: "notification-service",
            operation: "sendNotification",
            action: "POST /notify",
            format: "JSON",
            status: "DEGRADED",
            detail: `Tam ngung (${err.message}). Da dua vao hang doi Outbox gui bu tu dong.`,
          });
        }

        const pricingProvider = pricingRes.service?.providerId || "pricing-service";
        await runDbWithRetry(() => {
          upsertSagaLedger({
            transactionId: txId,
            orderId: order.orderId,
            productId,
            quantity,
            customer,
            total: order.total,
            status: "COMMITTED",
            notificationStatus,
            notificationDeliveredAt: notificationStatus === "SENT" ? step4Iso : null,
            notificationProvider: ntfProviderId,
            pricingProvider,
            createdAt: order.createdAt,
          });
        });

        const debugMeta = {
          pricingPolicy,
          criteria: pricingRes.criteria || {},
          sagaStatus: "COMMITTED",
          idempotentReplay: false,
          trace,
        };
        setCompletedDebug(txId, debugMeta);

        const responsePayload = {
          transactionId: txId,
          order,
          notificationStatus,
        };
        if (debug) {
          responsePayload._debug = debugMeta;
        }

        return sendJson(res, 201, responsePayload, {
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
      completedDebugByTx.clear();
      await runDbWithRetry(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec("DELETE FROM orders");
          db.exec("DELETE FROM saga_ledger");
          db.exec("DELETE FROM compensation_queue");
          db.exec("DELETE FROM notification_outbox");
          db.exec("DELETE FROM sqlite_sequence WHERE name IN ('orders', 'saga_ledger', 'compensation_queue', 'notification_outbox')");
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
  if (workersTimer) clearInterval(workersTimer);
  await deregisterService();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

initDb();

server.listen(SERVICE_PORT, "0.0.0.0", () => {
  console.log(`[${PROVIDER_ID}] Order Service listening on 0.0.0.0:${SERVICE_PORT} (SQLite: ${DB_PATH})`);
  startBackgroundTasks();
});
