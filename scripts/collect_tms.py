#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
㈜에스파워 굴뚝 TMS 수집기 (공공데이터포털 · 한국환경공단 CleanSYS)

API는 '가장 최근 측정값'만 주고 과거 조회는 지원하지 않는다.
그래서 주기적으로 받아 data/tms/YYYY-MM.csv 에 계속 쌓는다. (같은 측정시각은 중복 저장하지 않음)

인증키 위치 (앞에서부터 먼저 찾은 것을 사용)
  1) 환경변수 TMS_API_KEY            <- GitHub Actions (저장소 Secrets)
  2) 이 폴더의 상위 폴더 tms_api_key.txt
  3) 상위 폴더의 spower-tms-deploy-v5/api_key.txt  (기존 보관 위치)
※ 이 폴더 안에는 인증키를 두지 않는다. 폴더째 GitHub에 올리면 키가 공개되기 때문.
"""
import json
import os
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta

from tms_common import ROOT, STACKS, classify, load_rows, now_kst, save_month

API_URL = "https://apis.data.go.kr/B552584/cleansys/rltmMesureResult"
COMPANY = "에스파워"
RETRY_WAIT = (5, 15)                      # 실패 시 재시도 간격(초)
ALERT_AFTER = timedelta(hours=6)          # 이 시간 넘게 새 값이 없으면 실패로 처리(알림)


class ConfigError(Exception):
    """재시도해도 해결되지 않는 오류 (인증키 등)"""


def load_api_key() -> str:
    key = os.environ.get("TMS_API_KEY", "").strip()
    if key:
        return key
    for path in (ROOT.parent / "tms_api_key.txt",
                 ROOT.parent / "spower-tms-deploy-v5" / "api_key.txt"):
        if path.exists():
            key = path.read_text(encoding="utf-8-sig").strip()
            if key:
                return key
    raise ConfigError("인증키가 없습니다. GitHub: Settings > Secrets > Actions에 TMS_API_KEY 등록 / "
                      "PC: 상위 폴더에 tms_api_key.txt 저장")


def company_name(name) -> str:
    """'㈜에스파워', '(주)에스파워', '에스파워(주)' -> '에스파워'. ('디에스파워㈜'는 다른 회사이므로 걸러짐)"""
    s = unicodedata.normalize("NFKC", str(name or ""))
    return s.replace("(주)", "").replace("주식회사", "").replace(" ", "")


def request_items(api_key: str) -> list:
    query = urllib.parse.urlencode({
        "serviceKey": api_key, "areaNm": "경기도", "factManageNm": COMPANY,
        "type": "json", "pageNo": 1, "numOfRows": 100,
    })
    try:
        with urllib.request.urlopen(f"{API_URL}?{query}", timeout=30) as resp:
            text = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise ConfigError(f"인증키가 거부되었습니다 (HTTP {e.code})") from None
        raise RuntimeError(f"서버 오류 HTTP {e.code}") from None
    try:
        res = json.loads(text)["response"]
    except (ValueError, KeyError):
        if "KEY" in text.upper():
            raise ConfigError("인증키 오류 응답을 받았습니다. 공공데이터포털에서 활용신청 상태를 확인하세요.") from None
        raise RuntimeError("API 응답 형식이 예상과 다릅니다") from None
    code = str(res.get("header", {}).get("resultCode", "0"))
    if code not in ("0", "00"):
        raise RuntimeError(f"API 오류 code={code} {res['header'].get('resultMsg', '')}")
    items = res.get("body", {}).get("items") or []
    if isinstance(items, dict):
        items = items.get("item") or []
    return [items] if isinstance(items, dict) else items


def fetch() -> list:
    """API를 호출해 에스파워 1·2호기 행만 반환. 일시적 오류는 재시도"""
    api_key = load_api_key()
    error = None
    for wait in (*RETRY_WAIT, None):
        try:
            items = request_items(api_key)
            break
        except ConfigError:
            raise
        except Exception as e:  # 시간초과·연결끊김 등
            error = e
            if wait is not None:
                time.sleep(wait)
    else:
        raise RuntimeError(f"{len(RETRY_WAIT) + 1}회 시도 모두 실패: {error}")

    stamp = now_kst().strftime("%Y-%m-%d %H:%M")
    rows = []
    for it in items:
        if company_name(it.get("fact_manage_nm")) != COMPANY:
            continue
        stack = str(it.get("stack_code", "")).strip().lstrip("0")
        if stack not in STACKS:
            continue
        dt = datetime.strptime(str(it["mesure_dt"]).strip()[:16], "%Y-%m-%d %H:%M")
        raw = it.get("nox_mesure_value")
        status, ppm = classify(raw)
        rows.append({
            "mesure_dt": dt.strftime("%Y-%m-%d %H:%M"), "stack_code": stack, "status": status,
            "nox_ppm": "" if ppm is None else f"{ppm:g}",
            "raw_value": "" if raw is None else str(raw).strip(), "collected_at": stamp,
        })
    if not rows:
        raise RuntimeError("응답에 ㈜에스파워 배출구가 없습니다")
    return rows


def merge(new_rows: list) -> list:
    """새 측정값만 저장하고, 추가·정정된 행을 돌려준다"""
    saved = load_rows()
    changed = []
    for row in new_rows:
        key = (row["mesure_dt"], row["stack_code"])
        old = saved.get(key)
        if old:
            same = old["raw_value"] == row["raw_value"]
            downgrade = old["nox_ppm"] and not row["nox_ppm"]  # 숫자를 '확인중' 문구로 덮어쓰지 않음
            if same or downgrade:
                continue
        saved[key] = row
        changed.append(row)
    for month in {r["mesure_dt"][:7] for r in changed}:
        save_month(month, saved)
    return changed


def collect() -> int:
    stamp = now_kst().strftime("%Y-%m-%d %H:%M:%S")
    gh = bool(os.environ.get("GITHUB_ACTIONS"))
    try:
        rows = fetch()
        changed = merge(rows)
    except ConfigError as e:
        print(f"{'::error::' if gh else ''}[{stamp}] 설정 오류: {e}")
        return 1
    except Exception as e:
        times = [k[0] for k in load_rows()]
        last = datetime.strptime(max(times), "%Y-%m-%d %H:%M") if times else None
        overdue = last is None or now_kst() - last > ALERT_AFTER
        print(f"{('::error::' if overdue else '::warning::') if gh else ''}[{stamp}] 수집 실패: {e} (마지막 측정 {last})")
        return 1 if overdue else 0
    for r in rows:
        mark = "신규" if r in changed else "기존"
        print(f"[{stamp}] {mark} {r['mesure_dt']} {STACKS[r['stack_code']]} {r['status']} NOx={r['raw_value']}")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(collect())
