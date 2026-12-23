#!/bin/bash
# macOS launcher: double-click in Finder. Closing this window stops Photo Picker.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
# nvm, fnm and similar only set PATH inside the user's own shell.
command -v node >/dev/null 2>&1 || export PATH="$PATH:$(/bin/zsh -lic 'printf "\n%s" "$PATH"' 2>/dev/null </dev/null | tail -1)"

if ! command -v node >/dev/null 2>&1; then
  echo "還沒安裝 Node.js。下載頁面會自動打開，請安裝 LTS 版，再重新執行。"
  open https://nodejs.org
  read -n 1 -s -r -p "按任意鍵關閉…"
  exit 1
fi
echo "使用 Photo Picker 時請保持這個視窗開著，關掉就會結束。"
exec node server.js --open
