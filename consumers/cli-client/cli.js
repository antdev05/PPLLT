const FALLBACK_ESB_URL = (process.env.ESB_URL || "http://esb:3000").replace(/\/+$/, "");
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");

async function requestJson(url, options) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status} from ${url}`);
  }
  return data;
}

async function resolveEsbUrl() {
  try {
    const res = await fetch(`${REGISTRY_URL}/discover/esb-gateway`, {
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.url) {
        return { url: String(data.url).replace(/\/+$/, ""), discovered: true };
      }
    }
  } catch {
    // Fallback to ESB_URL env var
  }
  return { url: FALLBACK_ESB_URL, discovered: false };
}

function parseFlags(rawArgs) {
  const positional = [];
  const flags = {};
  for (const arg of rawArgs) {
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  console.log("SOA CLI Consumer - Su dung:");
  console.log("  services                                     Xem danh sach provider trong Registry");
  console.log("  discover <service> [--sortBy=..] [--format=..] Tim provider theo tieu chi tu Registry");
  console.log("  products [--debug]                           Lay danh muc san pham qua ESB");
  console.log("  quote <productId> <qty> [--policy=..] [--debug] Bao gia qua ESB");
  console.log("  order <productId> <qty> [name] [--policy=..] [--key=..] [--debug] Dat hang qua ESB");
  console.log("  transactions                                 Xem nhat ky Saga & hang doi Outbox");
  console.log("  contract <esb|providerId>                    Xem OpenAPI/WSDL contract");
  console.log("  black-friday [start|stop|status] [--intensity=peak] [--lb=round_robin]");
}

async function main() {
  const [, , cmd, ...rawArgs] = process.argv;
  const { positional, flags } = parseFlags(rawArgs);
  const debug = Boolean(flags.debug);

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "services") {
    const data = await requestJson(`${REGISTRY_URL}/services`);
    console.log(`=== Service Registry (${data.count} providers / ${data.serviceCount} services) ===`);
    for (const s of data.services || []) {
      const fee = s.metadata?.serviceFee !== undefined ? ` | fee=${s.metadata.serviceFee}` : "";
      const vat =
        s.metadata?.vatRate !== undefined ? ` | vat=${Math.round(s.metadata.vatRate * 100)}%` : "";
      console.log(
        `- ${s.providerId || s.name} (${s.name}) [${s.status}] | ${s.url} | ${s.language} | ${s.format} | ${s.contractStandard || "-"}${fee}${vat}`
      );
    }
    return;
  }

  if (cmd === "discover") {
    const svcName = positional[0];
    if (!svcName) {
      throw new Error("Cu phap: discover <service> [--sortBy=serviceFee] [--format=JSON]");
    }
    const qs = new URLSearchParams();
    for (const k of ["sortBy", "order", "format", "protocol", "maxFee", "maxVatRate", "tier"]) {
      if (flags[k] !== undefined && flags[k] !== true) {
        qs.set(k, String(flags[k]));
      }
    }
    const query = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJson(`${REGISTRY_URL}/discover/${encodeURIComponent(svcName)}${query}`);
    console.log(`=== Discover '${svcName}' ===`);
    console.log(`Selected Provider: ${data.providerId} (${data.url})`);
    console.log(`Format/Standard:   ${data.format} / ${data.contractStandard}`);
    console.log(`Metadata:          ${JSON.stringify(data.metadata || {})}`);
    console.log(`Matched UP:        ${data.matchedCount}/${data.upCount}`);
    return;
  }

  if (cmd === "contract") {
    const target = positional[0];
    if (!target) {
      throw new Error("Cu phap: contract <esb|providerId>");
    }
    if (target === "esb" || target === "esb-gateway") {
      const { url } = await resolveEsbUrl();
      const contract = await requestJson(`${url}/contract`);
      console.log(JSON.stringify(contract, null, 2));
      return;
    }
    const data = await requestJson(`${REGISTRY_URL}/services`);
    const found = (data.services || []).find(
      (s) => s.providerId === target || s.name === target
    );
    if (!found) {
      throw new Error(`Khong tim thay provider '${target}' trong Registry`);
    }
    console.log(JSON.stringify(found.contract || {}, null, 2));
    return;
  }

  const { url: esbUrl, discovered } = await resolveEsbUrl();
  const headers = debug ? { "X-SOA-Debug": "true" } : {};

  if (cmd === "products") {
    const data = await requestJson(`${esbUrl}/api/products`, { headers });
    console.log(`=== Danh muc san pham (ESB: ${esbUrl}, discovered=${discovered}) ===`);
    for (const p of data.products || []) {
      console.log(`- ${p.id}: ${p.name} | Gia: ${p.unitPrice} VND | Ton kho: ${p.stock}`);
    }
    if (data._debug) {
      console.log("--- Debug ---");
      console.log(JSON.stringify(data._debug, null, 2));
    }
    return;
  }

  if (cmd === "quote") {
    const productId = positional[0];
    const quantity = Number(positional[1]);
    const pricingPolicy = flags.policy || "priority";
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw new Error("Cu phap: quote <productId> <quantity> [--policy=lowest_fee] [--debug]");
    }
    const data = await requestJson(`${esbUrl}/api/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ productId, quantity, pricingPolicy }),
    });
    console.log(`=== Bao gia cho ${quantity} x ${data.product?.name || productId} ===`);
    console.log(JSON.stringify(data.quote, null, 2));
    if (data._debug) {
      console.log(`--- Debug (Provider: ${data._debug.providerId}, Path: ${data._debug.bindingPath}, Protocol: ${data._debug.protocol}) ---`);
      console.log(data._debug.transformation?.requestPayload || "");
      console.log(data._debug.transformation?.responsePayload || "");
    }
    return;
  }

  if (cmd === "order") {
    const productId = positional[0];
    const quantity = Number(positional[1]);
    const customer = positional.slice(2).join(" ") || "CLI Consumer";
    const pricingPolicy = flags.policy || "priority";
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw new Error("Cu phap: order <productId> <quantity> [customer] [--policy=...] [--key=...] [--debug]");
    }
    const reqHeaders = { "Content-Type": "application/json", ...headers };
    if (flags.key) {
      reqHeaders["Idempotency-Key"] = String(flags.key);
    }
    const data = await requestJson(`${esbUrl}/api/orders`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({ productId, quantity, customer, pricingPolicy }),
    });
    console.log(`=== Ket qua dat hang: ${data.order.orderId} (TX: ${data.transactionId}) ===`);
    console.log(`Khach hang: ${data.order.customer}`);
    console.log(`San pham: ${data.order.quantity} x ${data.order.productName}`);
    console.log(`Tong tien (co VAT + phi): ${data.order.total} ${data.order.currency}`);
    console.log(`Notification Status: ${data.notificationStatus}`);
    if (data.idempotentReplay) {
      console.log("Idempotent Replay: true");
    }
    if (data._debug && Array.isArray(data._debug.trace)) {
      console.log("--- ESB Trace ---");
      for (const step of data._debug.trace) {
        console.log(`  [${step.status}] Buoc ${step.step} (${step.service} -> ${step.action}): ${step.detail}`);
      }
    }
    return;
  }

  if (cmd === "transactions") {
    const data = await requestJson(`${esbUrl}/api/transactions`);
    console.log(`=== Saga Ledger (${(data.transactions || []).length}) ===`);
    for (const tx of data.transactions || []) {
      console.log(
        `- ${tx.transactionId} | ${tx.status} | order=${tx.orderId || "-"} | notif=${tx.notificationStatus || "-"}`
      );
    }
    console.log(`Compensation Queue: ${(data.compensationQueue || []).length}`);
    console.log(`Notification Outbox: ${(data.notificationOutbox || []).length}`);
    return;
  }

  if (cmd === "black-friday") {
    const action = positional[0] || "status";
    if (action === "start") {
      const intensity = flags.intensity || "peak";
      const lbStrategy = flags.lb || "round_robin";
      const pricingMode = flags.pricing || "all";
      const data = await requestJson(`${esbUrl}/api/black-friday/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intensity, lbStrategy, pricingMode }),
      });
      console.log(
        `Black Friday STARTED (intensity=${data.intensity}, lb=${data.lbStrategy}, overloaded=${data.summary?.overloadedCount || 0})`
      );
      return;
    }
    if (action === "stop") {
      const data = await requestJson(`${esbUrl}/api/black-friday/stop`, { method: "POST" });
      console.log(`Black Friday STOPPED (totalRequests=${data.summary?.totalRequests || 0})`);
      return;
    }
    const data = await requestJson(`${esbUrl}/api/black-friday/status`);
    console.log(
      `=== Black Friday Status (active=${data.active}, lb=${data.lbStrategy}, rps=${data.summary?.recentRps || 0}, success=${data.summary?.recentSuccessRate ?? 100}%) ===`
    );
    for (const svc of data.services || []) {
      console.log(
        `- ${svc.name}: ${svc.currentRps}/${svc.totalCapacityRps} rps (${svc.loadPercent}%) [${svc.overloaded ? "OVERLOADED" : "OK"}]`
      );
    }
    return;
  }

  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Loi: ${err.message}`);
  process.exit(1);
});
