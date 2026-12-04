#!/usr/bin/env bash
#
# Wrapper tương thích cho người quen dùng ./run.sh trên Linux/macOS.
# Toàn bộ logic nằm trong bin/dartc-website (Node.js), chạy được cả Windows.
#
#   ./run.sh            khởi động website
#   ./run.sh stop       dừng
#   ./run.sh restart    khởi động lại
#   ./run.sh status     xem trạng thái
#   ./run.sh logs       xem log
#
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Thiếu Node.js (>= 18). Cài từ https://nodejs.org rồi chạy lại." >&2
  exit 1
fi

if [[ $# -eq 0 ]]; then
  set -- start
fi

exec node "$APP_DIR/bin/dartc-website" "$@"
