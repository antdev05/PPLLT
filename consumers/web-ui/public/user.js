const state = {
  me: null,
  products: [],
  selectedProductId: "",
  orders: [],
  orderFilter: "mine",
  lastQuote: null,
  customerEdited: false,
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

function formatIsoTime(iso) {
  if (!iso) return "-";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "-";
  return dt.toLocaleString("vi-VN");
}

function showUserBanner(type, text) {
  const banner = document.getElementById("userResultBanner");
  const textEl = document.getElementById("userResultBannerText");
  if (!banner || !textEl) return;
  banner.className = `result-banner show ${type}`;
  textEl.textContent = text;
}

function renderOrderStatusBadge(status) {
  if (status === "SENT" || status === "SENT_ON_RETRY") {
    return '<span class="badge badge-ok">Đã xác nhận</span>';
  }
  if (status === "DEFERRED_RETRY_PENDING") {
    return '<span class="badge badge-warn">Đã tiếp nhận (đang gửi xác nhận)</span>';
  }
  return '<span class="badge badge-info">Đang xử lý</span>';
}

function getSelectedProduct() {
  return state.products.find((p) => p.id === state.selectedProductId) || null;
}

function renderProductCatalog() {
  const grid = document.getElementById("productCatalogGrid");
  const countBadge = document.getElementById("catalogCountBadge");
  if (countBadge) {
    countBadge.textContent = `${state.products.length} sản phẩm`;
  }
  if (!grid) return;

  if (!state.products.length) {
    grid.innerHTML = '<div class="muted">Hiện chưa có sản phẩm nào khả dụng.</div>';
    return;
  }

  grid.innerHTML = state.products
    .map((p) => {
      const stock = Number(p.stock || 0);
      const isSelected = p.id === state.selectedProductId;
      const isOut = stock <= 0;
      const stockBadge = isOut
        ? '<span class="badge badge-err">Hết hàng</span>'
        : stock <= 3
          ? `<span class="badge badge-warn tabular">Còn ${escapeHtml(stock)}</span>`
          : `<span class="badge badge-ok tabular">Còn ${escapeHtml(stock)}</span>`;
      return `
        <button
          type="button"
          class="product-card ${isSelected ? "is-selected" : ""} ${isOut ? "is-out" : ""}"
          data-select-product="${escapeHtml(p.id)}"
        >
          <div class="product-card-top">
            <span class="tag">${escapeHtml(p.id)}</span>
            ${stockBadge}
          </div>
          <div class="product-card-name">${escapeHtml(p.name)}</div>
          <div class="product-card-price tabular">${escapeHtml(fmtVnd(p.unitPrice))}</div>
          <div class="product-card-cta">${isSelected ? "Đang chọn" : "Chọn sản phẩm"}</div>
        </button>
      `;
    })
    .join("");
}

function renderQuotePreview() {
  const box = document.getElementById("userQuotePreview");
  if (!box) return;

  const product = getSelectedProduct();
  if (!product) {
    box.innerHTML = '<span class="muted">Chọn sản phẩm để xem tạm tính.</span>';
    return;
  }

  const qty = Math.max(1, Number(document.getElementById("userQuantityInput")?.value || 1));
  const plan = document.getElementById("userPlanSelect")?.value || "priority";
  const q = state.lastQuote;
  const matchesCurrentQuote =
    q && q.productId === product.id && q.quantity === qty && q.plan === plan;

  if (matchesCurrentQuote) {
    const vatPct = Math.round(Number(q.vatRate || 0) * 100);
    box.innerHTML = `
      <div class="quote-row"><span>Tạm tính (${escapeHtml(qty)} sản phẩm)</span><strong class="tabular">${escapeHtml(fmtVnd(q.subtotal))}</strong></div>
      <div class="quote-row"><span>Phí dịch vụ</span><strong class="tabular">${escapeHtml(fmtVnd(q.serviceFee))}</strong></div>
      <div class="quote-row"><span>Thuế VAT (${escapeHtml(vatPct)}%)</span><strong class="tabular">${escapeHtml(fmtVnd(q.vatAmount))}</strong></div>
      <div class="quote-row quote-total"><span>Tổng thanh toán</span><strong class="tabular">${escapeHtml(fmtVnd(q.total))}</strong></div>
    `;
    return;
  }

  const subtotal = Number(product.unitPrice || 0) * qty;
  const stock = Number(product.stock || 0);
  const stockText = stock <= 0 ? "Hết hàng" : `Còn ${stock} sản phẩm trong kho`;
  box.innerHTML = `
    <div class="quote-row"><span>Đơn giá</span><strong class="tabular">${escapeHtml(fmtVnd(product.unitPrice))}</strong></div>
    <div class="quote-row"><span>Tạm tính (${escapeHtml(qty)} sản phẩm)</span><strong class="tabular">${escapeHtml(fmtVnd(subtotal))}</strong></div>
    <div class="quote-row"><span class="muted">${escapeHtml(stockText)}</span><span class="muted">Bấm "Xem báo giá" để tính VAT &amp; phí</span></div>
  `;
}

function selectProduct(productId) {
  state.selectedProductId = productId;
  const select = document.getElementById("userProductSelect");
  if (select && select.value !== productId) {
    select.value = productId;
  }
  renderProductCatalog();
  renderQuotePreview();
}

function renderOrders() {
  const orders = state.orders || [];
  const currentName = (
    document.getElementById("userCustomerInput")?.value ||
    state.me?.name ||
    ""
  )
    .trim()
    .toLowerCase();

  const myOrders = currentName
    ? orders.filter((o) => String(o.customer || "").trim().toLowerCase() === currentName)
    : [];

  const myBtn = document.getElementById("filterMyOrdersBtn");
  const allBtn = document.getElementById("filterAllOrdersBtn");
  if (myBtn) {
    myBtn.textContent = `Đơn của tôi (${myOrders.length})`;
    myBtn.classList.toggle("active", state.orderFilter === "mine");
  }
  if (allBtn) {
    allBtn.textContent = `Tất cả đơn (${orders.length})`;
    allBtn.classList.toggle("active", state.orderFilter === "all");
  }

  const filtered = state.orderFilter === "mine" ? myOrders : orders;
  const tbody = document.getElementById("userOrdersBody");
  if (!tbody) return;

  if (!filtered.length) {
    const emptyMsg =
      state.orderFilter === "mine"
        ? "Bạn chưa có đơn hàng nào với tên hiện tại. Hãy đặt đơn mới hoặc xem Tất cả đơn."
        : "Chưa có đơn hàng nào trong hệ thống.";
    tbody.innerHTML = `<tr><td colspan="4" class="muted">${escapeHtml(emptyMsg)}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((o) => {
      const vatPct = Math.round(Number(o.vatRate || 0) * 100);
      return `
        <tr>
          <td>
            <strong>${escapeHtml(o.orderId)}</strong>
            <div class="muted tabular">${escapeHtml(formatIsoTime(o.createdAt))}</div>
          </td>
          <td>
            <div><strong>${escapeHtml(o.quantity)} x ${escapeHtml(o.productName)}</strong></div>
            <div class="muted">Người nhận: ${escapeHtml(o.customer)}</div>
          </td>
          <td>
            <strong class="tabular">${escapeHtml(fmtVnd(o.total))}</strong>
            <div class="muted tabular">Phí: ${escapeHtml(fmtVnd(o.serviceFee || 0))} · VAT ${escapeHtml(vatPct)}%</div>
          </td>
          <td>${renderOrderStatusBadge(o.notificationStatus)}</td>
        </tr>
      `;
    })
    .join("");
}

async function loadMe() {
  const res = await fetch("/auth/me", { cache: "no-store" });
  if (!res.ok) {
    window.location.href = "/login?required=user";
    return false;
  }
  const data = await res.json();
  if (!data.authenticated || data.role !== "user") {
    window.location.href = "/login?required=user";
    return false;
  }
  state.me = data;
  const label = document.getElementById("userAccountLabel");
  if (label) {
    label.textContent = data.name || "Khách hàng";
  }
  const customerInput = document.getElementById("userCustomerInput");
  if (customerInput && !state.customerEdited && data.name) {
    customerInput.value = data.name;
  }
  const roleSwitch = document.getElementById("topbarRoleSwitch");
  if (roleSwitch) {
    roleSwitch.value = "user";
  }
  return true;
}

async function loadProducts() {
  const select = document.getElementById("userProductSelect");
  try {
    const res = await fetch("/esb/api/products");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const products = data.products || [];
    state.products = products;

    if (!products.length) {
      state.selectedProductId = "";
      if (select) select.innerHTML = '<option value="">Không có sản phẩm</option>';
      renderProductCatalog();
      renderQuotePreview();
      return;
    }

    if (!state.selectedProductId || !products.some((p) => p.id === state.selectedProductId)) {
      state.selectedProductId = products[0].id;
    }

    if (select) {
      select.innerHTML = products
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} - ${escapeHtml(fmtVnd(p.unitPrice))} (còn ${escapeHtml(p.stock)})</option>`
        )
        .join("");
      select.value = state.selectedProductId;
    }

    renderProductCatalog();
    renderQuotePreview();
  } catch (err) {
    if (select) {
      select.innerHTML = `<option value="">Lỗi tải sản phẩm (${escapeHtml(err.message)})</option>`;
    }
  }
}

async function loadOrders() {
  try {
    const res = await fetch("/esb/api/orders");
    if (!res.ok) return;
    const data = await res.json();
    state.orders = data.orders || [];
    renderOrders();
  } catch {
    // Keep previous list on transient failure
  }
}

async function refreshAll() {
  await Promise.all([loadProducts(), loadOrders()]);
}

async function requestQuote() {
  const productId = state.selectedProductId || document.getElementById("userProductSelect")?.value;
  if (!productId) {
    showUserBanner("err", "Vui lòng chọn sản phẩm trước khi xem báo giá.");
    return;
  }

  const quantity = Math.max(1, Number(document.getElementById("userQuantityInput").value || 1));
  const plan = document.getElementById("userPlanSelect").value || "priority";
  const submitBtn = document.getElementById("userOrderSubmitBtn");
  const quoteBtn = document.getElementById("userQuoteBtn");

  submitBtn.disabled = true;
  quoteBtn.disabled = true;
  try {
    const res = await fetch("/esb/api/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ productId, quantity, pricingPolicy: plan }),
    });
    const data = await res.json();
    if (!res.ok) {
      showUserBanner("err", data.error || "Không thể tính báo giá lúc này.");
      return;
    }

    const q = data.quote || {};
    state.lastQuote = {
      productId,
      quantity,
      plan,
      subtotal: q.subtotal,
      serviceFee: q.serviceFee,
      vatRate: q.vatRate,
      vatAmount: q.vatAmount,
      total: q.total,
    };
    renderQuotePreview();
    showUserBanner("ok", `Báo giá chi tiết: Tổng thanh toán ${fmtVnd(q.total)}.`);
    showToast("Đã cập nhật báo giá chi tiết", "ok");
  } catch (err) {
    showUserBanner("err", `Lỗi lấy báo giá: ${err.message}`);
  } finally {
    submitBtn.disabled = false;
    quoteBtn.disabled = false;
  }
}

async function submitOrder(e) {
  e.preventDefault();
  const productId = state.selectedProductId || document.getElementById("userProductSelect")?.value;
  if (!productId) {
    showUserBanner("err", "Vui lòng chọn sản phẩm hợp lệ.");
    return;
  }

  const quantity = Math.max(1, Number(document.getElementById("userQuantityInput").value || 1));
  const customer = document.getElementById("userCustomerInput").value.trim();
  const plan = document.getElementById("userPlanSelect").value || "priority";

  if (!customer) {
    showUserBanner("err", "Vui lòng nhập tên người nhận hàng.");
    return;
  }

  const submitBtn = document.getElementById("userOrderSubmitBtn");
  const quoteBtn = document.getElementById("userQuoteBtn");
  submitBtn.disabled = true;
  quoteBtn.disabled = true;

  try {
    const res = await fetch("/esb/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        productId,
        quantity,
        customer,
        pricingPolicy: plan,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      showUserBanner("err", data.error || "Đặt hàng không thành công. Vui lòng thử lại.");
      showToast("Đặt hàng thất bại", "err");
      return;
    }

    const order = data.order || {};
    state.lastQuote = null;
    if (data.notificationStatus === "SENT") {
      showUserBanner(
        "ok",
        `Đặt hàng thành công mã đơn ${order.orderId} | Tổng thanh toán: ${fmtVnd(order.total)}.`
      );
    } else {
      showUserBanner(
        "warn",
        `Đã tiếp nhận đơn ${order.orderId} (${fmtVnd(order.total)}). Hệ thống đang gửi thông báo xác nhận.`
      );
    }
    showToast(`Đã tạo đơn ${order.orderId}`, "ok");
    await refreshAll();
  } catch (err) {
    showUserBanner("err", `Không thể gửi đơn hàng: ${err.message}`);
  } finally {
    submitBtn.disabled = false;
    quoteBtn.disabled = false;
  }
}

async function switchRole(nextRole) {
  if (!nextRole || nextRole === "user") return;
  try {
    const res = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: nextRole }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    window.location.href = data.redirect || "/admin";
  } catch (err) {
    showToast(`Không thể chuyển vai trò: ${err.message}`, "err");
    const roleSwitch = document.getElementById("topbarRoleSwitch");
    if (roleSwitch) roleSwitch.value = "user";
  }
}

async function logout() {
  try {
    await fetch("/auth/logout", { method: "POST" });
  } finally {
    window.location.href = "/login";
  }
}

function bindEvents() {
  document.getElementById("productCatalogGrid").addEventListener("click", (e) => {
    const card = e.target.closest("[data-select-product]");
    if (card) {
      selectProduct(card.getAttribute("data-select-product"));
    }
  });

  document.getElementById("userProductSelect").addEventListener("change", (e) => {
    selectProduct(e.target.value);
  });

  document.getElementById("userQuantityInput").addEventListener("input", renderQuotePreview);
  document.getElementById("userPlanSelect").addEventListener("change", renderQuotePreview);
  document.getElementById("userCustomerInput").addEventListener("input", () => {
    state.customerEdited = true;
    renderOrders();
  });

  document.getElementById("userOrderForm").addEventListener("submit", submitOrder);
  document.getElementById("userQuoteBtn").addEventListener("click", requestQuote);

  document.getElementById("filterMyOrdersBtn").addEventListener("click", () => {
    state.orderFilter = "mine";
    renderOrders();
  });
  document.getElementById("filterAllOrdersBtn").addEventListener("click", () => {
    state.orderFilter = "all";
    renderOrders();
  });

  document.getElementById("refreshBtn").addEventListener("click", async () => {
    await refreshAll();
    showToast("Đã cập nhật sản phẩm và đơn hàng", "ok");
  });

  document.getElementById("topbarRoleSwitch").addEventListener("change", (e) => {
    switchRole(e.target.value);
  });

  document.getElementById("logoutBtn").addEventListener("click", logout);
}

async function init() {
  const ok = await loadMe();
  if (!ok) return;
  bindEvents();
  await refreshAll();
  setInterval(refreshAll, 5000);
}

init();
