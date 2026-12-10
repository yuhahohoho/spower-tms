# -*- coding: utf-8 -*-
"""수집기(collect_tms.py)와 데이터 생성기(build_data.py)가 함께 쓰는 공통 정의"""
import csv
import math
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
TMS_DIR = DATA_DIR / "tms"          # 월별 원본 CSV 누적 폴더 (YYYY-MM.csv)

KST = timezone(timedelta(hours=9))  # GitHub 서버는 UTC라서 반드시 한국시간을 명시
STACKS = {"1": "1호기", "2": "2호기"}
# source: 빈칸 = 공공 API로 직접 수집, 값이 있으면 다른 곳에서 불러온 과거 자료
CSV_FIELDS = ["mesure_dt", "stack_code", "status", "nox_ppm", "raw_value", "collected_at", "source"]

RUN, STOP, UNKNOWN = "가동", "정지", "확인불가"
NO_VALUE = "값 없음"                  # 불러온 과거 자료에서 측정값이 비어 있던 칸 (정지로 추정)


def now_kst() -> datetime:
    return datetime.now(KST).replace(tzinfo=None)


def classify(raw):
    """NOx 측정값 -> (상태, ppm). 숫자>0은 가동, '가동중지'는 정지, 점검·미수신 등은 확인불가"""
    s = "" if raw is None else str(raw).strip()
    try:
        v = float(s)
    except ValueError:
        v = None
    if v is not None and math.isfinite(v):
        return (RUN, v) if v > 0 else (STOP, v)
    if "가동중지" in s:
        return STOP, None
    return UNKNOWN, None


def load_rows() -> dict:
    """누적된 전체 원본을 {(측정시각, 배출구): 행} 으로 읽는다"""
    rows = {}
    for path in sorted(TMS_DIR.glob("????-??.csv")):
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                rows[(row["mesure_dt"], row["stack_code"])] = row
    return rows


def save_month(month: str, rows: dict) -> None:
    """해당 월 파일을 통째로 다시 쓴다 (쓰다가 끊겨도 원본이 깨지지 않도록 임시파일 후 교체)"""
    TMS_DIR.mkdir(parents=True, exist_ok=True)
    path = TMS_DIR / f"{month}.csv"
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=CSV_FIELDS)
        w.writeheader()
        for key in sorted(k for k in rows if k[0].startswith(month)):
            w.writerow(rows[key])
    os.replace(tmp, path)
