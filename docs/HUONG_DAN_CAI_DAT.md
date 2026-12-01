# Hướng dẫn cài đặt & sử dụng DE10-Standard Studio (`de10-sim`)

Tài liệu này dành cho người mới nhận link repo **https://github.com/uthonus/de10-sim.git** và muốn tự chạy trình mô phỏng kit **Terasic DE10-Standard** trên máy của mình.

---

## Mục lục

1. [Tổng quan & yêu cầu môi trường](#1-tổng-quan--yêu-cầu-môi-trường)
2. [Bước 1 — Tải mã nguồn](#2-bước-1--tải-mã-nguồn)
3. [Bước 2 — Cài đặt & chạy](#3-bước-2--cài-đặt--chạy)
   - [Luồng A: Docker Desktop](#luồng-a--docker-desktop)
   - [Luồng B: Ubuntu / WSL](#luồng-b--ubuntu--wsl)
4. [Bước 3 — Sử dụng cơ bản trên web](#4-bước-3--sử-dụng-cơ-bản-trên-web)
5. [Xử lý lỗi thường gặp](#5-xử-lý-lỗi-thường-gặp-troubleshooting)
6. [Cập nhật phiên bản mới](#6-cập-nhật-phiên-bản-mới)

---

## 1. Tổng quan & yêu cầu môi trường

`de10-sim` gồm 2 phần:

| Thành phần | Vai trò |
| :--- | :--- |
| **Giao diện web** (React + Monaco Editor) | Mở bằng trình duyệt tại **http://localhost:3001**: viết code, xem bo mạch DE10, gạt `SW`, nhấn `KEY`, xem LED / HEX / Waveform. |
| **Backend mô phỏng** (Node.js + **Verilator** + **g++**) | Dịch code Verilog/SystemVerilog sang C++, biên dịch thành chương trình chạy thật và truyền trạng thái chân về trình duyệt 60 khung hình/giây. |

Backend cần các công cụ **chỉ có trên Linux** (`verilator`, `g++`, `make`). Vì vậy:

> [!IMPORTANT]
> Trên **Windows**, **không** chạy dự án trực tiếp trong **CMD** hoặc **PowerShell**. Hãy chọn 1 trong 2 cách:
> - **Luồng A — Docker Desktop**: dễ nhất, không cần cài Verilator / Node.js.
> - **Luồng B — Ubuntu (WSL2)**: chạy trong terminal Ubuntu, phù hợp nếu bạn muốn sửa code dự án.
>
> Trên **Ubuntu / Linux** gốc: dùng Luồng B trực tiếp. Trên **macOS**: dùng Luồng A (Docker Desktop).

**Yêu cầu tối thiểu:** RAM 4 GB, ~3 GB ổ trống (Docker image hoặc công cụ biên dịch), trình duyệt Chrome / Edge / Firefox bản mới.

### Cài WSL2 Ubuntu trên Windows (nếu chưa có)

Mở **PowerShell bằng quyền Administrator** và chạy:

```powershell
wsl --install -d Ubuntu
```

Khởi động lại máy, mở ứng dụng **Ubuntu** từ Start Menu, tạo username/password. Từ đây mọi lệnh của Luồng B đều gõ **trong cửa sổ Ubuntu này**.

---

## 2. Bước 1 — Tải mã nguồn

Mở terminal (**Ubuntu/WSL** cho Luồng B; với Luồng A có thể dùng Ubuntu, Git Bash hoặc PowerShell):

```bash
git clone https://github.com/uthonus/de10-sim.git
cd de10-sim
```

> [!TIP]
> Với WSL, nên clone vào **thư mục nhà của Ubuntu** (ví dụ `~/de10-sim`) thay vì `/mnt/c/...`. Đọc/ghi file trên ổ `C:` qua WSL chậm hơn nhiều, làm thời gian biên dịch tăng rõ rệt.
>
> ```bash
> cd ~
> git clone https://github.com/uthonus/de10-sim.git
> cd de10-sim
> ```

### Kiểm tra đã đứng đúng thư mục

```bash
pwd
ls
```

Kết quả `ls` **phải** thấy các mục sau:

```text
Dockerfile  README.md  client  docs  package.json  scripts  server
```

Nếu không thấy `package.json`, bạn đang đứng sai thư mục → mọi lệnh `npm` sẽ báo lỗi `ENOENT` (xem [mục 5](#5-xử-lý-lỗi-thường-gặp-troubleshooting)).

---

## 3. Bước 2 — Cài đặt & chạy

### Luồng A — Docker Desktop

**1. Cài Docker Desktop** tại https://www.docker.com/products/docker-desktop/ (Windows cần bật tùy chọn *Use WSL 2 based engine*). Mở Docker Desktop và đợi trạng thái **Engine running**.

Kiểm tra:

```bash
docker --version
```

**2. Build image** (tại thư mục `de10-sim`, lần đầu mất khoảng 5–10 phút để tải Verilator, GCC, Node.js):

```bash
docker build -t de10-sim .
```

**3. Chạy container lần đầu** (đặt tên `de10-sim` để các lần sau bật lại dễ dàng):

```bash
docker run -d --name de10-sim -p 3001:3001 de10-sim
```

**4. Kiểm tra container đang chạy:**

```bash
docker ps
```

Thấy dòng có `de10-sim` với cột `PORTS` là `0.0.0.0:3001->3001/tcp` và `STATUS` là `Up ... (healthy)` là thành công. Mở trình duyệt: **http://localhost:3001**

**5. Các lần sau:**

| Việc cần làm | Lệnh |
| :--- | :--- |
| Bật lại container đã tạo | `docker start de10-sim` |
| Tắt container | `docker stop de10-sim` |
| Xem log khi có lỗi | `docker logs -f de10-sim` |
| Xóa container (để chạy lại từ image) | `docker rm -f de10-sim` |

> [!NOTE]
> Lệnh `docker run` **chỉ dùng lần đầu**. Chạy `docker run --name de10-sim ...` lần thứ hai sẽ báo lỗi *container name already in use* — khi đó dùng `docker start de10-sim`.

---

### Luồng B — Ubuntu / WSL

Mọi lệnh dưới đây gõ trong **terminal Ubuntu**.

**1. Cài công cụ biên dịch phần cứng** (`verilator`, `g++`, `make`, `ccache`):

```bash
sudo apt update
sudo apt install -y build-essential verilator ccache psmisc curl git
```

Kiểm tra:

```bash
verilator --version   # cần Verilator 5.x trở lên
g++ --version
make --version
```

> [!WARNING]
> Cần **Verilator ≥ 5.0**. Ubuntu 24.04 trở lên có sẵn bản 5.x qua `apt`. Ubuntu 22.04 chỉ có Verilator 4.x — hãy nâng cấp lên Ubuntu 24.04 hoặc dùng Luồng A (Docker).

**2. Kiểm tra Node.js (cần ≥ 20):**

```bash
node -v
```

Nếu báo `command not found` hoặc phiên bản dưới `v20`, cài Node.js 22 LTS vào thư mục người dùng (không cần `sudo`) bằng script có sẵn:

```bash
bash ./scripts/install-node-user.sh
source ~/.profile
node -v      # phải hiện v22.x.x
```

**3. Cài thư viện (dependencies) cho `server/` và `client/`:**

```bash
npm --prefix server install
npm --prefix client install
```

**4. Chạy ứng dụng:**

```bash
npm start
```

Lần đầu, `npm start` sẽ tự build giao diện + backend (1–2 phút). Khi thấy:

```text
================================================================
  DE10-Standard Web Simulator sẵn sàng tại:
  -> http://localhost:3001
================================================================
```

mở trình duyệt Windows/Linux tại **http://localhost:3001**. Nhấn `Ctrl + C` trong terminal để tắt.

**5. Kiểm tra cổng 3001** (mở thêm một terminal Ubuntu khác):

```bash
ss -ltnp | grep 3001
curl http://localhost:3001/api/health
```

Kết quả `curl` dạng `{"ok":true,"verilatorVersion":"Verilator 5.x ...", ...}` nghĩa là backend đã sẵn sàng.

> [!TIP]
> Muốn ép build lại toàn bộ (sau khi sửa code dự án): `bash ./scripts/start.sh --build`.
> Chế độ phát triển có hot-reload: `npm run dev`, rồi mở **http://localhost:5173**.

---

## 4. Bước 3 — Sử dụng cơ bản trên web

Giao diện chia đôi: **bên trái** là trình soạn thảo code + bảng log, **bên phải** là bo mạch DE10-Standard + bảng **Pin State Monitor**.

### 4.1. Nạp hoặc viết file `.sv`

- **Bài mẫu:** chọn trong dropdown ở góc trái thanh công cụ (ALU / trị tuyệt đối, bộ đếm LED 7 đoạn 1 Hz, máy trạng thái FSM).
- **Mở file có sẵn:** bấm **Mở file** phía trên editor để chọn file `.sv` / `.v` từ máy tính (chọn được nhiều file).
- **Tạo file mới:** bấm **+ File mới**, đặt tên có đuôi `.sv`, `.v`, `.svh` hoặc `.vh`.
- **Lưu về máy:** bấm **Tải xuống**. Code cũng được **tự động lưu** vào trình duyệt (`localStorage`).
- **Top module:** dropdown **Top** mặc định là `Auto` — tự chọn module trong tab đang mở. Có thể khóa cố định một module khi mở nhiều bài lab cùng lúc.

**Tên cổng chuẩn được tự nối chân (Auto-Map):** `CLOCK_50`, `SW[9:0]`, `KEY[3:0]`, `LEDR[9:0]`, `HEX0`…`HEX5` (mỗi HEX `[6:0]`). Ví dụ khung module:

```systemverilog
module my_lab (
  input  logic       CLOCK_50,
  input  logic [9:0] SW,
  input  logic [3:0] KEY,
  output logic [9:0] LEDR,
  output logic [6:0] HEX0
);
  assign LEDR = SW;
  assign HEX0 = 7'b1000000;   // hiển thị số 0 (Active-Low)
endmodule
```

### 4.2. Cấu hình **Pin & Param**

Bấm nút **Pin & Param** trên thanh công cụ:

- **Ánh xạ chân:** nếu cổng đặt tên tùy ý (`a`, `b`, `y_out`, …), chọn chân DE10 tương ứng trong dropdown (`SW`, `KEY`, `LEDR`, `HEX0..5`, `CLOCK_50`). Cực tính **Active-High / Active-Low** được ghi rõ cạnh từng chân.
- **Bit bắt đầu (LSB):** chọn vị trí bit bắt đầu. Ví dụ cổng `b[3:0]` nối vào `SW` với LSB = `4` → `b` nhận `SW[7:4]`.
- **Khôi phục Auto-Map:** trả mọi chân về ánh xạ tự động theo tên chuẩn.
- **Ghi đè `parameter`:** danh sách `parameter` của Top module hiện sẵn (ví dụ `DIVIDER = 50_000_000`); nhập giá trị nhỏ (như `10`) để bộ đếm/FSM chạy nhanh khi mô phỏng mà **không cần sửa code gốc**.

### 4.3. Biên dịch

Bấm **Biên dịch** hoặc nhấn **`F9`** (hay **`Ctrl + Enter`**).

- Thành công: thanh trạng thái hiện `Top: <tên_module> • <thời gian> ms`.
- Lỗi/cảnh báo hiện ở tab **Diagnostics** — **click vào dòng lỗi** để nhảy đến đúng dòng/cột trong editor.
- `$display` hiện ở tab **Console**.
- **Rand Init:** bật để khởi tạo thanh ghi ngẫu nhiên, giúp phát hiện lỗi quên reset giống chip thật.

### 4.4. Điều khiển `SW`, `KEY`, `CLK`

| Thành phần | Cách điều khiển | Cực tính |
| :--- | :--- | :--- |
| `SW9`…`SW0` | Click vào công tắc để gạt lên (`1`) / xuống (`0`) | Active-High |
| `KEY3`…`KEY0` | Giữ chuột lên nút, hoặc **giữ phím `1`–`4`** (= `KEY0`–`KEY3`) | **Active-Low**: nhấn = `0`, thả = `1` |
| `CLOCK_50` | Chọn tốc độ ở ô `CLOCK_50` (từ `1 Hz` tới tối đa); **Chạy / Tạm dừng** bằng nút hoặc phím **`Space`**; **Bước đơn** để nhích 1 chu kỳ | — |
| Reset mô hình | Bấm **Reset cứng** để đưa mạch về trạng thái vừa cấp nguồn | — |
| `LEDR9`…`LEDR0` | Chỉ hiển thị | Active-High: `1` = sáng |
| `HEX5`…`HEX0` | Chỉ hiển thị (bit `[0]` = thanh `a` … `[6]` = thanh `g`) | **Active-Low**: `0` = thanh sáng |

> [!NOTE]
> Phím tắt `Space` và `1`–`4` chỉ hoạt động khi con trỏ **không** nằm trong vùng gõ code. Click ra vùng bo mạch trước khi dùng.

### 4.5. Xem **Waveform** và xuất `.vcd`

1. Mở tab **Waveform** ở bảng phía dưới editor (chỉ ghi mẫu khi tab này đang mở).
2. Bấm **Freeze** để dừng hình quan sát, **Tiếp tục thu** để chạy tiếp, **Xóa sóng** để xóa dữ liệu.
3. Bấm **Xuất .vcd** để tải file chuẩn IEEE 1364, mở bằng **GTKWave** hoặc **Surfer**.

---

## 5. Xử lý lỗi thường gặp (Troubleshooting)

### `npm error enoent Could not read package.json`

```text
npm error path /mnt/c/Users/.../package.json
npm error enoent Could not read package.json: Error: ENOENT: no such file or directory
```

**Nguyên nhân:** chạy `npm` ở **sai thư mục** (không phải thư mục gốc `de10-sim`).
**Cách sửa:**

```bash
cd ~/de10-sim        # hoặc đường dẫn bạn đã clone
ls package.json      # phải thấy file này
npm start
```

### Thiếu `verilator` / `g++` / `make`

Triệu chứng: `verilator: command not found`, `g++: not found`, hoặc web báo biên dịch thất bại ngay lập tức, `/api/health` không có `verilatorVersion`.

```bash
sudo apt update
sudo apt install -y build-essential verilator ccache
verilator --version
```

Nếu Verilator < 5.0 → nâng cấp Ubuntu 24.04 hoặc chuyển sang Docker (Luồng A).

### `node: command not found` hoặc Node < 20

```bash
bash ./scripts/install-node-user.sh
source ~/.profile
node -v
```

### Trùng cổng `3001` (`EADDRINUSE`)

- **Luồng B:** `npm start` tự giải phóng cổng 3001 trước khi chạy. Nếu vẫn lỗi:

  ```bash
  sudo fuser -k 3001/tcp
  # hoặc chạy ở cổng khác:
  PORT=3002 npm start      # mở http://localhost:3002
  ```

- **Luồng A:** đổi cổng phía máy host:

  ```bash
  docker rm -f de10-sim
  docker run -d --name de10-sim -p 3002:3001 de10-sim   # mở http://localhost:3002
  ```

- Kiểm tra tiến trình nào giữ cổng: `ss -ltnp | grep 3001` (Ubuntu) hoặc `netstat -ano | findstr 3001` (PowerShell).

### Không vào được `http://localhost:3001` (`ERR_CONNECTION_REFUSED`)

1. **Server chưa chạy hoặc đã tắt** — terminal chạy `npm start` phải vẫn đang mở (không nhấn `Ctrl + C`, không đóng cửa sổ). Với Docker: `docker ps` phải thấy `de10-sim` ở trạng thái `Up`.
2. **Mở nhầm cổng** — `npm start` / Docker dùng **3001**; chỉ `npm run dev` mới dùng **5173**.
3. **Kiểm tra backend:** `curl http://localhost:3001/api/health`.
4. **WSL không chuyển tiếp `localhost`** sang Windows: tắt hẳn WSL rồi mở lại:

   ```powershell
   wsl --shutdown
   ```

   Hoặc lấy IP của WSL bằng `hostname -I` (trong Ubuntu) và mở `http://<IP>:3001`.
5. **Docker Desktop chưa bật Engine** — mở Docker Desktop và đợi trạng thái *Engine running*.

### Biên dịch rất chậm hoặc báo hết thời gian (timeout)

Thường do dự án nằm trên `/mnt/c/...` trong WSL. Hãy clone lại vào `~/de10-sim` (thư mục nhà Ubuntu).

### Báo "Bạn biên dịch quá nhanh…" (HTTP 429)

Server giới hạn 10 lượt biên dịch/phút/người dùng. Đợi hết số giây đếm ngược trên màn hình rồi bấm lại.

### "Phiên mô phỏng đã tạm ngắt do hết thời gian chờ"

Sau 10 phút không thao tác, phiên tự đóng để giải phóng tài nguyên. Bấm **Kết nối & Chạy lại**.

---

## 6. Cập nhật phiên bản mới

Tại thư mục `de10-sim`:

```bash
git pull origin main
```

**Luồng A — Docker:** build lại image và tạo lại container:

```bash
docker build -t de10-sim .
docker rm -f de10-sim
docker run -d --name de10-sim -p 3001:3001 de10-sim
```

**Luồng B — Ubuntu/WSL:** cập nhật thư viện và ép build lại:

```bash
npm --prefix server install
npm --prefix client install
bash ./scripts/start.sh --build
```

> [!TIP]
> Nếu bạn đã sửa file trong repo và `git pull` báo xung đột, lưu tạm thay đổi bằng `git stash`, chạy `git pull`, rồi `git stash pop`. Code bạn viết trên giao diện web được lưu trong trình duyệt, **không** bị ảnh hưởng khi cập nhật.
