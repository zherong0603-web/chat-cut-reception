#!/bin/zsh
set -eu
cd "${0:A:h}"
export XHS_RECEPTION_PLIST="$HOME/Library/LaunchAgents/com.chatcut.reception-v2.yqn.plist"
if [[ ! -f "$XHS_RECEPTION_PLIST" ]]; then
  export XHS_RECEPTION_PLIST="$PWD/.runtime-yqn/com.chatcut.reception-v2.yqn.plist"
fi
exec /bin/zsh ./重新登录小红书.command
