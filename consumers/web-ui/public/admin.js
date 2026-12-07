const SERVICE_DEFS = [
  {
    name: "inventory-service",
    step: "01",
    title: "Kho hàng (Shared SQLite)",
    defaultLang: "Python 3.12",
    defaultFormat: "JSON",
  },
  {
    name: "pricing-service",
    step: "02",
    title: "Tính giá & VAT (SOAP/XML)",
    defaultLang: "Node.js 22",
    defaultFormat: "XML",
  },
  {
    name: "order-service",
    step: "03",
    title: "Đặt hàng tổng hợp (Composite)",
    defaultLang: "Node.js 22",
    defaultFormat: "JSON",
  },
  {
    name: "notification-service",
    step: "04",
    title: "Thông báo (Outbox)",
    defaultLang: "Node.js 22",
    defaultFormat: "JSON",
  },
];

const POLICY_HINTS = {
  priority: "ESB chọn provider ưu tiên #1 từ Registry và tự động bind hợp đồng SOAP/XML.",
  lowest_fee: "ESB truy vấn Registry theo phí thấp nhất (sortBy=serviceFee), ưu tiên bản chính 15.000đ thay vì dự phòng 20.000đ.",
  xml_only: "Lọc các provider chuẩn SOAP 1.1 / WSDL 1.1 (XML) từ Service Registry.",
};

const ADMIN_VIEWS = {
  overview: {
    title: "Luồng SOA & Kiểm thử",
    sub: "Gửi request qua ESB Gateway và quan sát Dynamic Binding theo thời gian thực",
  },
  registry: {
    title: "Service Registry",
    sub: "Quản lý provider đăng ký, trạng thái heartbeat, bật/tắt failover và xem hợp đồng",
  },
  blackfriday: {
    title: "Black Friday & Load Balancer",
    sub: "Giả lập lưu lượng đột biến, quan sát ngưỡng quá tải (503) và chia tải ngang khi scale-out",
  },
  history: {
    title: "Lịch sử & Saga / Outbox",
    sub: "Theo dõi đơn hàng, thông báo đã gửi và giao dịch phân tán / hàng đợi bù trừ",
  },
};

const state = {
  activeView: "overview",
  products: [],
  servicesByName: {},
  providersById: {},
  providersByService: {},
  registeredServices: [],
  registryRaw: null,
  registryReachable: true,
  registryError: "",
  registryFilter: "all",
  togglingProviderId: null,
  registryNotice: null,
  lastTraceByService: {},
  lastFlowMode: null,
  lastTransformation: null,
  orders: [],
  orderTotalCount: 0,
  notificationsData: { available: true, notifications: [] },
  transactionsData: { transactions: [], compensationQueue: [], notificationOutbox: [] },
  notifPortByOrder: {},
  notifProviderByOrder: {},
  activeTab: "orders",
  heartbeatTtlMs: 8000,
  blackFriday: null,
  bfExpandedManual: false,
  bfHistory: [],
  togglingBlackFriday: false,
};

const fmtVnd = (n) => new Intl.NumberFormat("vi-VN").format(Number(n || 0)) + " VND";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(message, type = "ok") {
  const container = document.getElementById("toastContainer");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 2600);
}

async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function highlightJson(text) {
  const raw = String(text ?? "");
  const tokenRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let out = "";
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      out += escapeHtml(raw.slice(lastIdx, match.index));
    }
    const full = match[0];
    if (match[1] !== undefined) {
      const cls = match[2] ? "tok-key" : "tok-str";
      out += `<span class="${cls}">${escapeHtml(match[1])}</span>${escapeHtml(match[2] || "")}`;
    } else if (match[3] !== undefined) {
      out += `<span class="tok-bool">${escapeHtml(full)}</span>`;
    } else {
      out += `<span class="tok-num">${escapeHtml(full)}</span>`;
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < raw.length) {
    out += escapeHtml(raw.slice(lastIdx));
  }
  return out;
}

function highlightXml(text) {
  const raw = String(text ?? "");
  const tokenRe = /(<!--[\s\S]*?-->|<\/?[A-Za-z_][\w:.-]*|\s+[A-Za-z_][\w:.-]*(?==)|"[^"]*"|'[^']*'|\/?>)/g;
  let out = "";
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      out += escapeHtml(raw.slice(lastIdx, match.index));
    }
    const tok = match[0];
    if (tok.startsWith("<!--")) {
      out += `<span class="tok-comment">${escapeHtml(tok)}</span>`;
    } else if (tok.startsWith("<")) {
      out += `<span class="tok-tag">${escapeHtml(tok)}</span>`;
    } else if (tok === ">" || tok === "/>") {
      out += `<span class="tok-tag">${escapeHtml(tok)}</span>`;
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      out += `<span class="tok-val">${escapeHtml(tok)}</span>`;
    } else {
      out += `<span class="tok-attr">${escapeHtml(tok)}</span>`;
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < raw.length) {
    out += escapeHtml(raw.slice(lastIdx));
  }
  return out;
}

function setCodeBlock(elementId, rawText, mode = "auto") {
  const el = document.getElementById(elementId);
  if (!el) return;
  const str = String(rawText ?? "");
  el.dataset.rawText = str;
  const trimmed = str.trim();
  const resolved =
    mode === "auto"
      ? trimmed.startsWith("<")
        ? "xml"
        : trimmed.startsWith("{") || trimmed.startsWith("[")
          ? "json"
          : "plain"
      : mode;

  if (resolved === "json") {
    el.innerHTML = highlightJson(str);
  } else if (resolved === "xml") {
    el.innerHTML = highlightXml(str);
  } else {
    el.textContent = str;
  }
}

function extractPort(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.port ? `:${parsed.port}` : "";
  } catch {
    const match = String(url).match(/:(\d+)/);
    return match ? `:${match[1]}` : "";
  }
}

function shortLang(lang) {
  if (!lang) return "";
  if (lang.toLowerCase().includes("python")) return "Python";
  if (lang.toLowerCase().includes("node")) return "Node.js";
  return lang;
}

function formatHeartbeatAgo(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) {
    return "-";
  }
  return `${(Math.max(0, Number(ms)) / 1000).toFixed(1)}s trước`;
}

function formatIsoTime(iso) {
  if (!iso) return "-";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "-";
  return dt.toLocaleString("vi-VN");
}

function sortRegisteredServices(list) {
  const coreOrder = new Map([
    ["inventory-service", 0],
    ["pricing-service", 1],
    ["order-service", 2],
    ["notification-service", 3],
    ["esb-gateway", 4],
  ]);
  return [...list].sort((a, b) => {
    const aIdx = coreOrder.has(a.name) ? coreOrder.get(a.name) : Number.MAX_SAFE_INTEGER;
    const bIdx = coreOrder.has(b.name) ? coreOrder.get(b.name) : Number.MAX_SAFE_INTEGER;
    if (aIdx !== bIdx) return aIdx - bIdx;
    const nameCmp = String(a.name || "").localeCompare(String(b.name || ""));
    if (nameCmp !== 0) return nameCmp;
    const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 100;
    const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 100;
    if (pa !== pb) return pa - pb;
    return String(a.providerId || a.name || "").localeCompare(String(b.providerId || b.name || ""));
  });
}

function showResultBanner(type, text, showTransform) {
  const banner = document.getElementById("resultBanner");
  const textEl = document.getElementById("resultBannerText");
  const btn = document.getElementById("bannerTransformBtn");
  banner.className = `result-banner show ${type}`;
  textEl.textContent = text;
  btn.style.display = showTransform && state.lastTransformation ? "inline-flex" : "none";
}

function renderProductPreview() {
  const box = document.getElementById("productPreviewBox");
  const select = document.getElementById("productSelect");
  const qtyInput = document.getElementById("quantityInput");
  if (!box || !select) return;

  const product = state.products.find((p) => p.id === select.value);
  if (!product) {
    box.innerHTML = '<span class="muted">Chọn sản phẩm để xem đơn giá và tồn kho.</span>';
    return;
  }

  const qty = Math.max(1, Number(qtyInput?.value || 1));
  const subtotal = Number(product.unitPrice || 0) * qty;
  const stock = Number(product.stock || 0);
  const stockCls = stock <= 0 ? "badge-err" : stock <= 3 ? "badge-warn" : "badge-ok";
  const stockText = stock <= 0 ? "Hết hàng" : `Còn ${stock} sản phẩm`;

  box.innerHTML = `
    <div>
      <span class="muted">Đơn giá:</span>
      <span class="product-preview-price">${escapeHtml(fmtVnd(product.unitPrice))}</span>
      <span class="muted"> · Tạm tính:</span>
      <span class="product-preview-price">${escapeHtml(fmtVnd(subtotal))}</span>
    </div>
    <span class="badge ${stockCls} tabular">${escapeHtml(stockText)}</span>
  `;
}

function renderPolicyHint() {
  const select = document.getElementById("pricingPolicySelect");
  const hintEl = document.getElementById("policyHint");
  if (!select || !hintEl) return;
  hintEl.textContent = POLICY_HINTS[select.value] || POLICY_HINTS.priority;
}

function summarizeTraceStep(svcName, stepData) {
  if (!stepData) return "";
  if (stepData.status === "FAILED") {
    return stepData.detail || "Xử lý thất bại";
  }
  if (stepData.status === "DEGRADED") {
    return stepData.detail || "Tạm ngưng - đã xếp vào hàng đợi Outbox";
  }
  if (svcName === "pricing-service") {
    const tx = stepData.transformation && stepData.transformation.transformedJson;
    const via = stepData.providerId
      ? ` qua ${stepData.providerId} (${stepData.action || stepData.format})`
      : "";
    if (tx && tx.total !== undefined) {
      const vatPct = Math.round(Number(tx.vatRate || 0) * 100);
      return `Tổng ${fmtVnd(tx.total)} (Phí ${fmtVnd(tx.serviceFee)}, VAT ${vatPct}%)${via}`;
    }
    return (stepData.detail || "Đã tính giá") + via;
  }
  if (svcName === "notification-service") {
    const port = extractPort(stepData.discoveredUrl);
    if (stepData.providerId) {
      return `Đã gửi qua ${stepData.providerId}${port ? ` (${port})` : ""}`;
    }
    return port ? `Đã gửi qua ${port}` : "Đã gửi thông báo";
  }
  return stepData.detail || "Hoàn tất";
}

function renderOverviewKpis() {
  const provVal = document.getElementById("kpiProvidersVal");
  const provSub = document.getElementById("kpiProvidersSub");
  const ordersVal = document.getElementById("kpiOrdersVal");
  const ordersSub = document.getElementById("kpiOrdersSub");
  const lbVal = document.getElementById("kpiLbVal");
  const lbSub = document.getElementById("kpiLbSub");
  const bfVal = document.getElementById("kpiBfVal");
  const bfSub = document.getElementById("kpiBfSub");

  if (provVal && provSub) {
    if (!state.registryReachable) {
      provVal.textContent = "Offline";
      provSub.textContent = "Không kết nối được Registry";
    } else {
      const totalProviders = state.registeredServices.length;
      const upProviders = state.registeredServices.filter((svc) => svc.status === "UP").length;
      const downCount = Math.max(0, totalProviders - upProviders);
      provVal.textContent = `${upProviders}/${totalProviders} UP`;
      provSub.textContent = downCount ? `${downCount} provider đang DOWN` : "Tất cả provider sẵn sàng";
    }
  }

  if (ordersVal && ordersSub) {
    const orderTotalCount = state.orderTotalCount ?? (state.orders || []).length;
    const notifCount = (state.notificationsData?.notifications || []).length;
    const pendingOutbox = (state.transactionsData?.notificationOutbox || []).length;
    ordersVal.textContent = String(orderTotalCount);
    ordersSub.textContent =
      pendingOutbox > 0
        ? `${notifCount} thông báo · ${pendingOutbox} chờ Outbox`
        : `${notifCount} thông báo đã gửi`;
  }

  const bf = state.blackFriday;
  const lbLabelMap = {
    priority: "Priority",
    round_robin: "Round Robin",
    least_load: "Least Load",
  };
  const lbStrat = bf?.lbStrategy || "priority";
  if (lbVal && lbSub) {
    lbVal.textContent = lbLabelMap[lbStrat] || lbStrat;
    const scaleCount = (bf?.services || []).reduce((acc, s) => acc + Number(s.scaleCount || 0), 0);
    lbSub.textContent =
      scaleCount > 0 ? `Đang gánh tải với ${scaleCount} node scale-out` : "Chế độ cân bằng tải ESB";
  }

  if (bfVal && bfSub) {
    if (bf && bf.active) {
      const s = bf.summary || {};
      bfVal.textContent = `LIVE · ${Number(s.recentRps || 0).toFixed(1)} rps`;
      bfSub.textContent = `Thành công ${s.recentSuccessRate ?? 100}% · 503: ${s.recentOverloadedCount || 0}`;
    } else {
      bfVal.textContent = "Đang tắt";
      bfSub.textContent = "Sẵn sàng kiểm thử tải";
    }
  }
}

function renderRegistryHeader() {
  const pillDot = document.getElementById("registryDot");
  const pillText = document.getElementById("registryPillText");
  const esbMeta = document.getElementById("esbRegistryMeta");
  const navCountEl = document.getElementById("navRegistryCount");

  if (!state.registryReachable) {
    pillDot.className = "dot dot-down";
    pillText.textContent = "Registry Offline";
    esbMeta.textContent = "Registry :4000 (Offline)";
    if (navCountEl) navCountEl.textContent = "0";
    document.getElementById("flowMeta").textContent =
      `Heartbeat TTL ${Math.round(state.heartbeatTtlMs / 1000)}s | Cập nhật mỗi 3s`;
    renderOverviewKpis();
    return;
  }

  const totalProviders = state.registeredServices.length;
  const upProviders = state.registeredServices.filter((svc) => svc.status === "UP").length;
  const allServiceNames = new Set([
    ...SERVICE_DEFS.map((def) => def.name),
    ...state.registeredServices.map((svc) => svc.name),
  ]);
  const upServiceCount = Array.from(allServiceNames).filter((name) => {
    const list = state.providersByService[name] || [];
    return list.some((p) => p.status === "UP");
  }).length;
  const allServicesAvailable = upServiceCount === allServiceNames.size;

  if (totalProviders === 0 || upProviders === 0) {
    pillDot.className = "dot dot-down";
  } else if (upProviders === totalProviders && allServicesAvailable) {
    pillDot.className = "dot dot-up";
  } else {
    pillDot.className = "dot dot-warn";
  }

  pillText.textContent = `${upProviders}/${totalProviders} provider UP`;
  esbMeta.textContent = `:4000 (${upProviders}/${totalProviders} UP)`;
  if (navCountEl) navCountEl.textContent = `${upProviders}/${totalProviders}`;

  const lbLabelMap = {
    priority: "Priority",
    round_robin: "Round Robin",
    least_load: "Least Load",
  };
  const lbStrat = state.blackFriday?.lbStrategy || "priority";
  const esbLbMeta = document.getElementById("esbLbMeta");
  if (esbLbMeta) {
    esbLbMeta.textContent = `LB: ${lbLabelMap[lbStrat] || lbStrat}`;
  }
  document.getElementById("flowMeta").textContent =
    `Heartbeat TTL ${Math.round(state.heartbeatTtlMs / 1000)}s · Cập nhật mỗi ${state.blackFriday?.active ? "1.2s" : "3s"}`;
  renderOverviewKpis();
}

function formatMetadataSummary(svc) {
  const meta = svc.metadata || {};
  const parts = [];
  if (meta.serviceFee !== undefined) {
    parts.push(`Phí ${fmtVnd(meta.serviceFee)}`);
  }
  if (meta.vatRate !== undefined) {
    parts.push(`VAT ${Math.round(Number(meta.vatRate) * 100)}%`);
  }
  if (meta.tier) {
    parts.push(`Tier ${meta.tier}`);
  }
  if (meta.storage) {
    parts.push(String(meta.storage));
  }
  if (meta.maxRps !== undefined) {
    parts.push(`Max ${meta.maxRps} rps`);
  }
  return parts.join(" · ");
}

function renderRegistryFilters(list) {
  const filterBar = document.getElementById("registryFilterBar");
  if (!filterBar) return;

  const counts = new Map();
  for (const svc of list) {
    counts.set(svc.name, (counts.get(svc.name) || 0) + 1);
  }

  const orderedNames = [
    ...SERVICE_DEFS.map((d) => d.name).filter((n) => counts.has(n)),
    ...Array.from(counts.keys()).filter((n) => !SERVICE_DEFS.some((d) => d.name === n)),
  ];

  if (state.registryFilter !== "all" && !counts.has(state.registryFilter)) {
    state.registryFilter = "all";
  }

  const chips = [
    `<button type="button" class="filter-chip ${state.registryFilter === "all" ? "active" : ""}" data-registry-filter="all">Tất cả (${list.length})</button>`,
    ...orderedNames.map(
      (name) =>
        `<button type="button" class="filter-chip ${state.registryFilter === name ? "active" : ""}" data-registry-filter="${escapeHtml(name)}">${escapeHtml(name)} (${counts.get(name)})</button>`
    ),
  ];
  filterBar.innerHTML = chips.join("");
}

function renderRegistryDirectory() {
  const metaEl = document.getElementById("registryDirMeta");
  const errEl = document.getElementById("registryDirError");
  const noticeEl = document.getElementById("registryDirNotice");
  const tbody = document.getElementById("registryDirectoryBody");
  const ttlSec = Math.round((state.heartbeatTtlMs || 8000) / 1000);

  if (state.registryNotice && state.registryNotice.text) {
    noticeEl.style.display = "block";
    noticeEl.className = `registry-notice ${state.registryNotice.type === "warn" ? "warn" : "ok"}`;
    noticeEl.textContent = state.registryNotice.text;
  } else {
    noticeEl.style.display = "none";
    noticeEl.textContent = "";
  }

  if (!state.registryReachable) {
    metaEl.textContent = "Registry :4000 không phản hồi";
    errEl.style.display = "block";
    errEl.textContent = `Không thể tải danh bạ provider từ Service Registry (${state.registryError || "lỗi kết nối"}).`;
    renderRegistryFilters([]);
    tbody.innerHTML = '<tr><td colspan="5" class="muted">Không thể tải dữ liệu từ Service Registry.</td></tr>';
  } else {
    errEl.style.display = "none";
    errEl.textContent = "";
    const allList = sortRegisteredServices(state.registeredServices);
    renderRegistryFilters(allList);

    const list =
      state.registryFilter === "all"
        ? allList
        : allList.filter((svc) => svc.name === state.registryFilter);

    const total = allList.length;
    const upCount = allList.filter((svc) => svc.status === "UP").length;
    const downCount = total - upCount;

    metaEl.textContent =
      `Tổng ${total} provider (${upCount} UP${downCount ? `, ${downCount} DOWN` : ""}) · Heartbeat TTL ${ttlSec}s`;

    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted">Không có provider phù hợp bộ lọc.</td></tr>';
    } else {
      tbody.innerHTML = list
        .map((svc) => {
          const providerId = svc.providerId || svc.name;
          const isUp = svc.status === "UP";
          const isManualDown = svc.manualStatus === "DOWN";
          const contract = svc.contract && typeof svc.contract === "object" ? svc.contract : {};
          const version = contract.info?.version || contract.version;
          const versionText = version ? `<span class="muted">v${escapeHtml(version)}</span>` : "";
          const roleBadge = svc.isActive
            ? `<span class="tag ${Number(svc.priority) > 1 ? "tag-failover" : "tag-active"}">Ưu tiên</span>`
            : "";
          const scaleBadge =
            svc.metadata?.scaleGroup === "black-friday-scale"
              ? '<span class="tag tag-scale">Scale-out</span>'
              : "";
          const descHtml = `<div class="provider-desc">${escapeHtml(svc.name)} · #${escapeHtml(svc.priority ?? "-")}${svc.description ? ` · ${escapeHtml(svc.description)}` : ""}</div>`;
          const metaSummary = formatMetadataSummary(svc);
          const format = svc.format || "JSON";
          const formatClass = String(format).toUpperCase().includes("XML") ? "tag-xml" : "tag-json";
          const techLine = [svc.language || "unknown", svc.contractStandard || contract.protocol || ""]
            .filter(Boolean)
            .join(" · ");
          const downReason =
            svc.statusReason === "MANUAL_DOWN"
              ? '<div class="hb-sub">Tắt thủ công</div>'
              : '<div class="hb-sub">Mất heartbeat</div>';
          const tele = svc.telemetry || null;
          const loadPct = tele ? Math.min(100, Math.max(0, Number(tele.loadPercent || 0))) : 0;
          const loadCls = loadPct >= 95 ? "err" : loadPct >= 70 ? "warn" : "";
          const loadBar =
            isUp && tele
              ? `<div class="mini-load-wrap"><div class="mini-load-track"><div class="mini-load-fill ${loadCls}" style="width:${loadPct}%"></div></div><span class="hb-sub" style="margin:0;">${escapeHtml(loadPct)}% (${escapeHtml(tele.currentRps)}/${escapeHtml(tele.maxRps)} rps)</span></div>`
              : "";
          const statusBadge = !isUp
            ? `<span class="badge badge-err"><span class="dot dot-down"></span>DOWN</span>${downReason}`
            : svc.loadStatus === "OVERLOADED"
              ? `<span class="badge badge-err"><span class="dot dot-down"></span>OVERLOADED</span>${loadBar}`
              : svc.loadStatus === "HIGH_LOAD"
                ? `<span class="badge badge-warn"><span class="dot dot-warn"></span>HIGH LOAD</span>${loadBar}`
                : `<span class="badge badge-ok"><span class="dot dot-up"></span>UP</span>${loadBar}`;

          const isToggling = state.togglingProviderId === providerId;
          const toggleBtn =
            svc.name === "esb-gateway"
              ? ""
              : isManualDown
                ? `<button type="button" class="xs btn-up" data-toggle-provider="${escapeHtml(providerId)}" data-target-status="UP" ${isToggling ? "disabled" : ""}>${isToggling ? "Đang bật..." : "Bật (UP)"}</button>`
                : `<button type="button" class="xs btn-down" data-toggle-provider="${escapeHtml(providerId)}" data-target-status="DOWN" ${isToggling ? "disabled" : ""}>${isToggling ? "Đang tắt..." : "Tắt (DOWN)"}</button>`;

          const wsdlBtn =
            svc.wsdlUrl || contract.wsdlUrl
              ? `<button type="button" class="xs" data-wsdl-provider="${escapeHtml(providerId)}">WSDL</button>`
              : "";

          return `
            <tr>
              <td>
                <div class="provider-name">
                  <span>${escapeHtml(providerId)}</span>
                  ${versionText}
                  ${roleBadge}
                  ${scaleBadge}
                </div>
                ${descHtml}
                ${metaSummary ? `<div class="provider-meta-line tabular">${escapeHtml(metaSummary)}</div>` : ""}
              </td>
              <td>
                <code class="code-url">${escapeHtml(svc.url || "-")}</code>
                <div class="endpoint-meta-row">
                  <span class="tag ${formatClass}">${escapeHtml(format)}</span>
                  <span class="muted">${escapeHtml(techLine)}</span>
                </div>
              </td>
              <td>${statusBadge}</td>
              <td>
                <div class="hb-main">${escapeHtml(formatHeartbeatAgo(svc.lastHeartbeatAgoMs))} (TTL ${ttlSec}s)</div>
                <div class="hb-sub">Đăng ký: ${escapeHtml(formatIsoTime(svc.registeredAt))}</div>
              </td>
              <td>
                <div class="row-actions">
                  ${toggleBtn}
                  <button type="button" class="xs" data-contract-provider="${escapeHtml(providerId)}">Contract</button>
                  ${wsdlBtn}
                </div>
              </td>
            </tr>
          `;
        })
        .join("");
    }
  }

  const rawDialog = document.getElementById("registryRawDialog");
  if (rawDialog && rawDialog.open) {
    setCodeBlock(
      "registryRawContent",
      JSON.stringify(state.registryRaw || { error: state.registryError || "Chưa có dữ liệu" }, null, 2),
      "json"
    );
  }
}

function renderFlowServices() {
  const modeBadge = document.getElementById("flowModeBadge");
  if (modeBadge) {
    if (state.lastFlowMode === "order") {
      modeBadge.className = "badge badge-ok";
      modeBadge.textContent = "Trace: Đặt hàng (4 bước)";
    } else if (state.lastFlowMode === "quote") {
      modeBadge.className = "badge badge-info";
      modeBadge.textContent = "Trace: Báo giá (Pricing)";
    } else {
      modeBadge.className = "badge badge-info";
      modeBadge.textContent = "Sẵn sàng nhận request";
    }
  }

  const container = document.getElementById("servicesFlowList");
  container.innerHTML = SERVICE_DEFS.map((def) => {
    const providers = state.providersByService[def.name] || [];
    const upProviders = providers.filter((p) => p.status === "UP");
    const activeProvider = providers.find((p) => p.isActive) || upProviders[0] || null;
    const trace = state.lastTraceByService[def.name];

    const boundProvider =
      (trace && trace.providerId && state.providersById[trace.providerId]) || activeProvider;
    const refSvc = boundProvider || providers[0] || state.servicesByName[def.name] || null;

    const isUp = Boolean(activeProvider);
    const lang = shortLang((refSvc && refSvc.language) || def.defaultLang);
    const format = (refSvc && refSvc.format) || def.defaultFormat;
    const port = refSvc ? extractPort(refSvc.url) : "";
    const isDimmed = state.lastFlowMode === "quote" && def.name !== "pricing-service";

    let cardStateClass = isUp ? "is-up" : "is-down";
    if (trace) {
      if (trace.status === "OK") cardStateClass = "trace-ok";
      else if (trace.status === "DEGRADED") cardStateClass = "trace-degraded";
      else cardStateClass = "trace-failed";
    }
    if (isDimmed) cardStateClass += " is-dimmed";

    const formatTagClass = String(format).toUpperCase().includes("XML") ? "tag-xml" : "tag-json";
    const statusDotClass = isUp ? "dot-up" : "dot-down";
    const activeId = refSvc ? refSvc.providerId || refSvc.name : "";
    const endpointLabel = isUp
      ? `${activeId}${port ? ` (${port})` : ""}${trace && trace.providerId ? " · Đã bind" : ""}`
      : providers.length
        ? "Không có provider UP"
        : "Chưa kết nối";
    const poolText = providers.length > 1 ? ` · ${upProviders.length}/${providers.length} UP` : "";
    const bfSvc = (state.blackFriday?.services || []).find((s) => s.name === def.name);
    const loadTag = bfSvc
      ? bfSvc.overloaded
        ? `<span class="tag tag-down tabular">QUÁ TẢI ${escapeHtml(bfSvc.loadPercent)}%</span>`
        : state.blackFriday?.active
          ? `<span class="tag tag-active tabular">Tải ${escapeHtml(bfSvc.loadPercent)}%</span>`
          : ""
      : "";

    let execHtml = "";
    if (trace) {
      const execClass =
        trace.status === "OK"
          ? "exec-ok"
          : trace.status === "DEGRADED"
            ? "exec-degraded"
            : "exec-failed";
      const icon = trace.status === "OK" ? "&#10003;" : trace.status === "DEGRADED" ? "&#9888;" : "&#10007;";
      const duration = trace.durationMs !== undefined ? `(${trace.durationMs}ms)` : "";
      const summary = summarizeTraceStep(def.name, trace);
      const hasTx = def.name === "pricing-service" && trace.transformation;
      execHtml = `
        <div class="svc-exec">
          <div class="svc-exec-text ${execClass}">
            <span>${icon}</span>
            <span>${escapeHtml(summary)} <span class="tabular">${escapeHtml(duration)}</span></span>
          </div>
          ${hasTx ? '<button type="button" class="xs" onclick="openTransformModal()">Xem Payload</button>' : ""}
        </div>
      `;
    }

    const contractTarget = refSvc ? refSvc.providerId || refSvc.name : "";
    const hasWsdl = Boolean(refSvc && (refSvc.wsdlUrl || refSvc.contract?.wsdlUrl));

    return `
      <div class="svc-card ${cardStateClass}">
        <div class="svc-top">
          <div class="svc-name-wrap">
            <span class="dot ${statusDotClass}"></span>
            <span class="svc-step-num">${escapeHtml(def.step)}</span>
            <span>${escapeHtml(def.title)}</span>
          </div>
          <div class="svc-actions">
            ${hasWsdl ? `<button type="button" class="xs" data-wsdl-provider="${escapeHtml(contractTarget)}">WSDL</button>` : ""}
            <button type="button" class="xs" ${contractTarget ? `data-contract-provider="${escapeHtml(contractTarget)}"` : "disabled"}>Contract</button>
          </div>
        </div>
        <div class="svc-meta-line">
          <span class="tag ${formatTagClass}">${escapeHtml(format)}</span>
          <span class="svc-meta-text tabular">${escapeHtml(lang)} · ${escapeHtml(endpointLabel)}${escapeHtml(poolText)}</span>
          ${loadTag}
        </div>
        ${execHtml}
      </div>
    `;
  }).join("");
}

function renderNotificationBadge(status, provider, port) {
  if (status === "SENT") {
    const target = provider ? `${provider}${port ? ` :${port}` : ""}` : port ? `:${port}` : "";
    return target
      ? `<span class="badge badge-ok">Đã gửi (${escapeHtml(target)})</span>`
      : '<span class="badge badge-ok">Đã gửi</span>';
  }
  if (status === "SENT_ON_RETRY") {
    return '<span class="badge badge-info">Đã gửi bù (Outbox)</span>';
  }
  if (status === "DEFERRED_RETRY_PENDING") {
    return '<span class="badge badge-warn">Chờ gửi bù (Outbox)</span>';
  }
  return `<span class="badge badge-warn">${escapeHtml(status || "PENDING")}</span>`;
}

function renderHistory() {
  const orders = state.orders || [];
  const notifData = state.notificationsData || { available: true, notifications: [] };
  const notifList = notifData.notifications || [];
  const txData = state.transactionsData || {
    transactions: [],
    compensationQueue: [],
    notificationOutbox: [],
  };
  const txList = txData.transactions || [];

  const orderTotalCount = state.orderTotalCount ?? orders.length;
  document.getElementById("tabOrdersBtn").textContent = `Đơn hàng (${orderTotalCount})`;
  document.getElementById("tabNotifBtn").textContent = `Thông báo (${notifList.length})`;
  document.getElementById("tabTxBtn").textContent = `Giao dịch & Outbox (${txList.length})`;

  const navOrdersCount = document.getElementById("navOrdersCount");
  if (navOrdersCount) navOrdersCount.textContent = String(orderTotalCount);
  renderOverviewKpis();

  const ordersBody = document.getElementById("ordersBody");
  if (!orders.length) {
    ordersBody.innerHTML = '<tr><td colspan="4" class="muted">Chưa có đơn hàng nào.</td></tr>';
  } else {
    ordersBody.innerHTML = orders
      .map((o) => {
        const port = state.notifPortByOrder[o.orderId];
        const notifProvider = state.notifProviderByOrder[o.orderId];
        const vatPct = Math.round(Number(o.vatRate || 0) * 100);
        const feeMeta = `<div class="muted tabular">Phí: ${escapeHtml(fmtVnd(o.serviceFee || 0))} · VAT ${vatPct}%</div>`;
        const handledByTag = o.handledByProvider
          ? ` <span class="tag">${escapeHtml(o.handledByProvider)}</span>`
          : "";
        const notifBadge = renderNotificationBadge(o.notificationStatus, notifProvider, port);
        return `
          <tr>
            <td>
              <strong>${escapeHtml(o.orderId)}</strong>
              <div>${handledByTag}</div>
            </td>
            <td>
              <div><strong>${escapeHtml(o.customer)}</strong></div>
              <div class="muted">${escapeHtml(o.quantity)} x ${escapeHtml(o.productName)}</div>
            </td>
            <td>
              <strong class="tabular">${escapeHtml(fmtVnd(o.total))}</strong>
              ${feeMeta}
            </td>
            <td>${notifBadge}</td>
          </tr>
        `;
      })
      .join("");
  }

  const warnBox = document.getElementById("notifStatusWarn");
  const notifBody = document.getElementById("notifBody");
  if (!notifData.available) {
    warnBox.style.display = "block";
    warnBox.textContent =
      "Notification Service đang tạm tắt. Đơn hàng mới vẫn được xác nhận và đưa vào hàng đợi Outbox để tự động gửi bù.";
    notifBody.innerHTML = '<tr><td colspan="3" class="muted">Không thể kết nối Notification Service.</td></tr>';
  } else {
    warnBox.style.display = "none";
    if (!notifList.length) {
      notifBody.innerHTML = `<tr><td colspan="3" class="muted">Chưa có thông báo nào (Đang hoạt động: ${escapeHtml(notifData.activeProviderId || "notification-service")} :${escapeHtml(notifData.port || "5003")}).</td></tr>`;
    } else {
      notifBody.innerHTML = notifList
        .map(
          (n) => `
          <tr>
            <td><strong>${escapeHtml(n.orderId)}</strong></td>
            <td>${escapeHtml(n.message)}</td>
            <td><span class="badge badge-info">${escapeHtml(n.handledByProvider || "notification-service")} (:${escapeHtml(n.handledByPort)})</span></td>
          </tr>
        `
        )
        .join("");
    }
  }

  const outboxBox = document.getElementById("outboxSummaryBox");
  const pendingComp = (txData.compensationQueue || []).length;
  const pendingOutbox = (txData.notificationOutbox || []).length;
  if (pendingComp > 0 || pendingOutbox > 0) {
    outboxBox.style.display = "block";
    outboxBox.textContent = `Hàng đợi xử lý nền (chạy mỗi 5s): ${pendingOutbox} thông báo chờ gửi bù, ${pendingComp} giao dịch chờ hoàn kho.`;
  } else {
    outboxBox.style.display = "none";
  }

  const txBody = document.getElementById("txBody");
  if (!txList.length) {
    txBody.innerHTML = '<tr><td colspan="4" class="muted">Chưa có giao dịch phân tán nào.</td></tr>';
  } else {
    txBody.innerHTML = txList
      .map((t) => {
        let statusCls = "badge-ok";
        if (t.status === "COMPENSATED" || t.status === "COMPENSATED_ASYNC") statusCls = "badge-warn";
        else if (t.status === "COMPENSATION_FAILED") statusCls = "badge-err";
        const detail =
          t.status === "COMMITTED"
            ? `Pricing: ${t.pricingProvider || "-"} · Thông báo: ${t.notificationStatus || "-"}`
            : t.compensationDetail || t.error || "-";
        return `
          <tr>
            <td><code class="code-url">${escapeHtml(t.transactionId)}</code></td>
            <td>
              <div><strong>${escapeHtml(t.orderId || t.productId)}</strong></div>
              <div class="muted">${escapeHtml(t.quantity)} x ${escapeHtml(t.productId)} (${escapeHtml(t.customer || "-")})</div>
            </td>
            <td><span class="badge ${statusCls}">${escapeHtml(t.status)}</span></td>
            <td><span class="muted">${escapeHtml(detail)}</span></td>
          </tr>
        `;
      })
      .join("");
  }
}

function renderBfChart() {
  const container = document.getElementById("bfChartContainer");
  const metaEl = document.getElementById("bfChartMeta");
  if (!container) return;

  const points = state.bfHistory;
  if (!points.length) {
    if (metaEl) metaEl.textContent = "Chưa có mẫu dữ liệu";
    container.innerHTML = `
      <svg class="bf-chart-svg" viewBox="0 0 640 150" preserveAspectRatio="none">
        <line x1="36" y1="20" x2="626" y2="20" stroke="#e2e8f0" stroke-dasharray="4 4"></line>
        <line x1="36" y1="75" x2="626" y2="75" stroke="#e2e8f0" stroke-dasharray="4 4"></line>
        <line x1="36" y1="130" x2="626" y2="130" stroke="#cbd5e1"></line>
        <text x="320" y="79" text-anchor="middle" fill="#64748b" font-size="12">Kích hoạt Black Friday để ghi nhận biểu đồ RPS và tỉ lệ thành công</text>
      </svg>
    `;
    return;
  }

  const latest = points[points.length - 1];
  if (metaEl) {
    metaEl.textContent = `${points.length} mẫu · Mới nhất: ${latest.rps.toFixed(1)} req/s · ${latest.successRate}% OK`;
  }

  const w = 640;
  const h = 150;
  const padL = 36;
  const padR = 14;
  const padT = 14;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const maxRps = Math.max(16, ...points.map((p) => p.rps * 1.15));
  const denom = Math.max(1, points.length - 1);

  const rpsCoords = points.map((p, idx) => {
    const x = points.length === 1 ? padL + plotW : padL + (idx / denom) * plotW;
    const y = padT + plotH - (Math.min(maxRps, Math.max(0, p.rps)) / maxRps) * plotH;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });

  const okCoords = points.map((p, idx) => {
    const x = points.length === 1 ? padL + plotW : padL + (idx / denom) * plotW;
    const y = padT + plotH - (Math.min(100, Math.max(0, p.successRate)) / 100) * plotH;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });

  const rpsLine = rpsCoords.map(([x, y]) => `${x},${y}`).join(" ");
  const okLine = okCoords.map(([x, y]) => `${x},${y}`).join(" ");
  const firstX = rpsCoords[0][0];
  const lastX = rpsCoords[rpsCoords.length - 1][0];
  const baseY = padT + plotH;
  const rpsArea = `${firstX},${baseY} ${rpsLine} ${lastX},${baseY}`;

  const lastRpsPt = rpsCoords[rpsCoords.length - 1];
  const lastOkPt = okCoords[okCoords.length - 1];

  container.innerHTML = `
    <svg class="bf-chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="rpsAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2563eb" stop-opacity="0.22"></stop>
          <stop offset="100%" stop-color="#2563eb" stop-opacity="0.01"></stop>
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="#e2e8f0" stroke-dasharray="4 4"></line>
      <line x1="${padL}" y1="${padT + plotH / 2}" x2="${w - padR}" y2="${padT + plotH / 2}" stroke="#e2e8f0" stroke-dasharray="4 4"></line>
      <line x1="${padL}" y1="${baseY}" x2="${w - padR}" y2="${baseY}" stroke="#cbd5e1"></line>

      <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" fill="#64748b" font-size="10">100%</text>
      <text x="${padL - 6}" y="${padT + plotH / 2 + 3}" text-anchor="end" fill="#64748b" font-size="10">50%</text>
      <text x="${padL - 6}" y="${baseY}" text-anchor="end" fill="#64748b" font-size="10">0</text>

      <polygon points="${rpsArea}" fill="url(#rpsAreaGrad)"></polygon>
      <polyline points="${rpsLine}" fill="none" stroke="#2563eb" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"></polyline>
      <polyline points="${okLine}" fill="none" stroke="#10b981" stroke-width="2" stroke-dasharray="5 3" stroke-linejoin="round" stroke-linecap="round"></polyline>

      <circle cx="${lastRpsPt[0]}" cy="${lastRpsPt[1]}" r="3.5" fill="#2563eb"></circle>
      <circle cx="${lastOkPt[0]}" cy="${lastOkPt[1]}" r="3.5" fill="#10b981"></circle>
    </svg>
  `;
}

function setActiveTab(tabName) {
  state.activeTab = tabName;
  document.getElementById("tabOrdersBtn").classList.toggle("active", tabName === "orders");
  document.getElementById("tabNotifBtn").classList.toggle("active", tabName === "notifications");
  document.getElementById("tabTxBtn").classList.toggle("active", tabName === "transactions");
  document.getElementById("ordersTabPanel").style.display = tabName === "orders" ? "block" : "none";
  document.getElementById("notificationsTabPanel").style.display =
    tabName === "notifications" ? "block" : "none";
  document.getElementById("transactionsTabPanel").style.display =
    tabName === "transactions" ? "block" : "none";
}

window.openContract = function (providerOrService) {
  const svc = state.providersById[providerOrService] || state.servicesByName[providerOrService];
  if (!svc) return;
  const label = svc.providerId || svc.name;
  document.getElementById("contractTitle").textContent =
    `Service Contract (${svc.contractStandard || "Standard"}): ${label}`;
  setCodeBlock("contractContent", JSON.stringify(svc.contract || {}, null, 2), "json");
  document.getElementById("contractDialog").showModal();
};

window.openWsdl = async function (providerId) {
  document.getElementById("wsdlTitle").textContent = `WSDL 1.1 / XSD: ${providerId}`;
  setCodeBlock("wsdlContent", "Đang tải WSDL...", "plain");
  document.getElementById("wsdlDialog").showModal();
  try {
    const res = await fetch(`/wsdl/${encodeURIComponent(providerId)}`);
    const text = await res.text();
    setCodeBlock("wsdlContent", text, "xml");
  } catch (err) {
    setCodeBlock("wsdlContent", `Lỗi tải WSDL: ${err.message}`, "plain");
  }
};

window.openTransformModal = function () {
  const tx = state.lastTransformation;
  if (!tx) return;
  const isXml = String(tx.requestContentType || "").includes("xml") || Boolean(tx.requestXml);
  document.getElementById("transformTitle").textContent = isXml
    ? "Dynamic Binding: SOAP/XML <-> JSON tại ESB"
    : "Dynamic Binding: REST/JSON tại ESB";
  document.getElementById("txMetaInfo").textContent =
    `Provider: ${tx.providerId || "-"} | Giao thức: ${tx.protocol || "-"} | Endpoint động: ${tx.bindingPath || "-"}`;
  document.getElementById("txReqLabel").textContent = isXml
    ? "1. ESB gửi đi (SOAP/XML)"
    : "1. ESB gửi đi (JSON)";
  document.getElementById("txResLabel").textContent = isXml
    ? "2. Provider trả về (SOAP/XML)"
    : "2. Provider trả về (JSON)";

  setCodeBlock("txReqXml", tx.requestXml || tx.requestPayload || "", isXml ? "xml" : "json");
  setCodeBlock("txResXml", tx.responseXml || tx.responsePayload || "", isXml ? "xml" : "json");
  setCodeBlock("txJson", JSON.stringify(tx.transformedJson || {}, null, 2), "json");
  document.getElementById("transformDialog").showModal();
};

function bindDialogBackdropClose(dialogEl) {
  dialogEl.addEventListener("click", (e) => {
    if (e.target === dialogEl) dialogEl.close();
  });
}

async function toggleProviderStatus(providerId, targetStatus) {
  state.togglingProviderId = providerId;
  renderRegistryDirectory();
  try {
    const res = await fetch(`/registry/providers/${encodeURIComponent(providerId)}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: targetStatus }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const p = data.provider || {};
    const active = data.activeProvider;
    if (targetStatus === "DOWN") {
      if (active) {
        state.registryNotice = {
          type: "ok",
          text: `Đã tắt ${providerId} (DOWN). Dịch vụ "${p.name}" tự động chuyển sang provider "${active.providerId}" (${active.url}).`,
        };
      } else {
        state.registryNotice = {
          type: "warn",
          text: `Đã tắt ${providerId} (DOWN). Hiện không còn provider nào UP cho dịch vụ "${p.name}".`,
        };
      }
      showToast(`Đã tắt ${providerId} (DOWN)`, "warn");
    } else {
      state.registryNotice = {
        type: "ok",
        text: active
          ? `Đã bật lại ${providerId} (UP). Provider ưu tiên mặc định cho "${p.name}": "${active.providerId}".`
          : `Đã bật lại ${providerId} (UP).`,
      };
      showToast(`Đã bật ${providerId} (UP)`, "ok");
    }
  } catch (err) {
    state.registryNotice = {
      type: "warn",
      text: `Không thể đổi trạng thái ${providerId}: ${err.message}`,
    };
    showToast(`Lỗi đổi trạng thái ${providerId}`, "err");
  } finally {
    state.togglingProviderId = null;
  }
  await refreshAll();
}

async function loadRegistry() {
  try {
    const res = await fetch("/registry/services");
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    const services = Array.isArray(data.services) ? data.services : [];
    const byName = {};
    const byId = {};
    const byService = {};
    for (const svc of services) {
      const pid = svc.providerId || svc.name;
      byId[pid] = svc;
      if (!byService[svc.name]) {
        byService[svc.name] = [];
      }
      byService[svc.name].push(svc);
      if (svc.isActive || !byName[svc.name]) {
        byName[svc.name] = svc;
      }
    }
    state.servicesByName = byName;
    state.providersById = byId;
    state.providersByService = byService;
    state.registeredServices = services;
    state.registryRaw = data;
    state.registryReachable = true;
    state.registryError = "";
    state.heartbeatTtlMs = data.heartbeatTtlMs || 8000;
  } catch (err) {
    state.servicesByName = {};
    state.providersById = {};
    state.providersByService = {};
    state.registeredServices = [];
    state.registryRaw = null;
    state.registryReachable = false;
    state.registryError = err.message || "Lỗi kết nối Registry";
  }
  renderRegistryHeader();
  renderFlowServices();
  renderRegistryDirectory();
}

async function loadProducts() {
  const select = document.getElementById("productSelect");
  const prev = select.value;
  try {
    const res = await fetch("/esb/api/products");
    const data = await res.json();
    const products = data.products || [];
    state.products = products;
    if (!products.length) {
      select.innerHTML = '<option value="">Không có sản phẩm</option>';
      renderProductPreview();
      return;
    }
    select.innerHTML = products
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} - ${escapeHtml(fmtVnd(p.unitPrice))} (còn ${escapeHtml(p.stock)})</option>`
      )
      .join("");
    if (prev && products.some((p) => p.id === prev)) {
      select.value = prev;
    }
    renderProductPreview();
  } catch (err) {
    state.products = [];
    select.innerHTML = `<option value="">Lỗi tải sản phẩm (${escapeHtml(err.message)})</option>`;
    renderProductPreview();
  }
}

async function loadOrders() {
  try {
    const res = await fetch("/esb/api/orders");
    const data = await res.json();
    state.orders = data.orders || [];
    state.orderTotalCount = data.totalCount ?? state.orders.length;
  } catch {
    // Keep previous data on transient failure
  }
  renderHistory();
}

async function loadNotifications() {
  try {
    const res = await fetch("/esb/api/notifications");
    const data = await res.json();
    state.notificationsData = data;
    if (data.available && Array.isArray(data.notifications)) {
      const portMap = {};
      const providerMap = {};
      for (const n of data.notifications) {
        if (n.orderId && n.handledByPort) portMap[n.orderId] = n.handledByPort;
        if (n.orderId && n.handledByProvider) providerMap[n.orderId] = n.handledByProvider;
      }
      state.notifPortByOrder = portMap;
      state.notifProviderByOrder = providerMap;
    }
  } catch (err) {
    state.notificationsData = { available: false, notifications: [], message: err.message };
  }
  renderHistory();
}

async function loadTransactions() {
  try {
    const res = await fetch("/esb/api/transactions");
    if (res.ok) {
      state.transactionsData = await res.json();
    }
  } catch {
    // Keep previous data on transient failure
  }
  renderHistory();
}

function renderBlackFridayPanel() {
  const bf = state.blackFriday;
  const panelBtn = document.getElementById("panelBlackFridayBtn");
  const section = document.getElementById("blackFridaySection");
  const navLiveBadge = document.getElementById("navBfLiveBadge");
  const isActive = Boolean(bf && bf.active);

  if (section) section.classList.toggle("is-active", isActive);
  if (navLiveBadge) navLiveBadge.classList.toggle("show", isActive);

  const btnHtml = state.togglingBlackFriday
    ? "<span>Đang xử lý...</span>"
    : isActive
      ? '<span class="dot-live-red"></span><span>Đang chạy Black Friday (Dừng)</span>'
      : "<span>Kích hoạt Black Friday</span>";

  if (panelBtn) {
    panelBtn.classList.toggle("is-active", isActive);
    panelBtn.disabled = state.togglingBlackFriday;
    panelBtn.innerHTML = btnHtml;
  }

  renderOverviewKpis();
  if (!bf) return;

  const intensityEl = document.getElementById("bfIntensitySelect");
  const lbEl = document.getElementById("bfLbSelect");
  const pricingEl = document.getElementById("bfPricingModeSelect");
  if (document.activeElement !== intensityEl && bf.intensity) intensityEl.value = bf.intensity;
  if (document.activeElement !== lbEl && bf.lbStrategy) lbEl.value = bf.lbStrategy;
  if (document.activeElement !== pricingEl && bf.pricingMode) pricingEl.value = bf.pricingMode;

  const s = bf.summary || {};
  document.getElementById("bfKpiRps").textContent = `${Number(s.recentRps || 0).toFixed(1)} req/s`;
  document.getElementById("bfKpiTotal").textContent = `Phiên: ${s.totalRequests || 0} requests`;

  const successRate = Number(s.recentSuccessRate ?? 100);
  const successBox = document.getElementById("bfKpiSuccessBox");
  successBox.className = `bf-kpi ${successRate >= 95 ? "ok" : successRate >= 85 ? "warn" : "err"}`;
  document.getElementById("bfKpiSuccess").textContent = `${successRate}%`;
  document.getElementById("bfKpiSuccessSub").textContent =
    `Thành công: ${s.totalSuccess || 0} / ${s.totalRequests || 0}`;

  const recentOv = Number(s.recentOverloadedCount || 0);
  const ovBox = document.getElementById("bfKpiOverloadBox");
  ovBox.className = `bf-kpi ${recentOv > 0 ? "err" : ""}`;
  document.getElementById("bfKpiOverload").textContent = String(recentOv);
  document.getElementById("bfKpiOverloadSub").textContent = `Tổng phiên: ${s.totalOverloaded || 0}`;

  document.getElementById("bfKpiLatency").textContent = `${s.avgLatencyMs || 0} ms`;
  document.getElementById("bfKpiElapsed").textContent = isActive
    ? `Đang chạy (${bf.elapsedSec || 0}s) · In-flight: ${bf.simInFlight || 0}`
    : bf.startedAt
      ? `Đã tạm dừng (chạy ${bf.elapsedSec || 0}s)`
      : "Chưa chạy sự kiện";

  renderBfChart();

  const guideEl = document.getElementById("bfScaleGuide");
  const cmds = bf.recommendedCommands || {};
  const hasScaleUp = (bf.services || []).some((svc) => svc.scaleCount > 0);

  if (isActive && (bf.overloadedServices || []).length > 0) {
    guideEl.className = "bf-guide err";
    const ovNames = bf.overloadedServices.join(", ");
    guideEl.innerHTML = `
      <div><strong>Cảnh báo quá tải:</strong> Các dịch vụ đang vượt ngưỡng tải: <strong>${escapeHtml(ovNames)}</strong>. Hãy bật thêm container scale-out để Load Balancer chia tải:</div>
      <div class="bf-cmd-row">
        <code class="bf-cmd-code">${escapeHtml(cmds.scaleAll || "docker compose --profile black-friday up -d")}</code>
        <button type="button" class="xs" data-copy-cmd="${escapeHtml(cmds.scaleAll || "docker compose --profile black-friday up -d")}">Sao chép lệnh scale toàn bộ</button>
        <button type="button" class="xs" data-copy-cmd="${escapeHtml(cmds.scaleOverloaded || "")}">Sao chép lệnh chỉ scale service quá tải</button>
      </div>
    `;
  } else if (isActive && hasScaleUp) {
    guideEl.className = "bf-guide ok";
    guideEl.innerHTML = `
      <div><strong>Hệ thống đã chia tải ổn định qua Load Balancer!</strong> Các container scale-out đang gánh tải song song cùng các container gốc. Khi kết thúc lễ hội có thể thu hồi bằng lệnh:</div>
      <div class="bf-cmd-row">
        <code class="bf-cmd-code">${escapeHtml(cmds.scaleDown || "docker compose --profile black-friday rm -sf inventory-service-scale-1 inventory-service-scale-2 pricing-legacy-scale-1 pricing-legacy-scale-2 order-service-scale-1 order-service-scale-2 notification-service-scale-1 notification-service-scale-2")}</code>
        <button type="button" class="xs" data-copy-cmd="${escapeHtml(cmds.scaleDown || "docker compose --profile black-friday rm -sf inventory-service-scale-1 inventory-service-scale-2 pricing-legacy-scale-1 pricing-legacy-scale-2 order-service-scale-1 order-service-scale-2 notification-service-scale-1 notification-service-scale-2")}">Sao chép lệnh thu hồi</button>
      </div>
    `;
  } else if (isActive) {
    guideEl.className = "bf-guide";
    guideEl.innerHTML =
      "<div>Sự kiện Black Friday đang chạy. Theo dõi biểu đồ tải từng container bên dưới hoặc đổi thuật toán Load Balancer để quan sát hành vi chia tải.</div>";
  } else {
    guideEl.className = "bf-guide";
    guideEl.innerHTML =
      "<div>Bấm <strong>Kích hoạt Black Friday</strong> để giả lập lưu lượng đặt hàng đột biến. Khi dịch vụ báo quá tải, chạy <code>docker compose --profile black-friday up -d</code> để bật thêm container chia tải.</div>";
  }

  const svcLabels = {
    "inventory-service": "1. Inventory Service (Shared SQLite)",
    "pricing-service": "2. Pricing Service (SOAP/XML)",
    "order-service": "3. Order Service (Composite · Shared SQLite)",
    "notification-service": "4. Notification Service",
  };

  const gridEl = document.getElementById("bfServicesGrid");
  gridEl.innerHTML = (bf.services || [])
    .map((svc) => {
      const nodeDesc = `${svc.baseCount} gốc${svc.scaleCount ? ` + ${svc.scaleCount} scale-out` : ""}`;
      const badge = svc.overloaded
        ? '<span class="badge badge-err">QUÁ TẢI</span>'
        : '<span class="badge badge-ok">ỔN ĐỊNH</span>';

      const provHtml = (svc.providers || [])
        .map((p) => {
          const barPct = Math.min(100, Math.max(0, Number(p.loadPercent || 0)));
          const barCls = p.overloaded || barPct >= 95 ? "err" : barPct >= 70 ? "warn" : "";
          const scaleBadge =
            p.scaleGroup === "black-friday-scale"
              ? '<span class="tag tag-scale">Scale-out</span>'
              : "";
          const downBadge = p.status !== "UP" ? '<span class="tag tag-down">DOWN</span>' : "";
          return `
            <div class="bf-prov-row ${p.status !== "UP" ? "is-down" : ""}">
              <div class="bf-prov-top">
                <span><strong>${escapeHtml(p.providerId)}</strong> ${scaleBadge} ${downBadge}</span>
                <span class="tabular"><strong>${escapeHtml(p.loadPercent)}%</strong> · ${escapeHtml(p.currentRps)}/${escapeHtml(p.maxRps)} rps</span>
              </div>
              <div class="bf-bar-bg">
                <div class="bf-bar-fill ${barCls}" style="width:${barPct}%"></div>
              </div>
              <div class="bf-prov-meta">
                <span>Xử lý: <strong>${escapeHtml(p.handledInSession)}</strong> (${escapeHtml(p.trafficSharePercent)}%) · In-flight: ${escapeHtml(p.inFlight)}/${escapeHtml(p.maxConcurrent)}</span>
                <span>503: <strong>${escapeHtml(p.rejectedInSession)}</strong> · ${escapeHtml(p.avgLatencyMs)}ms</span>
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <div class="bf-svc-box ${svc.overloaded ? "is-overloaded" : ""}">
          <div class="bf-svc-head">
            <div class="bf-svc-title">
              <span>${escapeHtml(svcLabels[svc.name] || svc.name)}</span>
              ${badge}
            </div>
            <span class="muted tabular">${escapeHtml(nodeDesc)} · ${escapeHtml(svc.currentRps)}/${escapeHtml(svc.totalCapacityRps)} rps</span>
          </div>
          <div class="bf-prov-list">${provHtml}</div>
        </div>
      `;
    })
    .join("");
}

async function loadBlackFridayStatus() {
  try {
    const res = await fetch("/esb/api/black-friday/status");
    if (res.ok) {
      const bf = await res.json();
      state.blackFriday = bf;
      if (bf.active) {
        const s = bf.summary || {};
        state.bfHistory.push({
          rps: Number(s.recentRps || 0),
          successRate: Number(s.recentSuccessRate ?? 100),
          latency: Number(s.avgLatencyMs || 0),
        });
        if (state.bfHistory.length > 36) {
          state.bfHistory.shift();
        }
      }
      renderBlackFridayPanel();
      renderRegistryHeader();
      renderFlowServices();
    }
  } catch {
    // Keep previous status on transient error
  }
}

async function toggleBlackFriday() {
  if (state.togglingBlackFriday) return;
  const isActive = Boolean(state.blackFriday && state.blackFriday.active);
  state.togglingBlackFriday = true;
  renderBlackFridayPanel();
  try {
    if (isActive) {
      const res = await fetch("/esb/api/black-friday/stop", { method: "POST" });
      state.blackFriday = await res.json();
      showResultBanner("warn", "Đã dừng kịch bản lưu lượng Black Friday.", false);
      showToast("Đã dừng Black Friday", "warn");
    } else {
      const intensity = document.getElementById("bfIntensitySelect").value;
      const selectedLb = document.getElementById("bfLbSelect").value;
      const lbStrategy = selectedLb === "priority" ? "round_robin" : selectedLb;
      const pricingMode = document.getElementById("bfPricingModeSelect").value;
      state.bfHistory = [];
      const res = await fetch("/esb/api/black-friday/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intensity, lbStrategy, pricingMode }),
      });
      state.blackFriday = await res.json();
      showResultBanner(
        "ok",
        "Đã kích hoạt sự kiện Black Friday! ESB Load Balancer đang đẩy lưu lượng thực tế qua hệ thống.",
        false
      );
      showToast("Đã kích hoạt Black Friday", "ok");
    }
  } catch (err) {
    showResultBanner("err", `Lỗi điều khiển Black Friday: ${err.message}`, false);
    showToast("Lỗi điều khiển Black Friday", "err");
  } finally {
    state.togglingBlackFriday = false;
  }
  await refreshAll();
}

async function updateLbConfig() {
  try {
    const strategy = document.getElementById("bfLbSelect").value;
    const intensity = document.getElementById("bfIntensitySelect").value;
    const pricingMode = document.getElementById("bfPricingModeSelect").value;
    const res = await fetch("/esb/api/load-balancer/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy, intensity, pricingMode }),
    });
    if (res.ok) {
      state.blackFriday = await res.json();
      renderBlackFridayPanel();
      renderRegistryHeader();
      showToast("Đã cập nhật cấu hình Load Balancer", "ok");
    }
  } catch {
    // ignore transient error
  }
}

async function refreshAll() {
  await Promise.all([
    loadRegistry(),
    loadProducts(),
    loadOrders(),
    loadNotifications(),
    loadTransactions(),
    loadBlackFridayStatus(),
  ]);
}

function setAdminView(viewName, syncHash = true) {
  const resolved = Object.prototype.hasOwnProperty.call(ADMIN_VIEWS, viewName) ? viewName : "overview";
  state.activeView = resolved;

  document.querySelectorAll("[data-view-panel]").forEach((panel) => {
    panel.classList.toggle("is-active", panel.getAttribute("data-view-panel") === resolved);
  });

  document.querySelectorAll(".admin-nav-item[data-admin-view]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-admin-view") === resolved);
  });

  const meta = ADMIN_VIEWS[resolved];
  const titleEl = document.getElementById("adminPageTitle");
  const subEl = document.getElementById("adminPageSub");
  if (titleEl && meta) titleEl.textContent = meta.title;
  if (subEl && meta) subEl.textContent = meta.sub;

  if (syncHash && window.location.hash !== `#${resolved}`) {
    window.history.replaceState(null, "", `#${resolved}`);
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

function setupViewNavigation() {
  const initialHash = window.location.hash.replace(/^#/, "");
  setAdminView(initialHash || "overview", false);

  window.addEventListener("hashchange", () => {
    const nextHash = window.location.hash.replace(/^#/, "");
    setAdminView(nextHash || "overview", false);
  });
}

function bindEvents() {
  document.getElementById("productSelect").addEventListener("change", renderProductPreview);
  document.getElementById("quantityInput").addEventListener("input", renderProductPreview);
  document.getElementById("pricingPolicySelect").addEventListener("change", renderPolicyHint);

  document.getElementById("orderForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById("orderSubmitBtn");
    const quoteBtn = document.getElementById("quoteBtn");
    const productId = document.getElementById("productSelect").value;
    if (!productId) {
      showResultBanner("err", "Chưa chọn sản phẩm hợp lệ.", false);
      return;
    }

    const payload = {
      productId,
      quantity: Number(document.getElementById("quantityInput").value),
      customer: document.getElementById("customerInput").value,
      pricingPolicy: document.getElementById("pricingPolicySelect").value,
    };

    submitBtn.disabled = true;
    quoteBtn.disabled = true;
    try {
      const res = await fetch("/esb/api/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SOA-Debug": "true",
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();

      state.lastTraceByService = {};
      state.lastFlowMode = "order";
      state.lastTransformation = null;

      const traceList = (data._debug && data._debug.trace) || [];
      for (const step of traceList) {
        state.lastTraceByService[step.service] = step;
        if (step.transformation) {
          state.lastTransformation = step.transformation;
        }
      }

      if (!res.ok) {
        const compTag = data.sagaStatus ? ` [${data.sagaStatus}]` : "";
        showResultBanner(
          "err",
          `${data.error || "Đặt hàng thất bại."}${compTag}`,
          Boolean(state.lastTransformation)
        );
      } else if (data.notificationStatus === "SENT") {
        showResultBanner(
          "ok",
          `Đặt thành công ${data.order.orderId} (${data.transactionId}) | Tổng: ${fmtVnd(data.order.total)}`,
          Boolean(state.lastTransformation)
        );
      } else {
        showResultBanner(
          "warn",
          `Đơn ${data.order.orderId} hoàn tất (${fmtVnd(data.order.total)}), thông báo đang chờ gửi bù qua Outbox (${data.notificationStatus}).`,
          Boolean(state.lastTransformation)
        );
      }

      renderFlowServices();
      await refreshAll();
    } catch (err) {
      showResultBanner("err", `Lỗi gọi ESB: ${err.message}`, false);
    } finally {
      submitBtn.disabled = false;
      quoteBtn.disabled = false;
    }
  });

  document.getElementById("quoteBtn").addEventListener("click", async () => {
    const submitBtn = document.getElementById("orderSubmitBtn");
    const quoteBtn = document.getElementById("quoteBtn");
    const productId = document.getElementById("productSelect").value;
    if (!productId) {
      showResultBanner("err", "Chưa chọn sản phẩm hợp lệ.", false);
      return;
    }

    const payload = {
      productId,
      quantity: Number(document.getElementById("quantityInput").value),
      pricingPolicy: document.getElementById("pricingPolicySelect").value,
    };

    submitBtn.disabled = true;
    quoteBtn.disabled = true;
    try {
      const res = await fetch("/esb/api/quote", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SOA-Debug": "true",
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();

      if (!res.ok) {
        showResultBanner("err", data.error || "Báo giá thất bại.", false);
        return;
      }

      const dbg = data._debug || {};
      state.lastFlowMode = "quote";
      state.lastTransformation = dbg.transformation || null;
      state.lastTraceByService = {
        "pricing-service": {
          step: 1,
          service: "pricing-service",
          providerId: dbg.providerId,
          discoveredUrl: dbg.discoveredUrl,
          action: `POST ${dbg.bindingPath || "/calculate"}`,
          format: dbg.format,
          status: "OK",
          transformation: dbg.transformation,
        },
      };

      const vatPct = Math.round(Number(data.quote.vatRate || 0) * 100);
      showResultBanner(
        "ok",
        `Báo giá (${dbg.providerId || "pricing-service"}): ${fmtVnd(data.quote.subtotal)} + Phí ${fmtVnd(data.quote.serviceFee || 0)} + VAT ${vatPct}% (${fmtVnd(data.quote.vatAmount)}) = ${fmtVnd(data.quote.total)}`,
        Boolean(state.lastTransformation)
      );
      renderFlowServices();
    } catch (err) {
      showResultBanner("err", `Lỗi báo giá: ${err.message}`, false);
    } finally {
      submitBtn.disabled = false;
      quoteBtn.disabled = false;
    }
  });

  document.getElementById("resetBtn").addEventListener("click", async () => {
    await fetch("/esb/api/reset", { method: "POST" });
    state.lastTraceByService = {};
    state.lastFlowMode = null;
    state.lastTransformation = null;
    state.notifPortByOrder = {};
    state.notifProviderByOrder = {};
    state.registryNotice = null;
    state.bfHistory = [];
    showResultBanner("ok", "Đã đặt lại dữ liệu demo và bật lại toàn bộ provider.", false);
    showToast("Đã đặt lại dữ liệu demo", "ok");
    renderFlowServices();
    await refreshAll();
  });

  document.getElementById("esbContractBtn").addEventListener("click", async () => {
    try {
      const res = await fetch("/esb/contract");
      const contract = await res.json();
      document.getElementById("contractTitle").textContent = "ESB Gateway OpenAPI 3.0.3 Contract";
      setCodeBlock("contractContent", JSON.stringify(contract, null, 2), "json");
      document.getElementById("contractDialog").showModal();
    } catch (err) {
      showResultBanner("err", `Không thể tải Contract ESB: ${err.message}`, false);
    }
  });

  document.getElementById("refreshBtn").addEventListener("click", async () => {
    await refreshAll();
    showToast("Đã đồng bộ dữ liệu mới nhất", "ok");
  });

  document.getElementById("bannerTransformBtn").addEventListener("click", window.openTransformModal);
  document.getElementById("registryPill").addEventListener("click", () => {
    setAdminView("registry");
  });

  document.addEventListener("click", async (e) => {
    const viewBtn = e.target.closest("[data-admin-view]");
    if (viewBtn) {
      setAdminView(viewBtn.getAttribute("data-admin-view"));
      return;
    }

    const filterBtn = e.target.closest("[data-registry-filter]");
    if (filterBtn) {
      state.registryFilter = filterBtn.getAttribute("data-registry-filter") || "all";
      renderRegistryDirectory();
      return;
    }

    const toggleBtn = e.target.closest("[data-toggle-provider]");
    if (toggleBtn && !toggleBtn.disabled) {
      const pid = toggleBtn.getAttribute("data-toggle-provider");
      const nextStatus = toggleBtn.getAttribute("data-target-status");
      if (pid && nextStatus) {
        toggleProviderStatus(pid, nextStatus);
      }
      return;
    }

    const wsdlBtn = e.target.closest("[data-wsdl-provider]");
    if (wsdlBtn && !wsdlBtn.disabled) {
      window.openWsdl(wsdlBtn.getAttribute("data-wsdl-provider"));
      return;
    }

    const contractBtn = e.target.closest("[data-contract-provider]");
    if (contractBtn && !contractBtn.disabled) {
      window.openContract(contractBtn.getAttribute("data-contract-provider"));
      return;
    }

    const copyTargetBtn = e.target.closest("[data-copy-target]");
    if (copyTargetBtn) {
      const targetId = copyTargetBtn.getAttribute("data-copy-target");
      const targetEl = targetId ? document.getElementById(targetId) : null;
      const text = targetEl ? targetEl.dataset.rawText || targetEl.textContent : "";
      if (await copyText(text)) {
        const old = copyTargetBtn.textContent;
        copyTargetBtn.textContent = "Đã sao chép!";
        showToast("Đã sao chép nội dung vào clipboard", "ok");
        setTimeout(() => {
          copyTargetBtn.textContent = old;
        }, 1500);
      }
      return;
    }

    const copyBtn = e.target.closest("[data-copy-cmd]");
    if (copyBtn) {
      const cmd = copyBtn.getAttribute("data-copy-cmd");
      if (await copyText(cmd)) {
        const old = copyBtn.textContent;
        copyBtn.textContent = "Đã sao chép!";
        showToast("Đã sao chép lệnh Docker", "ok");
        setTimeout(() => {
          copyBtn.textContent = old;
        }, 1500);
      }
    }
  });

  document.getElementById("panelBlackFridayBtn").addEventListener("click", toggleBlackFriday);
  document.getElementById("bfIntensitySelect").addEventListener("change", updateLbConfig);
  document.getElementById("bfLbSelect").addEventListener("change", updateLbConfig);
  document.getElementById("bfPricingModeSelect").addEventListener("change", updateLbConfig);

  document.getElementById("tabOrdersBtn").addEventListener("click", () => setActiveTab("orders"));
  document.getElementById("tabNotifBtn").addEventListener("click", () => setActiveTab("notifications"));
  document.getElementById("tabTxBtn").addEventListener("click", () => setActiveTab("transactions"));

  const contractDialog = document.getElementById("contractDialog");
  const wsdlDialog = document.getElementById("wsdlDialog");
  const transformDialog = document.getElementById("transformDialog");
  const registryRawDialog = document.getElementById("registryRawDialog");
  document.getElementById("closeContractBtn").addEventListener("click", () => contractDialog.close());
  document.getElementById("closeWsdlBtn").addEventListener("click", () => wsdlDialog.close());
  document.getElementById("closeTransformBtn").addEventListener("click", () => transformDialog.close());
  document.getElementById("closeRegistryRawBtn").addEventListener("click", () => registryRawDialog.close());
  document.getElementById("viewRawRegistryBtn").addEventListener("click", () => {
    setCodeBlock(
      "registryRawContent",
      JSON.stringify(state.registryRaw || { error: state.registryError || "Chưa có dữ liệu" }, null, 2),
      "json"
    );
    registryRawDialog.showModal();
  });
  bindDialogBackdropClose(contractDialog);
  bindDialogBackdropClose(wsdlDialog);
  bindDialogBackdropClose(transformDialog);
  bindDialogBackdropClose(registryRawDialog);

  const roleSwitch = document.getElementById("topbarRoleSwitch");
  if (roleSwitch) {
    roleSwitch.addEventListener("change", async (e) => {
      const nextRole = e.target.value;
      if (!nextRole || nextRole === "admin") return;
      try {
        const res = await fetch("/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: nextRole }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        window.location.href = data.redirect || "/user";
      } catch (err) {
        showToast(`Không thể chuyển vai trò: ${err.message}`, "err");
        roleSwitch.value = "admin";
      }
    });
  }

  const logoutBtn = document.getElementById("logoutBtn");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      try {
        await fetch("/auth/logout", { method: "POST" });
      } finally {
        window.location.href = "/login";
      }
    });
  }
}

async function initAdminAuth() {
  try {
    const res = await fetch("/auth/me", { cache: "no-store" });
    if (!res.ok) {
      window.location.href = "/login?required=admin";
      return false;
    }
    const data = await res.json();
    if (!data.authenticated || data.role !== "admin") {
      window.location.href = "/login?required=admin";
      return false;
    }
    const roleSwitch = document.getElementById("topbarRoleSwitch");
    if (roleSwitch) {
      roleSwitch.value = "admin";
    }
    return true;
  } catch {
    window.location.href = "/login?required=admin";
    return false;
  }
}

async function initAdmin() {
  const ok = await initAdminAuth();
  if (!ok) return;

  bindEvents();
  setupViewNavigation();
  renderPolicyHint();
  renderBfChart();
  refreshAll();

  setInterval(refreshAll, 3000);
  setInterval(() => {
    if (state.blackFriday && state.blackFriday.active) {
      loadBlackFridayStatus();
      loadRegistry();
    }
  }, 1200);
}

initAdmin();
