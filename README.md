# dartc-website

Web server tĩnh nhỏ gọn, có thống kê người truy cập và trang quản trị riêng.
Chạy được trên **Linux, macOS và Windows**, chỉ cần **Node.js**, không cần
`npm install` thư viện nào.

- Server HTTP thuần Node.js, phục vụ bất kỳ thư mục HTML nào
- Đếm lượt xem, khách, người đang xem; tự chèn badge vào trang
- Trang `/admin` bảo vệ bằng mật khẩu, console chỉ chạy lệnh trong allowlist
- Tự chạy nền và tự khởi động lại: systemd trên Linux, supervisor trên Windows/macOS
- Hỗ trợ Cloudflare Tunnel nếu muốn công khai ra Internet
- Không còn phụ thuộc bash, tmux hay python

## Yêu cầu

| Thành phần | Bắt buộc | Ghi chú |
| --- | --- | --- |
| Node.js >= 18.15 | Có | Khuyến nghị Node 20 hoặc 22 LTS |
| cloudflared | Không | Chỉ cần nếu công khai qua Cloudflare Tunnel |
| systemd | Không | Chỉ dùng để chạy nền trên Linux; nếu không có, chương trình tự chạy nền |

Kiểm tra phiên bản:

```bash
node --version
```

## Cài đặt

### Raspberry Pi (Raspberry Pi OS / Debian-based)

Áp dụng cho Raspberry Pi 3/4/5 (64-bit hoặc 32-bit). Cần Node.js >= 18.15.

**1) Cài Node.js (khuyến nghị Node 20 LTS):**

```bash
# Kiểm tra kiến trúc
uname -m   # aarch64 = 64-bit, armv7l = 32-bit

# Cài Node 20 qua NodeSource
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git

node --version
npm --version
```

> Nếu máy yếu hoặc không muốn dùng NodeSource, có thể dùng `nvm`:
> `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash` rồi `nvm install 20`.

**2) Tải mã nguồn và cài lệnh:**

```bash
git clone https://github.com/TienHuynh2890/dartc-website.git
cd dartc-website

# Cài lệnh dartc-website vào PATH (tạo lệnh global)
sudo npm install -g .

# Hoặc chạy trực tiếp không cần cài global
node bin/dartc-website start
```

**3) Chạy thử:**

```bash
dartc-website start
dartc-website status
```

Mở trình duyệt tại <http://<IP-cua-Pi>:8080> (nếu chạy với `HOST=0.0.0.0`) hoặc <http://127.0.0.1:8080> trên chính Pi.

**4) (Khuyến nghị) Chạy tự động khi khởi động bằng systemd:**

```bash
# tạo thư mục dữ liệu
sudo mkdir -p /var/lib/dartc
sudo chown $USER:$USER /var/lib/dartc

# cài service (sửa User/Group/WorkingDirectory/ExecStart cho đúng máy)
sudo cp deploy/dartc-website.service /etc/systemd/system/
sudo nano /etc/systemd/system/dartc-website.service
```

Sửa các dòng sau cho khớp user và đường dẫn trên Pi của bạn:

```ini
User=pi
Group=pi
WorkingDirectory=/home/pi/dartc-website
ExecStart=/usr/bin/node /home/pi/dartc-website/server.js
Environment=HOST=127.0.0.1
Environment=PORT=8080
Environment=STATE_DIR=/var/lib/dartc
```

Sau đó bật dịch vụ:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now dartc-website
sudo systemctl status dartc-website
```

Xem log:

```bash
journalctl -u dartc-website -f
# hoặc
dartc-website logs
```

**5) (Tùy chọn) Công khai ra Internet bằng Cloudflare Tunnel trên Pi:**

```bash
# Cài cloudflared cho ARM
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64.deb -o cloudflared.deb
# Pi 32-bit dùng: cloudflared-linux-arm.deb
sudo dpkg -i cloudflared.deb

cloudflared tunnel login
cloudflared tunnel create dartc
```

Tạo `cloudflared/config.yml` (xem mục Cloudflare Tunnel bên dưới), rồi cài service:

```bash
sudo cp deploy/dartc-tunnel.service /etc/systemd/system/
sudo nano /etc/systemd/system/dartc-tunnel.service   # sửa User/WorkingDirectory
sudo systemctl daemon-reload
sudo systemctl enable --now dartc-tunnel
```

### Linux (Ubuntu/Debian/Arch/Fedora...)

**1) Cài Node.js (>= 18.15):**

```bash
# Ubuntu/Debian
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Arch
sudo pacman -S nodejs npm git

# Fedora
sudo dnf install nodejs npm git
```

**2) Tải và cài:**

```bash
git clone https://github.com/TienHuynh2890/dartc-website.git
cd dartc-website

# Cách 1: cài lệnh dartc-website vào PATH
npm install -g .

# Cách 2: không cài global, chạy trực tiếp
node bin/dartc-website start
# hoặc
./run.sh start
```

Nếu `npm install -g .` báo lỗi quyền, dùng `sudo npm install -g .` hoặc cấu hình
npm prefix riêng:

```bash
mkdir -p ~/.npm-global
npm config set prefix '~/.npm-global'
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
npm install -g .
```

**3) Chạy nền tự động (systemd):** xem mục [Chạy nền và tự khởi động lại](#chạy-nền-và-tự-khởi-động-lại).

Mở trình duyệt tại <http://127.0.0.1:8080>.

### Windows (PowerShell)

**1) Cài Node.js:**

- Tải bản LTS tại <https://nodejs.org> và cài đặt (chọn “Add to PATH”).
- Hoặc dùng winget:

```powershell
winget install OpenJS.NodeJS.LTS
```

Kiểm tra (mở PowerShell mới):

```powershell
node --version
npm --version
```

**2) Tải và cài:**

```powershell
git clone https://github.com/TienHuynh2890/dartc-website.git
cd dartc-website

# Cài lệnh dartc-website (tạo file .cmd trong PATH của npm)
npm install -g .

dartc-website start
```

Nếu chưa muốn cài global:

```powershell
node bin\dartc-website start
# hoặc
.\dartc-website.cmd start
```

**3) Mở firewall nếu muốn máy khác trong LAN truy cập:**

```powershell
New-NetFirewallRule -DisplayName "dartc-website" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow
```

**4) Tự chạy khi đăng nhập:** xem mục [Windows](#windows) trong phần chạy nền.

Mở trình duyệt tại <http://127.0.0.1:8080>.

## Chạy nhanh

```bash
dartc-website start       # bật website
dartc-website status      # xem trạng thái
dartc-website logs        # xem log trực tiếp
dartc-website restart     # khởi động lại
dartc-website stop        # dừng
```

Mặc định server chỉ nghe trên `127.0.0.1:8080` nên không lộ ra mạng LAN.
Đổi cổng hoặc mở trong LAN bằng biến môi trường:

```bash
# Linux / macOS
PORT=9000 HOST=0.0.0.0 dartc-website start

# Windows PowerShell
$env:PORT=9000; $env:HOST="0.0.0.0"; dartc-website start
```

Khi dùng `HOST=0.0.0.0`, mở firewall cho cổng tương ứng nếu muốn máy khác truy cập.
Không nên mở trực tiếp ra Internet khi chưa có HTTPS/reverse proxy.

## Đổi thư mục HTML đang hiển thị

```bash
dartc-website run ~/myproject/portfolio
dartc-website run "C:\Users\me\my-site"
dartc-website run              # quay lại website mặc định public/
dartc-website site             # xem đang phục vụ thư mục nào
```

Quy tắc an toàn:

- Thư mục phải tồn tại; nên có `index.html` ở gốc.
- Không cho phục vụ thư mục hệ thống như `/`, `/etc`, ổ đĩa gốc `C:\`,
  `C:\Windows`, hoặc chính thư mục home.
- Không cho phục vụ `~/.ssh`, `~/.gnupg`, `~/.cloudflared`.
- Đường dẫn được lưu trong `.site-root`; server đọc lúc khởi động.
- Đổi xong website tự khởi động lại.

## Lệnh thường dùng

```text
dartc-website <lệnh> [tùy chọn]

Chạy website
  run [thư-mục]     phục vụ thư mục HTML (mặc định ./public)
  site              xem thư mục đang phục vụ
  start             bật website (và tunnel nếu bật TUNNEL=1)
  stop              tắt
  restart           khởi động lại
  status            trạng thái dịch vụ, cổng, thư mục dữ liệu
  logs [n]          xem log, mặc định 50 dòng

Người ra vào
  visitors          bảng số liệu một lần
  visitors -w       dashboard tự cập nhật mỗi 2 giây
  visitors -i       kèm địa chỉ IP (chỉ trên máy chủ)
  visitors -u       kèm User-Agent đầy đủ
  visitors --json   xuất JSON thô

Kiểm tra
  check             IP LAN + IPv4/IPv6 công khai của máy
  check <IP>        tra vị trí, nhà mạng, ASN, lượt truy cập của IP

Quản trị
  admin reset       tạo mật khẩu /admin mới (in ra một lần)
  admin status      xem đang bật/tắt
  admin on|off      bật/tắt trang /admin
  admin log         xem lệnh admin gần đây

Khác
  man               mở man page (Linux/macOS)
  -h, --help        trợ giúp
  -v, --version     phiên bản
```

## ESP32-C6 qua WiFi (không cần USB)

Board ESP32-C6 tự kết nối WiFi và báo về server, không cần cắm USB sau khi nạp.
Giao diện: <http://127.0.0.1:8080/wifi.html> hoặc
<https://dartc.site/wifi.html>.

Firmware: `esp32/dartc_wifi/dartc_wifi.ino`

```cpp
#define WIFI_SSID    "Cao Tien"
#define WIFI_PASS    "29092002"
#define SERVER_URL   "https://dartc.site"
#define DEVICE_TOKEN "dartc-c6-wifi-2026"
#define LED_BRIGHTNESS 64   // LED RGB onboard (0-255)
#define PIN_RELAY    4      // IN module relay (mức cao = đóng)
```

Nạp lần đầu bằng USB:

```bash
dartc-arduinoesp32sendbin add c6wifi ~/Projects/dartc-website/esp32/dartc_wifi --fqbn "esp32:esp32:esp32c6:CDCOnBoot=cdc"
dartc-arduinoesp32sendbin flash c6wifi
# hoặc chọn board đích bằng -d (c6, c3, wroom…)
dartc-arduinoesp32sendbin flash c6wifi -d c6
```

Board sẽ:

- Giữ long-poll tới 20 giây tại `/__dartc/wifi/wait`
- Server trả lệnh ngay khi có người bấm nút (không chờ nhịp 2 giây)
- Thực thi `ping`, `led`, `relay`, `pulse`, `off` rồi gửi `/__dartc/wifi/ack`

Server lưu danh sách thiết bị trong `data/esp32-wifi.json` (hoặc `STATE_DIR`),
tự đánh dấu offline sau 45 giây không có heartbeat.

### Bảo mật

- Token thiết bị lấy từ `DARTC_ESP_TOKEN` (mặc định `dartc-c6-wifi-2026`);
  firmware phải dùng cùng token.
- Trang điều khiển mặc định mở. Đặt `DARTC_WIFI_UI_TOKEN` để bắt buộc nhập mã
  trong ô “Mã điều khiển” trên `/wifi.html` trước khi xem/ra lệnh.
- Endpoint thiết bị (`beat`, `poll`, `ack`) luôn yêu cầu token thiết bị.
- Nếu mở qua `dartc.site`, Cloudflare Tunnel chuyển tiếp HTTPS; firmware dùng
  `WiFiClientSecure::setInsecure()` nên không cần nạp chứng chỉ.

Ví dụ chạy server có mã điều khiển:

```bash
DARTC_ESP_TOKEN="token-thiet-bi" DARTC_WIFI_UI_TOKEN="ma-cua-ban" dartc-website restart
```

## Người ra vào

Server tự đếm và lưu số liệu, đồng thời chèn badge nhỏ ở góc phải dưới của
**mọi trang HTML** (kể cả thư mục bạn tự trỏ vào). Badge hiện số người đang xem
và tổng lượt; bấm vào để xem chi tiết.

```bash
dartc-website visitors
dartc-website visitors -w
dartc-website visitors -w -i -u
dartc-website visitors --json
```

Số liệu gồm:

- **Đang xem**: số khách còn hoạt động trong 75 giây gần nhất (có heartbeat).
- **Tổng lượt xem**: số lần tải trang HTML.
- **Khách khác nhau**: theo cookie `dartc_vid` đặt 1 năm.
- **Gần đây**: giờ, đường dẫn, loại thiết bị.

Cookie chỉ chứa ID ngẫu nhiên, không có thông tin cá nhân.

Với `--ip`, địa chỉ được lấy từ header `CF-Connecting-IP` của Cloudflare nên là
IP thật của người xem. Endpoint IP chỉ phục vụ request gọi trực tiếp trên máy
chủ; ai gọi qua tên miền công khai sẽ nhận 403.

## Trang quản trị `/admin`

Trang quản trị tại <http://127.0.0.1:8080/admin> (hoặc tên miền của bạn),
bảo vệ bằng mật khẩu và chỉ chạy các lệnh nằm trong allowlist — không có shell
tự do.

```bash
dartc-website admin reset      # in mật khẩu mạnh ra một lần
dartc-website admin status
dartc-website admin off        # tạm tắt /admin
dartc-website admin on
dartc-website admin log
```

Mật khẩu chỉ được in một lần. Server chỉ lưu hash `scrypt`, không lưu plaintext.
Đăng nhập sai 5 lần trong 10 phút sẽ bị tạm khoá 15 phút.

Các lệnh được phép trong console:

| Lệnh | Việc |
| --- | --- |
| `help` | Danh sách lệnh |
| `status` | Trạng thái website + tunnel |
| `site` | Thư mục HTML đang phục vụ |
| `visitors [-i] [-u] [--json]` | Người ra vào |
| `check [IP]` | IP của máy / tra một IP |
| `logs [10-500]` | Log website + tunnel |
| `audit` | Lịch sử lệnh admin |
| `restart` | Khởi động lại web server (hỏi xác nhận) |
| `uptime`, `df`, `free`, `ip`, `net`, `ps`, `services`, `date`, `uname`, `whoami`, `temp` | Chẩn đoán máy |

Mỗi lệnh chạy có timeout 30 giây và giới hạn 200 KB đầu ra. Toàn bộ lệnh được
ghi vào `admin-audit.log` (JSON Lines).

## Dữ liệu lưu ở đâu?

Thư mục trạng thái được chọn theo thứ tự:

1. Biến môi trường `STATE_DIR`
2. `/var/lib/dartc` trên Linux nếu thư mục tồn tại và ghi được
   (giữ tương thích bản Raspberry Pi cũ)
3. `data/` trong thư mục dự án

Các file:

```text
visits.json          thống kê người ra vào
admin.json           hash mật khẩu + session secret (quyền 0600 trên Unix)
admin-audit.log      lịch sử lệnh admin
dartc-website.log    log server khi chạy nền không systemd
dartc-tunnel.log     log cloudflared khi chạy nền không systemd
*.pid                PID tiến trình do CLI quản lý
```

Đổi vị trí dữ liệu:

```bash
STATE_DIR=/duong/dan/moi dartc-website start
```

```powershell
$env:STATE_DIR="D:\dartc-data"; dartc-website start
```

## Chạy nền và tự khởi động lại

### Linux có systemd

Nếu đã cài unit `dartc-website.service`, CLI tự dùng systemd. Unit mẫu nằm trong
`deploy/`; sửa đường dẫn cho khớp máy của bạn rồi cài:

```bash
sudo install -Dm644 deploy/dartc-website.service /etc/systemd/system/dartc-website.service
sudo systemctl daemon-reload
sudo systemctl enable --now dartc-website
```

Unit mẫu dùng `STATE_DIR=/var/lib/dartc` và `Restart=on-failure`, nên khi bấm
`restart` trên trang admin server thoát mã 1 và được systemd chạy lại.

Nếu **không** có systemd, CLI tự chạy nền bằng tiến trình tách rời và supervisor
(`lib/supervisor.js`) tự khởi động lại server khi thoát bất thường.

Tắt hoàn toàn systemd cho một lần chạy:

```bash
DART_WEBSITE_NO_SYSTEMD=1 dartc-website start
```

### Windows

`dartc-website start` chạy nền và ghi log vào `data\dartc-website.log`.
`dartc-website stop` dừng cả cây tiến trình.

Muốn tự chạy khi đăng nhập Windows, tạo Task Scheduler:

1. Mở **Task Scheduler** → **Create Task**.
2. Trigger: **At log on**.
3. Action: **Start a program**
   - Program: `node.exe` (hoặc đường dẫn đầy đủ, ví dụ `C:\Program Files\nodejs\node.exe`)
   - Arguments: `"C:\duong\dan\dartc-website\bin\dartc-website" start`
4. Bỏ chọn “Stop the task if it runs longer than…”.
5. Chạy thử task.

Muốn chạy như Windows Service thật (không cần đăng nhập), dùng
[NSSM](https://nssm.cc/) hoặc `sc.exe` với một wrapper; hướng dẫn NSSM:

```powershell
nssm install dartc-website "C:\Program Files\nodejs\node.exe" "C:\duong\dan\dartc-website\server.js"
nssm set dartc-website AppDirectory "C:\duong\dan\dartc-website"
nssm set dartc-website AppEnvironmentExtra PORT=8080 STATE_DIR=C:\dartc-data
nssm start dartc-website
```

## Cloudflare Tunnel (tùy chọn)

Mặc định chương trình **không** mở tunnel. Để công khai ra Internet:

1. Cài `cloudflared` và tạo tunnel.
2. Tạo file cấu hình, ví dụ `cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL_UUID>
credentials-file: C:\Users\me\.cloudflared\<TUNNEL_UUID>.json

ingress:
  - hostname: example.com
    service: http://127.0.0.1:8080
  - hostname: www.example.com
    service: http://127.0.0.1:8080
  - service: http_status:404
```

3. Bật tunnel khi khởi động:

```bash
# Linux / macOS
TUNNEL=1 dartc-website start

# Windows PowerShell
$env:TUNNEL="1"; dartc-website start
```

CLI chỉ chạy `cloudflared` khi có biến `TUNNEL=1`, tìm thấy lệnh `cloudflared`,
và file cấu hình tồn tại. Đổi file cấu hình bằng `CLOUDFLARED_CONFIG`.

Trên Linux có systemd, tunnel được quản lý bởi unit `dartc-tunnel.service`
(xem `deploy/dartc-tunnel.service`).

## Raspberry Pi (bản gốc)

Mã nguồn này vẫn tương thích với cách chạy cũ trên Pi:

- Nếu `/var/lib/dartc` tồn tại và ghi được, dữ liệu cũ (`visits.json`,
  `admin.json`, audit log) được dùng tiếp.
- Nếu đã cài `/etc/systemd/system/dartc-website.service`, CLI tự dùng systemd.
- Các unit mẫu trong `deploy/` giữ nguyên tên `dartc-website` và `dartc-tunnel`.

Chỉ cần thay code cũ bằng bản mới rồi `dartc-website restart`.

## Cấu trúc dự án

```text
dartc-website/
├── bin/dartc-website       # CLI (Node.js, chạy mọi hệ điều hành)
├── lib/
│   ├── admin.js            # trang /admin: đăng nhập + console allowlist
│   ├── admin-pass.js       # tạo/đổi mật khẩu admin
│   ├── admin-app.css       # giao diện trang admin
│   ├── config.js           # đường dẫn, cổng, thư mục dữ liệu
│   ├── manager.js          # start/stop/status/logs đa nền tảng
│   ├── supervisor.js       # tự khởi động lại server khi không có systemd
│   └── watch.js            # dashboard visitors -w
├── public/                 # website mặc định
├── man/                    # man page (Linux/macOS)
├── completions/            # bash completion (Linux/macOS)
├── cloudflared/config.yml  # cấu hình tunnel mẫu
├── deploy/                 # unit systemd mẫu
├── server.js               # web server tĩnh + thống kê
├── run.sh                  # wrapper tiện dụng cho Linux/macOS
├── dartc-website.cmd       # wrapper tiện dụng cho Windows
└── package.json
```

## Xử lý sự cố

**`dartc-website: command not found` / `not recognized`**

Chưa cài global. Chạy `node bin/dartc-website` (Linux/macOS) hoặc
`node bin\dartc-website` (Windows), hoặc `npm install -g .`.

**Cổng 8080 đang bị chiếm**

```bash
PORT=9000 dartc-website start
```

```powershell
$env:PORT=9000; dartc-website start
```

**Trang `/admin` trả 404**

Trang admin đang tắt hoặc chưa tạo mật khẩu. Chạy `dartc-website admin reset`
rồi `dartc-website admin on`.

**Windows không truy cập được từ máy khác**

Đang nghe `127.0.0.1`. Đặt `HOST=0.0.0.0` và mở Windows Defender Firewall cho
cổng đó.

**Không thấy log**

- Có systemd: `dartc-website logs` dùng `journalctl`.
- Không có systemd: xem `data/dartc-website.log` và `data/dartc-tunnel.log`.

## Bảo mật

- Server mặc định chỉ nghe loopback.
- `/admin` yêu cầu mật khẩu; mật khẩu lưu dạng hash `scrypt`.
- Console admin không có shell tự do; mọi lệnh nằm trong allowlist.
- Không phục vụ thư mục hệ thống hoặc thư mục chứa khoá SSH.
- Nếu công khai qua tunnel, nên bật Cloudflare Access hoặc ít nhất đặt mật khẩu
  admin mạnh và không chia sẻ URL `/admin`.

## Giấy phép

Dự án cá nhân, không cấp phép tái sử dụng thương mại. Xem `package.json`
(`UNLICENSED`).
