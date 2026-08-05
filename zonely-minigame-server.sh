#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[HATA] Node.js 20 veya daha yeni bir sürüm gerekli."
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[HATA] Node.js 20 veya daha yeni bir sürüm gerekli. Mevcut: $NODE_MAJOR"
  exit 1
fi

if [ ! -f config.json ]; then
  cp config.example.json config.json
  chmod 600 config.json || true
  echo "[BİLGİ] config.json oluşturuldu. Paneldeki bağlantı JSON'unu dosyaya yapıştırın."
  exit 0
fi

chmod 600 config.json || true

if [ ! -f node_modules/socket.io-client/package.json ]; then
  echo "[BİLGİ] Gerekli paketler kuruluyor..."
  npm install --omit=dev --no-audit --no-fund
fi

node --check agent.mjs
exec node agent.mjs
