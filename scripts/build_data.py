#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
홈페이지 데이터 생성기
  data/forecast.json  실시간 현황·NOx 추이·주간 예측
  data/history.json   수집을 시작한 날부터 오늘까지의 일별 가동 기록 (2주 단위·월별 화면용)

입력
  data/tms/YYYY-MM.csv             API로 쌓은 30분 단위 실측 (collect_tms.py가 작성)
  data/tms_recent_14d.csv          (선택) 과거 실측을 손으로 채울 때. API 실측이 부족한 날에만 사용
  data/tms_recent_14d_template.csv 실측이 쌓이기 전 예측에 쓰는 '가정' 패턴

설비 기준: 배출구당 150 Gcal/h × 2기 = 최대 300 Gcal/h (일 최대 7,200 Gcal)
예측 방식: 최근 14일 동일 요일 2기 환산 가동시간의 산술평균 (실측 없으면 평일/주말 실측 평균 → 가정 패턴 순)
"""
import csv
import json
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta

from tms_common import DATA_DIR, NO_VALUE, RUN, STACKS, STOP, load_rows, now_kst

UNIT_GCAL_H = 150.0
MAX_HOURLY = UNIT_GCAL_H * len(STACKS)   # 300 Gcal/h
MAX_DAILY = MAX_HOURLY * 24              # 7,200 Gcal/일
NOX_LIMIT_PPM = 25                       # API가 알려주는 ㈜에스파워 NOx 배출허용기준
HISTORY_DAYS = 14
TREND_HOURS = 72
SLOTS_PER_DAY = 48                       # 30분 자료
COMPLETE_SLOTS = 40                      # 하루 48개 중 40개(약 83%) 이상 받은 날만 예측에 사용
SINCE_GAP = timedelta(hours=2)           # 이보다 길게 끊기면 '연속 가동'으로 보지 않음

DAY_KO = "월화수목금토일"


def parse_dt(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%d %H:%M")


def day_type(d: date) -> str:
    return {5: "토요일", 6: "휴일"}.get(d.weekday(), "평일")


def label(d: date) -> str:
    return f"{d:%m/%d}({DAY_KO[d.weekday()]})"


def metrics(hours: float) -> dict:
    """2기 환산 가동시간(0~24h) -> 환산열량·가동률"""
    hours = max(0.0, min(24.0, hours))
    return {"hours": round(hours, 1), "gcal": round(hours * MAX_HOURLY), "rate_pct": round(hours / 24 * 100, 1)}


# ---------------------------------------------------------------- 입력 읽기
def load_slots() -> dict:
    """{측정시각: {호기: (상태, ppm, 원문)}}"""
    slots = defaultdict(dict)
    for (dt, stack), r in load_rows().items():
        slots[parse_dt(dt)][stack] = (r["status"], float(r["nox_ppm"]) if r["nox_ppm"] else None, r["raw_value"])
    return dict(sorted(slots.items()))


def load_manual(name: str) -> dict:
    """수기/가정 14일 CSV (date,day_type,h00~h23 = 가동 대수 0/1/2)"""
    path = DATA_DIR / name
    out = {}
    if path.exists():
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                if row.get("date"):
                    d = datetime.strptime(row["date"].strip(), "%Y-%m-%d").date()
                    out[d] = [max(0, min(2, int(float(row[f"h{h:02d}"])))) for h in range(24)]
    return out


# ---------------------------------------------------------------- 계산
def slot_code(units: dict, stack: str) -> str:
    """30분 한 칸의 상태: 1 가동 / 0 정지 / e 정지(추정) / ? 확인불가 / . 미수집"""
    if stack not in units:
        return "."
    status, _, raw = units[stack]
    if status == RUN:
        return "1"
    if status == STOP:
        return "e" if raw == NO_VALUE else "0"
    return "?"


def build_day(d: date, day_slots: dict, manual: dict) -> dict:
    """하루치: 호기별 30분 상태 48칸과 가동시간"""
    codes = {s: ["."] * SLOTS_PER_DAY for s in STACKS}
    for dt, units in day_slots.items():
        for s in STACKS:
            codes[s][dt.hour * 2 + dt.minute // 30] = slot_code(units, s)
    row = {"iso_date": d.isoformat(), "label": label(d), "day_type": day_type(d)}

    # 1·2호기 모두 가동/정지가 확인된 칸만 집계
    known = [v for v in zip(*codes.values()) if all(c in "10e" for c in v)]
    complete = len(known) >= COMPLETE_SLOTS
    if not complete and d in manual:
        pattern = manual[d]
        two, one = pattern.count(2), pattern.count(1)
        return {**row, "source": "수기", "pattern": pattern, "complete": True, "observed_h": 24.0,
                "two_h": two, "one_h": one, **metrics(two + one / 2)}

    # 완전한 날은 빠진 몇 칸을 비율로 보정해 24시간 기준으로, 아니면 관측된 만큼만
    per_slot = 24 / (len(known) if complete else SLOTS_PER_DAY)
    on = [v.count("1") for v in known]
    unit_h = [round(sum(v[i] == "1" for v in known) * per_slot, 2) for i in range(len(STACKS))]
    return {**row, "source": "TMS" if known else None, "units": ["".join(c) for c in codes.values()],
            "complete": complete, "observed_h": len(known) * 24 / SLOTS_PER_DAY, "unit_h": unit_h,
            "two_h": round(on.count(2) * per_slot, 2), "one_h": round(on.count(1) * per_slot, 2),
            **metrics(sum(on) * per_slot / len(STACKS))}


def build_history(slots: dict, today: date) -> list:
    """수집을 시작한 날(최소 14일 전)부터 오늘까지 하루도 빠짐없이"""
    by_day = defaultdict(dict)
    for dt, units in slots.items():
        by_day[dt.date()][dt] = units
    manual = load_manual("tms_recent_14d.csv")
    start = min([today - timedelta(days=HISTORY_DAYS - 1), *(d for d in by_day if d <= today)])
    return [build_day(start + timedelta(days=i), by_day[start + timedelta(days=i)], manual)
            for i in range((today - start).days + 1)]


def build_live(slots: dict) -> dict:
    """호기별 최신 상태와 그 상태가 이어진 시작 시각"""
    units = []
    for s, name in STACKS.items():
        hist = [(dt, u[s]) for dt, u in slots.items() if s in u]
        if not hist:
            units.append({"name": name, "status": "미수집", "nox": None, "raw": "", "measured_at": None, "since": None})
            continue
        last_dt, (status, ppm, raw) = hist[-1]
        since, exact = last_dt, False
        for dt, (st, _, _) in reversed(hist[:-1]):
            if since - dt > SINCE_GAP:
                break
            if st != status:
                exact = True              # 상태가 바뀐 시점을 실제로 관측함
                break
            since = dt
        units.append({"name": name, "status": status, "nox": ppm, "raw": raw,
                      "measured_at": last_dt.strftime("%Y-%m-%d %H:%M"),
                      "since": since.strftime("%Y-%m-%d %H:%M"), "since_exact": exact})
    last = max(slots) if slots else None
    return {"measured_at": last.strftime("%Y-%m-%d %H:%M") if last else None,
            "first_at": min(slots).strftime("%Y-%m-%d %H:%M") if slots else None,
            "slot_count": len(slots), "units": units}


def build_trend(slots: dict) -> list:
    if not slots:
        return []
    start = max(slots) - timedelta(hours=TREND_HOURS)
    return [{"t": dt.strftime("%Y-%m-%d %H:%M"),
             **{f"u{s}": u.get(s, (None, None))[1] for s in STACKS},
             **{f"s{s}": u[s][0] if s in u else None for s in STACKS}}
            for dt, u in slots.items() if dt >= start]


def build_forecast(today: date, history: list) -> list:
    samples, by_type = defaultdict(list), defaultdict(list)
    for r in history:
        if r["complete"] and r["iso_date"] < today.isoformat():
            samples[date.fromisoformat(r["iso_date"]).weekday()].append(r["hours"])
            by_type[r["day_type"]].append(r["hours"])
    assumed, assumed_type = defaultdict(list), defaultdict(list)
    for d, pat in load_manual("tms_recent_14d_template.csv").items():
        assumed[d.weekday()].append(sum(pat) / 2)
        assumed_type[day_type(d)].append(sum(pat) / 2)

    out = []
    for i in range(7):
        d = today + timedelta(days=i)
        wd, dt = d.weekday(), day_type(d)
        if samples[wd]:
            vals, basis = samples[wd], f"실측 동일 요일 {len(samples[wd])}일 평균"
        elif by_type[dt]:
            vals, basis = by_type[dt], f"실측 {dt} {len(by_type[dt])}일 평균"
        else:
            vals, basis = assumed[wd] or assumed_type[dt] or [17.0], "가정 패턴 (실측 쌓이기 전)"
        out.append({"date": label(d), "day_type": dt, "basis": basis, "measured": basis.startswith("실측"),
                    **metrics(sum(vals) / len(vals))})
    return out


def build_dataset() -> tuple:
    """(forecast.json 내용, history.json 내용)"""
    now = now_kst()
    today = now.date()
    slots = load_slots()
    days = build_history(slots, today)
    history = days[-HISTORY_DAYS:]
    fc = build_forecast(today, history)

    def avg_rate(rows):
        return round(sum(r["gcal"] for r in rows) / (MAX_DAILY * len(rows)) * 100, 1) if rows else 0.0

    total = sum(r["gcal"] for r in fc)
    measured_days = sum(r["measured"] for r in fc)
    hi, lo = max(fc, key=lambda r: r["gcal"]), min(fc, key=lambda r: r["gcal"])
    end = today + timedelta(days=6)
    forecast = {
        "meta": {
            "generated_at": now.strftime("%Y-%m-%d %H:%M"),
            "today": today.isoformat(),
            "period": f"{today:%Y.%m.%d}({DAY_KO[today.weekday()]}) ~ {end:%m.%d}({DAY_KO[end.weekday()]})",
            "max_hourly_gcal": MAX_HOURLY, "max_daily_gcal": MAX_DAILY, "nox_limit_ppm": NOX_LIMIT_PPM,
            "complete_days": sum(r["complete"] for r in history if r["iso_date"] < today.isoformat()),
            "history_days": HISTORY_DAYS,
        },
        "live": build_live(slots),
        "trend": build_trend(slots),
        "forecast": fc,
        "summary": {
            "total_gcal": total, "total_hours": round(sum(r["hours"] for r in fc), 1),
            "avg_daily_gcal": round(total / len(fc)), "avg_rate_pct": avg_rate(fc),
            "weekday_rate_pct": avg_rate([r for r in fc if r["day_type"] == "평일"]),
            "weekend_rate_pct": avg_rate([r for r in fc if r["day_type"] != "평일"]),
            "max_day": hi, "min_day": lo,
            "measured_days": measured_days, "assumed_days": len(fc) - measured_days,
        },
    }
    imported = [r["mesure_dt"] for r in load_rows().values() if r.get("source")]
    return forecast, {"imported": [min(imported)[:10], max(imported)[:10]] if imported else None, "days": days}


def write_json(name: str, data: dict, **kw) -> None:
    (DATA_DIR / name).write_text(json.dumps(data, ensure_ascii=False, **kw) + "\n", encoding="utf-8")


def build() -> dict:
    data, history = build_dataset()
    write_json("forecast.json", data, indent=1)
    write_json("history.json", history, separators=(",", ":"))
    s = data["summary"]
    print(f"[완료] 최근 측정 {data['live']['measured_at']} · 가동 기록 {len(history['days'])}일 · "
          f"주간 예측 {s['total_gcal']:,} Gcal (실측 근거 {s['measured_days']}일 / 가정 {s['assumed_days']}일)")
    return data


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    build()
