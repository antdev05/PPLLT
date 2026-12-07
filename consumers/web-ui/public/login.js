const roleSelect = document.getElementById("roleSelect");
const displayNameInput = document.getElementById("displayNameInput");
const loginForm = document.getElementById("loginForm");
const loginSubmitBtn = document.getElementById("loginSubmitBtn");
const loginNotice = document.getElementById("loginNotice");

let isSubmitting = false;

function showNotice(message, type = "warn") {
  if (!loginNotice) return;
  loginNotice.textContent = message;
  loginNotice.className = `login-notice ${type}`;
  loginNotice.style.display = "block";
}

function clearNotice() {
  if (!loginNotice) return;
  loginNotice.textContent = "";
  loginNotice.style.display = "none";
}

function checkQueryNotice() {
  const params = new URLSearchParams(window.location.search);
  const required = params.get("required");
  if (required === "admin") {
    showNotice(
      "Trang quản trị yêu cầu vai trò Quản trị viên (Admin). Hãy chọn Admin ở danh sách bên dưới.",
      "warn"
    );
  } else if (required === "user") {
    showNotice(
      "Vui lòng chọn vai trò Khách hàng (User) để truy cập giao diện đặt hàng.",
      "warn"
    );
  }
}

async function prefillExistingSession() {
  try {
    const res = await fetch("/auth/me", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data.authenticated && data.role === "user" && data.name && !displayNameInput.value) {
      displayNameInput.value = data.name;
    }
  } catch {
    // Ignore transient errors on initial load
  }
}

async function loginWithRole(role) {
  if (!role || isSubmitting) return;
  isSubmitting = true;
  clearNotice();
  roleSelect.disabled = true;
  loginSubmitBtn.disabled = true;
  loginSubmitBtn.textContent = "Đang chuyển hướng...";

  try {
    const res = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role,
        name: displayNameInput.value.trim(),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    window.location.href = data.redirect || (role === "admin" ? "/admin" : "/user");
  } catch (err) {
    showNotice(`Đăng nhập thất bại: ${err.message}`, "err");
    isSubmitting = false;
    roleSelect.disabled = false;
    loginSubmitBtn.disabled = false;
    loginSubmitBtn.textContent = "Vào hệ thống";
  }
}

roleSelect.addEventListener("change", () => {
  if (roleSelect.value) {
    loginWithRole(roleSelect.value);
  }
});

loginForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!roleSelect.value) {
    showNotice("Vui lòng chọn vai trò trong danh sách để vào hệ thống.", "warn");
    roleSelect.focus();
    return;
  }
  loginWithRole(roleSelect.value);
});

checkQueryNotice();
prefillExistingSession();
