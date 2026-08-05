@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Zonely Minigame Server

where node >nul 2>nul
if errorlevel 1 (
  echo [HATA] Node.js 20 veya daha yeni bir surum kurulu degil.
  echo Node.js LTS: https://nodejs.org/
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node"') do set NODE_MAJOR=%%V
if %NODE_MAJOR% LSS 20 (
  echo [HATA] Node.js 20 veya daha yeni bir surum gerekli. Mevcut: %NODE_MAJOR%
  pause
  exit /b 1
)

if not exist config.json (
  copy /y config.example.json config.json >nul
  echo [BILGI] config.json olusturuldu.
  echo Paneldeki Minigame Sunucusu baglanti JSON'unu config.json dosyasina yapistirin.
  start "" notepad.exe config.json
  pause
  exit /b 0
)

if not exist node_modules\socket.io-client\package.json (
  echo [BILGI] Gerekli paketler kuruluyor...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo [HATA] npm kurulumu tamamlanamadi.
    pause
    exit /b 1
  )
)

node --check agent.mjs
if errorlevel 1 (
  echo [HATA] agent.mjs kontrolu basarisiz.
  pause
  exit /b 1
)

node agent.mjs
set EXIT_CODE=%ERRORLEVEL%
echo.
echo Zonely Minigame Server kapandi. Kod: %EXIT_CODE%
pause
exit /b %EXIT_CODE%
