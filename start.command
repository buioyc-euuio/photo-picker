#!/bin/bash
# macOS launcher: double-click in Finder. Closing this window stops Photo Picker.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

if ! command -v node >/dev/null 2>&1; then
  echo "找不到 Node.js。請先到 https://nodejs.org 下載並安裝 LTS 版（macOS .pkg），再重新執行。"
  read -n 1 -s -r -p "按任意鍵關閉…"
  exit 1
fi

# Open the browser once the server answers (it reads the port from config.json, so ask the server's own output).
node server.js | while IFS= read -r line; do
  echo "$line"
  case "$line" in
    "Photo Picker running at "*) open "${line#Photo Picker running at }" ;;
  esac
done
