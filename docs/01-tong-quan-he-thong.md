# 1. Tổng quan hệ thống

**Mini Order System** là hệ thống đặt hàng trực tuyến minh họa kiến trúc **SOA (Service-Oriented Architecture)**, cho phép khách hàng xem sản phẩm, tính báo giá (gồm thuế VAT và phí dịch vụ), đặt mua kèm giữ tồn kho, lưu đơn và nhận thông báo xác nhận; đồng thời hỗ trợ quản trị viên theo dõi luồng dịch vụ, kiểm thử lỗi và mô phỏng quá tải Black Friday. Hệ thống chạy trên Docker Compose (mạng nội bộ `soa-net`), chỉ dùng Node.js 22 và Python 3.12 stdlib, truy cập ngoài qua Nginx (`nginx/soa.antdev.io.vn` -> `127.0.0.1:8090`).

## Các thành phần chính

| Thành phần | Vai trò SOA | Công nghệ & Chuẩn | Cổng & Số lượng instance |
| :--- | :--- | :--- | :--- |
| `registry` | Service Registry (kiểm định contract, tìm kiếm, heartbeat 8s) | Node.js 22 / JSON | `:4000` (1 instance) |
| `esb` (`esb-gateway`) | Enterprise Service Bus (cổng vào API, bus trung gian `POST /bus/invoke`, Dynamic Binding, SOAP/JSON, LB) | Node.js 22 / OpenAPI 3.0.3 | `:3000` (1 instance) |
| `inventory-service` | Quản lý sản phẩm, giữ kho & hoàn kho (SQLite WAL dùng chung) | Python 3.12 / OpenAPI 3.0.3 | `:5001` + 1 backup + 2 scale-out |
| `pricing-service` | Tính tiền, VAT & phí (chính phí 15.000đ, dự phòng phí 20.000đ, VAT 10%) | Node.js 22 / SOAP 1.1 & WSDL 1.1 | `:5002`, `:5012` + 2 scale-out |
| `order-service` | Dịch vụ đặt hàng tổng hợp (Composite: kho, tính giá, lưu đơn, thông báo, Saga/Outbox trên SQLite WAL) | Node.js 22 / OpenAPI 3.0.3 | `:5005` + 2 scale-out |
| `notification-service` | Gửi và lưu log thông báo xác nhận đơn | Node.js 22 / OpenAPI 3.0.3 | `:5003` + 1 backup (`:5004`) + 2 scale-out |
| `web-ui`, `cli-client` | 2 Consumer dùng chung ESB (tự tìm ESB qua Registry) | Node.js 22 | Web `:8090`, CLI (profile `tools`) |

---

Điều hướng: [Mục lục](./phan-tich-nghiep-vu-va-danh-gia-soa.md) | Tiếp theo: [2. Mô tả nghiệp vụ cốt lõi](./02-nghiep-vu-cot-loi.md)
