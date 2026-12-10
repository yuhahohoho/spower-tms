#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PC에서 홈페이지 실행: 10분마다 TMS를 수집하면서 http://127.0.0.1:8765 로 보여준다

당사 수열량은 공개 대상이 아니므로 이 폴더 밖(상위 폴더의 당사수열_비공개)에서 읽어 이 PC 화면에만 보여준다.
"""
import csv
import functools
import http.server
import json
import sys
import threading
import time
import webbrowser

import build_data
import collect_tms
from tms_common import ROOT

PORT = 8765
INTERVAL_SEC = 600
RECEIPTS_CSV = ROOT.parent / "당사수열_비공개" / "actual_receipts.csv"


def load_receipts() -> list:
    if not RECEIPTS_CSV.exists():
        return []
    with RECEIPTS_CSV.open("r", encoding="utf-8-sig", newline="") as f:
        return [{"date": r["date"].split("(")[0].strip(), "gcal": round(float(r["gcal"]))}
                for r in csv.DictReader(f) if r.get("date") and r.get("gcal")]


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] != "/private/receipts.json":
            return super().do_GET()
        if self.headers.get("Host", "").split(":")[0] not in ("localhost", "127.0.0.1"):
            return self.send_error(403)
        body = json.dumps(load_receipts(), ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(http.server.ThreadingHTTPServer):
    allow_reuse_address = False   # Windows에서 True면 같은 포트로 두 번 실행되어 중복 수집됨


def loop():
    while True:
        try:
            collect_tms.collect()
            build_data.build()
        except Exception as e:  # 한 번 실패해도 다음 주기에 계속
            print(f"[오류] {e}")
        time.sleep(INTERVAL_SEC)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", line_buffering=True)
    url = f"http://127.0.0.1:{PORT}/"
    open_browser = "--no-browser" not in sys.argv
    try:
        server = Server(("127.0.0.1", PORT), functools.partial(Handler, directory=str(ROOT)))
    except OSError:
        print(f"이미 실행 중이거나 {PORT} 포트를 다른 프로그램이 쓰고 있습니다. {url}")
        if open_browser:
            webbrowser.open(url)
        return
    threading.Thread(target=loop, daemon=True).start()
    print(f"홈페이지: {url}  (이 창을 닫으면 수집도 멈춥니다)")
    if open_browser:
        threading.Timer(4, webbrowser.open, [url]).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
