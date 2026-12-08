#!/usr/bin/env python3
"""
Bidirectional serial bridge for dartc-website.

- Đọc serial từ ESP32, in ra stdout từng dòng JSON/text.
- Đọc stdin (từng dòng) và ghi ra serial.
- In sự kiện JSON ra stdout: {"type":"bridge",...}

Chạy trên Linux/macOS bằng termios (stdlib). Windows: cần pyserial.
"""
import argparse
import json
import os
import select
import sys
import time

try:
    import termios
    import tty
except Exception:
    termios = None
    tty = None

try:
    import serial  # type: ignore
except Exception:
    serial = None


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def open_termios(port, baud):
    import fcntl
    import struct

    fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    attrs = termios.tcgetattr(fd)
    attrs[0] = 0  # iflag
    attrs[1] = 0  # oflag
    attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    attrs[2] &= ~termios.CRTSCTS
    attrs[2] &= ~termios.HUPCL
    attrs[3] = 0  # lflag
    speed = getattr(termios, f"B{baud}", None)
    if speed is None:
        # fallback: set via cfsetispeed/ospeed if available
        raise ValueError(f"Unsupported baud: {baud}")
    attrs[4] = speed
    attrs[5] = speed
    cc = attrs[6]
    cc[termios.VMIN] = 0
    cc[termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)

    # Keep DTR/RTS deasserted to avoid auto-reset on some boards.
    for flag, on in ((termios.TIOCM_DTR, True), (termios.TIOCM_RTS, True)):
        try:
            op = termios.TIOCMBIS if on else termios.TIOCMBIC
            fcntl.ioctl(fd, op, struct.pack("I", flag))
        except Exception:
            pass

    termios.tcflush(fd, termios.TCIOFLUSH)
    return fd


def run_termios(port, baud):
    fd = open_termios(port, baud)
    emit({"type": "bridge", "event": "open", "port": port, "baud": baud})
    buf = b""
    try:
        while True:
            r, _, _ = select.select([fd, sys.stdin.buffer], [], [], 1.0)
            if fd in r:
                try:
                    data = os.read(fd, 4096)
                except BlockingIOError:
                    data = b""
                except OSError as e:
                    emit({"type": "bridge", "event": "error", "message": str(e)})
                    break
                if data:
                    buf += data
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        text = line.decode("utf-8", errors="replace").rstrip("\r")
                        if not text:
                            continue
                        try:
                            obj = json.loads(text)
                            if isinstance(obj, dict):
                                obj.setdefault("_raw", text)
                                sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
                            else:
                                sys.stdout.write(json.dumps({"type": "serial", "data": obj, "_raw": text}, ensure_ascii=False) + "\n")
                        except Exception:
                            sys.stdout.write(json.dumps({"type": "serial", "text": text}, ensure_ascii=False) + "\n")
                        sys.stdout.flush()
            if sys.stdin.buffer in r:
                line = sys.stdin.buffer.readline()
                if not line:
                    break
                line = line.strip()
                if not line:
                    continue
                try:
                    # Validate it's JSON; forward as-is plus newline.
                    json.loads(line.decode("utf-8", errors="replace"))
                    os.write(fd, line + b"\n")
                except Exception:
                    # forward raw text
                    os.write(fd, line + b"\n")
    finally:
        try:
            os.close(fd)
        except Exception:
            pass
        emit({"type": "bridge", "event": "closed", "port": port})


def run_pyserial(port, baud):
    ser = serial.Serial(port, baudrate=baud, timeout=1)
    emit({"type": "bridge", "event": "open", "port": port, "baud": baud})
    try:
        while True:
            if ser.in_waiting:
                line = ser.readline().decode("utf-8", errors="replace").rstrip("\r\n")
                if line:
                    try:
                        obj = json.loads(line)
                        if isinstance(obj, dict):
                            obj.setdefault("_raw", line)
                            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
                        else:
                            sys.stdout.write(json.dumps({"type": "serial", "data": obj, "_raw": line}, ensure_ascii=False) + "\n")
                    except Exception:
                        sys.stdout.write(json.dumps({"type": "serial", "text": line}, ensure_ascii=False) + "\n")
                    sys.stdout.flush()
            r, _, _ = select.select([sys.stdin.buffer], [], [], 0.05)
            if r:
                line = sys.stdin.buffer.readline()
                if not line:
                    break
                line = line.strip()
                if line:
                    ser.write(line + b"\n")
    finally:
        try:
            ser.close()
        except Exception:
            pass
        emit({"type": "bridge", "event": "closed", "port": port})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", required=True)
    ap.add_argument("--baud", type=int, default=115200)
    args = ap.parse_args()

    if termios is not None:
        run_termios(args.port, args.baud)
    elif serial is not None:
        run_pyserial(args.port, args.baud)
    else:
        emit({"type": "bridge", "event": "error", "message": "No termios/pyserial available"})
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as e:
        emit({"type": "bridge", "event": "error", "message": str(e)})
        sys.exit(1)
