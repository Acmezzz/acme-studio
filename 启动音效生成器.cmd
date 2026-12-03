@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "BASE_PYTHON=D:\AI\Anaconda\envs\pytorch\python.exe"
set "APP_PYTHON=.venv\Scripts\python.exe"
set "PIP_DISABLE_PIP_VERSION_CHECK=1"

if not exist "%APP_PYTHON%" (
  "%BASE_PYTHON%" -m venv --system-site-packages .venv
  if errorlevel 1 goto fail
)
if not exist ".venv\bird-audio-ready-v1" (
  "%APP_PYTHON%" -m pip install -r requirements.txt
  if errorlevel 1 goto fail
  "%APP_PYTHON%" -m pip install --no-deps --index-url https://download.pytorch.org/whl/cu130 torchaudio==2.11.0+cu130
  if errorlevel 1 goto fail
  if not exist ".venv\upstream\.git" (
    git clone --quiet --revision=4007b6f2987bcb760626c2b4ae3e3541753984e9 --filter=blob:none --no-checkout https://github.com/Stability-AI/stable-audio-3.git ".venv\upstream"
    if errorlevel 1 goto fail
  )
  git -C ".venv\upstream" sparse-checkout set --no-cone /stable_audio_3/ /pyproject.toml /README.md /LICENSE
  if errorlevel 1 goto fail
  git -C ".venv\upstream" checkout --quiet --detach HEAD
  if errorlevel 1 goto fail
  "%APP_PYTHON%" -m pip install --no-deps ".venv\upstream"
  if errorlevel 1 goto fail
  type nul > ".venv\bird-audio-ready-v1"
)
"%APP_PYTHON%" app.py %*
if errorlevel 1 goto fail
exit /b 0

:fail
echo BIRD AUDIO could not start. See the error above.
pause
exit /b 1
