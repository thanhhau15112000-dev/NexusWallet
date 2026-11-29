# Xử lý lỗi kết nối MCP

Dành cho người (hoặc agent) đang cài nexusPay MCP vào client. Cách kết nối xem ở [README](../README.md#kết-nối-mcp).

## Kết nối bằng URL (hosted hoặc local `/mcp`)

| Triệu chứng | Nguyên nhân | Cách sửa |
| --- | --- | --- |
| `401` / `mcp_token_rejected` | Token đã bị rotate hoặc copy sai | Mở dashboard → tab **Tổng quan** (Overview) → card **Kết nối ứng dụng AI qua MCP** (Connect an AI agent (MCP)). Bản hosted không hiện lại được token cũ: tạo token mới, copy entry và cập nhật client. Bản local: copy lại entry |
| Transfer trả `PENDING_APPROVAL_REQUIRED` | Số tiền vượt hạn mức mỗi giao dịch | Owner duyệt trên dashboard; poll `nexuspay_get_request` theo `pollIntervalMs` |
| Transfer trả `X402_APPROVAL_REQUIRED` | Khoản thanh toán x402 vượt `maxTokenAmountByMint` hoặc hạn mức 24 giờ `maxTokenAmountPerDayByMint` của mint | Chủ ví duyệt ở tab **Duyệt yêu cầu**, sau đó agent gọi lại với **cùng** `idempotencyKey` để ký và gửi `PAYMENT-SIGNATURE` |
| Transfer trả `X402_ALREADY_PAID` | Khoản gắn với `idempotencyKey` này đã xác nhận trên chain | Không gửi lại; dùng `idempotencyKey` mới nếu muốn thanh toán lần khác |
| Transfer trả `X402_PAID_NOT_DELIVERED` | Giao dịch đã xác nhận trên chain (`signature`, `explorerUrl`) nhưng resource server vẫn từ chối, ví dụ facilitator báo settle lỗi dù đã gửi giao dịch. `resourceResponse` chứa câu trả lời của server | Không thanh toán lại bằng key mới (sẽ trả hai lần). Liên hệ người bán kèm mã giao dịch |
| Transfer trả `X402_SETTLEMENT_FAILED` | Server từ chối khoản đã ký và giao dịch chưa thấy trên chain (`paymentStatus: submitted`) hoặc không còn lên chain được (`not_settled`) | Gọi lại với **cùng** `idempotencyKey`: retry dùng lại giao dịch cũ khi còn hiệu lực nên không trả hai lần. Xem `resourceResponse` để biết lý do |
| Transfer trả `outcome_unknown` | Timeout hoặc lỗi server sau khi đã gửi | Gọi lại với cùng `idempotencyKey`; không đổi số tiền |
| `onchain_payment_failed` (Task Vault) | Lỗi tạo Escrow trên Devnet (có thể lỗi trước khi gửi hoặc mất phản hồi sau khi gửi) | Đọc lại `nexuspay_get_task`, giữ nguyên `paymentId` và các tham số khi thử lại; nếu không có record local, chủ ví cần đối chiếu Escrow trên Devnet trước khi tạo `paymentId` mới |
| Transfer trả `IDEMPOTENCY_CONFLICT` | Dùng lại key cho giao dịch khác | Dùng key mới cho giao dịch mới |
| Transfer trả `AGENT_FROZEN` | Owner đã khóa agent | Dừng đề xuất transfer; báo owner mở khóa trên dashboard |
| Tool trả `RATE_LIMITED` (HTTP 429) | Quá nhiều request từ token hoặc địa chỉ này | Chờ `details.retryAfterSeconds` giây rồi thử lại; với transfer thì dùng lại đúng `idempotencyKey` |
| Transfer trả `DAILY_LIMIT_EXCEEDED` | Tổng chi tiêu SOL trong 24 giờ vượt hạn mức ngày | Owner duyệt trên dashboard hoặc chờ hoàn hạn mức (xem details.remainingSol) |

## Bản stdio chạy từ repo

| Triệu chứng | Nguyên nhân | Cách sửa |
| --- | --- | --- |
| `mcp_setup_required` kèm `no MCP token found` | Owner chưa đăng nhập dashboard trên máy này | Đăng nhập dashboard bằng ví một lần; lần gọi tool tiếp theo tự nhận token, không cần restart client |
| `mcp_setup_required` kèm `multiple owners with MCP tokens found` | Thư mục dữ liệu có token của nhiều ví owner | Đặt `NEXUS_OWNER_PUBKEY=<địa chỉ ví>` trong env của client |
| `mcp_token_rejected` | Agent service dùng thư mục dữ liệu khác, hoặc token đã bị rotate | Kiểm tra `NEXUS_AGENT_DATA_DIR`, hoặc đăng nhập dashboard để làm mới |
| Server không khởi động từ `.mcp.json` (`Cannot find module`, "Connection closed", không thấy tool) | Client mở ở thư mục con nên đường dẫn tương đối tới bundle không đúng | Mở client ở thư mục gốc repo, hoặc đăng ký đường dẫn tuyệt đối: `claude mcp add -s user nexuspay -- node <đường dẫn từ pnpm mcp:config>` (Claude Code), hoặc dán JSON từ `pnpm mcp:config` vào `~/.cursor/mcp.json` (Cursor) |
| `Cannot find module .../nexuspay-mcp.mjs` | Chưa build bundle, hoặc đường dẫn trỏ sang checkout khác | `pnpm mcp:build`; kiểm tra `dist/mcp/nexuspay-mcp.mjs` |
| `node` not found | Node.js không có trong PATH của client | Cài Node.js 22+, hoặc ghi đường dẫn tuyệt đối của `node` vào `command` |
| `agent_unreachable` | Agent service chưa chạy hoặc chạy ở port khác | `pnpm dev` từ thư mục gốc repo; kiểm tra `NEXUS_API_URL` |
| Codex cắt lời gọi ở 60 giây | Thiếu `tool_timeout_sec` | Giữ `tool_timeout_sec = 90` trong entry TOML |
| Antigravity từ chối schema của tool | Bundle cũ | `pnpm mcp:build` rồi khởi động lại Antigravity |

## Nạp SOL từ Phantom trên dashboard

| Triệu chứng | Nguyên nhân | Cách sửa |
| --- | --- | --- |
| Popup Phantom báo **Không đủ SOL** ở dòng phí mạng lưới và chỉ còn nút **Xác nhận (không an toàn)**, dù ví có đủ SOL Devnet và Testnet Mode đã bật | Cảnh báo đến từ bước quét giao dịch của Phantom, không phải từ nexusPay. Giao dịch chỉ gồm compute budget và `transfer` của System Program; dashboard đã simulate thành công trên Devnet trước khi mở Phantom. Cảnh báo xuất hiện trên một số máy hoặc bản cài Phantom nhưng không có trên máy khác, kể cả cùng domain production. Nguyên nhân nằm trong Phantom (chưa xác định cụ thể: mức tin cậy domain theo từng profile, phiên bản extension, hoặc dịch vụ giả lập của Phantom lỗi tạm thời) | Kiểm tra `receiver` trong mục **Nâng cao** trùng địa chỉ Agent wallet trên dashboard, rồi bấm xác nhận. Đối chiếu kết quả bằng link Explorer (`?cluster=devnet`) hoặc số dư Agent wallet sau khi refresh |

Nếu `receiver` không khớp Agent wallet, hoặc popup có instruction khác ngoài compute budget và `transfer`, bấm **Hủy**.

## Ghi chú cấu hình

- Mỗi client chạy bundle bằng `node` thuần, không cần pnpm hay tsx trong PATH.
- Trên Windows, đường dẫn trong file cấu hình dùng dấu `/` (ví dụ `G:/nexus/dist/...`); không cần escape trong JSON hay TOML.
- `pnpm mcp:install -- --client codex|claude-desktop|antigravity` ghi entry vào cấu hình global của client. Codex chỉ đọc `.codex/config.toml` trong project khi project được trust, nên ưu tiên dùng installer.
- Biến tùy chọn: `NEXUS_DASHBOARD_URL` (mặc định `http://localhost:5173`, dùng trong gợi ý duyệt), `NEXUS_TIMEOUT_MS` (mặc định 45000, thấp hơn timeout 60 giây mặc định của Codex).
- Schema input của tool tránh `exclusiveMinimum` và các từ khóa tương tự vì function calling của Gemini (Antigravity) từ chối chúng.
