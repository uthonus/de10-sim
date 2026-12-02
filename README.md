---
title: DE10-Standard Studio
emoji: 🔌
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 3001
pinned: false
---

# Terasic DE10-Standard Web Simulator (`de10-sim`)

Ứng dụng web mô phỏng phần cứng kit **Terasic DE10-Standard (Intel/Altera Cyclone V SoC `5CSXFC6D6F31C6N`)** hỗ trợ đầy đủ **Verilog-2001** và **SystemVerilog (IEEE 1800-2012)** với hiệu năng thực thi C++ gốc từ **Verilator (`-O2`)** và luồng truyền nhị phân **WebSocket 60 FPS**.

---

## 📘 Người mới? Đọc hướng dẫn chi tiết

Nếu bạn vừa nhận link repo và muốn tự cài đặt, chạy và sử dụng từ đầu (Windows + WSL, Docker Desktop, Ubuntu), hãy làm theo tài liệu từng bước:

👉 **[docs/HUONG_DAN_CAI_DAT.md](docs/HUONG_DAN_CAI_DAT.md)** — yêu cầu môi trường, 2 luồng cài đặt (Docker / Ubuntu-WSL), cách dùng giao diện web, xử lý lỗi thường gặp và cập nhật phiên bản.

---

## 0. Cài đặt nhanh cho người mới

Tải mã nguồn về máy:

```bash
git clone https://github.com/uthonus/de10-sim.git
cd de10-sim
```

### Cách 1 — Docker (chỉ 2 lệnh, không cần cài Verilator/Node.js)

```bash
docker build -t de10-sim .
docker run --rm -p 3001:3001 de10-sim
```

Mở trình duyệt tại **http://localhost:3001**. Lần build đầu mất vài phút để tải Verilator, GCC và Node.js.

### Cách 2 — Ubuntu / WSL2 (dùng `npm start`)

```bash
sudo apt update
sudo apt install -y build-essential verilator ccache psmisc curl
# Nếu chưa có Node.js >= 20 (không cần sudo):
bash ./scripts/install-node-user.sh
npm start
```

`npm start` tự cài `node_modules`, tự build nếu chưa có `dist`, rồi mở ứng dụng tại **http://localhost:3001**.

> [!NOTE]
> Trên Windows, chạy các lệnh trên **bên trong terminal Ubuntu (WSL)**, không chạy trong PowerShell/CMD. Nhớ `cd` vào đúng thư mục `de10-sim` (thư mục có file `package.json`) trước khi chạy `npm start` hoặc `npm run dev`.

### Deploy lên Hugging Face Spaces

Tạo Space mới, chọn **SDK: Docker**, rồi push repo này lên. Khối YAML ở đầu `README.md` (`sdk: docker`, `app_port: 3001`) đã khai báo sẵn cổng nên không cần sửa gì thêm. Image chạy với UID `1000`, đúng UID mà Spaces dùng.

---

## 1. Kiến trúc hệ thống

* **Simulation Engine (`server/`):**
  * **Verilator 5 + GCC `-O2` + `ccache` + Runtime Object Cache:** Biên dịch thiết kế đa module chỉ trong ~1.2 giây.
  * **Auto-Wrapper C++ (`sim_main.cpp`):** Tự động đọc AST JSON (`verilator --json-only`) và file header `Vsim.h` để sinh C++ Harness khớp chính xác từng cổng người dùng khai báo (hỗ trợ khai báo thiếu cổng, cổng độ rộng lẻ như `SW[3:0]`, xung chia nội sinh `clk1hz`, và ghi đè `-G<PARAM>=<VAL>`).
  * **Fastify + Binary WebSocket (`/ws/sim`):** Truyền gói lệnh 8-byte và khung trạng thái 32-byte zero-copy ở 60 FPS, tách biệt hoàn toàn kênh JSON cho `$display` và vòng đời phiên. Tự động `SIGKILL` process group và xóa sạch `/tmp/de10-build-*` ngay khi đóng tab/đổi phiên.
* **Studio Frontend (`client/`):**
  * **React 18 + Vite + TypeScript Strict + Tailwind CSS + Monaco Editor** (đóng gói Web Worker cục bộ, hoạt động cả khi offline).
  * **Zero-`useState` 60 FPS Rendering:** Trạng thái bo mạch (`LEDR`, `HEX5..0`, `SW`, `KEY`, `Cycles`, `Actual Speed`) và đồ thị **Mini Waveform (HTML5 Canvas 2D)** cập nhật trực tiếp qua `ref` + `requestAnimationFrame`.

---

## 2. Yêu cầu môi trường & Cài đặt một lần (Ubuntu / WSL2)

Mở terminal **Ubuntu** (hoặc **WSL2 Ubuntu** trên Windows) và cài đặt công cụ biên dịch:

```bash
sudo apt update
sudo apt install -y build-essential verilator ccache psmisc curl
```

*(Yêu cầu `verilator >= 5.0` và `Node.js >= 20`. Nếu máy chưa có Node.js 22 LTS và không muốn dùng `sudo`, chạy `./scripts/install-node-user.sh`).*

---

## 3. Khởi chạy bằng 1 lệnh duy nhất

Tại thư mục gốc `de10-sim/`:

### Cách 1 — Chế độ Production (Gọn nhẹ, chạy chung 1 cổng `3001`)
```bash
npm start
```
> Script `scripts/start.sh` sẽ tự động kiểm tra/cài đặt `node_modules`, tự động đóng gói `dist` nếu chưa có, và mở toàn bộ giao diện + API + WebSocket tại:  
> **`http://localhost:3001`** *(dùng `bash ./scripts/start.sh --build` khi muốn ép build lại từ đầu).*

### Cách 2 — Chế độ Phát triển (Hot-Reload song song `:3001` & `:5173`)
```bash
npm run dev
```
> Mở trình duyệt tại **`http://localhost:5173`**. Nhấn `Ctrl + C` để dừng sạch cả hai tiến trình.

### Cách 3 — Chạy bằng Docker (Multi-Stage, Non-Root, Pre-warmed Cache)
```bash
docker build -t de10-sim .
docker run --rm -p 3001:3001 de10-sim
```

---

## 3.5. Triển khai Công khai (Railway / Fly.io / VPS Docker / Cloudflare Tunnel)

Hệ thống đã tích hợp sẵn các lớp bảo vệ chống quá tải, chống spam biên dịch và cách ly quyền hệ điều hành (`USER de10sim`, `trustProxy: true`, giới hạn `15` file / `256 KB` mã nguồn, chặn `$system` / `$fopen` / DPI) để mở link công khai an toàn trên máy chủ 2 GB RAM:

* **Railway / Render / Fly.io:** Chỉ cần đẩy repo lên GitHub và trỏ dịch vụ vào `Dockerfile` ở thư mục gốc. Container tự lắng nghe trên `0.0.0.0:$PORT`, kèm `HEALTHCHECK` tại `GET /api/health` và đã biên dịch sẵn `verilated.o` ngay trong bước build image để lượt biên dịch đầu tiên đạt tốc độ ~1.2 giây.
* **Cloudflare Tunnel (Tự host từ máy cá nhân / VPS Ubuntu):**
  ```bash
  npm start
  cloudflared tunnel --url http://localhost:3001
  ```
  *(Nhờ bật sẵn `trustProxy: true`, Fastify tự đọc đúng địa chỉ IP thật của từng người dùng qua header `X-Forwarded-For` để áp dụng Rate Limit và giới hạn số phiên theo IP).*

### Bảng Biến Môi trường (Environment Variables)

| Biến môi trường | Mặc định | Ý nghĩa |
| :--- | :---: | :--- |
| `HOST` | `0.0.0.0` | Địa chỉ lắng nghe của HTTP/WebSocket server |
| `PORT` | `3001` | Cổng lắng nghe (tự tương thích biến `$PORT` của Railway / Fly.io) |
| `MAX_CONCURRENT_COMPILES` | `2` | Số tiến trình Verilator / `g++` được phép biên dịch song song |
| `MAX_COMPILE_QUEUE` | `6` | Số yêu cầu chờ biên dịch tối đa trước khi trả ngay HTTP `503` |
| `MAX_ACTIVE_SESSIONS` | `20` | Tổng số tiến trình mô phỏng C++ chạy đồng thời trên toàn server |
| `MAX_SESSIONS_PER_IP` | `2` | Số phiên tối đa trên mỗi IP (vượt ngưỡng tự thu hồi phiên cũ nhất của IP đó) |
| `SESSION_IDLE_TIMEOUT_MS` | `600000` | Thời gian chờ không thao tác (10 phút) trước khi tự đóng WS & `SIGKILL` tiến trình |
| `COMPILE_RATE_LIMIT_PER_MIN` | `10` | Giới hạn lượt gọi `POST /api/compile` mỗi phút trên từng IP (vượt trả HTTP `429`) |
| `DISCOVER_RATE_LIMIT_PER_MIN` | `30` | Giới hạn lượt gọi `POST /api/discover` mỗi phút trên từng IP (vượt trả HTTP `429`) |
| `DE10_MAKE_JOBS` | `2` | Số nhân `g++` chạy song song trong mỗi lượt biên dịch (giữ laptop mát và êm) |
| `DE10_MAX_SPEED_DUTY` | `50` | Tỉ lệ % một nhân CPU tối đa khi chạy chế độ `Max Speed` (`10`..`100`) |
| `CORS_ORIGINS` | *(tự nhận cùng Host)* | Danh sách domain bổ sung cách nhau bởi dấu phẩy nếu tách riêng Frontend CDN |

---

## 4. Đặc tả Cực tính Phần cứng DE10-Standard

Hệ thống tuân thủ chính xác tuyệt đối mức logic vật lý trên bo mạch **Terasic DE10-Standard**:

| Thành phần | Tên cổng chuẩn (Auto-Map) | Độ rộng | Cực tính vật lý | Trạng thái nghỉ |
| :--- | :--- | :---: | :---: | :--- |
| **Xung nhịp hệ thống** | `CLOCK_50` *(hoặc `clk`)* | 1-bit Input | Sườn lên / Sườn xuống | `0` (`1 Hz` .. `Max Speed`) |
| **10 Công tắc gạt** | `SW[9:0]` *(hoặc `sw`)* | 10-bit Input | **Active-High** (`1` = Gạt lên, `0` = Gạt xuống) | `10'b0000000000` (`0x000`) |
| **4 Nút nhấn cơ** | `KEY[3:0]` *(hoặc `key`, `rst_n`)* | 4-bit Input | **Active-Low** (`0` = Đang nhấn giữ, `1` = Thả ra) | `4'b1111` (`0xF`) |
| **10 Đèn LED đơn đỏ** | `LEDR[9:0]` *(hoặc `ledr`, `led`)* | 10-bit Output | **Active-High** (`1` = Sáng đỏ, `0` = Tắt) | `10'b0000000000` (`0x000`) |
| **6 Đèn LED 7 đoạn** | `HEX5[6:0]` .. `HEX0[6:0]` | 6 × 7-bit Output | **Active-Low** (`0` = Thanh sáng, `1` = Thanh tắt; bit `[0]`=`a` .. `[6]`=`g`) | `7'b1111111` (`0x7F` - Tắt) |

---

## 5. Tính năng Nâng cao & Phím tắt

* **Chuyển nhanh nhiều bài Lab (`Top: Auto`):** Khi mở song song nhiều file bài tập (VD: `lab4tn2.sv`, `lab4tn5.sv`), chế độ `Auto` tự động chọn Top Module thuộc tab bạn đang mở, hoặc bạn có thể khóa cố định một module từ dropdown **Top**.
* **Pin & Param (`Pin Planner` + `Override Parameter`):**
  * Ghi đè nhanh tham số `parameter` (ví dụ hạ `DIVIDER = 50_000_000` xuống `10`) mà không cần sửa code gốc.
  * Ánh xạ tự do bất kỳ tên cổng tùy ý (`a`, `b`, `y_out`, ...) vào chân `SW`, `KEY`, `LEDR`, `HEX0..5` kèm chọn vị trí bit bắt đầu (`LSB`).
* **Randomize Init (`Rand Init`):** Khởi tạo ngẫu nhiên các thanh ghi chưa có nhánh reset (`--x-initial unique`) để bắt lỗi quên khởi tạo/reset giống chip FPGA thật.
* **Mini Waveform & Xuất `.vcd`:** Mở tab **Waveform** để quan sát dạng sóng 60 FPS trực tiếp bằng Canvas 2D (tự tắt thu mẫu khi đóng tab để tiết kiệm 100% CPU), hỗ trợ **Freeze** và xuất file **`.vcd`** chuẩn IEEE 1364 cho **GTKWave**.
* **Auto-Save:** Tự động lưu code và cấu hình vào `localStorage` của trình duyệt (bấm biểu tượng thùng rác trên thanh công cụ để khôi phục Workspace gốc).

### Bảng Phím tắt

| Phím tắt | Chức năng |
| :--- | :--- |
| **`F9`** hoặc **`Ctrl + Enter`** | Biên dịch & Nạp nhanh thiết kế hiện tại |
| **`Space`** *(ngoài vùng gõ code)* | Chạy tiếp (`Run`) / Tạm dừng (`Pause`) xung nhịp |
| **Giữ phím `1`, `2`, `3`, `4`** *(ngoài vùng gõ code)* | Nhấn giữ tương ứng nút **`KEY0`**, **`KEY1`**, **`KEY2`**, **`KEY3`** (Active-Low = `0`) |
| **Click vào dòng lỗi ở Diagnostics** | Tự chuyển tab và nhảy con trỏ tới đúng dòng/cột bị lỗi trong Monaco Editor |

---

## 6. Kiểm thử tự động

```bash
npm run typecheck   # Kiểm tra TypeScript Strict Mode (0 any) trên toàn bộ server + client
npm test            # Chạy toàn bộ Unit Test, Verilator Integration Test & 20x WebSocket Stress Test
```
