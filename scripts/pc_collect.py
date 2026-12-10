#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
PC 자동 수집: TMS를 수집해 새 값이 있으면 GitHub 홈페이지 저장소에 올린다.
윈도 작업 스케줄러('에스파워 TMS 자동수집')가 10분마다 화면 없이 실행한다.

작업 위치 (상위 폴더)
  TMS_자동수집/repo           저장소 복사본. 자료만 갱신하므로 직접 고치지 않는다
  TMS_자동수집/수집기록.log   실행 기록

코드는 이 폴더의 것만 실행하고, 저장소에서 받아온 파일은 자료로만 쓴다.
"""
import contextlib
import os
import subprocess
import sys
from pathlib import Path

import tms_common
from collect_tms import collect

HOME = tms_common.ROOT.parent / "TMS_자동수집"
REPO = HOME / "repo"
LOG = HOME / "수집기록.log"
LOG_LINES = 2000
TRIES = 3                                   # GitHub 자동 실행과 동시에 올려 거절되면 다시 시도
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

tms_common.TMS_DIR = REPO / "data" / "tms"  # 수집한 자료를 저장소 복사본에 쌓는다


def git(*args, cwd=REPO) -> subprocess.CompletedProcess:
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"}  # 로그인 창을 띄우지 않음
    return subprocess.run(["git", *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                          encoding="utf-8", errors="replace", timeout=90, creationflags=NO_WINDOW)


def must(r: subprocess.CompletedProcess) -> str:
    if r.returncode:
        raise RuntimeError(f"git {r.args[1]} 실패: {r.stderr.strip()[-300:]}")
    return r.stdout.strip()


def config(name: str) -> str:
    return must(git("config", name, cwd=tms_common.ROOT))


def prepare() -> None:
    """저장소 복사본이 없으면 만든다"""
    if (REPO / ".git").exists():
        return
    HOME.mkdir(exist_ok=True)
    must(git("clone", "-q", "--depth", "1", "--branch", "main", config("remote.origin.url"), str(REPO), cwd=HOME))
    for key in ("user.name", "user.email"):
        must(git("config", key, config(key)))


def sync() -> bool:
    """GitHub 최신 상태로 맞추되, 아직 올리지 못한 측정값은 남긴다. 연결이 안 되면 False"""
    if git("fetch", "-q", "--depth", "1", "origin", "main").returncode:
        return False
    mine = tms_common.load_rows()
    must(git("reset", "-q", "--hard", "FETCH_HEAD"))
    rows = tms_common.load_rows()
    missing = {k: v for k, v in mine.items() if k not in rows}
    rows.update(missing)
    for month in {k[0][:7] for k in missing}:
        tms_common.save_month(month, rows)
    return True


def run() -> int:
    stamp = tms_common.now_kst().strftime("%Y-%m-%d %H:%M:%S")
    prepare()
    for attempt in range(TRIES):
        online = sync()
        code = collect()
        if not online:
            print(f"[{stamp}] GitHub에 연결되지 않아 다음 실행 때 올립니다")
            return 1
        must(git("add", "--", "data/tms"))
        if not git("diff", "--cached", "--quiet").returncode:
            return code                     # 새 값 없음
        must(git("commit", "-q", "-m", "TMS 데이터 수집 (PC)"))
        pushed = git("push", "-q", "origin", "HEAD:main")
        if not pushed.returncode:
            print(f"[{stamp}] 홈페이지에 올렸습니다")
            return code
    raise RuntimeError(f"올리기 {TRIES}회 실패: {pushed.stderr.strip()[-300:]}")


def main() -> int:
    HOME.mkdir(exist_ok=True)
    old = LOG.read_text(encoding="utf-8").splitlines()[-LOG_LINES:] if LOG.exists() else []
    LOG.write_text("".join(line + "\n" for line in old), encoding="utf-8")
    with LOG.open("a", encoding="utf-8") as f, contextlib.redirect_stdout(f):
        try:
            return run()
        except Exception as e:
            print(f"[{tms_common.now_kst():%Y-%m-%d %H:%M:%S}] 오류: {e}")
            return 1


if __name__ == "__main__":
    sys.exit(main())
