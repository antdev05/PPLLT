# 2. Mô tả nghiệp vụ cốt lõi

## Bài toán và dữ liệu mẫu
- Hệ thống bán 3 sản phẩm mẫu khởi tạo trong `inventory-service`: `P01` (Bàn phím cơ, `1.200.000` VND, tồn `10`), `P02` (Chuột không dây, `450.000` VND, tồn `15`), `P03` (Tai nghe Studio, `890.000` VND, tồn `8`).
- Công thức tính giá tại `pricing-service`: `total = subtotal + vatAmount + serviceFee` (trong đó `subtotal = unitPrice * quantity`, `vatAmount = round(subtotal * vatRate)`).

## 2 luồng nghiệp vụ chính
1. **Báo giá (`POST /api/quote`)**: ESB gọi `getProduct` lấy đơn giá từ `inventory-service` -> hỏi Registry tìm provider `pricing-service` theo chính sách (`priority`, `lowest_fee`, `xml_only`, `maxFee`) -> tính và trả báo giá.
2. **Đặt hàng trọn gói (`order-service` `POST /orders`, qua cổng ESB `POST /api/orders`)**: Toàn bộ quy trình được đóng gói trong 1 endpoint `POST /orders` của `order-service`. Khi gọi dịch vụ con, `order-service` đi qua bus trung gian `POST /bus/invoke` của ESB để tận dụng Dynamic Binding, chuyển đổi SOAP/JSON và failover:
   - Bước 1: Giữ tồn kho (`reserveStock` trên `inventory-service` qua ESB). Hết hàng trả HTTP 409.
   - Bước 2: Tính giá (`calculatePrice` trên `pricing-service` qua ESB theo chính sách chọn).
   - Bước 3: Lưu đơn hàng tại chỗ vào SQLite WAL (tạo mã `ORD-xxxx`, trạng thái ban đầu `PENDING`).
   - Bước 4: Gửi thông báo (`sendNotification` trên `notification-service` qua ESB) và cập nhật trạng thái thông báo của đơn (`SENT`).

## 4 cơ chế đảm bảo toàn vẹn nghiệp vụ
- **Idempotency (chống xử lý trùng)**: Dùng `Idempotency-Key` / `transactionId` tại cột `transaction_id` UNIQUE của `order-service`, bảng `idempotency_keys` của `inventory-service` và kiểm tra trùng ở `notification-service`. Gọi lại cùng key sẽ trả đơn cũ (`idempotentReplay: true`) và không trừ kho 2 lần.
- **Saga Compensation (hoàn kho bù trừ)**: Nếu bước tính giá hoặc lưu đơn thất bại sau khi đã trừ kho, `order-service` gọi `restockInventory` qua ESB tối đa 3 lần (`COMPENSATED`); nếu vẫn lỗi sẽ lưu vào bảng `compensation_queue` trong SQLite để worker nền chạy bù mỗi 5 giây (`COMPENSATED_ASYNC`).
- **Outbox Pattern (gửi bù thông báo)**: Thông báo là bước best-effort. Nếu mọi `notification-service` đều tắt, đơn vẫn thành công với trạng thái `DEFERRED_RETRY_PENDING`, `order-service` lưu vào bảng `notification_outbox` trong SQLite và worker nền tự gửi bù qua ESB mỗi 5 giây khi dịch vụ bật lại (`SENT_ON_RETRY`).
- **Chịu tải Black Friday**: Bổ sung tồn kho tối thiểu `5.000`, giả lập tải đột biến (`medium`/`peak`/`extreme`). Mỗi container tự giới hạn `MAX_RPS` và `MAX_CONCURRENT`, quá ngưỡng sẽ trả HTTP 503 để tránh sập, và có thể bật thêm container profile `black-friday` để chia tải.

---

Điều hướng: [Trước: 1. Tổng quan hệ thống](./01-tong-quan-he-thong.md) | [Mục lục](./phan-tich-nghiep-vu-va-danh-gia-soa.md) | [Tiếp theo: 3. Danh sách chức năng hệ thống](./03-chuc-nang-he-thong.md)
