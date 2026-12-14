    FROM node:22-bookworm-slim

    # DBUS_SESSION_BUS_ADDRESS를 고정 소켓으로 지정: docker exec / 웹 터미널 셸도 같은 키링을 쓰게 함
    # LANG/LC_ALL: 로케일 미설정 시 기본값 C/POSIX로 떨어져 한글이 터미널에서 깨짐 (locale-gen 없이 쓸 수 있는 C.UTF-8 사용)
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
    # 브라우저는 MCP가 의존하는 playwright 버전으로 설치해야 버전이 맞는다.
    RUN mkdir -p /opt/pw "$PLAYWRIGHT_BROWSERS_PATH" \
     && cd /opt/pw \
     && npm init -y >/dev/null \
     && npm install @playwright/mcp \
     && node node_modules/playwright/cli.js install --with-deps chromium \
     && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
     && rm -rf /var/lib/apt/lists/*

    # Filesystem MCP (agy가 /workspace 파일을 더 안정적으로 읽고/쓰고/검색하게 함)
    RUN mkdir -p /opt/fs \
     && cd /opt/fs \
     && npm init -y >/dev/null \
     && npm install @modelcontextprotocol/server-filesystem \
     && chmod -R a+rX /opt/fs

    # Sequential Thinking MCP (복잡한 다단계 작업을 단계별로 기록/수정하는 스크래치패드)
    RUN mkdir -p /opt/seqthink \
     && cd /opt/seqthink \
     && npm init -y >/dev/null \
     && npm install @modelcontextprotocol/server-sequential-thinking \
     && chmod -R a+rX /opt/seqthink

    # 기본 node 계정(uid 1000)으로 agy 설치
    USER node
    ENV HOME=/home/node \
        PATH=/home/node/.local/bin:$PATH
    # 볼륨 마운트 지점을 미리 node 소유로 만들어 둠 (없으면 Docker가 root 소유로 생성)
    RUN mkdir -p /home/node/.local/share/keyrings /home/node/.config /home/node/.gemini \
     && curl -fsSL https://antigravity.google/cli/install.sh | bash \
     && agy --version

    COPY --chown=node:node entrypoint.sh /home/node/entrypoint.sh
    COPY --chown=node:node healthcheck.sh /home/node/healthcheck.sh
    COPY --chown=node:node pin-gateway.js /home/node/pin-gateway.js
    RUN chmod +x /home/node/entrypoint.sh /home/node/healthcheck.sh

    # root로 시작해 entrypoint가 볼륨 소유자를 맞춘 뒤 node로 전환한다 (setpriv가 없으면 빌드 실패)
    USER root
    RUN setpriv --version
    WORKDIR /workspace
    EXPOSE 7681
    # PIN 게이트웨이 및 내부 웹 터미널(ttyd) 생존 여부 확인. entrypoint.sh의 워치독과는 별개로 docker/Dockge 상태 표시용
    # start-period=60s: entrypoint의 키링 자체점검(최대 30s) + Playwright MCP 점검(최대 10s)이
    # 게이트웨이/ttyd 기동보다 앞서 순차 실행되므로, 그 지연을 덮을 만큼 여유를 둔다
    HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
      CMD /home/node/healthcheck.sh
    ENTRYPOINT ["/usr/bin/tini", "--", "/home/node/entrypoint.sh"]
    CMD ["sleep", "infinity"]