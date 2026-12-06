import json
import os
import signal
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVICE_NAME = os.environ.get("SERVICE_NAME", "inventory-service")
SERVICE_PORT = int(os.environ.get("SERVICE_PORT", "5001"))
SERVICE_HOST = os.environ.get("SERVICE_HOST", "inventory-service")
PROVIDER_ID = os.environ.get("PROVIDER_ID", SERVICE_HOST)
SERVICE_PRIORITY = int(os.environ.get("SERVICE_PRIORITY", "1"))
SERVICE_DESCRIPTION = os.environ.get(
    "SERVICE_DESCRIPTION", "Quan ly danh muc san pham va ton kho (SQLite dung chung)"
)
REGISTRY_URL = os.environ.get("REGISTRY_URL", "http://registry:4000").rstrip("/")
DB_PATH = os.environ.get("DB_PATH", "/data/inventory.db")
SELF_URL = f"http://{SERVICE_HOST}:{SERVICE_PORT}"

MAX_RPS = float(os.environ.get("MAX_RPS", "4"))
MAX_CONCURRENT = int(os.environ.get("MAX_CONCURRENT", "6"))
BASE_DELAY_MS = int(os.environ.get("BASE_DELAY_MS", "15"))
HIGH_LOAD_DELAY_MS = int(os.environ.get("HIGH_LOAD_DELAY_MS", "200"))
SCALE_GROUP = os.environ.get("SCALE_GROUP", "base")
WINDOW_MS = 3000

INITIAL_PRODUCTS = [
    {"id": "P01", "name": "Ban phim co", "unitPrice": 1200000, "stock": 10},
    {"id": "P02", "name": "Chuot khong day", "unitPrice": 450000, "stock": 15},
    {"id": "P03", "name": "Tai nghe Studio", "unitPrice": 890000, "stock": 8},
]


def build_contract():
    return {
        "openapi": "3.0.3",
        "info": {
            "title": "Inventory Service API",
            "version": "2.0.0",
            "description": "Quan ly danh muc san pham, giu ton kho va hoan kho co tinh idempotent tren SQLite.",
        },
        "servers": [{"url": SELF_URL}],
        "protocol": "HTTP/REST",
        "format": "JSON",
        "paths": {
            "/products": {
                "get": {
                    "operationId": "listProducts",
                    "summary": "Lay danh sach san pham va ton kho",
                    "responses": {
                        "200": {
                            "description": "Danh sach san pham",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["products"],
                                        "properties": {
                                            "products": {
                                                "type": "array",
                                                "items": {"$ref": "#/components/schemas/Product"},
                                            }
                                        },
                                    }
                                }
                            },
                        }
                    },
                }
            },
            "/products/{productId}": {
                "get": {
                    "operationId": "getProduct",
                    "summary": "Lay chi tiet mot san pham theo ma",
                    "parameters": [
                        {
                            "name": "productId",
                            "in": "path",
                            "required": True,
                            "schema": {"type": "string"},
                        }
                    ],
                    "responses": {
                        "200": {
                            "description": "Chi tiet san pham",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["product"],
                                        "properties": {
                                            "product": {"$ref": "#/components/schemas/Product"}
                                        },
                                    }
                                }
                            },
                        },
                        "404": {"description": "Khong tim thay san pham"},
                    },
                }
            },
            "/reserve": {
                "post": {
                    "operationId": "reserveStock",
                    "summary": "Giu ton kho cho don hang (ho tro idempotency qua transactionId)",
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["productId", "quantity"],
                                    "properties": {
                                        "productId": {"type": "string"},
                                        "quantity": {"type": "integer", "minimum": 1},
                                        "transactionId": {"type": "string"},
                                    },
                                }
                            }
                        },
                    },
                    "responses": {
                        "200": {
                            "description": "Ket qua giu ton kho",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": [
                                            "ok",
                                            "productId",
                                            "productName",
                                            "unitPrice",
                                            "quantity",
                                            "remainingStock",
                                        ],
                                        "properties": {
                                            "ok": {"type": "boolean"},
                                            "productId": {"type": "string"},
                                            "productName": {"type": "string"},
                                            "unitPrice": {"type": "number"},
                                            "quantity": {"type": "integer"},
                                            "remainingStock": {"type": "integer"},
                                            "idempotentReplay": {"type": "boolean"},
                                        },
                                    }
                                }
                            },
                        }
                    },
                }
            },
            "/restock": {
                "post": {
                    "operationId": "restockInventory",
                    "summary": "Hoan tra ton kho bu tru (ho tro idempotency qua transactionId)",
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["productId", "quantity"],
                                    "properties": {
                                        "productId": {"type": "string"},
                                        "quantity": {"type": "integer", "minimum": 1},
                                        "transactionId": {"type": "string"},
                                    },
                                }
                            }
                        },
                    },
                    "responses": {
                        "200": {
                            "description": "Ket qua hoan kho",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["ok"],
                                        "properties": {
                                            "ok": {"type": "boolean"},
                                            "productId": {"type": "string"},
                                            "stock": {"type": "integer"},
                                            "skipped": {"type": "boolean"},
                                            "idempotentReplay": {"type": "boolean"},
                                        },
                                    }
                                }
                            },
                        }
                    },
                }
            },
            "/reset": {
                "post": {
                    "operationId": "resetInventory",
                    "summary": "Dat lai du lieu ton kho mac dinh",
                    "responses": {
                        "200": {
                            "description": "Da dat lai ton kho",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["ok", "products"],
                                    }
                                }
                            },
                        }
                    },
                }
            },
            "/flash-sale-stock": {
                "post": {
                    "operationId": "prepareFlashSaleStock",
                    "summary": "Bo sung ton kho toi thieu cho su kien Black Friday",
                    "requestBody": {
                        "required": False,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "properties": {
                                        "minStock": {"type": "integer", "minimum": 1},
                                    },
                                }
                            }
                        },
                    },
                    "responses": {
                        "200": {
                            "description": "Da bo sung ton kho su kien",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["ok", "products"],
                                    }
                                }
                            },
                        }
                    },
                }
            },
        },
        "components": {
            "schemas": {
                "Product": {
                    "type": "object",
                    "required": ["id", "name", "unitPrice", "stock"],
                    "properties": {
                        "id": {"type": "string"},
                        "name": {"type": "string"},
                        "unitPrice": {"type": "number"},
                        "stock": {"type": "integer"},
                    },
                }
            }
        },
    }


CONTRACT = build_contract()
stop_event = threading.Event()
db_thread_lock = threading.Lock()
metrics_lock = threading.Lock()

metrics_state = {
    "request_timestamps": [],
    "in_flight": 0,
    "total_handled": 0,
    "total_rejected": 0,
    "last_overloaded_at": 0,
    "avg_latency_ms": float(BASE_DELAY_MS),
}


def now_ms():
    return int(time.time() * 1000)


def prune_timestamps(now):
    cutoff = now - WINDOW_MS
    metrics_state["request_timestamps"] = [
        ts for ts in metrics_state["request_timestamps"] if ts >= cutoff
    ]


def get_telemetry():
    with metrics_lock:
        now = now_ms()
        prune_timestamps(now)
        current_rps = round(len(metrics_state["request_timestamps"]) / (WINDOW_MS / 1000.0), 1)
        in_flight = metrics_state["in_flight"]
        rps_ratio = current_rps / MAX_RPS if MAX_RPS > 0 else 0.0
        conc_ratio = in_flight / MAX_CONCURRENT if MAX_CONCURRENT > 0 else 0.0
        load_percent = min(150, round(max(rps_ratio, conc_ratio) * 100))
        overloaded = (now - metrics_state["last_overloaded_at"] < 3500) or load_percent >= 100
        return {
            "inFlight": in_flight,
            "maxConcurrent": MAX_CONCURRENT,
            "currentRps": current_rps,
            "maxRps": MAX_RPS,
            "loadPercent": load_percent,
            "overloaded": overloaded,
            "totalHandled": metrics_state["total_handled"],
            "totalRejected": metrics_state["total_rejected"],
            "avgLatencyMs": round(metrics_state["avg_latency_ms"], 1),
        }


def reset_metrics():
    with metrics_lock:
        metrics_state["request_timestamps"] = []
        metrics_state["total_handled"] = 0
        metrics_state["total_rejected"] = 0
        metrics_state["last_overloaded_at"] = 0
        metrics_state["avg_latency_ms"] = float(BASE_DELAY_MS)


def try_admit_request():
    max_window_requests = max(1, round(MAX_RPS * (WINDOW_MS / 1000.0)))
    with metrics_lock:
        now = now_ms()
        prune_timestamps(now)
        current_rps = round(len(metrics_state["request_timestamps"]) / (WINDOW_MS / 1000.0), 1)
        in_flight = metrics_state["in_flight"]
        if in_flight >= MAX_CONCURRENT or len(metrics_state["request_timestamps"]) >= max_window_requests:
            metrics_state["total_rejected"] += 1
            metrics_state["last_overloaded_at"] = now
            return False, {
                "error": "Service overloaded (vuot nguong tai container)",
                "overloaded": True,
                "providerId": PROVIDER_ID,
                "currentRps": current_rps,
                "maxRps": MAX_RPS,
                "inFlight": in_flight,
                "maxConcurrent": MAX_CONCURRENT,
            }, 100, current_rps

        metrics_state["request_timestamps"].append(now)
        metrics_state["in_flight"] += 1
        metrics_state["total_handled"] += 1
        new_rps = len(metrics_state["request_timestamps"]) / (WINDOW_MS / 1000.0)
        util = max(
            metrics_state["in_flight"] / MAX_CONCURRENT if MAX_CONCURRENT > 0 else 0.0,
            new_rps / MAX_RPS if MAX_RPS > 0 else 0.0,
        )
        if util < 0.5:
            delay_ms = BASE_DELAY_MS
        else:
            delay_ms = BASE_DELAY_MS + round(min(1.0, (util - 0.5) * 2.0) * HIGH_LOAD_DELAY_MS)
        load_percent = min(150, round(util * 100))
        return True, delay_ms, load_percent, round(new_rps, 1)


def finish_admitted_request(started_ms):
    elapsed_ms = max(0, now_ms() - started_ms)
    with metrics_lock:
        metrics_state["in_flight"] = max(0, metrics_state["in_flight"] - 1)
        prev = metrics_state["avg_latency_ms"]
        metrics_state["avg_latency_ms"] = 0.7 * prev + 0.3 * elapsed_ms


def run_db_with_retry(fn, max_attempts=4):
    for attempt in range(1, max_attempts + 1):
        try:
            return fn()
        except sqlite3.OperationalError as exc:
            msg = str(exc).lower()
            if ("locked" in msg or "busy" in msg) and attempt < max_attempts:
                time.sleep(0.03 * attempt)
                continue
            raise


def get_conn():
    db_dir = os.path.dirname(DB_PATH)
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def init_db():
    with db_thread_lock:
        conn = get_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS products (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    unit_price INTEGER NOT NULL,
                    stock INTEGER NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS idempotency_keys (
                    tx_id TEXT NOT NULL,
                    action TEXT NOT NULL,
                    status_code INTEGER NOT NULL,
                    response_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (tx_id, action)
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            row = conn.execute("SELECT value FROM meta WHERE key = 'seeded'").fetchone()
            if not row or row["value"] != "1":
                for item in INITIAL_PRODUCTS:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO products (id, name, unit_price, stock)
                        VALUES (?, ?, ?, ?)
                        """,
                        (item["id"], item["name"], item["unitPrice"], item["stock"]),
                    )
                conn.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')"
                )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()


def row_to_product(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "unitPrice": row["unit_price"],
        "stock": row["stock"],
    }


def list_products_db():
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, name, unit_price, stock FROM products ORDER BY id ASC"
        ).fetchall()
        return [row_to_product(r) for r in rows]
    finally:
        conn.close()


def get_product_db(product_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, name, unit_price, stock FROM products WHERE id = ?",
            (product_id,),
        ).fetchone()
        return row_to_product(row) if row else None
    finally:
        conn.close()


def reserve_stock_db(product_id, quantity, tx_id=None):
    def _op():
        now_iso = datetime.now(timezone.utc).isoformat()
        with db_thread_lock:
            conn = get_conn()
            try:
                conn.execute("BEGIN IMMEDIATE")
                if tx_id:
                    existing = conn.execute(
                        "SELECT status_code, response_json FROM idempotency_keys WHERE tx_id = ? AND action = 'reserve'",
                        (tx_id,),
                    ).fetchone()
                    if existing:
                        conn.execute("COMMIT")
                        payload = json.loads(existing["response_json"])
                        payload["idempotentReplay"] = True
                        return existing["status_code"], payload

                row = conn.execute(
                    "SELECT id, name, unit_price, stock FROM products WHERE id = ?",
                    (product_id,),
                ).fetchone()
                if row is None:
                    conn.execute("ROLLBACK")
                    return 404, {"error": f"Product '{product_id}' not found"}

                if row["stock"] < quantity:
                    err_payload = {
                        "error": f"Insufficient stock for {row['name']} (available: {row['stock']}, requested: {quantity})",
                        "available": row["stock"],
                    }
                    if tx_id:
                        conn.execute(
                            """
                            INSERT INTO idempotency_keys (tx_id, action, status_code, response_json, created_at)
                            VALUES (?, 'reserve', 409, ?, ?)
                            """,
                            (tx_id, json.dumps(err_payload, ensure_ascii=False), now_iso),
                        )
                        conn.execute("COMMIT")
                    else:
                        conn.execute("ROLLBACK")
                    return 409, err_payload

                new_stock = row["stock"] - quantity
                conn.execute(
                    "UPDATE products SET stock = ? WHERE id = ?",
                    (new_stock, product_id),
                )
                ok_payload = {
                    "ok": True,
                    "productId": row["id"],
                    "productName": row["name"],
                    "unitPrice": row["unit_price"],
                    "quantity": quantity,
                    "remainingStock": new_stock,
                }
                if tx_id:
                    ok_payload["transactionId"] = tx_id
                    conn.execute(
                        """
                        INSERT INTO idempotency_keys (tx_id, action, status_code, response_json, created_at)
                        VALUES (?, 'reserve', 200, ?, ?)
                        """,
                        (tx_id, json.dumps(ok_payload, ensure_ascii=False), now_iso),
                    )
                conn.execute("COMMIT")
                return 200, ok_payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    return run_db_with_retry(_op)


def restock_inventory_db(product_id, quantity, tx_id=None):
    def _op():
        now_iso = datetime.now(timezone.utc).isoformat()
        with db_thread_lock:
            conn = get_conn()
            try:
                conn.execute("BEGIN IMMEDIATE")
                if tx_id:
                    existing = conn.execute(
                        "SELECT status_code, response_json FROM idempotency_keys WHERE tx_id = ? AND action = 'restock'",
                        (tx_id,),
                    ).fetchone()
                    if existing:
                        conn.execute("COMMIT")
                        payload = json.loads(existing["response_json"])
                        payload["idempotentReplay"] = True
                        return existing["status_code"], payload

                    reserved_row = conn.execute(
                        "SELECT status_code FROM idempotency_keys WHERE tx_id = ? AND action = 'reserve'",
                        (tx_id,),
                    ).fetchone()
                    if not reserved_row or reserved_row["status_code"] != 200:
                        skip_payload = {
                            "ok": True,
                            "skipped": True,
                            "transactionId": tx_id,
                            "reason": "No matching reserve transaction",
                        }
                        conn.execute(
                            """
                            INSERT INTO idempotency_keys (tx_id, action, status_code, response_json, created_at)
                            VALUES (?, 'restock', 200, ?, ?)
                            """,
                            (tx_id, json.dumps(skip_payload, ensure_ascii=False), now_iso),
                        )
                        conn.execute("COMMIT")
                        return 200, skip_payload

                row = conn.execute(
                    "SELECT id, stock FROM products WHERE id = ?",
                    (product_id,),
                ).fetchone()
                if row is None:
                    conn.execute("ROLLBACK")
                    return 404, {"error": f"Product '{product_id}' not found"}

                new_stock = row["stock"] + quantity
                conn.execute(
                    "UPDATE products SET stock = ? WHERE id = ?",
                    (new_stock, product_id),
                )
                ok_payload = {
                    "ok": True,
                    "productId": row["id"],
                    "stock": new_stock,
                }
                if tx_id:
                    ok_payload["transactionId"] = tx_id
                    conn.execute(
                        """
                        INSERT INTO idempotency_keys (tx_id, action, status_code, response_json, created_at)
                        VALUES (?, 'restock', 200, ?, ?)
                        """,
                        (tx_id, json.dumps(ok_payload, ensure_ascii=False), now_iso),
                    )
                conn.execute("COMMIT")
                return 200, ok_payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    return run_db_with_retry(_op)


def flash_sale_stock_db(min_stock=5000):
    def _op():
        with db_thread_lock:
            conn = get_conn()
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    "UPDATE products SET stock = CASE WHEN stock < ? THEN ? ELSE stock END",
                    (min_stock, min_stock),
                )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
        return list_products_db()

    return run_db_with_retry(_op)


def reset_inventory_db():
    def _op():
        with db_thread_lock:
            conn = get_conn()
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute("DELETE FROM idempotency_keys")
                conn.execute("DELETE FROM products")
                for item in INITIAL_PRODUCTS:
                    conn.execute(
                        "INSERT INTO products (id, name, unit_price, stock) VALUES (?, ?, ?, ?)",
                        (item["id"], item["name"], item["unitPrice"], item["stock"]),
                    )
                conn.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')"
                )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
        return list_products_db()

    return run_db_with_retry(_op)


def register_with_registry():
    payload = json.dumps(
        {
            "providerId": PROVIDER_ID,
            "name": SERVICE_NAME,
            "url": SELF_URL,
            "priority": SERVICE_PRIORITY,
            "language": "Python 3.12",
            "format": "JSON",
            "description": SERVICE_DESCRIPTION,
            "metadata": {
                "storage": "sqlite-shared",
                "idempotent": True,
                "tier": "core",
                "scaleGroup": SCALE_GROUP,
                "maxRps": MAX_RPS,
                "maxConcurrent": MAX_CONCURRENT,
            },
            "telemetry": get_telemetry(),
            "contract": CONTRACT,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{REGISTRY_URL}/register",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=3) as resp:
        resp.read()


def deregister_from_registry():
    encoded_url = urllib.parse.quote(SELF_URL, safe="")
    encoded_id = urllib.parse.quote(PROVIDER_ID, safe="")
    req = urllib.request.Request(
        f"{REGISTRY_URL}/register/{encoded_id}?url={encoded_url}",
        method="DELETE",
    )
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            resp.read()
        print(f"[{PROVIDER_ID}] Deregistered from registry", flush=True)
    except Exception as exc:
        print(f"[{PROVIDER_ID}] Deregister skipped: {exc}", flush=True)


def heartbeat_loop():
    registered_once = False
    while not stop_event.is_set():
        try:
            register_with_registry()
            if not registered_once:
                print(
                    f"[{PROVIDER_ID}] Registered at {REGISTRY_URL} as {SELF_URL}",
                    flush=True,
                )
                registered_once = True
            stop_event.wait(2.0)
        except Exception as exc:
            print(f"[{PROVIDER_ID}] Registry registration failed: {exc}", flush=True)
            stop_event.wait(1.5)


class InventoryHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        print(f"[{PROVIDER_ID}] {self.address_string()} - {format % args}", flush=True)

    def _send_json(self, status_code, data, extra_headers=None):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Provider-Id", PROVIDER_ID)
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, str(v))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/health":
            return self._send_json(
                200,
                {
                    "status": "UP",
                    "service": SERVICE_NAME,
                    "providerId": PROVIDER_ID,
                    "port": SERVICE_PORT,
                    "telemetry": get_telemetry(),
                },
            )
        if path in ("/contract", "/openapi.json"):
            return self._send_json(200, CONTRACT)
        if path == "/products":
            return self._send_json(200, {"products": list_products_db()})
        if path.startswith("/products/"):
            product_id = urllib.parse.unquote(path[len("/products/") :]).strip()
            if not product_id:
                return self._send_json(400, {"error": "productId is required"})
            admitted, info, load_pct, rps = try_admit_request()
            if not admitted:
                return self._send_json(
                    503,
                    info,
                    {"X-Provider-Overloaded": "true", "X-Provider-Load": "100"},
                )
            started_ms = now_ms()
            try:
                if info > 0:
                    time.sleep(info / 1000.0)
                item = get_product_db(product_id)
                if item is None:
                    return self._send_json(404, {"error": f"Product '{product_id}' not found"})
                return self._send_json(
                    200,
                    {"product": item},
                    {"X-Provider-Load": load_pct, "X-Provider-Rps": rps},
                )
            finally:
                finish_admitted_request(started_ms)
        return self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        try:
            body = self._read_json()
        except Exception:
            return self._send_json(400, {"error": "Invalid JSON body"})

        if path == "/reserve":
            product_id = body.get("productId")
            quantity = body.get("quantity")
            tx_id = body.get("transactionId") or self.headers.get("Idempotency-Key")
            if tx_id is not None:
                tx_id = str(tx_id).strip() or None
            if not isinstance(product_id, str) or not product_id.strip():
                return self._send_json(400, {"error": "productId is required"})
            if isinstance(quantity, bool) or not isinstance(quantity, int) or quantity <= 0:
                return self._send_json(400, {"error": "quantity must be a positive integer"})
            admitted, info, load_pct, rps = try_admit_request()
            if not admitted:
                return self._send_json(
                    503,
                    info,
                    {"X-Provider-Overloaded": "true", "X-Provider-Load": "100"},
                )
            started_ms = now_ms()
            try:
                if info > 0:
                    time.sleep(info / 1000.0)
                status_code, payload = reserve_stock_db(product_id.strip(), quantity, tx_id)
                return self._send_json(
                    status_code,
                    payload,
                    {"X-Provider-Load": load_pct, "X-Provider-Rps": rps},
                )
            finally:
                finish_admitted_request(started_ms)

        if path == "/restock":
            product_id = body.get("productId")
            quantity = body.get("quantity")
            tx_id = body.get("transactionId") or self.headers.get("Idempotency-Key")
            if tx_id is not None:
                tx_id = str(tx_id).strip() or None
            if not isinstance(product_id, str) or not product_id.strip():
                return self._send_json(400, {"error": "productId is required"})
            if isinstance(quantity, bool) or not isinstance(quantity, int) or quantity <= 0:
                return self._send_json(400, {"error": "quantity must be a positive integer"})
            status_code, payload = restock_inventory_db(product_id.strip(), quantity, tx_id)
            return self._send_json(status_code, payload)

        if path == "/flash-sale-stock":
            min_stock = body.get("minStock", 5000)
            if isinstance(min_stock, bool) or not isinstance(min_stock, int) or min_stock <= 0:
                min_stock = 5000
            snapshot = flash_sale_stock_db(min_stock)
            return self._send_json(200, {"ok": True, "products": snapshot})

        if path == "/reset":
            reset_metrics()
            snapshot = reset_inventory_db()
            return self._send_json(200, {"ok": True, "products": snapshot})

        if path == "/reset-metrics":
            reset_metrics()
            return self._send_json(200, {"ok": True, "providerId": PROVIDER_ID})

        return self._send_json(404, {"error": "Not found"})


def main():
    init_db()
    server = ThreadingHTTPServer(("0.0.0.0", SERVICE_PORT), InventoryHandler)

    def handle_shutdown(signum, frame):
        print(f"[{PROVIDER_ID}] Received signal {signum}, shutting down...", flush=True)
        stop_event.set()
        deregister_from_registry()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_shutdown)
    signal.signal(signal.SIGINT, handle_shutdown)

    hb_thread = threading.Thread(target=heartbeat_loop, daemon=True)
    hb_thread.start()

    print(
        f"[{PROVIDER_ID}] Listening on 0.0.0.0:{SERVICE_PORT} (SQLite: {DB_PATH})",
        flush=True,
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
