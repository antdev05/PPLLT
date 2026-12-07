# 3. Danh sách chức năng hệ thống

## 1. Consumer Web UI (`consumers/web-ui`, `:8090`)
- **Đăng nhập chọn vai trò (`/login`)**: Chọn `User` (`/user`) hoặc `Admin` (`/admin`), lưu phiên bằng cookie.
- **Màn hình Khách hàng (`/user`)**: Xem danh mục sản phẩm, chọn chính sách tính giá (`Mặc định` hoặc `Ưu tiên phí thấp nhất`, phí 15.000đ, VAT 10%), xem báo giá, đặt hàng và lọc lịch sử đơn.
- **Màn hình Quản trị (`/admin` - SOA Control Studio)** gồm 4 mục:
  1. *Luồng SOA & Kiểm thử*: Gửi đơn/báo giá theo tiêu chí chọn pricing (`priority`, `lowest_fee`, `xml_only`), xem sơ đồ luồng và đối chiếu payload XML/JSON gốc tại ESB.
  2. *Service Registry*: Xem danh sách provider, nhịp tim, mức tải; bật/tắt thủ công `UP`/`DOWN` để test lỗi; xem hợp đồng OpenAPI và WSDL/XSD.
  3. *Black Friday & Load Balancer*: Bật/tắt giả lập tải đột biến, đổi thuật toán chia tải (`priority`, `round_robin`, `least_load`), xem biểu đồ RPS và lệnh scale-out Docker.
  4. *Lịch sử & Saga/Outbox*: Theo dõi đơn hàng, thông báo gộp từ các provider và nhật ký `sagaLedger`, `compensationQueue`, `notificationOutbox`.

## 2. Consumer CLI (`consumers/cli-client/cli.js`)
Tự khám phá ESB từ Registry và hỗ trợ các lệnh: `services`, `discover`, `products`, `quote`, `order` (hỗ trợ `--policy`, `--key`, `--debug`), `transactions`, `contract`, `black-friday`.

## 3. Tầng hạ tầng và 5 dịch vụ lõi
- `registry`: `POST /register` (kiểm định OpenAPI 3.x / WSDL 1.1), `DELETE /register/:id`, `GET /discover/:name` (lọc & sắp xếp theo tiêu chí), `GET /search`, `GET /services`, `POST/PATCH /providers/:id/status`.
- `esb`: Công bố OpenAPI tại `GET /contract`; cung cấp `/api/products`, `/api/quote`, `/api/orders`, `/api/notifications`, `/api/transactions`, `/api/reset`, `/api/black-friday/*`, `/api/load-balancer/config` và bus trung gian nội bộ `POST /bus/invoke`.
- `inventory-service`: `listProducts`, `getProduct`, `reserveStock`, `restockInventory`, `prepareFlashSaleStock`, `resetInventory`.
- `pricing-legacy`: `calculatePrice` (SOAP 1.1/XML tại `POST /calculate`), xuất WSDL 1.1 + XSD tại `GET /wsdl` (chính 15.000đ, dự phòng 20.000đ, VAT 10%).
- `order-service`: `createOrder` (`POST /orders`, đóng gói trọn luồng đặt hàng: kho, tính giá, lưu đơn, thông báo, Saga/Outbox), `listOrders` (`GET /orders`), `listTransactions` (`GET /transactions`), `updateOrderNotification` (`PATCH /orders/{orderId}/notification`), `resetOrders` (`POST /reset`).
- `notification-service`: `sendNotification` (`POST /notify`), `listNotifications` (`GET /logs`), `resetNotifications`.

---

Điều hướng: [Trước: 2. Mô tả nghiệp vụ cốt lõi](./02-nghiep-vu-cot-loi.md) | [Mục lục](./phan-tich-nghiep-vu-va-danh-gia-soa.md) | [Tiếp theo: 4. Cách kết hợp các dịch vụ](./04-ket-hop-dich-vu.md)
