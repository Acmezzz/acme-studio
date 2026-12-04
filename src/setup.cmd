@echo off
setlocal
cd /d "%~dp0.."
set "PYTHONUTF8=1"
set "BASE_PYTHON=%~1"
if not defined BASE_PYTHON set "BASE_PYTHON=D:\AI\Anaconda\envs\pytorch\python.exe"
if not exist "%BASE_PYTHON%" (
  echo Usage: src\setup.cmd "C:\path\to\python.exe"
  echo Pass an existing environment with torch and torchaudio installed.
  exit /b 1
)
set "APP_PYTHON=.venv\Scripts\python.exe"
set "PIP_DISABLE_PIP_VERSION_CHECK=1"

if not exist "%APP_PYTHON%" (
  "%BASE_PYTHON%" -m venv --system-site-packages .venv
  if errorlevel 1 exit /b 1
)
if not exist ".venv\bird-audio-moss-v1" (
  rem Reuse Torch and TorchAudio from the existing environment.
  "%APP_PYTHON%" -c "from importlib.metadata import version; import subprocess, sys; sys.exit(subprocess.call([sys.executable, '-m', 'pip', 'install', '--progress-bar', 'off', 'torch==' + version('torch'), 'torchaudio==' + version('torchaudio'), 'descript-audiotools==0.7.2', 'ftfy==6.3.1', 'imageio==2.37.3', 'einops==0.8.2', 'soundfile', 'diffusers==0.37.1', 'transformers==4.57.1', 'safetensors']))"
  if errorlevel 1 exit /b 1
  rem The official sources can be imported under the existing Python 3.10.
  "%APP_PYTHON%" -m pip install --no-deps --ignore-requires-python "git+https://github.com/OpenMOSS/MOSS-TTS.git@6d24d68d3cb785c9ce8b627e18e1ae83c162c7f0#subdirectory=moss_soundeffect_v2"
  if errorlevel 1 exit /b 1
  type nul > ".venv\bird-audio-moss-v1"
)
