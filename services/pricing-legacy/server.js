const http = require("node:http");
const {
  XmlParseError,
  escapeXml,
  parseXml,
  unwrapSoapBody,
  getChildText,
  buildXmlElement,
  wrapSoapEnvelope,
} = require("./xml");

const SERVICE_NAME = process.env.SERVICE_NAME || "pricing-service";
const SERVICE_PORT = Number(process.env.SERVICE_PORT || 5002);
const SERVICE_HOST = process.env.SERVICE_HOST || "pricing-legacy";
const PROVIDER_ID = process.env.PROVIDER_ID || SERVICE_HOST;
const SERVICE_PRIORITY = Number(process.env.SERVICE_PRIORITY || 1);
const SERVICE_FEE = Number(process.env.SERVICE_FEE ?? 15000);
const VAT_RATE = Number(process.env.VAT_RATE ?? 0.1);
const SLA_MS = Number(process.env.SLA_MS ?? 120);
const SERVICE_TIER = process.env.SERVICE_TIER || "legacy";
const SERVICE_DESCRIPTION =
  process.env.SERVICE_DESCRIPTION || "Legacy Pricing & VAT Service (SOAP/XML)";
const REGISTRY_URL = (process.env.REGISTRY_URL || "http://registry:4000").replace(/\/+$/, "");
const SELF_URL = `http://${SERVICE_HOST}:${SERVICE_PORT}`;
const WSDL_URL = `${SELF_URL}/wsdl`;

const MAX_RPS = Number(process.env.MAX_RPS || 3);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 6);
const BASE_DELAY_MS = Number(process.env.BASE_DELAY_MS || 15);
const HIGH_LOAD_DELAY_MS = Number(process.env.HIGH_LOAD_DELAY_MS || 200);
const SCALE_GROUP = process.env.SCALE_GROUP || "base";
const WINDOW_MS = 3000;

const metrics = {
  requestTimestamps: [],
  inFlight: 0,
  totalHandled: 0,
  totalRejected: 0,
  lastOverloadedAt: 0,
  avgLatencyMs: BASE_DELAY_MS,
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
    return { admitted: false, loadPercent: 100, currentRps };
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
  contractStandard: "WSDL-1.1",
  service: SERVICE_NAME,
  providerId: PROVIDER_ID,
  port: SERVICE_PORT,
  version: "1.0-legacy",
  protocol: "HTTP/SOAP-XML",
  format: "XML",
  wsdlUrl: WSDL_URL,
  description: `He thong cu tinh tong tien, phi dich vu (${SERVICE_FEE} VND) va thue VAT ${Math.round(
    VAT_RATE * 100
  )}% bang SOAP 1.1 / XML`,
  operations: {
    calculatePrice: {
      method: "POST",
      path: "/calculate",
      soapAction: "http://ppllt.local/pricing/calculatePrice",
      requestContentType: "application/xml",
      responseContentType: "application/xml",
      soapEnvelope: true,
      requestRoot: "PricingRequest",
      responseRoot: "PricingResponse",
      requestFields: ["unitPrice", "quantity"],
      responseFields: ["subtotal", "vatRate", "vatAmount", "serviceFee", "total", "currency"],
    },
  },
};

function buildWsdlXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions
  name="PricingService"
  targetNamespace="http://ppllt.local/pricing"
  xmlns:tns="http://ppllt.local/pricing"
  xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xsd="http://www.w3.org/2001/XMLSchema">

  <wsdl:types>
    <xsd:schema targetNamespace="http://ppllt.local/pricing" elementFormDefault="qualified">
      <xsd:element name="PricingRequest">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="unitPrice" type="xsd:decimal" />
            <xsd:element name="quantity" type="xsd:positiveInteger" />
          </xsd:sequence>
        </xsd:complexType>
      </xsd:element>

      <xsd:element name="PricingResponse">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="subtotal" type="xsd:decimal" />
            <xsd:element name="vatRate" type="xsd:decimal" />
            <xsd:element name="vatAmount" type="xsd:decimal" />
            <xsd:element name="serviceFee" type="xsd:decimal" />
            <xsd:element name="total" type="xsd:decimal" />
            <xsd:element name="currency" type="xsd:string" />
          </xsd:sequence>
        </xsd:complexType>
      </xsd:element>

      <xsd:element name="PricingFault">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="message" type="xsd:string" />
          </xsd:sequence>
        </xsd:complexType>
      </xsd:element>
    </xsd:schema>
  </wsdl:types>

  <wsdl:message name="CalculatePriceInput">
    <wsdl:part name="parameters" element="tns:PricingRequest" />
  </wsdl:message>
  <wsdl:message name="CalculatePriceOutput">
    <wsdl:part name="parameters" element="tns:PricingResponse" />
  </wsdl:message>
  <wsdl:message name="CalculatePriceFault">
    <wsdl:part name="fault" element="tns:PricingFault" />
  </wsdl:message>

  <wsdl:portType name="PricingPortType">
    <wsdl:operation name="calculatePrice">
      <wsdl:input message="tns:CalculatePriceInput" />
      <wsdl:output message="tns:CalculatePriceOutput" />
      <wsdl:fault name="PricingFault" message="tns:CalculatePriceFault" />
    </wsdl:operation>
  </wsdl:portType>

  <wsdl:binding name="PricingSoapBinding" type="tns:PricingPortType">
    <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http" />
    <wsdl:operation name="calculatePrice">
      <soap:operation soapAction="http://ppllt.local/pricing/calculatePrice" />
      <wsdl:input>
        <soap:body use="literal" />
      </wsdl:input>
      <wsdl:output>
        <soap:body use="literal" />
      </wsdl:output>
      <wsdl:fault name="PricingFault">
        <soap:fault name="PricingFault" use="literal" />
      </wsdl:fault>
    </wsdl:operation>
  </wsdl:binding>

  <wsdl:service name="${escapeXml(PROVIDER_ID)}">
    <wsdl:port name="PricingSoapPort" binding="tns:PricingSoapBinding">
      <soap:address location="${escapeXml(SELF_URL)}/calculate" />
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>`;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendXml(res, statusCode, xml, extraHeaders = null) {
  const headers = {
    "Content-Type": "application/xml; charset=utf-8",
    "X-Provider-Id": PROVIDER_ID,
  };
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers[k] = String(v);
    }
  }
  res.writeHead(statusCode, headers);
  res.end(xml);
}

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

function sendErrorXml(res, statusCode, message, useSoap, extraHeaders = null) {
  if (useSoap) {
    const faultBody = [
      `<soap:Fault>`,
      `  <faultcode>soap:Client</faultcode>`,
      `  <faultstring>${escapeXml(message)}</faultstring>`,
      `  <detail><PricingFault><message>${escapeXml(message)}</message></PricingFault></detail>`,
      `</soap:Fault>`,
    ].join("\n");
    return sendXml(res, statusCode, wrapSoapEnvelope(faultBody), extraHeaders);
  }
  return sendXml(
    res,
    statusCode,
    `<?xml version="1.0" encoding="UTF-8"?>\n<PricingError><message>${escapeXml(
      message
    )}</message></PricingError>`,
    extraHeaders
  );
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
      format: "XML",
      description: SERVICE_DESCRIPTION,
      wsdlUrl: WSDL_URL,
      metadata: {
        serviceFee: SERVICE_FEE,
        vatRate: VAT_RATE,
        slaMs: SLA_MS,
        tier: SERVICE_TIER,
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

async function startHeartbeat() {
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

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, {
      status: "UP",
      service: SERVICE_NAME,
      providerId: PROVIDER_ID,
      port: SERVICE_PORT,
      telemetry: getTelemetry(),
    });
  }

  if (req.method === "GET" && pathname === "/contract") {
    return sendJson(res, 200, CONTRACT);
  }

  if (req.method === "GET" && pathname === "/wsdl") {
    return sendXml(res, 200, buildWsdlXml());
  }

  if (req.method === "POST" && (pathname === "/reset-metrics" || pathname === "/reset")) {
    resetMetrics();
    return sendJson(res, 200, { ok: true, providerId: PROVIDER_ID });
  }

  if (req.method === "POST" && pathname === "/calculate") {
    let useSoap = false;
    try {
      const rawXml = await readRawBody(req);
      const rootNode = parseXml(rawXml);
      useSoap = rootNode.localName === "Envelope";
      const payloadNode = unwrapSoapBody(rootNode);

      if (!payloadNode || payloadNode.localName !== "PricingRequest") {
        return sendErrorXml(
          res,
          400,
          `Expected PricingRequest root element, got '${payloadNode ? payloadNode.tag : "none"}'`,
          useSoap
        );
      }

      const unitPriceStr = getChildText(payloadNode, "unitPrice");
      const quantityStr = getChildText(payloadNode, "quantity");
      const unitPrice = Number(unitPriceStr);
      const quantity = Number(quantityStr);

      if (
        unitPriceStr === null ||
        quantityStr === null ||
        !Number.isFinite(unitPrice) ||
        unitPrice < 0 ||
        !Number.isInteger(quantity) ||
        quantity <= 0
      ) {
        return sendErrorXml(
          res,
          400,
          "Invalid PricingRequest: non-negative unitPrice and positive integer quantity required",
          useSoap
        );
      }

      const admit = tryAdmitRequest();
      if (!admit.admitted) {
        return sendErrorXml(
          res,
          503,
          "Service overloaded (vuot nguong tai container)",
          useSoap,
          { "X-Provider-Overloaded": "true", "X-Provider-Load": "100" }
        );
      }

      const startedAt = Date.now();
      try {
        if (admit.delayMs > 0) {
          await sleep(admit.delayMs);
        }
        const subtotal = unitPrice * quantity;
        const vatAmount = Math.round(subtotal * VAT_RATE);
        const total = subtotal + vatAmount + SERVICE_FEE;

        const bodyXml = buildXmlElement("PricingResponse", {
          subtotal,
          vatRate: VAT_RATE.toFixed(2),
          vatAmount,
          serviceFee: SERVICE_FEE,
          total,
          currency: "VND",
        });

        const responseXml = useSoap
          ? wrapSoapEnvelope(bodyXml)
          : `<?xml version="1.0" encoding="UTF-8"?>\n${bodyXml}`;

        return sendXml(res, 200, responseXml, {
          "X-Provider-Load": admit.loadPercent,
          "X-Provider-Rps": admit.currentRps,
        });
      } finally {
        finishAdmittedRequest(startedAt);
      }
    } catch (err) {
      if (err instanceof XmlParseError) {
        return sendErrorXml(res, 400, `Malformed XML: ${err.message}`, useSoap);
      }
      return sendErrorXml(res, 500, err.message || "Internal XML pricing error", useSoap);
    }
  }

  sendErrorXml(res, 404, "Not found", false);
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

server.listen(SERVICE_PORT, "0.0.0.0", () => {
  console.log(
    `[${PROVIDER_ID}] SOAP/XML Pricing listening on 0.0.0.0:${SERVICE_PORT} (fee=${SERVICE_FEE}, vat=${VAT_RATE})`
  );
  startHeartbeat();
});
