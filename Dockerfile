FROM node:22-bookworm-slim

# DBUS_SESSION_BUS_ADDRESS를 고정 소켓으로 지정: docker exec / 웹 터미널 셸도 같은 키링을 쓰게 함
# LANG/LC_ALL: 로케일 미설정 시 기본값 C/POSIX로 떨어져 한글이 터미널에서 깨짐 (C.UTF-8 사용)
ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus-session \
    XDG_RUNTIME_DIR=/tmp/runtime-node \
    TZ=Asia/Seoul \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# 1) 클립보드/터미널 유틸 + sudo 추가 (python3-pip: Fetch MCP용)
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      curl ca-certificates git tini fonts-noto-cjk \
      dbus gnome-keyring libsecret-tools \
      sudo xclip xsel wl-clipboard tmux \
      python3 python3-pip \
 && echo "node ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/apt" > /etc/sudoers.d/node \
 && chmod 0440 /etc/sudoers.d/node \
 && rm -rf /var/lib/apt/lists/*

# Fetch MCP (URL 콘텐츠 조회용 공식 서버, Python 패키지)
RUN pip install --no-cache-dir --break-system-packages mcp-server-fetch

# 웹 터미널: ttyd 공식 릴리스 바이너리 (x86_64 / aarch64 자동 선택)
RUN set -e; \
    case "$(uname -m)" in x86_64) A=x86_64 ;; aarch64) A=aarch64 ;; *) echo "unsupported arch"; exit 1 ;; esac; \
    curl -fsSL -o /usr/local/bin/ttyd "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.${A}"; \
    chmod +x /usr/local/bin/ttyd; \
    ttyd --version

# Playwright MCP + Chromium (웹페이지 제어용)
RUN mkdir -p /opt/pw "$PLAYWRIGHT_BROWSERS_PATH" \
 && cd /opt/pw \
 && npm init -y >/dev/null \
 && npm install @playwright/mcp \
 && node node_modules/playwright/cli.js install --with-deps chromium \
 && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
 && rm -rf /var/lib/apt/lists/*

# Filesystem MCP
RUN mkdir -p /opt/fs \
 && cd /opt/fs \
 && npm init -y >/dev/null \
 && npm install @modelcontextprotocol/server-filesystem \
 && chmod -R a+rX /opt/fs

# Sequential Thinking MCP
RUN mkdir -p /opt/seqthink \
 && cd /opt/seqthink \
 && npm init -y >/dev/null \
 && npm install @modelcontextprotocol/server-sequential-thinking \
 && chmod -R a+rX /opt/seqthink

# Agy Hub 원격 브릿지 워커 스크립트 내장 (호스트 수동 복사 불필요)
COPY worker/agy_bridge.py /opt/agy_bridge.py
RUN chmod 644 /opt/agy_bridge.py \
 && python3 -m py_compile /opt/agy_bridge.py

# 컨테이너 간 직접 협업용 Peer MCP + 내부 RPC 데몬 + 공용 큐 MCP 내장 (외부 패키지 불필요)
COPY peer/peer-daemon.js /opt/peer/peer-daemon.js
COPY peer/peer-mcp.js /opt/peer/peer-mcp.js
COPY queue/queue-mcp.js /opt/queue/queue-mcp.js
RUN chmod 755 /opt/peer/peer-daemon.js /opt/peer/peer-mcp.js /opt/queue/queue-mcp.js \
 && node --check /opt/peer/peer-daemon.js \
 && node --check /opt/peer/peer-mcp.js \
 && node --check /opt/queue/queue-mcp.js

# 기본 node 계정(uid 1000)으로 agy 설치
USER node
ENV HOME=/home/node \
    PATH=/home/node/.local/bin:$PATH
RUN mkdir -p /home/node/.local/share/keyrings /home/node/.config /home/node/.gemini \
 && curl -fsSL https://antigravity.google/cli/install.sh | bash \
 && agy --version

COPY --chown=node:node entrypoint.sh /home/node/entrypoint.sh
COPY --chown=node:node healthcheck.sh /home/node/healthcheck.sh
COPY --chown=node:node pin-gateway.js /home/node/pin-gateway.js
RUN chmod +x /home/node/entrypoint.sh /home/node/healthcheck.sh \
 && sh -n /home/node/entrypoint.sh \
 && sh -n /home/node/healthcheck.sh \
 && node --check /home/node/pin-gateway.js

# root로 시작해 entrypoint가 볼륨 소유자를 맞춘 뒤 node로 전환한다
USER root
RUN setpriv --version
WORKDIR /workspace
EXPOSE 7681
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD /home/node/healthcheck.sh
ENTRYPOINT ["/usr/bin/tini", "--", "/home/node/entrypoint.sh"]
CMD ["sleep", "infinity"]
