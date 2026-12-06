const http = require("node:http");
const crypto = require("node:crypto");
const {
  parseXml,
  unwrapSoapBody,
  getChildText,
  buildXmlElement,
  wrapSoapEnvelope,
} = require("./xml");

const PORT = Number(process.env.PORT || 3000);
const SERVICE_NAME = process.env.SERVICE_NAME || "esb-gateway";
const SERVICE_HOST = process.env.SERVICE_HOST || "esb";
const PROVIDER_ID = process.env.PROVIDER_ID || "esb-gateway";
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const SELF_URL = `http://${SERVICE_HOST}:${PORT}`;

const completedOrdersByTx = new Map();
const sagaLedger = [];
const compensationRetryQueue = [];
const notificationOutbox = [];

const MAX_SAGA_LEDGER = 200;
const MAX_COMPLETED_TX = 500;
const MAX_NOTIFICATION_OUTBOX = 100;

const CORE_SERVICES = [
  "inventory-service",
  "pricing-service",
  "order-service",
  "notification-service",
];

const SCALE_CONTAINERS_BY_SERVICE = {
  "inventory-service": ["inventory-service-scale-1", "inventory-service-scale-2"],
  "pricing-service": ["pricing-legacy-scale-1", "pricing-modern-json-scale-1"],
  "order-service": ["order-service-scale-1", "order-service-scale-2"],
  "notification-service": ["notification-service-scale-1", "notification-service-scale-2"],
};

const INTENSITY_PROFILES = {
  medium: { label: "Vừa (8 req/s)", ordersPerSec: 5, quotesPerSec: 3, promoNotifsPerSec: 3 },
  peak: { label: "Cao điểm (11 req/s)", ordersPerSec: 7, quotesPerSec: 4, promoNotifsPerSec: 5 },
  extreme: { label: "Siêu bão (15 req/s)", ordersPerSec: 10, quotesPerSec: 5, promoNotifsPerSec: 7 },
};

const lbConfig = {
  strategy: "priority",
};

const rrCounters = new Map();
const providerStats = new Map();

const blackFridayState = {
  active: false,
  startedAt: null,
  intensity: "peak",
  pricingMode: "all",
  tickTimer: null,
  simInFlight: 0,
  accOrders: 0,
  accQuotes: 0,
  accPromos: 0,
  seq: 0,
  simSession: {
    total: 0,
    success: 0,
    overloaded: 0,
    failed: 0,
    avgLatencyMs: 0,
  },
  simRecentEvents: [],
};

const ESB_CONTRACT = {
  openapi: "3.0.3",
  info: {
    title: "Mini Order ESB Gateway API",
    version: "2.0.0",
    description:
      "Diem cuoi nghiep vu hop nhat (Coarse-grained Gateway) dieu phoi ton kho, tinh gia, don hang va thong bao.",
  },
  servers: [{ url: SELF_URL }],
  protocol: "HTTP/REST",
  format: "JSON",
  paths: {
    "/api/products": {
      get: {
        operationId: "browseProducts",
        summary: "Lay danh muc san pham va ton kho hien tai",
        responses: {
          "200": {
            description: "Danh sach san pham",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["products"],
                  properties: { products: { type: "array" } },
                },
              },
            },
          },
        },
      },
    },
    "/api/quote": {
      post: {
        operationId: "getOrderQuote",
        summary: "Bao gia san pham theo tieu chi chon nha cung cap tinh gia",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["quantity"],
                properties: {
                  productId: { type: "string" },
                  unitPrice: { type: "number" },
                  quantity: { type: "integer", minimum: 1 },
                  pricingPolicy: {
                    type: "string",
                    enum: ["priority", "all", "lowest_fee", "lowest_vat", "json_only", "xml_only"],
                  },
                  maxFee: { type: "number" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Ket qua bao gia nghiep vu",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["quantity", "quote"],
                },
              },
            },
          },
        },
      },
    },
    "/api/orders": {
      get: {
        operationId: "listOrders",
        summary: "Lay danh sach don hang da xac nhan",
        responses: {
          "200": {
            description: "Danh sach don hang",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["orders"],
                },
              },
            },
          },
        },
      },
      post: {
        operationId: "placeOrder",
        summary: "Dat hang tron goi qua Saga Orchestration (ho tro Idempotency-Key)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["productId", "quantity"],
                properties: {
                  productId: { type: "string" },
                  quantity: { type: "integer", minimum: 1 },
                  customer: { type: "string" },
                  pricingPolicy: { type: "string" },
                  maxFee: { type: "number" },
                  transactionId: { type: "string" },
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
                },
              },
            },
          },
        },
      },
    },
    "/api/notifications": {
      get: {
        operationId: "listNotifications",
        summary: "Tong hop lich su thong bao tu cac provider dang hoat dong",
        responses: {
          "200": {
            description: "Trang thai va danh sach thong bao",
          },
        },
      },
    },
    "/api/transactions": {
      get: {
        operationId: "listTransactions",
        summary: "Xem nhat ky giao dich Saga va hang doi Outbox",
        responses: {
          "200": {
            description: "Danh sach giao dich phan tan",
          },
        },
      },
    },
    "/api/reset": {
      post: {
        operationId: "resetDemoSystem",
        summary: "Dat lai trang thai toan he thong",
        responses: {
          "200": {
            description: "Da dat lai he thong",
          },
        },
      },
    },
    "/api/black-friday/start": {
      post: {
        operationId: "startBlackFriday",
        summary: "Kich hoat su kien Black Friday tao tai dot bien",
        responses: {
          "200": {
            description: "Trang thai Black Friday va Load Balancer",
          },
        },
      },
    },
    "/api/black-friday/stop": {
      post: {
        operationId: "stopBlackFriday",
        summary: "Dung su kien Black Friday",
        responses: {
          "200": {
            description: "Trang thai Black Friday",
          },
        },
      },
    },
    "/api/black-friday/status": {
      get: {
        operationId: "getBlackFridayStatus",
        summary: "Xem trang thai tai thuc te va phan bo Load Balancer",
        responses: {
          "200": {
            description: "Thong so Load Balancer theo tung service va container",
          },
        },
      },
    },
    "/api/load-balancer/config": {
      post: {
        operationId: "configureLoadBalancer",
        summary: "Cau hinh thuat toan Load Balancer va cuong do Black Friday",
        responses: {
          "200": {
            description: "Cau hinh moi da ap dung",
          },
        },
      },
    },
  },
};

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-SOA-Debug, Idempotency-Key");
}

function sendJson(res, statusCode, data) {
  setCors(res);
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDebugRequested(req, parsedUrl) {
  const hdr = String(req.headers["x-soa-debug"] || "").toLowerCase();
  const qry = String(parsedUrl.searchParams.get("debug") || "").toLowerCase();
  return hdr === "true" || hdr === "1" || qry === "true" || qry === "1";
}

function pruneOldTimestamps(arr, windowMs, now = Date.now()) {
  const cutoff = now - windowMs;
  while (arr.length > 0 && arr[0] < cutoff) {
    arr.shift();
  }
}

function getProviderStats(providerId) {
  if (!providerStats.has(providerId)) {
    providerStats.set(providerId, {
      inFlight: 0,
      totalRequests: 0,
      successCount: 0,
      overloadCount: 0,
      errorCount: 0,
      recentCalls: [],
      recentOverloads: [],
      avgLatencyMs: 0,
      lastOverloadedAt: 0,
      sessionHandled: 0,
      sessionRejected: 0,
    });
  }
  return providerStats.get(providerId);
}

function resetAllProviderSessionStats() {
  for (const st of providerStats.values()) {
    st.sessionHandled = 0;
    st.sessionRejected = 0;
    st.recentCalls.length = 0;
    st.recentOverloads.length = 0;
    st.lastOverloadedAt = 0;
  }
}

function pushSagaLedger(entry) {
  sagaLedger.unshift(entry);
  if (sagaLedger.length > MAX_SAGA_LEDGER) {
    sagaLedger.length = MAX_SAGA_LEDGER;
  }
}

function setCompletedOrder(txId, value) {
  if (!completedOrdersByTx.has(txId) && completedOrdersByTx.size >= MAX_COMPLETED_TX) {
    const oldestKey = completedOrdersByTx.keys().next().value;
    if (oldestKey !== undefined) {
      completedOrdersByTx.delete(oldestKey);
    }
  }
  completedOrdersByTx.set(txId, value);
}

function applyLbOrdering(list, poolKey, strategy) {
  if (list.length <= 1 || strategy === "priority") {
    return [...list];
  }

  if (strategy === "round_robin") {
    const idx = (rrCounters.get(poolKey) || 0) % list.length;
    rrCounters.set(poolKey, idx + 1);
    return [...list.slice(idx), ...list.slice(0, idx)];
  }

  if (strategy === "least_load") {
    const now = Date.now();
    const rrOffset = rrCounters.get(poolKey) || 0;
    rrCounters.set(poolKey, rrOffset + 1);
    return list
      .map((c, idx) => {
        const pid = c.providerId || c.name;
        const st = getProviderStats(pid);
        const teleLoad = Number(c.telemetry?.loadPercent || 0);
        const recentPenalty = now - st.lastOverloadedAt < 1500 ? 60 : 0;
        const score = teleLoad + st.inFlight * 15 + recentPenalty;
        const tie = ((idx - (rrOffset % list.length)) + list.length) % list.length;
        return { c, score, tie };
      })
      .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.tie - b.tie))
      .map((item) => item.c);
  }

  return [...list];
}

function orderCandidates(serviceName, candidates, options = {}) {
  const strategy = options.lbStrategy || lbConfig.strategy || "priority";
  if (!Array.isArray(candidates) || candidates.length <= 1 || strategy === "priority") {
    return Array.isArray(candidates) ? [...candidates] : [];
  }

  const sortBy = options.criteria?.sortBy;
  if (serviceName === "pricing-service" && (sortBy === "serviceFee" || sortBy === "vatRate")) {
    const groups = [];
    const groupMap = new Map();
    for (const c of candidates) {
      const metricVal = c.metadata && c.metadata[sortBy] !== undefined ? String(c.metadata[sortBy]) : "null";
      if (!groupMap.has(metricVal)) {
        const arr = [];
        groupMap.set(metricVal, arr);
        groups.push({ key: metricVal, items: arr });
      }
      groupMap.get(metricVal).push(c);
    }
    const ordered = [];
    for (const g of groups) {
      ordered.push(...applyLbOrdering(g.items, `${serviceName}:${sortBy}:${g.key}`, strategy));
    }
    return ordered;
  }

  const poolKey = `${serviceName}:${options.criteria?.format || "any"}`;
  return applyLbOrdering(candidates, poolKey, strategy);
}

function buildPricingCriteria(policy = "priority", maxFee = null) {
  let criteria;
  switch (String(policy || "priority").toLowerCase()) {
    case "lowest_fee":
      criteria = { sortBy: "serviceFee", order: "asc" };
      break;
    case "lowest_vat":
      criteria = { sortBy: "vatRate", order: "asc" };
      break;
    case "json_only":
      criteria = { format: "JSON", sortBy: "serviceFee", order: "asc" };
      break;
    case "xml_only":
      criteria = { format: "XML", sortBy: "priority", order: "asc" };
      break;
    case "all":
    case "priority":
    default:
      criteria = { sortBy: "priority", order: "asc" };
      break;
  }
  if (maxFee !== null && maxFee !== undefined && maxFee !== "" && Number.isFinite(Number(maxFee))) {
    criteria.maxFee = Number(maxFee);
  }
  return criteria;
}

async function discoverService(name, criteria = {}) {
  const startedAt = Date.now();
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(criteria || {})) {
    if (v !== undefined && v !== null && v !== "") {
      qs.set(k, String(v));
    }
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  const res = await fetch(`${REGISTRY_URL}/discover/${encodeURIComponent(name)}${query}`, {
    signal: AbortSignal.timeout(3000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Service '${name}' unavailable in Registry`);
    err.statusCode = res.status;
    err.discoveryMs = Date.now() - startedAt;
    throw err;
  }
  return {
    ...data,
    discoveryMs: Date.now() - startedAt,
  };
}

function resolveOperationBinding(contract, operationId) {
  if (!contract || typeof contract !== "object") {
    throw new Error(`Provider contract missing for operation '${operationId}'`);
  }

  // OpenAPI 3.x dynamic binding
  if (contract.openapi && contract.paths && typeof contract.paths === "object") {
    for (const [pathTemplate, methodsObj] of Object.entries(contract.paths)) {
      if (!methodsObj || typeof methodsObj !== "object") continue;
      for (const [method, op] of Object.entries(methodsObj)) {
        if (op && typeof op === "object" && op.operationId === operationId) {
          const reqContent = (op.requestBody && op.requestBody.content) || {};
          const reqTypes = Object.keys(reqContent);
          const requestContentType = reqTypes[0] || "application/json";
          const requestSchema = reqContent[requestContentType]?.schema || null;

          const res200 =
            (op.responses && (op.responses["200"] || op.responses["201"])) || null;
          const resContent = (res200 && res200.content) || {};
          const resTypes = Object.keys(resContent);
          const responseContentType = resTypes[0] || "application/json";
          const responseSchema = resContent[responseContentType]?.schema || null;

          return {
            standard: `OpenAPI ${contract.openapi}`,
            operationId,
            method: method.toUpperCase(),
            path: pathTemplate,
            requestContentType,
            responseContentType,
            soapEnvelope: false,
            requestSchema,
            responseSchema,
          };
        }
      }
    }
  }

  // WSDL-1.1 descriptor dynamic binding
  if (contract.operations && typeof contract.operations === "object") {
    const op = contract.operations[operationId];
    if (op && typeof op === "object") {
      return {
        standard: contract.contractStandard || "WSDL-1.1",
        operationId,
        method: String(op.method || "POST").toUpperCase(),
        path: op.path || "/",
        soapAction: op.soapAction || "",
        requestContentType: op.requestContentType || "application/xml",
        responseContentType: op.responseContentType || "application/xml",
        soapEnvelope: Boolean(op.soapEnvelope),
        requestRoot: op.requestRoot || "Request",
        responseRoot: op.responseRoot || "Response",
        requestFields: Array.isArray(op.requestFields) ? op.requestFields : [],
        responseFields: Array.isArray(op.responseFields) ? op.responseFields : [],
      };
    }
  }

  throw new Error(`Operation '${operationId}' not declared in provider contract`);
}

function interpolatePath(pathTemplate, pathParams = {}) {
  return String(pathTemplate).replace(/\{([^}]+)\}/g, (_, key) => {
    if (pathParams[key] === undefined || pathParams[key] === null) {
      throw new Error(`Missing path parameter '${key}' for '${pathTemplate}'`);
    }
    return encodeURIComponent(String(pathParams[key]));
  });
}

function coerceXmlFieldValue(fieldName, rawText) {
  if (rawText === null || rawText === undefined) return null;
  if (fieldName === "currency" || fieldName.toLowerCase().includes("name") || fieldName.toLowerCase().includes("id")) {
    return rawText;
  }
  if (/^-?\d+(\.\d+)?$/.test(rawText)) {
    return Number(rawText);
  }
  return rawText;
}

function extractErrorMessage(rawText, isXml) {
  if (!rawText) return "Unknown upstream error";
  if (isXml) {
    try {
      const root = parseXml(rawText);
      return (
        getChildText(root, "faultstring") ||
        getChildText(root, "message") ||
        rawText.slice(0, 200)
      );
    } catch {
      return rawText.slice(0, 200);
    }
  }
  try {
    const parsed = JSON.parse(rawText);
    return parsed.error || parsed.message || rawText.slice(0, 200);
  } catch {
    return rawText.slice(0, 200);
  }
}

async function invokeOperation(candidate, operationId, payload = null, pathParams = {}) {
  const binding = resolveOperationBinding(candidate.contract, operationId);
  const resolvedPath = interpolatePath(binding.path, pathParams);
  const targetUrl = `${candidate.url}${resolvedPath}`;

  const headers = {};
  let body;
  let rawRequest = null;

  const reqIsXml = binding.requestContentType.toLowerCase().includes("xml");
  const resIsXml = binding.responseContentType.toLowerCase().includes("xml");

  if (binding.method !== "GET" && binding.method !== "HEAD") {
    if (reqIsXml) {
      const bodyElem = buildXmlElement(binding.requestRoot || "Request", payload || {});
      rawRequest = binding.soapEnvelope
        ? wrapSoapEnvelope(bodyElem)
        : `<?xml version="1.0" encoding="UTF-8"?>\n${bodyElem}`;
      headers["Content-Type"] = "application/xml; charset=utf-8";
      if (binding.soapEnvelope) {
        headers["SOAPAction"] = `"${binding.soapAction || operationId}"`;
      }
      body = rawRequest;
    } else {
      rawRequest = JSON.stringify(payload || {});
      headers["Content-Type"] = "application/json";
      body = rawRequest;
    }
  }

  const res = await fetch(targetUrl, {
    method: binding.method,
    headers,
    body,
    signal: AbortSignal.timeout(4000),
  });
  const rawResponse = await res.text();

  if (!res.ok) {
    const msg = extractErrorMessage(rawResponse, resIsXml);
    const err = new Error(`${candidate.providerId || candidate.name} HTTP ${res.status}: ${msg}`);
    err.statusCode = res.status;
    if (res.status >= 400 && res.status < 500) {
      err.noFailover = true;
    }
    if (res.status === 503) {
      err.overloaded = true;
    }
    throw err;
  }

  let data;
  if (resIsXml) {
    const rootNode = parseXml(rawResponse);
    const payloadNode = unwrapSoapBody(rootNode);
    const fields =
      binding.responseFields.length > 0
        ? binding.responseFields
        : (payloadNode.children || []).map((c) => c.localName);
    data = {};
    for (const field of fields) {
      const val = getChildText(payloadNode, field);
      if (val === null) {
        throw new Error(`Missing XML field '${field}' in response from ${candidate.providerId}`);
      }
      data[field] = coerceXmlFieldValue(field, val);
    }
  } else {
    try {
      data = rawResponse ? JSON.parse(rawResponse) : {};
    } catch {
      throw new Error(`Invalid JSON response from ${candidate.providerId || candidate.name}`);
    }
    if (binding.responseSchema && Array.isArray(binding.responseSchema.required)) {
      for (const reqField of binding.responseSchema.required) {
        if (data[reqField] === undefined) {
          throw new Error(
            `Response from ${candidate.providerId || candidate.name} missing required field '${reqField}'`
          );
        }
      }
    }
  }

  return {
    data,
    statusCode: res.status,
    rawRequest,
    rawResponse,
    binding: {
      ...binding,
      resolvedPath,
    },
  };
}

async function executeOperationWithFailover(serviceName, operationId, payload = null, options = {}) {
  const { criteria = {}, pathParams = {} } = options;
  const discovered = await discoverService(serviceName, criteria);
  const rawCandidates =
    Array.isArray(discovered.candidates) && discovered.candidates.length > 0
      ? discovered.candidates
      : [discovered];

  const candidates = options.disableLb
    ? rawCandidates
    : orderCandidates(serviceName, rawCandidates, options);

  const attempted = [];
  let lastErr = null;

  for (const candidate of candidates) {
    const pid = candidate.providerId || candidate.name;
    const st = getProviderStats(pid);
    const t0 = Date.now();
    st.inFlight += 1;
    st.totalRequests += 1;
    st.recentCalls.push(t0);
    pruneOldTimestamps(st.recentCalls, 5000, t0);

    try {
      const invocation = await invokeOperation(candidate, operationId, payload, pathParams);
      const elapsed = Date.now() - t0;
      st.successCount += 1;
      st.sessionHandled += 1;
      st.avgLatencyMs = st.avgLatencyMs > 0 ? 0.7 * st.avgLatencyMs + 0.3 * elapsed : elapsed;
      return {
        ...invocation,
        service: candidate,
        durationMs: elapsed,
        attempted,
      };
    } catch (err) {
      if (err && err.noFailover) {
        err.service = candidate;
        err.durationMs = Date.now() - t0;
        throw err;
      }
      if (err && err.statusCode === 503) {
        const now = Date.now();
        st.overloadCount += 1;
        st.sessionRejected += 1;
        st.lastOverloadedAt = now;
        st.recentOverloads.push(now);
        pruneOldTimestamps(st.recentOverloads, 5000, now);
        err.overloaded = true;
      } else {
        st.errorCount += 1;
      }
      lastErr = err;
      attempted.push({
        providerId: pid,
        url: candidate.url,
        statusCode: err.statusCode || 502,
        overloaded: Boolean(err.overloaded || err.statusCode === 503),
        error: err.message,
      });
    } finally {
      st.inFlight = Math.max(0, st.inFlight - 1);
    }
  }

  const finalErr = new Error(
    (lastErr && lastErr.message) || `All providers for '${serviceName}' failed`
  );
  const anyOverloaded = attempted.some((a) => a.overloaded) || lastErr?.statusCode === 503;
  finalErr.statusCode = anyOverloaded ? 503 : (lastErr && lastErr.statusCode) || 502;
  finalErr.overloaded = anyOverloaded;
  finalErr.attempted = attempted;
  throw finalErr;
}

async function compensateInventory(transactionId, productId, quantity, maxAttempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const exec = await executeOperationWithFailover(
        "inventory-service",
        "restockInventory",
        { productId, quantity, transactionId }
      );
      return {
        ok: true,
        attempts: attempt,
        providerId: exec.service.providerId || exec.service.name,
        result: exec.data,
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

async function processCompensationQueue() {
  for (let i = compensationRetryQueue.length - 1; i >= 0; i--) {
    const job = compensationRetryQueue[i];
    job.attempts += 1;
    job.lastAttemptAt = new Date().toISOString();
    try {
      const exec = await executeOperationWithFailover(
        "inventory-service",
        "restockInventory",
        {
          productId: job.productId,
          quantity: job.quantity,
          transactionId: job.transactionId,
        }
      );
      compensationRetryQueue.splice(i, 1);
      const ledgerEntry = sagaLedger.find((t) => t.transactionId === job.transactionId);
      if (ledgerEntry) {
        ledgerEntry.status = "COMPENSATED_ASYNC";
        ledgerEntry.compensatedAt = new Date().toISOString();
        ledgerEntry.compensationDetail = `Async restock succeeded via ${exec.service.providerId}`;
      }
      console.log(
        `[esb] Async compensation succeeded for ${job.transactionId} via ${exec.service.providerId}`
      );
    } catch (err) {
      job.lastError = err.message;
    }
  }
}

async function processNotificationOutbox() {
  let processed = 0;
  for (let i = notificationOutbox.length - 1; i >= 0; i--) {
    if (processed >= 8) break;
    processed += 1;
    const job = notificationOutbox[i];
    job.attempts += 1;
    job.lastAttemptAt = new Date().toISOString();
    try {
      const ntfExec = await executeOperationWithFailover(
        "notification-service",
        "sendNotification",
        {
          orderId: job.orderId,
          transactionId: job.transactionId,
          customer: job.customer,
          message: job.message,
          total: job.total,
        }
      );
      try {
        await executeOperationWithFailover(
          "order-service",
          "updateOrderNotification",
          { notificationStatus: "SENT_ON_RETRY" },
          { pathParams: { orderId: job.orderId } }
        );
      } catch (patchErr) {
        console.log(
          `[esb] Outbox sent notification for ${job.orderId}, order patch failed: ${patchErr.message}`
        );
      }
      notificationOutbox.splice(i, 1);
      const ledgerEntry = sagaLedger.find((t) => t.transactionId === job.transactionId);
      if (ledgerEntry) {
        ledgerEntry.notificationStatus = "SENT_ON_RETRY";
        ledgerEntry.notificationDeliveredAt = new Date().toISOString();
        ledgerEntry.notificationProvider = ntfExec.service.providerId || ntfExec.service.name;
      }
      console.log(
        `[esb] Outbox delivered notification for ${job.orderId} via ${ntfExec.service.providerId}`
      );
    } catch (err) {
      job.lastError = err.message;
    }
  }
}

function buildTransformationPayload(pricingExec) {
  const isXml = pricingExec.binding.requestContentType.toLowerCase().includes("xml");
  return {
    providerId: pricingExec.service.providerId || pricingExec.service.name,
    protocol: pricingExec.service.contract?.protocol || pricingExec.binding.standard,
    format: pricingExec.service.format || (isXml ? "XML" : "JSON"),
    bindingPath: pricingExec.binding.resolvedPath,
    requestContentType: pricingExec.binding.requestContentType,
    responseContentType: pricingExec.binding.responseContentType,
    requestXml: isXml ? pricingExec.rawRequest : null,
    responseXml: isXml ? pricingExec.rawResponse : null,
    requestPayload: pricingExec.rawRequest,
    responsePayload: pricingExec.rawResponse,
    transformedJson: pricingExec.data,
  };
}

async function registerWithRegistry() {
  const res = await fetch(`${REGISTRY_URL}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: PROVIDER_ID,
      name: SERVICE_NAME,
      url: SELF_URL,
      priority: 1,
      language: "Node.js 22",
      format: "JSON",
      description: "Enterprise Service Bus Gateway (Dynamic Binding, Transformation & Saga)",
      metadata: {
        role: "gateway",
        dynamicBinding: true,
        sagaOrchestrator: true,
      },
      contract: ESB_CONTRACT,
    }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) {
    throw new Error(`Registry HTTP ${res.status}`);
  }
}

async function deregisterFromRegistry() {
  try {
    await fetch(
      `${REGISTRY_URL}/register/${encodeURIComponent(PROVIDER_ID)}?url=${encodeURIComponent(SELF_URL)}`,
      { method: "DELETE", signal: AbortSignal.timeout(2000) }
    );
    console.log(`[${PROVIDER_ID}] Deregistered from registry`);
  } catch (err) {
    console.log(`[${PROVIDER_ID}] Deregister skipped: ${err.message}`);
  }
}

let hbTimer = null;
let workersTimer = null;

function startBackgroundTasks() {
  let registeredOnce = false;
  const hbTick = async () => {
    try {
      await registerWithRegistry();
      if (!registeredOnce) {
        console.log(`[${PROVIDER_ID}] Registered at ${REGISTRY_URL} as ${SELF_URL}`);
        registeredOnce = true;
      }
      hbTimer = setTimeout(hbTick, 5000);
    } catch (err) {
      console.log(`[${PROVIDER_ID}] Registry registration failed: ${err.message}`);
      hbTimer = setTimeout(hbTick, 2000);
    }
  };
  hbTick();

  workersTimer = setInterval(() => {
    processCompensationQueue().catch(() => {});
    processNotificationOutbox().catch(() => {});
  }, 5000);
}

async function runQuoteWorkflow(body, debug = false) {
  const quantity = Number(body.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return { statusCode: 400, payload: { error: "quantity must be a positive integer" } };
  }

  let unitPrice = body.unitPrice !== undefined ? Number(body.unitPrice) : null;
  let product = null;

  if (body.productId) {
    const productId = String(body.productId).trim();
    const invExec = await executeOperationWithFailover(
      "inventory-service",
      "getProduct",
      null,
      { pathParams: { productId } }
    );
    product = invExec.data.product || null;
    if (!product) {
      return { statusCode: 404, payload: { error: `Product '${productId}' not found` } };
    }
    unitPrice = product.unitPrice;
  }

  if (unitPrice === null || !Number.isFinite(unitPrice) || unitPrice < 0) {
    return { statusCode: 400, payload: { error: "Provide valid productId or unitPrice" } };
  }

  const pricingPolicy = body.pricingPolicy || "priority";
  const criteria = buildPricingCriteria(pricingPolicy, body.maxFee);
  const pricingExec = await executeOperationWithFailover(
    "pricing-service",
    "calculatePrice",
    { unitPrice, quantity },
    { criteria }
  );

  const responsePayload = {
    product,
    quantity,
    quote: pricingExec.data,
  };
  if (debug) {
    responsePayload._debug = {
      pricingPolicy,
      criteria,
      providerId: pricingExec.service.providerId || pricingExec.service.name,
      priority: pricingExec.service.priority,
      discoveredUrl: pricingExec.service.url,
      protocol: pricingExec.service.contract?.protocol || pricingExec.binding.standard,
      format: pricingExec.service.format,
      bindingPath: pricingExec.binding.resolvedPath,
      metadata: pricingExec.service.metadata || {},
      transformation: buildTransformationPayload(pricingExec),
    };
  }
  return { statusCode: 200, payload: responsePayload };
}

async function runOrderWorkflow(body, { transactionId = "", debug = false } = {}) {
  const productId = typeof body.productId === "string" ? body.productId.trim() : "";
  const quantity = Number(body.quantity);
  const customer =
    typeof body.customer === "string" && body.customer.trim()
      ? body.customer.trim()
      : "Khach le";
  const pricingPolicy = body.pricingPolicy || "priority";
  const criteria = buildPricingCriteria(pricingPolicy, body.maxFee);

  if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
    return {
      statusCode: 400,
      payload: { error: "productId and positive integer quantity are required" },
    };
  }

  const txId = transactionId || `TX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  if (completedOrdersByTx.has(txId)) {
    const cached = completedOrdersByTx.get(txId);
    const replayResp = {
      transactionId: cached.transactionId,
      order: cached.order,
      notificationStatus: cached.notificationStatus,
      idempotentReplay: true,
    };
    if (debug) {
      replayResp._debug = {
        ...cached._debug,
        idempotentReplay: true,
      };
    }
    return { statusCode: 200, payload: replayResp };
  }

  const trace = [];
  let reserved;

  // Step 1: Reserve inventory (idempotent via transactionId)
  try {
    const invExec = await executeOperationWithFailover(
      "inventory-service",
      "reserveStock",
      { productId, quantity, transactionId: txId }
    );
    reserved = invExec.data;
    trace.push({
      step: 1,
      service: "inventory-service",
      providerId: invExec.service.providerId || invExec.service.name,
      priority: invExec.service.priority,
      operation: "reserveStock",
      action: `${invExec.binding.method} ${invExec.binding.resolvedPath}`,
      discoveredUrl: invExec.service.url,
      language: invExec.service.language,
      format: invExec.service.format || "JSON",
      status: "OK",
      durationMs: invExec.durationMs,
      detail: `Giu ${quantity} x ${reserved.productName} (ton con: ${reserved.remainingStock})`,
    });
  } catch (err) {
    if (err && err.noFailover && err.service) {
      trace.push({
        step: 1,
        service: "inventory-service",
        providerId: err.service.providerId || err.service.name,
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
      return {
        statusCode: err.statusCode || 400,
        payload: {
          transactionId: txId,
          error: err.message,
          ...(debug ? { _debug: { trace } } : {}),
        },
      };
    }
    return {
      statusCode: err.statusCode === 503 || err.overloaded ? 503 : 503,
      overloaded: Boolean(err.overloaded || err.statusCode === 503),
      payload: {
        transactionId: txId,
        error: `Inventory step failed: ${err.message}`,
        overloaded: Boolean(err.overloaded || err.statusCode === 503),
        ...(debug ? { _debug: { trace } } : {}),
      },
    };
  }

  // Step 2: Contract-driven Dynamic Pricing (XML/SOAP or JSON)
  let pricingExec;
  try {
    pricingExec = await executeOperationWithFailover(
      "pricing-service",
      "calculatePrice",
      { unitPrice: reserved.unitPrice, quantity },
      { criteria }
    );
    const q = pricingExec.data;
    trace.push({
      step: 2,
      service: "pricing-service",
      providerId: pricingExec.service.providerId || pricingExec.service.name,
      priority: pricingExec.service.priority,
      operation: "calculatePrice",
      action: `${pricingExec.binding.method} ${pricingExec.binding.resolvedPath} (${
        pricingExec.service.format || "JSON"
      })`,
      discoveredUrl: pricingExec.service.url,
      language: pricingExec.service.language,
      format: pricingExec.service.format || "JSON",
      protocol: pricingExec.service.contract?.protocol || pricingExec.binding.standard,
      metadata: pricingExec.service.metadata || {},
      status: "OK",
      durationMs: pricingExec.durationMs,
      detail: `Tong: ${q.total} VND (Phi: ${q.serviceFee}, VAT ${Math.round(
        Number(q.vatRate || 0) * 100
      )}%)`,
      transformation: buildTransformationPayload(pricingExec),
    });
  } catch (err) {
    const comp = await compensateInventory(txId, productId, quantity, 3);
    const sagaStatus = comp.ok ? "COMPENSATED" : "COMPENSATION_FAILED";
    const compNote = comp.ok
      ? `Restock succeeded via ${comp.providerId} (${comp.attempts} attempt(s))`
      : `Restock FAILED after ${comp.attempts} attempts (${comp.error}); queued for async retry`;

    if (!comp.ok) {
      compensationRetryQueue.push({
        transactionId: txId,
        productId,
        quantity,
        attempts: 0,
        lastError: comp.error,
        queuedAt: new Date().toISOString(),
      });
    }

    pushSagaLedger({
      transactionId: txId,
      productId,
      quantity,
      customer,
      status: sagaStatus,
      failedStep: "pricing-service",
      error: err.message,
      compensationDetail: compNote,
      createdAt: new Date().toISOString(),
    });

    trace.push({
      step: 2,
      service: "pricing-service",
      operation: "calculatePrice",
      action: "calculatePrice",
      status: "FAILED",
      detail: `${err.message}. Compensation: ${compNote}`,
    });

    return {
      statusCode: err.overloaded || err.statusCode === 503 ? 503 : 502,
      overloaded: Boolean(err.overloaded || err.statusCode === 503),
      payload: {
        transactionId: txId,
        error: `Pricing service failed: ${err.message}`,
        overloaded: Boolean(err.overloaded || err.statusCode === 503),
        compensated: comp.ok,
        sagaStatus,
        ...(debug ? { _debug: { pricingPolicy, criteria, trace } } : {}),
      },
    };
  }

  // Step 3: Persist order via order-service (independent business service)
  let order;
  try {
    const orderExec = await executeOperationWithFailover("order-service", "createOrder", {
      transactionId: txId,
      customer,
      productId: reserved.productId,
      productName: reserved.productName,
      quantity,
      unitPrice: reserved.unitPrice,
      subtotal: pricingExec.data.subtotal,
      vatRate: pricingExec.data.vatRate,
      vatAmount: pricingExec.data.vatAmount,
      serviceFee: pricingExec.data.serviceFee,
      total: pricingExec.data.total,
      currency: pricingExec.data.currency || "VND",
      notificationStatus: "PENDING",
    });
    order = orderExec.data.order;
    trace.push({
      step: 3,
      service: "order-service",
      providerId: orderExec.service.providerId || orderExec.service.name,
      priority: orderExec.service.priority,
      operation: "createOrder",
      action: `${orderExec.binding.method} ${orderExec.binding.resolvedPath}`,
      discoveredUrl: orderExec.service.url,
      language: orderExec.service.language,
      format: orderExec.service.format || "JSON",
      status: "OK",
      durationMs: orderExec.durationMs,
      detail: `Luu don ${order.orderId} (${order.total} VND)`,
    });
  } catch (err) {
    const comp = await compensateInventory(txId, productId, quantity, 3);
    const sagaStatus = comp.ok ? "COMPENSATED" : "COMPENSATION_FAILED";
    const compNote = comp.ok
      ? `Restock succeeded via ${comp.providerId}`
      : `Restock FAILED (${comp.error}); queued for async retry`;

    if (!comp.ok) {
      compensationRetryQueue.push({
        transactionId: txId,
        productId,
        quantity,
        attempts: 0,
        lastError: comp.error,
        queuedAt: new Date().toISOString(),
      });
    }

    pushSagaLedger({
      transactionId: txId,
      productId,
      quantity,
      customer,
      status: sagaStatus,
      failedStep: "order-service",
      error: err.message,
      compensationDetail: compNote,
      createdAt: new Date().toISOString(),
    });

    trace.push({
      step: 3,
      service: "order-service",
      operation: "createOrder",
      action: "POST /orders",
      status: "FAILED",
      detail: `${err.message}. Compensation: ${compNote}`,
    });

    return {
      statusCode: err.overloaded || err.statusCode === 503 ? 503 : 502,
      overloaded: Boolean(err.overloaded || err.statusCode === 503),
      payload: {
        transactionId: txId,
        error: `Order service failed: ${err.message}`,
        overloaded: Boolean(err.overloaded || err.statusCode === 503),
        compensated: comp.ok,
        sagaStatus,
        ...(debug ? { _debug: { pricingPolicy, criteria, trace } } : {}),
      },
    };
  }

  // Step 4: Best-effort notification with Outbox retry queue
  let notificationStatus = "SENT";
  const notifMessage = `Don hang ${order.orderId}: ${order.quantity} x ${order.productName}`;
  try {
    const ntfExec = await executeOperationWithFailover(
      "notification-service",
      "sendNotification",
      {
        orderId: order.orderId,
        transactionId: txId,
        customer: order.customer,
        message: notifMessage,
        total: order.total,
      }
    );
    const ntfProviderId = ntfExec.service.providerId || ntfExec.service.name;
    await executeOperationWithFailover(
      "order-service",
      "updateOrderNotification",
      { notificationStatus: "SENT" },
      { pathParams: { orderId: order.orderId } }
    ).catch(() => {});
    order.notificationStatus = "SENT";

    trace.push({
      step: 4,
      service: "notification-service",
      providerId: ntfProviderId,
      priority: ntfExec.service.priority,
      operation: "sendNotification",
      action: `${ntfExec.binding.method} ${ntfExec.binding.resolvedPath}`,
      discoveredUrl: ntfExec.service.url,
      language: ntfExec.service.language,
      format: ntfExec.service.format || "JSON",
      status: "OK",
      durationMs: ntfExec.durationMs,
      detail: `Da gui thong bao qua ${ntfProviderId}`,
    });
  } catch (err) {
    notificationStatus = "DEFERRED_RETRY_PENDING";
    order.notificationStatus = notificationStatus;
    await executeOperationWithFailover(
      "order-service",
      "updateOrderNotification",
      { notificationStatus },
      { pathParams: { orderId: order.orderId } }
    ).catch(() => {});

    if (notificationOutbox.length >= MAX_NOTIFICATION_OUTBOX) {
      notificationOutbox.shift();
    }
    notificationOutbox.push({
      orderId: order.orderId,
      transactionId: txId,
      customer: order.customer,
      message: notifMessage,
      total: order.total,
      attempts: 0,
      lastError: err.message,
      queuedAt: new Date().toISOString(),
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

  pushSagaLedger({
    transactionId: txId,
    orderId: order.orderId,
    productId,
    quantity,
    customer,
    total: order.total,
    status: "COMMITTED",
    notificationStatus,
    pricingProvider: pricingExec.service.providerId || pricingExec.service.name,
    createdAt: new Date().toISOString(),
  });

  const debugMeta = {
    pricingPolicy,
    criteria,
    sagaStatus: "COMMITTED",
    idempotentReplay: false,
    trace,
  };
  setCompletedOrder(txId, {
    transactionId: txId,
    order,
    notificationStatus,
    _debug: debugMeta,
  });

  const responsePayload = {
    transactionId: txId,
    order,
    notificationStatus,
  };
  if (debug) {
    responsePayload._debug = debugMeta;
  }
  return { statusCode: 201, payload: responsePayload };
}

function recordSimEvent(outcome, latencyMs) {
  const now = Date.now();
  blackFridayState.simSession.total += 1;
  if (outcome === "success") {
    blackFridayState.simSession.success += 1;
  } else if (outcome === "overloaded") {
    blackFridayState.simSession.overloaded += 1;
  } else {
    blackFridayState.simSession.failed += 1;
  }
  if (Number.isFinite(latencyMs)) {
    const prev = blackFridayState.simSession.avgLatencyMs;
    blackFridayState.simSession.avgLatencyMs =
      prev > 0 ? 0.85 * prev + 0.15 * latencyMs : latencyMs;
  }
  blackFridayState.simRecentEvents.push({ ts: now, outcome, latencyMs });
  const cutoff = now - 6000;
  while (blackFridayState.simRecentEvents.length > 0 && blackFridayState.simRecentEvents[0].ts < cutoff) {
    blackFridayState.simRecentEvents.shift();
  }
}

function getBlackFridayPricingPolicy() {
  if (blackFridayState.pricingMode === "json_only") return "json_only";
  if (blackFridayState.pricingMode === "xml_only") return "xml_only";
  return "all";
}

function spawnSimRequest(kind) {
  if (blackFridayState.simInFlight >= 45) return;
  const products = ["P01", "P02", "P03"];
  const productId = products[blackFridayState.seq % products.length];
  const seq = ++blackFridayState.seq;
  const startedAt = Date.now();
  blackFridayState.simInFlight += 1;

  const runPromise = (async () => {
    if (kind === "order") {
      const res = await runOrderWorkflow(
        {
          productId,
          quantity: 1,
          customer: `BF-Khach #${seq}`,
          pricingPolicy: getBlackFridayPricingPolicy(),
        },
        { transactionId: `BF-TX-${seq}` }
      );
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return { outcome: "success" };
      }
      if (res.statusCode === 503 || res.overloaded || res.payload?.overloaded) {
        return { outcome: "overloaded" };
      }
      return { outcome: "failed" };
    }

    if (kind === "quote") {
      const res = await runQuoteWorkflow({
        productId,
        quantity: (seq % 3) + 1,
        pricingPolicy: getBlackFridayPricingPolicy(),
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return { outcome: "success" };
      }
      return { outcome: res.statusCode === 503 ? "overloaded" : "failed" };
    }

    await executeOperationWithFailover("notification-service", "sendNotification", {
      orderId: `BF-PROMO-${seq}`,
      transactionId: `BF-PROMO-TX-${seq}`,
      customer: "Flash Sale",
      message: "Black Friday Deal 50% dang dien ra!",
      total: 0,
    });
    return { outcome: "success" };
  })();

  runPromise
    .then((result) => {
      recordSimEvent(result.outcome, Date.now() - startedAt);
    })
    .catch((err) => {
      const isOverloaded = Boolean(err && (err.overloaded || err.statusCode === 503));
      recordSimEvent(isOverloaded ? "overloaded" : "failed", Date.now() - startedAt);
    })
    .finally(() => {
      blackFridayState.simInFlight = Math.max(0, blackFridayState.simInFlight - 1);
    });
}

function blackFridayTick() {
  if (!blackFridayState.active) return;
  const profile = INTENSITY_PROFILES[blackFridayState.intensity] || INTENSITY_PROFILES.peak;
  const dtSec = 0.25;

  blackFridayState.accOrders += profile.ordersPerSec * dtSec;
  blackFridayState.accQuotes += profile.quotesPerSec * dtSec;
  blackFridayState.accPromos += profile.promoNotifsPerSec * dtSec;

  while (blackFridayState.accOrders >= 1) {
    blackFridayState.accOrders -= 1;
    spawnSimRequest("order");
  }
  while (blackFridayState.accQuotes >= 1) {
    blackFridayState.accQuotes -= 1;
    spawnSimRequest("quote");
  }
  while (blackFridayState.accPromos >= 1) {
    blackFridayState.accPromos -= 1;
    spawnSimRequest("promo");
  }
}

async function resetUpstreamMetrics() {
  try {
    const regRes = await fetch(`${REGISTRY_URL}/services`, { signal: AbortSignal.timeout(3000) });
    if (!regRes.ok) return;
    const regData = await regRes.json();
    const services = regData.services || [];
    await Promise.allSettled(
      services
        .filter((s) => s.status === "UP" && s.name !== "esb-gateway" && s.url)
        .map((s) =>
          fetch(`${s.url}/reset-metrics`, {
            method: "POST",
            signal: AbortSignal.timeout(2000),
          })
        )
    );
  } catch {
    // ignore metrics reset failures
  }
}

async function startBlackFriday(options = {}) {
  const intensity = INTENSITY_PROFILES[options.intensity] ? options.intensity : "peak";
  const pricingMode = ["all", "json_only", "xml_only"].includes(options.pricingMode)
    ? options.pricingMode
    : "all";
  if (["priority", "round_robin", "least_load"].includes(options.lbStrategy)) {
    lbConfig.strategy = options.lbStrategy;
  } else if (lbConfig.strategy === "priority") {
    lbConfig.strategy = "round_robin";
  }

  try {
    await executeOperationWithFailover("inventory-service", "prepareFlashSaleStock", {
      minStock: 5000,
    });
  } catch (err) {
    console.log(`[esb] prepareFlashSaleStock skipped: ${err.message}`);
  }

  await resetUpstreamMetrics();
  resetAllProviderSessionStats();

  blackFridayState.intensity = intensity;
  blackFridayState.pricingMode = pricingMode;
  blackFridayState.active = true;
  blackFridayState.startedAt = new Date().toISOString();
  blackFridayState.accOrders = 0;
  blackFridayState.accQuotes = 0;
  blackFridayState.accPromos = 0;
  blackFridayState.simSession = {
    total: 0,
    success: 0,
    overloaded: 0,
    failed: 0,
    avgLatencyMs: 0,
  };
  blackFridayState.simRecentEvents.length = 0;

  if (blackFridayState.tickTimer) {
    clearInterval(blackFridayState.tickTimer);
  }
  blackFridayState.tickTimer = setInterval(blackFridayTick, 250);
  blackFridayTick();
  return buildBlackFridayStatus();
}

function stopBlackFriday() {
  blackFridayState.active = false;
  if (blackFridayState.tickTimer) {
    clearInterval(blackFridayState.tickTimer);
    blackFridayState.tickTimer = null;
  }
  return buildBlackFridayStatus();
}

async function buildBlackFridayStatus() {
  const now = Date.now();
  let allRegistered = [];
  try {
    const regRes = await fetch(`${REGISTRY_URL}/services`, { signal: AbortSignal.timeout(3000) });
    if (regRes.ok) {
      const regData = await regRes.json();
      allRegistered = Array.isArray(regData.services) ? regData.services : [];
    }
  } catch {
    allRegistered = [];
  }

  const recentCutoff = now - 6000;
  while (
    blackFridayState.simRecentEvents.length > 0 &&
    blackFridayState.simRecentEvents[0].ts < recentCutoff
  ) {
    blackFridayState.simRecentEvents.shift();
  }
  const recentEvents = blackFridayState.simRecentEvents;
  const recentTotal = recentEvents.length;
  const recentSuccess = recentEvents.filter((e) => e.outcome === "success").length;
  const recentOverloadedCount = recentEvents.filter((e) => e.outcome === "overloaded").length;
  const recentRps = Number((recentTotal / 6).toFixed(1));
  const recentSuccessRate =
    recentTotal > 0 ? Math.round((recentSuccess / recentTotal) * 100) : 100;
  const recentLatencySum = recentEvents.reduce((acc, e) => acc + (e.latencyMs || 0), 0);
  const recentAvgLatencyMs =
    recentTotal > 0
      ? Math.round(recentLatencySum / recentTotal)
      : Math.round(blackFridayState.simSession.avgLatencyMs || 0);

  const services = CORE_SERVICES.map((svcName) => {
    const list = allRegistered.filter((r) => r.name === svcName);
    const upList = list.filter((r) => r.status === "UP");
    const totalSessionHandled = list.reduce((acc, r) => {
      const st = getProviderStats(r.providerId || r.name);
      return acc + st.sessionHandled;
    }, 0);

    let totalCapacityRps = 0;
    let totalCurrentRps = 0;
    let serviceOverloaded = false;
    let baseCount = 0;
    let scaleCount = 0;

    const providers = list.map((rec) => {
      const pid = rec.providerId || rec.name;
      const st = getProviderStats(pid);
      pruneOldTimestamps(st.recentCalls, 5000, now);
      pruneOldTimestamps(st.recentOverloads, 5000, now);

      const scaleGroup = rec.metadata?.scaleGroup || "base";
      if (rec.status === "UP") {
        if (scaleGroup === "black-friday-scale") scaleCount += 1;
        else baseCount += 1;
      }

      const tele = rec.telemetry || {};
      const maxRps = Number(tele.maxRps ?? rec.metadata?.maxRps ?? 4);
      const maxConcurrent = Number(tele.maxConcurrent ?? rec.metadata?.maxConcurrent ?? 6);
      const currentRps = Number(
        tele.currentRps !== undefined
          ? tele.currentRps
          : (st.recentCalls.length / 5).toFixed(1)
      );
      const inFlight = Math.max(Number(tele.inFlight || 0), st.inFlight);
      const loadPercent = Number(
        tele.loadPercent !== undefined
          ? tele.loadPercent
          : maxRps > 0
            ? Math.round((currentRps / maxRps) * 100)
            : 0
      );
      const overloaded =
        rec.status === "UP" &&
        (Boolean(tele.overloaded) ||
          st.recentOverloads.length > 0 ||
          loadPercent >= 95);

      if (rec.status === "UP") {
        totalCapacityRps += maxRps;
        totalCurrentRps += currentRps;
        if (overloaded) serviceOverloaded = true;
      }

      const trafficSharePercent =
        totalSessionHandled > 0
          ? Math.round((st.sessionHandled / totalSessionHandled) * 100)
          : 0;

      return {
        providerId: pid,
        url: rec.url,
        status: rec.status,
        scaleGroup,
        format: rec.format || "JSON",
        loadPercent,
        currentRps,
        maxRps,
        inFlight,
        maxConcurrent,
        handledInSession: st.sessionHandled,
        rejectedInSession: st.sessionRejected,
        trafficSharePercent,
        avgLatencyMs: Math.round(tele.avgLatencyMs || st.avgLatencyMs || 0),
        overloaded,
      };
    });

    const svcLoadPercent =
      totalCapacityRps > 0 ? Math.min(150, Math.round((totalCurrentRps / totalCapacityRps) * 100)) : 0;
    if (upList.length === 0 || svcLoadPercent >= 95) {
      serviceOverloaded = true;
    }

    return {
      name: svcName,
      upCount: upList.length,
      baseCount,
      scaleCount,
      totalCapacityRps: Number(totalCapacityRps.toFixed(1)),
      currentRps: Number(totalCurrentRps.toFixed(1)),
      loadPercent: svcLoadPercent,
      overloaded: serviceOverloaded,
      providers,
    };
  });

  const overloadedServices = services.filter((s) => s.overloaded).map((s) => s.name);
  const scaleServicesList = overloadedServices.flatMap(
    (svcName) => SCALE_CONTAINERS_BY_SERVICE[svcName] || []
  );

  const profile = INTENSITY_PROFILES[blackFridayState.intensity] || INTENSITY_PROFILES.peak;
  const elapsedSec = blackFridayState.startedAt
    ? Math.max(0, Math.round((now - new Date(blackFridayState.startedAt).getTime()) / 1000))
    : 0;

  return {
    active: blackFridayState.active,
    startedAt: blackFridayState.startedAt,
    elapsedSec,
    intensity: blackFridayState.intensity,
    intensityLabel: profile.label,
    pricingMode: blackFridayState.pricingMode,
    lbStrategy: lbConfig.strategy,
    simInFlight: blackFridayState.simInFlight,
    summary: {
      recentRps,
      recentSuccessRate,
      recentOverloadedCount,
      recentTotal,
      avgLatencyMs: recentAvgLatencyMs,
      totalRequests: blackFridayState.simSession.total,
      totalSuccess: blackFridayState.simSession.success,
      totalOverloaded: blackFridayState.simSession.overloaded,
      totalFailed: blackFridayState.simSession.failed,
      overloadedCount: overloadedServices.length,
      healthyCount: services.length - overloadedServices.length,
    },
    overloadedServices,
    services,
    recommendedCommands: {
      scaleAll: "docker compose --profile black-friday up -d",
      scaleOverloaded:
        scaleServicesList.length > 0
          ? `docker compose --profile black-friday up -d ${scaleServicesList.join(" ")}`
          : "docker compose --profile black-friday up -d",
      scaleDown:
        "docker compose --profile black-friday rm -sf inventory-service-scale-1 inventory-service-scale-2 pricing-legacy-scale-1 pricing-modern-json-scale-1 order-service-scale-1 order-service-scale-2 notification-service-scale-1 notification-service-scale-2",
    },
  };
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;
  const debug = isDebugRequested(req, parsedUrl);

  try {
    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { status: "UP", service: "esb", providerId: PROVIDER_ID });
    }

    if (req.method === "GET" && (pathname === "/contract" || pathname === "/openapi.json")) {
      return sendJson(res, 200, ESB_CONTRACT);
    }

    if (req.method === "GET" && pathname === "/api/products") {
      const exec = await executeOperationWithFailover("inventory-service", "listProducts");
      const payload = { products: exec.data.products || [] };
      if (debug) {
        payload._debug = {
          providerId: exec.service.providerId || exec.service.name,
          discoveredUrl: exec.service.url,
          operation: "listProducts",
          bindingPath: exec.binding.resolvedPath,
        };
      }
      return sendJson(res, 200, payload);
    }

    if (req.method === "POST" && pathname === "/api/quote") {
      const body = await readJsonBody(req);
      const result = await runQuoteWorkflow(body, debug);
      return sendJson(res, result.statusCode, result.payload);
    }

    if (req.method === "POST" && pathname === "/api/orders") {
      const body = await readJsonBody(req);
      const headerKey =
        typeof req.headers["idempotency-key"] === "string"
          ? req.headers["idempotency-key"].trim()
          : "";
      const bodyKey =
        typeof body.transactionId === "string" ? body.transactionId.trim() : "";
      const transactionId =
        headerKey || bodyKey || `TX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

      const result = await runOrderWorkflow(body, { transactionId, debug });
      return sendJson(res, result.statusCode, result.payload);
    }

    if (req.method === "GET" && pathname === "/api/orders") {
      const exec = await executeOperationWithFailover("order-service", "listOrders");
      return sendJson(res, 200, {
        orders: exec.data.orders || [],
        totalCount: exec.data.totalCount ?? (exec.data.orders || []).length,
      });
    }

    if (req.method === "GET" && pathname === "/api/notifications") {
      try {
        const discovered = await discoverService("notification-service");
        const candidates =
          Array.isArray(discovered.candidates) && discovered.candidates.length > 0
            ? discovered.candidates
            : [discovered];

        const settled = await Promise.allSettled(
          candidates.map(async (c) => {
            const inv = await invokeOperation(c, "listNotifications");
            return { candidate: c, data: inv.data };
          })
        );

        const merged = [];
        let firstPort = null;
        for (const item of settled) {
          if (item.status !== "fulfilled") continue;
          const { candidate, data } = item.value;
          if (firstPort === null && data.port !== undefined) {
            firstPort = data.port;
          }
          for (const n of data.notifications || []) {
            merged.push({
              ...n,
              handledByProvider: n.handledByProvider || candidate.providerId || candidate.name,
            });
          }
        }
        merged.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));

        return sendJson(res, 200, {
          available: true,
          activeProviderId: discovered.providerId || discovered.name,
          port: firstPort || discovered.metadata?.port || 5003,
          notifications: merged,
        });
      } catch (err) {
        return sendJson(res, 200, {
          available: false,
          notifications: [],
          message: `Notification service dang tat hoac khong the ket noi (${err.message})`,
        });
      }
    }

    if (req.method === "GET" && pathname === "/api/transactions") {
      return sendJson(res, 200, {
        transactions: sagaLedger,
        compensationQueue: compensationRetryQueue,
        notificationOutbox,
      });
    }

    if (req.method === "POST" && pathname === "/api/black-friday/start") {
      const body = await readJsonBody(req);
      const status = await startBlackFriday(body || {});
      return sendJson(res, 200, status);
    }

    if (req.method === "POST" && pathname === "/api/black-friday/stop") {
      const status = await stopBlackFriday();
      return sendJson(res, 200, status);
    }

    if (req.method === "GET" && pathname === "/api/black-friday/status") {
      const status = await buildBlackFridayStatus();
      return sendJson(res, 200, status);
    }

    if (req.method === "POST" && pathname === "/api/load-balancer/config") {
      const body = await readJsonBody(req);
      if (body.strategy && ["priority", "round_robin", "least_load"].includes(body.strategy)) {
        lbConfig.strategy = body.strategy;
      }
      if (body.intensity && INTENSITY_PROFILES[body.intensity]) {
        blackFridayState.intensity = body.intensity;
      }
      if (body.pricingMode && ["all", "json_only", "xml_only"].includes(body.pricingMode)) {
        blackFridayState.pricingMode = body.pricingMode;
      }
      const status = await buildBlackFridayStatus();
      return sendJson(res, 200, status);
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      stopBlackFriday();
      lbConfig.strategy = "priority";
      providerStats.clear();
      rrCounters.clear();
      blackFridayState.startedAt = null;
      blackFridayState.seq = 0;
      blackFridayState.simSession = {
        total: 0,
        success: 0,
        overloaded: 0,
        failed: 0,
        avgLatencyMs: 0,
      };
      blackFridayState.simRecentEvents.length = 0;
      completedOrdersByTx.clear();
      sagaLedger.length = 0;
      compensationRetryQueue.length = 0;
      notificationOutbox.length = 0;
      const results = {};

      try {
        const resetStatusRes = await fetch(`${REGISTRY_URL}/providers/reset-status`, {
          method: "POST",
          signal: AbortSignal.timeout(3000),
        });
        results.registryStatusReset = resetStatusRes.ok ? "reset" : `HTTP ${resetStatusRes.status}`;
      } catch (err) {
        results.registryStatusReset = `skipped (${err.message})`;
      }

      const opByService = {
        "inventory-service": "resetInventory",
        "order-service": "resetOrders",
        "notification-service": "resetNotifications",
      };

      try {
        const regRes = await fetch(`${REGISTRY_URL}/services`, { signal: AbortSignal.timeout(3000) });
        const regData = await regRes.json();
        const services = regData.services || [];
        const resetInvDone = new Set();
        const resetOrderDone = new Set();

        for (const svc of services) {
          const key = svc.providerId || svc.name;
          if (svc.name === "pricing-service" && svc.url) {
            try {
              await fetch(`${svc.url}/reset-metrics`, {
                method: "POST",
                signal: AbortSignal.timeout(2000),
              });
              results[key] = "metrics-reset";
            } catch (err) {
              results[key] = `skipped (${err.message})`;
            }
            continue;
          }
          const opId = opByService[svc.name];
          if (!opId) continue;
          if (svc.name === "inventory-service") {
            if (resetInvDone.has(svc.name)) {
              results[key] = "shared-sqlite-already-reset";
              continue;
            }
          }
          if (svc.name === "order-service") {
            if (resetOrderDone.has(svc.name)) {
              try {
                await fetch(`${svc.url}/reset-metrics`, {
                  method: "POST",
                  signal: AbortSignal.timeout(2000),
                });
              } catch {
                // ignore
              }
              results[key] = "shared-sqlite-already-reset";
              continue;
            }
          }
          try {
            await invokeOperation(svc, opId);
            results[key] = "reset";
            if (svc.name === "inventory-service") resetInvDone.add(svc.name);
            if (svc.name === "order-service") resetOrderDone.add(svc.name);
          } catch (err) {
            results[key] = `skipped (${err.message})`;
          }
        }
      } catch (err) {
        results.servicesReset = `skipped (${err.message})`;
      }

      return sendJson(res, 200, { ok: true, results });
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, err.statusCode || 502, { error: err.message || "ESB error" });
  }
});

async function shutdown(sig) {
  console.log(`[${PROVIDER_ID}] Received ${sig}, shutting down...`);
  stopBlackFriday();
  if (hbTimer) clearTimeout(hbTimer);
  if (workersTimer) clearInterval(workersTimer);
  await deregisterFromRegistry();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[esb] Enterprise Service Bus listening on 0.0.0.0:${PORT} (Registry: ${REGISTRY_URL})`);
  startBackgroundTasks();
});
