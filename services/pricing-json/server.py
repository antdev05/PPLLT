import json
import os
import signal
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVICE_NAME = os.environ.get("SERVICE_NAME", "pricing-service")
SERVICE_PORT = int(os.environ.get("SERVICE_PORT", "5022"))
SERVICE_HOST = os.environ.get("SERVICE_HOST", "pricing-modern-json")
PROVIDER_ID = os.environ.get("PROVIDER_ID", SERVICE_HOST)
SERVICE_PRIORITY = int(os.environ.get("SERVICE_PRIORITY", "3"))
SERVICE_FEE = int(float(os.environ.get("SERVICE_FEE", "5000")))
VAT_RATE = float(os.environ.get("VAT_RATE", "0.08"))
SLA_MS = int(os.environ.get("SLA_MS", "45"))
SERVICE_TIER = os.environ.get("SERVICE_TIER", "economy")
SERVICE_DESCRIPTION = os.environ.get(
    "SERVICE_DESCRIPTION",
    f"Modern Pricing API (Python/JSON, phi {SERVICE_FEE} VND, VAT {int(round(VAT_RATE * 100))}%)",
)
REGISTRY_URL = os.environ.get("REGISTRY_URL", "http://registry:4000").rstrip("/")
SELF_URL = f"http://{SERVICE_HOST}:{SERVICE_PORT}"

MAX_RPS = float(os.environ.get("MAX_RPS", "3"))
MAX_CONCURRENT = int(os.environ.get("MAX_CONCURRENT", "6"))
BASE_DELAY_MS = int(os.environ.get("BASE_DELAY_MS", "15"))
HIGH_LOAD_DELAY_MS = int(os.environ.get("HIGH_LOAD_DELAY_MS", "200"))
SCALE_GROUP = os.environ.get("SCALE_GROUP", "base")
WINDOW_MS = 3000


def build_contract():
    return {
        "openapi": "3.0.3",
        "info": {
            "title": "Modern JSON Pricing Service API",
            "version": "2.0.0",
            "description": "Dich vu tinh gia hien dai bang Python/JSON voi phi dich vu thap va VAT uu dai.",
        },
        "servers": [{"url": SELF_URL}],
        "protocol": "HTTP/REST",
        "format": "JSON",
        "paths": {
            "/v2/price-quote": {
                "post": {
                    "operationId": "calculatePrice",
                    "summary": "Tinh tong tien, thue VAT va phi dich vu",
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["unitPrice", "quantity"],
                                    "properties": {
                                        "unitPrice": {"type": "number", "minimum": 0},
                                        "quantity": {"type": "integer", "minimum": 1},
                                    },
                                }
                            }
                        },
                    },
                    "responses": {
                        "200": {
                            "description": "Bao gia chi tiet",
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": [
                                            "subtotal",
                                            "vatRate",
                                            "vatAmount",
                                            "serviceFee",
                                            "total",
                                            "currency",
                                        ],
                                        "properties": {
                                            "subtotal": {"type": "number"},
                                            "vatRate": {"type": "number"},
                                            "vatAmount": {"type": "number"},
                                            "serviceFee": {"type": "number"},
                                            "total": {"type": "number"},
                                            "currency": {"type": "string"},
                                        },
                                    }
                                }
                            },
                        }
                    },
                }
            }
        },
    }


CONTRACT = build_contract()
stop_event = threading.Event()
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
                "serviceFee": SERVICE_FEE,
                "vatRate": VAT_RATE,
                "slaMs": SLA_MS,
                "tier": SERVICE_TIER,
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


class PricingJsonHandler(BaseHTTPRequestHandler):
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
        return self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/reset-metrics", "/reset"):
            reset_metrics()
            return self._send_json(200, {"ok": True, "providerId": PROVIDER_ID})

        if path != "/v2/price-quote":
            return self._send_json(404, {"error": "Not found"})

        try:
            body = self._read_json()
        except Exception:
            return self._send_json(400, {"error": "Invalid JSON body"})

        unit_price = body.get("unitPrice")
        quantity = body.get("quantity")
        if (
            isinstance(unit_price, bool)
            or not isinstance(unit_price, (int, float))
            or unit_price < 0
        ):
            return self._send_json(400, {"error": "unitPrice must be a non-negative number"})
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
            subtotal = unit_price * quantity
            vat_amount = round(subtotal * VAT_RATE)
            total = subtotal + vat_amount + SERVICE_FEE

            return self._send_json(
                200,
                {
                    "subtotal": subtotal,
                    "vatRate": VAT_RATE,
                    "vatAmount": vat_amount,
                    "serviceFee": SERVICE_FEE,
                    "total": total,
                    "currency": "VND",
                },
                {"X-Provider-Load": load_pct, "X-Provider-Rps": rps},
            )
        finally:
            finish_admitted_request(started_ms)


def main():
    server = ThreadingHTTPServer(("0.0.0.0", SERVICE_PORT), PricingJsonHandler)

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
        f"[{PROVIDER_ID}] Modern JSON Pricing listening on 0.0.0.0:{SERVICE_PORT} (fee={SERVICE_FEE}, vat={VAT_RATE})",
        flush=True,
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
