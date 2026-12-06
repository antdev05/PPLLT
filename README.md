# Mini Order System: Hệ thống Demo đạt chuẩn 4 Nguyên tắc SOA

Dự án minh họa một hệ thống đặt hàng chạy trên Docker Compose đáp ứng đầy đủ 4 nguyên tắc bắt buộc của kiến trúc SOA (Service-Oriented Architecture), không phụ thuộc thư viện bên ngoài (chỉ dùng Node.js 22 và Python 3.12 stdlib).

## 1. Kiến trúc và các Container

Tất cả container giao tiếp trong mạng nội bộ `soa-net`:

| Container | Vai trò SOA | Công nghệ / Chuẩn | Cổng |
| :--- | :--- | :--- | :--- |
| `registry` | Service Registry (Kiểm định contract, tìm kiếm theo tiêu chí, heartbeat) | Node.js 22 / JSON | `127.0.0.1:4000` |
| `esb` | Enterprise Service Bus (`esb-gateway`, Dynamic Binding, Saga, Outbox) | Node.js 22 / OpenAPI 3.0.3 | `127.0.0.1:3000` |
| `inventory-service` | Dịch vụ tồn kho chính (SQLite WAL dùng chung, idempotent) | Python 3.12 / OpenAPI 3.0.3 | Nội bộ `:5001` |
| `inventory-service-backup` | Thể hiện tồn kho thứ 2 (scale ngang dùng chung volume `inventory-data`) | Python 3.12 / OpenAPI 3.0.3 | Nội bộ `:5011` |
| `pricing-legacy` | Dịch vụ tính giá cũ chính (`pricing-legacy-xml`, phí 15.000đ, VAT 10%) | Node.js 22 / SOAP 1.1 & WSDL 1.1 | Nội bộ `:5002` |
| `pricing-legacy-backup` | Dịch vụ tính giá cũ dự phòng (`pricing-legacy-xml-backup`, phí 20.000đ, VAT 10%) | Node.js 22 / SOAP 1.1 & WSDL 1.1 | Nội bộ `:5012` |
| `pricing-modern-json` | Dịch vụ tính giá hiện đại (`pricing-modern-json`, phí 5.000đ, VAT 8%) | Python 3.12 / OpenAPI 3.0.3 | Nội bộ `:5022` |
| `order-service` | Dịch vụ lưu trữ và quản lý đơn hàng (SQLite WAL dùng chung) | Node.js 22 / OpenAPI 3.0.3 | Nội bộ `:5005` |
| `notification-service` | Dịch vụ gửi thông báo chính (idempotent theo `orderId`) | Node.js 22 / OpenAPI 3.0.3 | Nội bộ `:5003` (đổi được) |
| `notification-service-backup` | Dịch vụ gửi thông báo dự phòng | Node.js 22 / OpenAPI 3.0.3 | Nội bộ `:5004` |
| `web-ui` | Consumer 1: Giao diện web (tự khám phá ESB từ Registry) | Node.js 22 / HTML | `127.0.0.1:8090` |
| `cli-client` | Consumer 2: Công cụ dòng lệnh (tự khám phá ESB từ Registry) | Node.js 22 CLI | Profile `tools` |

## 2. Đối chiếu 4 nguyên tắc SOA bắt buộc

1. **Đóng gói mức cao và trọn vẹn nghiệp vụ (Coarse-grained & Abstraction):**
   - `POST /api/orders` trên ESB gói trọn quy trình giữ kho, tính giá, tạo đơn trên `order-service` và gửi thông báo trong một lời gọi duy nhất.
   - `POST /api/quote` dùng `getProduct` (`GET /products/{productId}`) thay vì tải toàn bộ danh sách sản phẩm.
   - Mặc định ESB chỉ trả về dữ liệu nghiệp vụ thuần túy (`transactionId`, `order`, `notificationStatus`), che giấu chi tiết nội bộ. Các thông tin theo dõi (`_debug`) chỉ xuất hiện khi Consumer gửi header `X-SOA-Debug: true` hoặc query `?debug=true`.
   - Chính ESB cũng công bố hợp đồng OpenAPI 3.0.3 tại `GET /contract`.

2. **Tái sử dụng, Network Endpoint trong suốt vị trí & Giao dịch (Reusability, Location Transparency & Transactionality):**
   - `web-ui` và `cli-client` cùng tái sử dụng dịch vụ qua ESB, đồng thời tự khám phá `esb-gateway` từ Registry thay vì phụ thuộc cứng địa chỉ.
   - Hai thể hiện `inventory-service` và `inventory-service-backup` cùng chia sẻ SQLite WAL trên Docker volume `inventory-data` với `BEGIN IMMEDIATE`, đảm bảo nhất quán tồn kho khi mở rộng theo chiều ngang.
   - Toàn bộ luồng đặt hàng dùng `Idempotency-Key` / `transactionId` ở ESB, `inventory-service` (`reserve` và `restock`), `order-service` và `notification-service`.
   - Giao dịch bù trừ (Saga): khi tính giá hoặc tạo đơn lỗi, ESB thử `restockInventory` tối đa 3 lần qua failover và ghi trạng thái thật vào Saga ledger (`COMPENSATED` hoặc `COMPENSATION_FAILED` kèm hàng đợi retry nền mỗi 5 giây thành `COMPENSATED_ASYNC`).
   - Outbox thông báo: khi toàn bộ `notification-service` ngừng hoạt động, đơn hàng chuyển sang `DEFERRED_RETRY_PENDING`, ESB tự động gửi bù mỗi 5 giây khi dịch vụ phục hồi và cập nhật trạng thái đơn sang `SENT_ON_RETRY`.

3. **Phát hiện công khai & Liên kết động (Discoverability & Dynamic Binding):**
   - Registry kiểm định hợp đồng (OpenAPI 3.x hoặc WSDL-1.1) ngay tại `POST /register` (từ chối contract rỗng/sai chuẩn với HTTP 400).
   - Hỗ trợ tìm kiếm theo tiêu chí nghiệp vụ và phi chức năng: `GET /discover/:name?sortBy=serviceFee&order=asc&format=JSON&maxFee=...` và `GET /search?q=...`.
   - ESB thực hiện Dynamic Binding dựa trên contract tại runtime (`resolveOperationBinding` + `invokeOperation`): đọc `method`, `path`, `Content-Type`, SOAP envelope và schema từ contract để gọi `POST /calculate` (SOAP/XML) hoặc `POST /v2/price-quote` (JSON) mà không hardcode đường dẫn hay định dạng của từng nhà cung cấp `pricing-service`.

4. **Tính liên thông qua chuẩn mở (Interoperability):**
   - Kết hợp đa nền tảng Python 3.12 và Node.js 22 giao tiếp qua HTTP với OpenAPI 3.0.3 (JSON) và SOAP 1.1 / WSDL 1.1 + XSD (XML).
   - Loại bỏ parser regex: sử dụng bộ phân tích và tuần tự hóa XML/SOAP chuẩn (`xml.js`) hỗ trợ namespace, attribute, comment, CDATA, entity và phát hiện XML lỗi.

## 3. Khởi chạy hệ thống

```bash
docker compose up --build -d --remove-orphans
```

Mở trình duyệt tại: `http://localhost:8090`

Kiểm tra trạng thái container:

```bash
docker compose ps
```

## 4. Kịch bản kiểm chứng trực tiếp

### Kịch bản 1: Kiểm tra Contract & WSDL
- Xem OpenAPI 3.0.3 của ESB: `curl -s http://127.0.0.1:3000/contract`
- Xem WSDL 1.1 + XSD của dịch vụ XML: `curl -s http://127.0.0.1:8090/wsdl/pricing-legacy-xml`
- Thử đăng ký contract sai chuẩn vào Registry (bị chặn HTTP 400):
```bash
curl -i -s -X POST http://127.0.0.1:4000/register -H "Content-Type: application/json" -d '{"name":"bad-svc","url":"http://bad:9000","contract":{}}'
```

### Kịch bản 2: Discovery theo tiêu chí & Dynamic Binding
- Mặc định (`pricingPolicy: "priority"`): ESB chọn `pricing-legacy-xml` qua SOAP 1.1/XML tại `POST /calculate` (phí 15.000đ, VAT 10%).
- Chọn tiêu chí phí thấp nhất (`pricingPolicy: "lowest_fee"`): Registry trả về `pricing-modern-json` (phí 5.000đ, VAT 8%), ESB tự bind sang `POST /v2/price-quote` bằng JSON.
```bash
curl -s "http://127.0.0.1:4000/discover/pricing-service?sortBy=serviceFee&order=asc"
curl -s -X POST "http://127.0.0.1:3000/api/quote?debug=true" -H "Content-Type: application/json" -d '{"productId":"P01","quantity":2,"pricingPolicy":"lowest_fee"}'
```

### Kịch bản 3: Che giấu thông tin (Abstraction) & Idempotency
- Gọi đặt hàng không bật cờ debug (trả payload nghiệp vụ sạch):
```bash
curl -s -X POST http://127.0.0.1:3000/api/orders -H "Content-Type: application/json" -H "Idempotency-Key: TX-DEMO-001" -d '{"productId":"P01","quantity":1,"customer":"Nguyen Van A"}'
```
- Gọi lại cùng `Idempotency-Key: TX-DEMO-001`: trả về đúng đơn hàng cũ (`idempotentReplay: true`), tồn kho không bị trừ hai lần.

### Kịch bản 4: Scale ngang SQLite, Saga Compensation & Outbox Retry
- Tắt `inventory-service` trên Web UI hoặc API Registry: `inventory-service-backup` vẫn phục vụ tiếp trên cùng dữ liệu tồn kho SQLite.
- Tắt cả 3 provider của `pricing-service` rồi đặt hàng: ESB trả HTTP 502 kèm `compensated: true`, `sagaStatus: "COMPENSATED"`, tồn kho được hoàn lại chính xác.
- Tắt cả 2 provider của `notification-service` rồi đặt hàng: đơn hàng hoàn tất với `DEFERRED_RETRY_PENDING`; khi bật lại `notification-service`, trong vòng 5 giây Outbox tự gửi bù và chuyển đơn sang `SENT_ON_RETRY`.

### Kịch bản 5: CLI Consumer tự khám phá ESB
```bash
docker compose run --rm cli-client services
docker compose run --rm cli-client discover pricing-service --sortBy=serviceFee
docker compose run --rm cli-client quote P01 2 --policy=lowest_fee --debug
docker compose run --rm cli-client order P02 1 "Tran Thi B" --policy=lowest_fee
docker compose run --rm cli-client transactions
```

### Kịch bản 6: Sự kiện Black Friday, Quá tải đột biến và Load Balancer chia tải khi bật thêm Container
1. Mở Web UI tại `http://localhost:8090` và bấm nút **Kích hoạt Black Friday** trên thanh tiêu đề hoặc khu vực điều khiển Black Friday.
2. Hệ thống tạo lưu lượng đặt hàng, báo giá và thông báo đột biến (mặc định mức Cao điểm 11 req/s). Các container nền có ngưỡng `MAX_RPS` (3 đến 4 req/s mỗi container) sẽ nhanh chóng tăng tải, tăng độ trễ và trả HTTP 503 (`OVERLOADED`).
3. Bật thêm 8 container scale-out (profile `black-friday`) để ESB Load Balancer (`Round Robin` hoặc `Least Load`) tự động phát hiện qua Registry và chia tải ngang:
```bash
docker compose --profile black-friday up -d
```
4. Quan sát trên giao diện Web UI: các container `-scale-` đăng ký vào Service Registry sau vài giây, Load Balancer phân bổ đều request sang các container mới, tỉ lệ thành công tăng trở lại mức ổn định (>= 95%), độ trễ giảm mạnh và dữ liệu đơn hàng/tồn kho vẫn nhất quán nhờ SQLite WAL dùng chung (`inventory-data`, `order-data`).
5. Sau khi kết thúc kiểm thử, bấm **Đang chạy Black Friday (Dừng)** trên giao diện và thu hồi các container scale-out:
```bash
docker compose --profile black-friday rm -sf inventory-service-scale-1 inventory-service-scale-2 pricing-legacy-scale-1 pricing-modern-json-scale-1 order-service-scale-1 order-service-scale-2 notification-service-scale-1 notification-service-scale-2
```

## 5. Dừng hệ thống

```bash
docker compose down
```
