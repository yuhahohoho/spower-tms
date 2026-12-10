@echo off
chcp 65001 > nul
cd /d "%~dp0"
title S-Power TMS
python scripts\serve_local.py
pause
