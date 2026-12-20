#!/bin/sh
set -e

# 0) root로 시작하면 마운트된 볼륨의 소유자를 node로 맞추고, node 권한으로 다시 실행한다.
#    (NAS 공유폴더가 root 소유여도 쓰기 가능하게 함)
if [ "$(id -u)" = "0" ]; then
  for d in /home/node/.gemini /home/node/.config /home/node/.local/share/keyrings; do
    mkdir -p "$d"
    chown -R node:node "$d" || echo "[entrypoint] chown 실패: $d (NAS 폴더 권한/ACL 확인)" >&2
  done
  mkdir -p /workspace/screenshots /workspace/tmux /workspace/_work
  for wd in "${WORKSPACE_WORK_DIR:-}" "${WEB_TERMINAL_UPLOAD_DIR:-}"; do
    if [ -n "$wd" ]; then
      mkdir -p "$wd"
      chown -R node:node "$wd" || echo "[entrypoint] chown 실패: $wd (볼륨 권한/ACL 확인)" >&2
    fi
  done
  # /workspace 하위(schedule-dashboard, 각 자동화 폴더, .env 포함) 중 node 소유가 아닌 파일·폴더만 빠르게 복구
  # 멀티 워커로 /workspace를 공유할 때는 보조 컨테이너에 SKIP_WORKSPACE_CHOWN=true를 설정해 동시 I/O 경합을 방지한다
  if [ "${SKIP_WORKSPACE_CHOWN:-false}" != "true" ]; then
    find /workspace \( ! -user node -o ! -group node \) -exec chown node:node {} + \
      || chown -R node:node /workspace \
      || echo "[entrypoint] chown 실패: /workspace (볼륨 권한/ACL 확인)" >&2
  else
    echo "[entrypoint] SKIP_WORKSPACE_CHOWN=true: /workspace 전체 chown 건너뜀"
  fi
  if [ -f /opt/agy_bridge.py ]; then
    cp /opt/agy_bridge.py /tmp/agy_bridge.py \
      && chown node:node /tmp/agy_bridge.py \
      && chmod 644 /tmp/agy_bridge.py \
      || echo "[entrypoint] /opt/agy_bridge.py 복사 실패" >&2
  fi
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

# 1) 세션 D-Bus + 잠금 해제된 gnome-keyring (계정 로그인 토큰 저장용)
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
SOCK="${DBUS_SESSION_BUS_ADDRESS#unix:path=}"
rm -f "$SOCK"
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile

if [ -n "$KEYRING_PASSWORD" ]; then
  # 키링이 없으면 이 비밀번호로 새로 만들고, 있으면 해제한다 (볼륨에 유지)
  if ! printf '%s' "$KEYRING_PASSWORD" | gnome-keyring-daemon --unlock --components=secrets >/tmp/keyring-unlock.log 2>&1; then
    echo "[entrypoint] 키링 잠금 해제 실패:" >&2
    cat /tmp/keyring-unlock.log >&2
  fi

  # 자체 점검: Secret Service에 쓰고 읽어 본다 (agy 토큰 저장이 되는지 docker logs로 확인)
  if printf 'ok' | timeout 15 secret-tool store --label=agy-selftest app agy-selftest 2>/tmp/keyring-test.log \
     && [ "$(timeout 15 secret-tool lookup app agy-selftest 2>>/tmp/keyring-test.log)" = "ok" ]; then
    echo "[entrypoint] 키링 자체 점검 OK: 로그인 토큰 저장 가능"
    secret-tool clear app agy-selftest 2>/dev/null || true
  else
    echo "[entrypoint] 키링 자체 점검 실패: 계정 로그인이 유지되지 않을 수 있음. GEMINI_API_KEY 방식 사용 권장" >&2
    echo "[entrypoint] --- secret-tool 오류 ---" >&2
    cat /tmp/keyring-test.log >&2
    echo "[entrypoint] --- keyrings 폴더 ---" >&2
    ls -ld /home/node/.local/share/keyrings >&2
    ls -la /home/node/.local/share/keyrings >&2 || true
  fi
else
  echo "[entrypoint] KEYRING_PASSWORD 미설정: 로그인 토큰이 저장되지 않을 수 있음" >&2
fi

# 2) (선택) API 키 방식: GEMINI_API_KEY가 있을 때만 provider 지정
CFG_DIR="$HOME/.gemini/antigravity-cli"
CFG="$CFG_DIR/settings.json"
mkdir -p "$CFG_DIR" || {
  echo "[entrypoint] $CFG_DIR 생성 실패: .gemini 볼륨 쓰기 권한 확인" >&2
  ls -ld "$HOME/.gemini" >&2
  exit 1
}
if [ -n "$GEMINI_API_KEY" ] && [ ! -f "$CFG" ]; then
  printf '{\n  "modelProvider": "gemini"\n}\n' > "$CFG"
fi

# 3) 작업물 저장 규칙: /workspace/AGENTS.md (없을 때만 원자적으로 생성, 고친 내용은 보존)
#    agy는 작업 디렉터리의 AGENTS.md를 항상 적용한다
mkdir -p /workspace/screenshots /workspace/_work
if [ -n "${WORKSPACE_WORK_DIR:-}" ]; then mkdir -p "$WORKSPACE_WORK_DIR"; fi
if [ -n "${WEB_TERMINAL_UPLOAD_DIR:-}" ]; then mkdir -p "$WEB_TERMINAL_UPLOAD_DIR"; fi
if [ ! -f /workspace/AGENTS.md ]; then
  AGENTS_TMP="/workspace/.AGENTS.md.tmp.$$"
  cat > "$AGENTS_TMP" <<'RULES'
# 작업 저장 규칙

- 모든 작업물(문서, 코드, 데이터, 스크립트, 다운로드, 로그)은 `/workspace` 아래에만 저장한다.
- `/tmp`, 홈(`~`) 등 외부 경로에는 저장하지 않는다. 임시 파일은 `/workspace/tmp`에 두고 종료 시 삭제한다.
- 스크린샷은 `/workspace/screenshots/이름.png` 전체 경로로 저장한다.
- 웹 터미널 업로드 및 AI Hub 공유 파일은 `/workspace/_work/`, 공용 큐 미러는 `/workspace/_queue/`에 위치한다.
- 파일이 여러 개면 `/workspace/작업이름/` 폴더에 모으고, 저장 후 전체 경로를 안내한다.
- 대화형 세션에서는 기존 파일 덮어쓰기·삭제 전 사용자에게 확인한다. 백그라운드 위임(`peers`/`queue`/AI Hub)에서는 지시된 출력 파일만 갱신하고, 명시되지 않은 기존 파일 삭제는 금지한다.

# 보안 규칙

- `env`, `printenv`, `cat .env` 등으로 환경변수 전체나 비밀번호·토큰을 출력하지 않는다. (필요한 키는 코드·명령에서 `$변수명`으로만 참조)
- `/workspace/.env` 및 인증 관련 설정 파일은 명시적 요청 없이 수정·출력하지 않는다.

# 멀티 에이전트 협업 (`peers` MCP)

- 같은 스택의 `agy-1`, `agy-2`, `agy-3`는 `/workspace`를 공유한다.
- 쿼터·가용 확인은 `peer_list(include_usage=true)`, 자동 위임은 `peer_ask(peer="auto", ...)` 또는 `peer_start_task(peer="auto", ...)`를 사용한다.
- 병렬 리서치·교차 검증은 `peer_broadcast` 또는 `peer_start_task`로 분담하고 `/workspace/작업이름/` 경로로 결과를 통합한다.

# 공용 작업큐 (`queue` MCP)

- 공용 큐 작업을 확인할 때는 `queue_list`, 선점할 때는 `queue_claim`, 완료 시 `queue_complete(order_id, result_markdown, output_file_path)`, 실패 시 `queue_fail`을 사용한다.
- `acceptance_criteria`가 지정된 작업은 필수 항목을 반드시 본문에 포함해 제출한다.
RULES
  mv -n "$AGENTS_TMP" /workspace/AGENTS.md 2>/dev/null || true
  rm -f "$AGENTS_TMP"
fi

# 3-0) tmux 영구 설정: /workspace/tmux/tmux.conf (없을 때만 원자적으로 생성, 수정 내용 보존)
#      tmux 3.3a가 시작 시 자동 로드하도록 /home/node/.config/tmux/tmux.conf에 심볼릭 링크 연결
TMUX_CONF_SRC=/workspace/tmux/tmux.conf
TMUX_CONF_DST="$HOME/.config/tmux/tmux.conf"
mkdir -p /workspace/tmux "$HOME/.config/tmux"
if [ ! -f "$TMUX_CONF_SRC" ]; then
  TMUX_TMP="/workspace/tmux/.tmux.conf.tmp.$$"
  cat > "$TMUX_TMP" <<'TMUXCONF'
set -g mouse on
set -g history-limit 10000
set -g set-clipboard on
set -as terminal-features ',xterm*:clipboard'
bind-key -T root MouseDrag1Pane if-shell -F "#{pane_in_mode}" "send-keys -M" "copy-mode -M"
bind-key -T copy-mode MouseDragEnd1Pane send-keys -X copy-selection-and-cancel
bind-key -T copy-mode-vi MouseDragEnd1Pane send-keys -X copy-selection-and-cancel
TMUXCONF
  mv -n "$TMUX_TMP" "$TMUX_CONF_SRC" 2>/dev/null || true
  rm -f "$TMUX_TMP"
elif [ "${SKIP_WORKSPACE_CHOWN:-false}" != "true" ]; then
  grep -q 'set-clipboard' "$TMUX_CONF_SRC" || printf '\nset -g set-clipboard on\n' >> "$TMUX_CONF_SRC"
  grep -q 'terminal-features.*clipboard' "$TMUX_CONF_SRC" || printf "set -as terminal-features ',xterm*:clipboard'\n" >> "$TMUX_CONF_SRC"
  grep -q 'MouseDrag1Pane' "$TMUX_CONF_SRC" || printf 'bind-key -T root MouseDrag1Pane if-shell -F "#{pane_in_mode}" "send-keys -M" "copy-mode -M"\n' >> "$TMUX_CONF_SRC"
  grep -q 'copy-mode MouseDragEnd1Pane' "$TMUX_CONF_SRC" || printf 'bind-key -T copy-mode MouseDragEnd1Pane send-keys -X copy-selection-and-cancel\n' >> "$TMUX_CONF_SRC"
  grep -q 'copy-mode-vi MouseDragEnd1Pane' "$TMUX_CONF_SRC" || printf 'bind-key -T copy-mode-vi MouseDragEnd1Pane send-keys -X copy-selection-and-cancel\n' >> "$TMUX_CONF_SRC"
fi
if [ ! -e "$TMUX_CONF_DST" ] || [ -L "$TMUX_CONF_DST" ]; then
  ln -sfn "$TMUX_CONF_SRC" "$TMUX_CONF_DST"
else
  echo "[entrypoint] $TMUX_CONF_DST 일반 파일이 이미 존재하여 심볼릭 링크를 건너뜀" >&2
fi
tmux source-file "$TMUX_CONF_DST" 2>/dev/null || true

# 3-1) Playwright MCP 등록 (이미 있으면 무시). 스크린샷은 /workspace/screenshots 에 저장
if ! agy mcp list 2>/dev/null | grep -q playwright; then
  agy mcp add playwright -- node /opt/pw/node_modules/@playwright/mcp/cli.js \
    --headless --no-sandbox --browser chromium --isolated \
    --viewport-size 1440x900 --output-dir /workspace/screenshots \
    || echo "[entrypoint] MCP 등록 실패: 'agy mcp add --help'로 문법 확인 필요" >&2
fi

# 3-2) Playwright MCP 기동 점검: node 모듈이 실제로 실행되는지 확인 (docker logs로 확인)
if timeout 10 node /opt/pw/node_modules/@playwright/mcp/cli.js --version >/tmp/pw-mcp-check.log 2>&1; then
  echo "[entrypoint] Playwright MCP 점검 OK: $(cat /tmp/pw-mcp-check.log)"
else
  echo "[entrypoint] Playwright MCP 점검 실패: 아래 로그 확인 필요" >&2
  cat /tmp/pw-mcp-check.log >&2
fi

# 3-3) Filesystem MCP 등록 (이미 있으면 무시). 접근 범위를 /workspace로만 제한
FS_MCP=/opt/fs/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js
if ! agy mcp list 2>/dev/null | grep -q filesystem; then
  agy mcp add filesystem -- node "$FS_MCP" /workspace \
    || echo "[entrypoint] Filesystem MCP 등록 실패: 'agy mcp add --help'로 문법 확인 필요" >&2
fi

# 3-4) Filesystem MCP 설치 점검: 파일 존재만 확인한다
#      (모듈을 require/실행하면 stdio 서버가 그대로 기동해 멈출 수 있어 실행하지 않는다)
if [ -f "$FS_MCP" ]; then
  echo "[entrypoint] Filesystem MCP 점검 OK: $FS_MCP"
else
  echo "[entrypoint] Filesystem MCP 점검 실패: $FS_MCP 없음" >&2
fi

# 3-5) Sequential Thinking MCP 등록 (이미 있으면 무시)
SEQTHINK_MCP=/opt/seqthink/node_modules/@modelcontextprotocol/server-sequential-thinking/dist/index.js
if ! agy mcp list 2>/dev/null | grep -q sequential-thinking; then
  agy mcp add sequential-thinking -- node "$SEQTHINK_MCP" \
    || echo "[entrypoint] Sequential Thinking MCP 등록 실패: 'agy mcp add --help'로 문법 확인 필요" >&2
fi

# 3-6) Sequential Thinking MCP 설치 점검: 파일 존재만 확인한다
if [ -f "$SEQTHINK_MCP" ]; then
  echo "[entrypoint] Sequential Thinking MCP 점검 OK: $SEQTHINK_MCP"
else
  echo "[entrypoint] Sequential Thinking MCP 점검 실패: $SEQTHINK_MCP 없음" >&2
fi

# 3-7) Fetch MCP 등록 (이미 있으면 무시). URL 콘텐츠 조회용 (pip로 설치한 Python 패키지)
if ! agy mcp list 2>/dev/null | grep -q '\bfetch\b'; then
  agy mcp add fetch -- python3 -m mcp_server_fetch \
    || echo "[entrypoint] Fetch MCP 등록 실패: 'agy mcp add --help'로 문법 확인 필요" >&2
fi

# 3-8) Fetch MCP 설치 점검: 모듈이 import 가능한지 확인
if timeout 10 python3 -c "import mcp_server_fetch" >/tmp/fetch-mcp-check.log 2>&1; then
  echo "[entrypoint] Fetch MCP 점검 OK"
else
  echo "[entrypoint] Fetch MCP 점검 실패: 아래 로그 확인 필요" >&2
  cat /tmp/fetch-mcp-check.log >&2
fi

# 3-9) Peer MCP 등록 (컨테이너 간 직접 협업용, PEER_TOKEN 설정 시 자동 등록)
PEER_MCP=/opt/peer/peer-mcp.js
if [ "${PEER_ENABLED:-true}" != "false" ] && [ -n "${PEER_TOKEN:-}" ] && [ -f "$PEER_MCP" ]; then
  if ! agy mcp list 2>/dev/null | grep -q '\bpeers\b'; then
    agy mcp add peers -- node "$PEER_MCP" \
      || echo "[entrypoint] Peer MCP 등록 실패: 'agy mcp add --help'로 문법 확인 필요" >&2
  fi
  echo "[entrypoint] Peer MCP 점검 OK: $PEER_MCP"
fi

# 3-10) 공용 작업큐 MCP 등록 (AI Hub /api/queue/* 연동, PEER_TOKEN 설정 시 자동 등록)
QUEUE_MCP=/opt/queue/queue-mcp.js
if [ "${PEER_ENABLED:-true}" != "false" ] && [ -n "${PEER_TOKEN:-}" ] && [ -f "$QUEUE_MCP" ]; then
  if ! agy mcp list 2>/dev/null | grep -q '\bqueue\b'; then
    agy mcp add queue -- node "$QUEUE_MCP" \
      || echo "[entrypoint] Queue MCP 등록 실패: 'agy mcp add --help'로 문법 확인 필요" >&2
  fi
  echo "[entrypoint] Queue MCP 점검 OK: $QUEUE_MCP"
fi

# 4) 웹 터미널(PIN 게이트웨이 7681 -> 루프백 ttyd 7682): WEB_TERMINAL_PIN이 4자리 숫자일 때만 켠다
#    워치독: ttyd 또는 pin-gateway가 죽으면(크래시, OOM 등) 자동으로 다시 띄운다
#    set +e: 부모 셸의 set -e가 서브셸에 상속되면 프로세스가 0이 아닌 코드로 죽는 순간
#    워치독 루프 자체가 즉시 종료돼 재시작이 일어나지 않는다. 이를 막기 위해 서브셸 안에서 해제한다.
case "$WEB_TERMINAL_PIN" in
  [0-9][0-9][0-9][0-9])
    TERM_TITLE="${WEB_TERMINAL_TITLE:-${AGY_WORKER_NAME:-Antigravity}}"
    (
      set +e
      LOG=/tmp/ttyd.log
      MAX_LOG_SIZE=$((10 * 1024 * 1024)) # 10MB 넘으면 비우고 다시 쌓음 (로테이션 대체)
      while true; do
        if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt "$MAX_LOG_SIZE" ]; then
          : > "$LOG"
        fi
        ttyd -W -i 127.0.0.1 -p 7682 \
          -t fontSize=15 -t rendererType=canvas -t disableLeaveAlert=true -t scrollback=5000 \
          -t 'theme={"background":"#1e1e1e"}' \
          -t 'wordSeparator= ()[]{}<>"'"'"',' \
          -t "titleFixed=$TERM_TITLE" \
          -w /workspace tmux new-session -A -s agy agy >>"$LOG" 2>&1
        echo "[entrypoint] ttyd 종료됨(종료 코드 $?). 2초 후 재시작" >&2
        sleep 2
      done
    ) &
    (
      set +e
      LOG=/tmp/pin-gateway.log
      MAX_LOG_SIZE=$((10 * 1024 * 1024))
      while true; do
        if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt "$MAX_LOG_SIZE" ]; then
          : > "$LOG"
        fi
        node /home/node/pin-gateway.js >>"$LOG" 2>&1
        echo "[entrypoint] pin-gateway 종료됨(종료 코드 $?). 2초 후 재시작" >&2
        sleep 2
      done
    ) &
    echo "[entrypoint] 웹 터미널(PIN 인증) 시작: 포트 7681"
    ;;
  "")
    echo "[entrypoint] WEB_TERMINAL_PIN 미설정: 웹 터미널을 켜지 않음" >&2
    ;;
  *)
    echo "[entrypoint] WEB_TERMINAL_PIN 형식 오류(4자리 숫자 필요): 웹 터미널을 켜지 않음" >&2
    ;;
esac

# 5) 대시보드(schedule-dashboard) 자동 시작 + 워치독: 실패 로그 출력 및 중단 시 자동 복구
#    멀티 워커 환경에서는 대표 컨테이너 1개만 ENABLE_SCHEDULE_DASHBOARD=true로 켜고 나머지는 false로 끈다
if [ "${ENABLE_SCHEDULE_DASHBOARD:-true}" = "true" ] && [ -f /workspace/schedule-dashboard/daemon.sh ]; then
  if bash /workspace/schedule-dashboard/daemon.sh start >/tmp/schedule-dashboard-start.log 2>&1; then
    echo "[entrypoint] schedule-dashboard 시작 완료"
  else
    echo "[entrypoint] schedule-dashboard 시작 실패 (아래 로그 확인):" >&2
    cat /tmp/schedule-dashboard-start.log >&2
  fi
  (
    set +e
    while true; do
      sleep 60
      if ! bash /workspace/schedule-dashboard/daemon.sh status >/dev/null 2>&1; then
        echo "[entrypoint] schedule-dashboard 중단 감지 -> 자동 재시작 시도" >&2
        bash /workspace/schedule-dashboard/daemon.sh start >>/tmp/schedule-dashboard-start.log 2>&1 \
          || echo "[entrypoint] schedule-dashboard 자동 재시작 실패" >&2
      fi
    done
  ) &
elif [ -f /workspace/schedule-dashboard/daemon.sh ]; then
  echo "[entrypoint] ENABLE_SCHEDULE_DASHBOARD=${ENABLE_SCHEDULE_DASHBOARD}: schedule-dashboard 자동 시작 건너뜀"
fi

# 6) Agy Hub 원격 브릿지 워커: 토큰과 스크립트가 있을 때만 워치독으로 자동 시작
BRIDGE_SCRIPT=""
if [ -r /opt/agy_bridge.py ]; then
  BRIDGE_SCRIPT=/opt/agy_bridge.py
elif [ -r /tmp/agy_bridge.py ]; then
  BRIDGE_SCRIPT=/tmp/agy_bridge.py
fi
if [ -n "$AGY_WORKER_TOKEN" ] && [ -n "$BRIDGE_SCRIPT" ]; then
  (
    set +e
    LOG=/tmp/agy-bridge.log
    MAX_LOG_SIZE=$((10 * 1024 * 1024))
    while true; do
      if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt "$MAX_LOG_SIZE" ]; then
        : > "$LOG"
      fi
      python3 -u "$BRIDGE_SCRIPT" >>"$LOG" 2>&1
      echo "[entrypoint] agy-bridge 종료됨(종료 코드 $?). 5초 후 재시작" >&2
      sleep 5
    done
  ) &
  echo "[entrypoint] Agy Hub 브릿지 워커 시작 (${AGY_WORKER_ID:-agy} -> ${AGY_HUB_URL:-})"
fi

# 7) 컨테이너 간 Peer MCP 내부 RPC 데몬: PEER_TOKEN이 있을 때만 내부 네트워크에서 워치독으로 자동 시작
PEER_DAEMON=/opt/peer/peer-daemon.js
if [ "${PEER_ENABLED:-true}" != "false" ] && [ -n "${PEER_TOKEN:-}" ] && [ -f "$PEER_DAEMON" ]; then
  (
    set +e
    LOG=/tmp/peer-daemon.log
    MAX_LOG_SIZE=$((10 * 1024 * 1024))
    while true; do
      if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt "$MAX_LOG_SIZE" ]; then
        : > "$LOG"
      fi
      node "$PEER_DAEMON" >>"$LOG" 2>&1
      echo "[entrypoint] peer-daemon 종료됨(종료 코드 $?). 3초 후 재시작" >&2
      sleep 3
    done
  ) &
  echo "[entrypoint] Peer MCP 내부 데몬 시작 (${PEER_SELF_ID:-${AGY_WORKER_ID:-agy}} :${PEER_PORT:-8790})"
fi

exec "$@"
