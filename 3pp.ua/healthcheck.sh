#!/bin/sh
# D-Bus 세션 소켓 존재 확인 (키링 동작의 필수 조건)
SOCK="${DBUS_SESSION_BUS_ADDRESS#unix:path=}"
[ -S "$SOCK" ] || exit 1

# 웹 터미널(PIN 게이트웨이 + 내부 ttyd)이 켜져 있으면 헬스 엔드포인트 확인
case "$WEB_TERMINAL_PIN" in
  [0-9][0-9][0-9][0-9])
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:7681/__pin/health)
    [ "$code" = "200" ] || exit 1
    ;;
esac

exit 0
