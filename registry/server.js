const http = require("node:http");

const PORT = Number(process.env.PORT || 4000);
const HEARTBEAT_TTL_MS = 8000;

const providers = new Map();

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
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

function validateContract(contract) {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    return {
      valid: false,
      error: "Field 'contract' must be a valid OpenAPI 3.x or WSDL-1.1 descriptor object",
    };
  }

  if (typeof contract.openapi === "string" && contract.openapi.startsWith("3.")) {
    if (!contract.info || typeof contract.info.title !== "string" || !contract.info.title.trim()) {
      return { valid: false, error: "OpenAPI contract requires 'info.title'" };
    }
    if (!contract.info.version || typeof contract.info.version !== "string") {
      return { valid: false, error: "OpenAPI contract requires 'info.version'" };
    }
    if (!contract.paths || typeof contract.paths !== "object" || Object.keys(contract.paths).length === 0) {
      return { valid: false, error: "OpenAPI contract requires non-empty 'paths'" };
    }
    return {
      valid: true,
      contractStandard: `OpenAPI ${contract.openapi}`,
    };
  }

  if (contract.contractStandard === "WSDL-1.1") {
    if (typeof contract.wsdlUrl !== "string" || !contract.wsdlUrl.trim()) {
      return { valid: false, error: "WSDL-1.1 contract requires 'wsdlUrl'" };
    }
    if (
      !contract.operations ||
      typeof contract.operations !== "object" ||
      Object.keys(contract.operations).length === 0
    ) {
      return { valid: false, error: "WSDL-1.1 contract requires non-empty 'operations'" };
    }
    return {
      valid: true,
      contractStandard: "WSDL-1.1",
    };
  }

  return {
    valid: false,
    error: "Contract must conform to OpenAPI 3.x ('openapi': '3.0.3') or 'contractStandard': 'WSDL-1.1'",
  };
}

function extractOperationIds(contract) {
  const ops = [];
  if (!contract || typeof contract !== "object") return ops;
  if (contract.paths && typeof contract.paths === "object") {
    for (const pathObj of Object.values(contract.paths)) {
      if (!pathObj || typeof pathObj !== "object") continue;
      for (const methodObj of Object.values(pathObj)) {
        if (methodObj && typeof methodObj === "object" && methodObj.operationId) {
          ops.push(String(methodObj.operationId));
        }
      }
    }
  }
  if (contract.operations && typeof contract.operations === "object") {
    for (const opId of Object.keys(contract.operations)) {
      ops.push(String(opId));
    }
  }
  return Array.from(new Set(ops));
}

function compareProviders(a, b) {
  const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 100;
  const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 100;
  if (pa !== pb) return pa - pb;
  const ra = String(a.registeredAt || "");
  const rb = String(b.registeredAt || "");
  if (ra !== rb) return ra.localeCompare(rb);
  return String(a.providerId || "").localeCompare(String(b.providerId || ""));
}

function getNumericMetric(record, sortBy) {
  const meta = record.metadata || {};
  switch (sortBy) {
    case "serviceFee":
    case "fee":
      return Number.isFinite(Number(meta.serviceFee)) ? Number(meta.serviceFee) : null;
    case "vatRate":
      return Number.isFinite(Number(meta.vatRate)) ? Number(meta.vatRate) : null;
    case "slaMs":
      return Number.isFinite(Number(meta.slaMs)) ? Number(meta.slaMs) : null;
    case "priority":
      return Number.isFinite(Number(record.priority)) ? Number(record.priority) : 100;
    default:
      return null;
  }
}

function compareByCriteria(a, b, sortBy = "priority", order = "asc") {
  const dir = String(order).toLowerCase() === "desc" ? -1 : 1;
  if (sortBy && sortBy !== "priority") {
    const va = getNumericMetric(a, sortBy);
    const vb = getNumericMetric(b, sortBy);
    if (va !== null && vb !== null && va !== vb) {
      return (va - vb) * dir;
    }
    if (va !== null && vb === null) return -1;
    if (va === null && vb !== null) return 1;
  } else if (dir === -1) {
    const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 100;
    const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 100;
    if (pa !== pb) return (pa - pb) * dir;
  }
  return compareProviders(a, b);
}

function matchesCriteria(record, criteria) {
  const meta = record.metadata || {};
  const contract = record.contract || {};

  if (criteria.format) {
    const fmt = String(record.format || contract.format || "").toLowerCase();
    if (!fmt.includes(criteria.format.toLowerCase())) return false;
  }

  if (criteria.protocol) {
    const proto = String(contract.protocol || record.protocol || "").toLowerCase();
    if (!proto.includes(criteria.protocol.toLowerCase())) return false;
  }

  if (criteria.tier) {
    if (String(meta.tier || "").toLowerCase() !== criteria.tier.toLowerCase()) return false;
  }

  if (criteria.region) {
    if (String(meta.region || "").toLowerCase() !== criteria.region.toLowerCase()) return false;
  }

  if (criteria.maxFee !== null && Number.isFinite(criteria.maxFee)) {
    const fee = Number(meta.serviceFee);
    if (!Number.isFinite(fee) || fee > criteria.maxFee) return false;
  }

  if (criteria.maxVatRate !== null && Number.isFinite(criteria.maxVatRate)) {
    const vat = Number(meta.vatRate);
    if (!Number.isFinite(vat) || vat > criteria.maxVatRate) return false;
  }

  return true;
}

function parseCriteriaParams(searchParams) {
  const numOrNull = (val) => {
    if (val === null || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };
  return {
    sortBy: searchParams.get("sortBy") || "priority",
    order: (searchParams.get("order") || "asc").toLowerCase() === "desc" ? "desc" : "asc",
    format: searchParams.get("format") || "",
    protocol: searchParams.get("protocol") || "",
    tier: searchParams.get("tier") || "",
    region: searchParams.get("region") || "",
    maxFee: numOrNull(searchParams.get("maxFee")),
    maxVatRate: numOrNull(searchParams.get("maxVatRate")),
  };
}

function isRecordUp(record, now = Date.now()) {
  if (record.manualStatus === "DOWN") return false;
  return now - record.lastHeartbeat <= HEARTBEAT_TTL_MS;
}

function getActiveProviderIdByService(now = Date.now()) {
  const byService = new Map();
  for (const record of providers.values()) {
    if (!isRecordUp(record, now)) continue;
    if (!byService.has(record.name)) {
      byService.set(record.name, []);
    }
    byService.get(record.name).push(record);
  }
  const activeMap = new Map();
  for (const [serviceName, list] of byService.entries()) {
    list.sort(compareProviders);
    if (list.length > 0) {
      activeMap.set(serviceName, list[0].providerId);
    }
  }
  return activeMap;
}

function enrichRecord(record, now = Date.now(), activeProviderId = null) {
  const ageMs = now - record.lastHeartbeat;
  const heartbeatStatus = ageMs <= HEARTBEAT_TTL_MS ? "UP" : "DOWN";
  const manualStatus = record.manualStatus === "DOWN" ? "DOWN" : null;
  const status = manualStatus === "DOWN" ? "DOWN" : heartbeatStatus;
  const statusReason =
    manualStatus === "DOWN"
      ? "MANUAL_DOWN"
      : heartbeatStatus === "DOWN"
        ? "HEARTBEAT_EXPIRED"
        : "HEALTHY";

  const telemetry = record.telemetry && typeof record.telemetry === "object" ? record.telemetry : null;
  const loadPercent = Number(telemetry?.loadPercent || 0);
  let loadStatus = "HEALTHY";
  if (status === "DOWN") {
    loadStatus = "DOWN";
  } else if (telemetry?.overloaded || loadPercent >= 95) {
    loadStatus = "OVERLOADED";
  } else if (loadPercent >= 70) {
    loadStatus = "HIGH_LOAD";
  }

  return {
    ...record,
    telemetry,
    loadStatus,
    heartbeatStatus,
    manualStatus,
    status,
    statusReason,
    isActive: Boolean(activeProviderId && record.providerId === activeProviderId && status === "UP"),
    lastHeartbeatAgoMs: ageMs,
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

  try {
    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { status: "UP", service: "registry" });
    }

    if (req.method === "POST" && pathname === "/register") {
      const body = await readJsonBody(req);
      if (!body.name || !body.url) {
        return sendJson(res, 400, { error: "Fields 'name' and 'url' are required" });
      }

      const validation = validateContract(body.contract);
      if (!validation.valid) {
        return sendJson(res, 400, { error: `Invalid service contract: ${validation.error}` });
      }

      const now = Date.now();
      const name = String(body.name);
      const normalizedUrl = String(body.url).replace(/\/+$/, "");
      const providerId = body.providerId ? String(body.providerId) : `${name}@${normalizedUrl}`;
      const existing = providers.get(providerId);
      const priority = Number.isFinite(Number(body.priority))
        ? Number(body.priority)
        : existing
          ? existing.priority
          : 100;

      const metadata =
        body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
          ? body.metadata
          : {};
      const telemetry =
        body.telemetry && typeof body.telemetry === "object" && !Array.isArray(body.telemetry)
          ? body.telemetry
          : existing
            ? existing.telemetry || null
            : null;
      const wsdlUrl = body.wsdlUrl || body.contract.wsdlUrl || null;

      const record = {
        providerId,
        name,
        url: normalizedUrl,
        priority,
        language: body.language || "unknown",
        format: body.format || "JSON",
        description: body.description || "",
        metadata,
        telemetry,
        contractStandard: validation.contractStandard,
        wsdlUrl,
        contract: body.contract,
        registeredAt: existing ? existing.registeredAt : new Date(now).toISOString(),
        lastHeartbeat: now,
        manualStatus: existing ? existing.manualStatus : null,
      };
      providers.set(providerId, record);

      const activeMap = getActiveProviderIdByService(now);
      return sendJson(res, 200, {
        registered: true,
        service: enrichRecord(record, now, activeMap.get(record.name)),
      });
    }

    if (req.method === "DELETE" && pathname.startsWith("/register/")) {
      const id = decodeURIComponent(pathname.slice("/register/".length));
      const expectedUrl = parsedUrl.searchParams.get("url");
      const normalizedExpected = expectedUrl ? expectedUrl.replace(/\/+$/, "") : null;

      if (providers.has(id)) {
        const existing = providers.get(id);
        if (normalizedExpected && existing.url !== normalizedExpected) {
          return sendJson(res, 200, {
            deleted: false,
            providerId: id,
            reason: "Stored URL differs from deregister URL",
          });
        }
        providers.delete(id);
        return sendJson(res, 200, { deleted: true, providerId: id, name: existing.name });
      }

      let deletedCount = 0;
      for (const [key, rec] of providers.entries()) {
        if (rec.name === id && (!normalizedExpected || rec.url === normalizedExpected)) {
          providers.delete(key);
          deletedCount += 1;
        }
      }
      return sendJson(res, 200, { deleted: deletedCount > 0, id, deletedCount });
    }

    if (req.method === "POST" && pathname === "/providers/reset-status") {
      for (const rec of providers.values()) {
        rec.manualStatus = null;
      }
      return sendJson(res, 200, { ok: true, resetCount: providers.size });
    }

    if (
      (req.method === "POST" || req.method === "PATCH") &&
      pathname.startsWith("/providers/") &&
      pathname.endsWith("/status")
    ) {
      const rawId = pathname.slice("/providers/".length, -"/status".length);
      const providerId = decodeURIComponent(rawId);
      const existing = providers.get(providerId);
      if (!existing) {
        return sendJson(res, 404, { error: `Provider '${providerId}' not registered` });
      }

      const body = await readJsonBody(req);
      const next = String(body.status || "").toUpperCase();
      if (next !== "UP" && next !== "DOWN") {
        return sendJson(res, 400, { error: "Field 'status' must be 'UP' or 'DOWN'" });
      }

      const now = Date.now();
      existing.manualStatus = next === "DOWN" ? "DOWN" : null;

      const activeMap = getActiveProviderIdByService(now);
      const activeId = activeMap.get(existing.name) || null;
      const activeRec = activeId ? providers.get(activeId) : null;

      return sendJson(res, 200, {
        ok: true,
        provider: enrichRecord(existing, now, activeId),
        activeProvider: activeRec ? enrichRecord(activeRec, now, activeId) : null,
      });
    }

    if (req.method === "GET" && pathname.startsWith("/discover/")) {
      const name = decodeURIComponent(pathname.slice("/discover/".length));
      const criteria = parseCriteriaParams(parsedUrl.searchParams);
      const now = Date.now();

      const allRaw = Array.from(providers.values())
        .filter((rec) => rec.name === name)
        .sort(compareProviders);

      if (allRaw.length === 0) {
        return sendJson(res, 404, { error: `Service '${name}' not registered` });
      }

      const activeMap = getActiveProviderIdByService(now);
      const activeId = activeMap.get(name) || null;
      const all = allRaw.map((rec) => enrichRecord(rec, now, activeId));
      const upCandidates = all.filter((rec) => rec.status === "UP");

      if (upCandidates.length === 0) {
        return sendJson(res, 404, {
          error: `Service '${name}' has no UP providers (${all.length} registered, all DOWN)`,
          providers: all,
        });
      }

      const matchedUp = upCandidates
        .filter((rec) => matchesCriteria(rec, criteria))
        .sort((a, b) => compareByCriteria(a, b, criteria.sortBy, criteria.order));

      if (matchedUp.length === 0) {
        return sendJson(res, 404, {
          error: `No UP providers for '${name}' match criteria`,
          criteria,
          upProviders: upCandidates.map((p) => ({
            providerId: p.providerId,
            format: p.format,
            metadata: p.metadata,
          })),
        });
      }

      const selected = matchedUp[0];
      return sendJson(res, 200, {
        ...selected,
        candidates: matchedUp,
        criteria,
        totalRegistered: all.length,
        upCount: upCandidates.length,
        matchedCount: matchedUp.length,
      });
    }

    if (req.method === "GET" && pathname === "/search") {
      const q = (parsedUrl.searchParams.get("q") || "").trim().toLowerCase();
      const serviceFilter = (parsedUrl.searchParams.get("service") || "").trim().toLowerCase();
      const statusFilter = (parsedUrl.searchParams.get("status") || "").trim().toUpperCase();
      const criteria = parseCriteriaParams(parsedUrl.searchParams);
      const now = Date.now();
      const activeMap = getActiveProviderIdByService(now);

      const list = Array.from(providers.values())
        .map((rec) => enrichRecord(rec, now, activeMap.get(rec.name)))
        .filter((rec) => {
          if (serviceFilter && String(rec.name || "").toLowerCase() !== serviceFilter) return false;
          if (statusFilter && rec.status !== statusFilter) return false;
          if (!matchesCriteria(rec, criteria)) return false;
          if (q) {
            const opIds = extractOperationIds(rec.contract).join(" ").toLowerCase();
            const haystack = [
              rec.name,
              rec.providerId,
              rec.description,
              rec.language,
              rec.format,
              opIds,
            ]
              .join(" ")
              .toLowerCase();
            if (!haystack.includes(q)) return false;
          }
          return true;
        })
        .sort((a, b) => compareByCriteria(a, b, criteria.sortBy, criteria.order));

      return sendJson(res, 200, {
        count: list.length,
        criteria: { q, service: serviceFilter, status: statusFilter, ...criteria },
        services: list,
      });
    }

    if (req.method === "GET" && pathname === "/services") {
      const now = Date.now();
      const activeMap = getActiveProviderIdByService(now);
      const list = Array.from(providers.values())
        .map((rec) => enrichRecord(rec, now, activeMap.get(rec.name)))
        .sort((a, b) => {
          const nameCmp = String(a.name || "").localeCompare(String(b.name || ""));
          if (nameCmp !== 0) return nameCmp;
          return compareProviders(a, b);
        });
      const serviceCount = new Set(list.map((s) => s.name)).size;

      return sendJson(res, 200, {
        heartbeatTtlMs: HEARTBEAT_TTL_MS,
        count: list.length,
        serviceCount,
        services: list,
      });
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 400, { error: err.message || "Bad request" });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[registry] Service Registry listening on 0.0.0.0:${PORT}`);
});
