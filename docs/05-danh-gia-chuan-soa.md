# 5. Nhận xét và đánh giá: Hệ thống đúng chuẩn SOA vì sao?

## 1. Lý do hệ thống đạt chuẩn SOA (đối chiếu 4 nguyên tắc cốt lõi)

| Nguyên tắc SOA | Vì sao hệ thống đạt chuẩn? | Dẫn chứng trong mã nguồn |
| :--- | :--- | :--- |
| **1. Đóng gói mức cao & Che giấu chi tiết** (Coarse-grained & Abstraction) | Một lời gọi gói trọn quy trình nghiệp vụ và che giấu chi tiết kỹ thuật bên dưới. | `order-service` (`POST /orders`, qua `esb-gateway` `POST /api/orders`) gói trọn giữ kho, tính giá, lưu đơn, gửi thông báo, Idempotency, Saga và Outbox trong 1 endpoint; mặc định ẩn chi tiết nội bộ, chỉ trả `_debug` khi có `X-SOA-Debug: true` hoặc `?debug=true`. |
| **2. Phát hiện công khai & Liên kết động** (Discoverability & Dynamic Binding) | Dịch vụ phải có hợp đồng chuẩn mới được đăng ký, tìm được theo tiêu chí và bind tại runtime. | `registry/server.js` kiểm định OpenAPI 3.x / WSDL 1.1 (sai trả HTTP 400); `esb/server.js` dùng `resolveOperationBinding` đọc contract để bind động giữa WSDL (`POST /calculate`) và OpenAPI (`POST /reserve`, `POST /orders`, `POST /notify`), kể cả khi `order-service` gọi qua `POST /bus/invoke`. |
| **3. Tái sử dụng, Trong suốt vị trí & Giao dịch** (Reusability, Location Transparency & Transactionality) | Nhiều Consumer dùng chung dịch vụ không phụ thuộc IP/port; dữ liệu nhất quán khi lỗi hoặc scale ngang. | `web-ui`, `cli-client` và `order-service` tự tìm `esb-gateway` từ Registry; dùng SQLite WAL (`BEGIN IMMEDIATE`), Idempotency, Saga hoàn kho và Outbox retry lưu bền vững trong SQLite. |
| **4. Tính liên thông chuẩn mở** (Interoperability) | Đa ngôn ngữ và đa giao thức giao tiếp trơn tru qua chuẩn mở. | Kết hợp Python 3.12 và Node.js 22 qua HTTP + OpenAPI 3.0.3 (JSON) + SOAP 1.1 / WSDL 1.1 + XSD; tự viết XML parser chuẩn (`xml.js`) thay vì regex. |

Ngoài 4 trụ cột trên, mỗi dịch vụ còn có **tính tự trị** (container riêng, DB riêng cho `inventory` và `orders`, tự giới hạn `MAX_RPS`/`MAX_CONCURRENT` tránh sập dây chuyền).

### Chi tiết tính chất 1: Đóng gói và che giấu chi tiết theo từng module

| Tên module | Đóng gói | Che giấu chi tiết (Endpoint) |
| :--- | :--- | :--- |
| **Quản lý đơn hàng (`order-service`)** | - Đóng gói trọn quy trình đặt hàng trong 1 endpoint duy nhất (Composite Service): giữ tồn kho, tính giá, sinh mã `ORD-xxxx` và lưu đơn, gửi thông báo.<br>- Tự động chống đặt trùng theo `transactionId`.<br>- Xử lý Saga hoàn kho khi lỗi và Outbox gửi bù thông báo. | `POST /orders`, `GET /orders`, `GET /transactions`<br>Ẩn: gọi dịch vụ con qua ESB, SQLite WAL, Saga/Outbox, `_debug`. |
| **Trạm điều phối trung tâm (`esb-gateway`)** | - Đóng gói cổng vào thống nhất cho Consumer (đặt hàng, báo giá, danh mục sản phẩm, thông báo, reset).<br>- Đóng gói năng lực bus trung gian cho dịch vụ nội bộ (Dynamic Binding, chuyển đổi giao thức, chia tải, failover). | `POST /api/orders`, `POST /api/quote`, `POST /bus/invoke`, `POST /api/reset`<br>Ẩn: địa chỉ dịch vụ con, chuyển đổi SOAP/XML, chia tải, failover. |
| **Quản lý kho hàng (`inventory-service`)** | - Kiểm tra tồn kho và trừ/hoàn số lượng nguyên tử.<br>- Chống chạy trùng theo `transactionId`.<br>- Tự bảo vệ chống quá tải. | `POST /reserve`, `POST /release`, `GET /products`<br>Ẩn: Python, SQLite WAL (`BEGIN IMMEDIATE`), khóa chống trùng, giới hạn tải. |
| **Tính giá (`pricing-service`)** | - Tính tiền hàng, VAT 10%, phí 15.000/20.000 VND và tổng tiền trong 1 thao tác `calculatePrice`.<br>- Tự kiểm soát tải nội bộ. | `POST /calculate` (SOAP/XML), `GET /wsdl`<br>Ẩn: công thức VAT 10%/phí, XML parser (`xml.js`), giới hạn tải. |
| **Gửi thông báo (`notification-service`)** | - Gửi xác nhận đơn hàng, chống gửi trùng theo `orderId`.<br>- Lưu lịch sử thông báo và tự từ chối khi quá tải. | `POST /notify`, `GET /logs`<br>Ẩn: bộ nhớ 50 log RAM, chống gửi trùng, giới hạn tải (503). |
| **Danh bạ dịch vụ (`registry`)** | - Đăng ký dịch vụ kèm kiểm định hợp đồng chuẩn.<br>- Giám sát tín hiệu sống (heartbeat).<br>- Lọc và sắp xếp nhà cung cấp theo tiêu chí nghiệp vụ. | `POST /register`, `GET /discover/{name}`, `GET /search`<br>Ẩn: kiểm định OpenAPI/WSDL, heartbeat 8s, thuật toán lọc. |

Ghi chú: `web-ui` và `cli-client` là các ứng dụng khách (Consumer) gọi vào ESB, còn Docker Compose và Nginx thuộc lớp hạ tầng triển khai.

## 2. Giới hạn ở mức học tập/demo (nếu đưa lên Production cần nâng cấp)
- **Lưu trữ in-memory ở một số thành phần phụ trợ**: `registry` và `notification-service` (tối đa 50 log) vẫn lưu trên RAM, restart container sẽ mất danh sách đang nhớ (trong khi `orders`, `saga_ledger`, `compensation_queue` và `notification_outbox` của `order-service` đã lưu bền vững trên SQLite WAL). Thực tế Production nên dùng Redis, PostgreSQL hoặc RabbitMQ/Kafka.
- **SQLite WAL dùng chung volume**: Chỉ scale-out được các container trên cùng 1 máy host -> thực tế cần CSDL client-server tập trung (PostgreSQL).
- **Single Point of Failure & Bảo mật**: `registry` và `esb` đang chạy 1 instance; chưa có xác thực nội bộ (JWT/mTLS), đăng nhập Web UI mới dừng ở mức chọn vai trò qua cookie.
- **Bind WSDL**: Registry nhận WSDL kèm JSON descriptor để ESB bind nhanh, chưa tự parse trực tiếp file XML từ `wsdlUrl` lúc runtime.

## 3. Kết luận
Với quy mô đồ án/nghiên cứu học tập, **Mini Order System** là một mô hình chuẩn mực về **SOA**: thể hiện rõ sự khác biệt với microservice thông thường nhờ có **Service Registry kiểm định hợp đồng**, **ESB Dynamic Binding + chuyển đổi SOAP/JSON** và đầy đủ các mẫu xử lý lỗi phân tán (**Idempotency, Saga, Outbox, Load Balancing**).

---

Điều hướng: [Trước: 4. Cách kết hợp các dịch vụ](./04-ket-hop-dich-vu.md) | [Mục lục](./phan-tich-nghiep-vu-va-danh-gia-soa.md)
