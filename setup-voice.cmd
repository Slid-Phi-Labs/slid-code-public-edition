@echo off
cd /d "%~dp0"
uv venv --allow-existing --python 3.12 .venv
if errorlevel 1 exit /b 1
uv pip install --python .venv/Scripts/python.exe -r requirements.txt
if errorlevel 1 exit /b 1
echo LiveKit voice environment ready.
