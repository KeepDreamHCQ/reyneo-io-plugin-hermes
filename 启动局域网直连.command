#!/bin/zsh
cd -- "$(dirname -- "$0")" || exit 1
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
RAYNEO_ENABLE_LAN=1 RAYNEO_WSS_LAN_ONLY=1 node mac/manage.mjs start
read -r "?按回车关闭"
