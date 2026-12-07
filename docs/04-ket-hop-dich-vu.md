# 4. Cách kết hợp các dịch vụ

Hệ thống kết hợp **Composite Service (`order-service`)** với **ESB Mediation Bus (`esb-gateway`) và Service Registry**. Consumer chỉ gọi vào ESB, luồng đặt hàng trọn gói được đóng gói trong 1 endpoint `POST /orders` của `order-service`, và mọi lời gọi sang dịch vụ con (`inventory-service`, `pricing-service`, `notification-service`) đều đi qua bus trung gian `POST /bus/invoke` của ESB để tận dụng Dynamic Binding, chuyển đổi SOAP/JSON và failover.

## Sơ đồ kiến trúc tổng quan

```mermaid
flowchart LR
    C["Consumers: Web UI / CLI"] -->|"1. Tim ESB"| REG["Service Registry (:4000)"]
    C -->|"2. REST/JSON"| ESB["ESB Gateway & Bus (:3000)"]
    ESB <-->|"Discover theo tieu chi"| REG
    ORD["order-service Composite (:5005)"] -.->|"Tim ESB / Heartbeat"| REG

    INV["inventory-service (Python/JSON)"] -.->|"Heartbeat (2s)"| REG
    PRX["pricing-legacy (Node/SOAP-XML)"] -.->|"Heartbeat (2s)"| REG
    NTF["notification-service (Node/JSON)"] -.->|"Heartbeat (2s)"| REG

    ESB -->|"POST /orders"| ORD
    ORD -->|"POST /bus/invoke"| ESB
    ESB -->|"REST/JSON"| INV
    ESB -->|"SOAP 1.1 / XML"| PRX
    ESB -->|"REST/JSON"| NTF
```

## 4 cách kết hợp dịch vụ chính trong hệ thống

1. **Điều phối chuỗi nghiệp vụ có bù trừ (Composite Order + Saga Orchestration)**:
   `esb-gateway` chuyển tiếp `POST /api/orders` sang endpoint tổng hợp `POST /orders` của `order-service`. Bên trong `order-service` gọi tuần tự qua bus `POST /bus/invoke` của ESB: `inventory-service -> pricing-service -> lưu đơn cục bộ SQLite WAL -> notification-service -> cập nhật trạng thái đơn`. Lỗi ở bước tính giá/lưu đơn sẽ hoàn kho bù trừ (`saga_ledger`, `compensation_queue`); lỗi ở bước thông báo sẽ ghi vào bảng `notification_outbox` trong SQLite để gửi lại sau.

2. **Khám phá theo tiêu chí kết hợp Liên kết động (Discovery + Dynamic Binding)**:
   ESB gửi tiêu chí (`sortBy=serviceFee`, `format=XML`...) lên `GET /discover/pricing-service`. Nhận được contract từ Registry, hàm `resolveOperationBinding` và `invokeOperation` tự đọc `method`, `path`, `Content-Type`, SOAP envelope và schema tại runtime để gọi đúng endpoint trong hợp đồng (như `/calculate` SOAP/XML của `pricing-service` hoặc các dịch vụ REST/JSON) mà không hardcode địa chỉ.

3. **Chuyển đổi giao thức và thông điệp (Transformation)**:
   Consumer và `order-service` luôn giao tiếp REST/JSON với ESB. Khi gọi sang `pricing-legacy`, ESB dùng `esb/xml.js` tự đóng gói SOAP Envelope gửi đi, rồi bóc tách `PricingResponse` và chuẩn hóa ngược lại thành JSON đồng nhất cho hệ thống.

4. **Cân bằng tải, Failover và Tổng hợp phân tán**:
   - Các dịch vụ gửi thông số tải (`currentRps`, `inFlight`, `loadPercent`) kèm heartbeat lên Registry. ESB dùng dữ liệu này để chia tải (`priority`, `round_robin`, `least_load`) và tự failover sang node dự phòng khi gặp lỗi mạng hoặc HTTP 503 (dừng failover với lỗi nghiệp vụ 4xx như hết hàng 409).
   - Với `GET /api/notifications`, ESB gọi song song `listNotifications` tới toàn bộ provider `notification-service` đang UP (`Promise.allSettled`) rồi gộp kết quả.

---

Điều hướng: [Trước: 3. Danh sách chức năng hệ thống](./03-chuc-nang-he-thong.md) | [Mục lục](./phan-tich-nghiep-vu-va-danh-gia-soa.md) | [Tiếp theo: 5. Nhận xét và đánh giá chuẩn SOA](./05-danh-gia-chuan-soa.md)
