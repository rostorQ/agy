# Synology Docker용 agy 에이전트

Antigravity CLI(agy) + Playwright(Chromium) + 웹 터미널(ttyd) 컨테이너.
- 웹 제어와 스크린샷: Playwright MCP (헤드리스 Chromium)
- 결과 파일: `/workspace` (NAS 공유폴더). 스크린샷은 `/workspace/screenshots`
- 브라우저 접속: 웹 터미널(포트 7681)

> 상태: 파일만 작성했고 빌드/실행은 검증하지 않았다(작성 PC에 docker 없음). 아래 "확인 필요"는 실제 NAS에서 확인한다.

## 설치 (Dockge)

1. Dockge의 stacks 폴더(예: `/volume1/docker/stacks/agy-agent/`)에 다음 파일을 그대로 넣는다.
   `Dockerfile`, `entrypoint.sh`, `healthcheck.sh`, `pin-gateway.js`, `docker-compose.yml`(Dockge는 `compose.yaml`로 이름을 바꿔도 된다), `.env`
2. Dockge에서 스택을 열고 Deploy(또는 `docker compose up -d --build`)를 누른다.
3. 파일을 고친 뒤 다시 올릴 때는 `docker-compose.yml`의 `image: agy-agent:숫자`를 올려야 새로 빌드된다. 숫자를 안 올리면 Dockge가 기존 이미지를 그대로 쓴다. 또는 터미널에서 `docker compose build --no-cache`.
4. 웹 터미널은 기본으로 사내망에서 접속된다: `http://NAS주소:7681`. HTTP라 PIN이 평문으로 전송되므로 인터넷에는 열지 않는다.
5. 데이터 폴더(`/volume1/docker/agy-agent/...`)는 컨테이너가 시작할 때 권한을 맞추므로 `chown` 없이 둬도 된다. 폴더가 없으면 Docker가 만든다.
6. `.env`에는 평문 비밀번호/PIN이 들어 있다. NAS에 올린 뒤 SSH로 한 번 `chmod 600 .env`를 실행해 소유자 외 읽기를 막는다(작성 PC가 Windows라 여기서는 적용되지 않는다).

아래 "설치 (NAS)"는 SSH로 직접 설치할 때의 방법이다.

## 설치 (NAS, SSH)

1. 이 폴더를 NAS의 `/volume1/docker/agy-agent/build/`에 복사한다.
2. 데이터 폴더를 만들고 소유자를 uid 1000으로 맞춘다 (SSH).
   ```
   sudo mkdir -p /volume1/docker/agy-agent/{workspace,gemini,config,keyrings}
   sudo chown -R 1000:1000 /volume1/docker/agy-agent/{workspace,gemini,config,keyrings}
   ```
3. `.env.example`을 `.env`로 복사하고 값을 입력한다.
   - `KEYRING_PASSWORD`: 임의의 긴 문자열. 한 번 정하면 바꾸지 않는다.
   - `WEB_TERMINAL_PIN`: 웹 터미널 4자리 숫자 PIN. 비우거나 4자리 숫자가 아니면 웹 터미널이 꺼진다.
4. 빌드 및 실행.
   ```
   cd /volume1/docker/agy-agent/build
   sudo docker compose up -d --build
   ```
   (DSM Container Manager > 프로젝트에서 이 폴더로 만들어도 된다.)

## 사용

### 1) 웹 터미널 (브라우저)
- 같은 사내망의 PC에서: `http://NAS주소:7681`. 브라우저에 `0.0.0.0`을 입력하면 접속되지 않는다(NAS의 실제 IP를 쓴다).
- HTTP라 PIN이 평문으로 전송된다. 사내망 안에서만 쓰고, 외부는 아래 "외부 접속"을 따른다.
- 브라우저로 접속하면 4자리 PIN 입력 화면이 표시되며, `.env`의 `WEB_TERMINAL_PIN`을 입력하면 세션 쿠키가 발급되어 tmux 세션(`agy`) 안에서 `agy`가 바로 실행된다(5회 실패 시 60초 잠금).
- 브라우저 탭을 닫아도 tmux 세션은 컨테이너 안에서 계속 살아 있다. 다시 접속하면 끊기기 전 화면 그대로 이어진다(모바일 네트워크 전환/끊김에도 유지).
- 웹 터미널에서 이미지를 `Ctrl+V`로 붙여넣거나 파일로 드래그 앤 드롭하면 `/workspace/_uploads/`에 저장되고 저장 경로가 터미널 입력으로 자동 삽입된다.
- `tmux` 마우스 드래그(OSC 52) 및 일반 텍스트 선택 시 브라우저 클립보드로 자동 복사된다.

### 2) SSH 터미널
```
sudo docker exec -it -u node agy-agent tmux attach -t agy
```
- `-u node`가 필요하다. 없으면 root로 들어가 `agy`가 다른 홈(`/root`)을 쓰고, 키링과 설정이 보이지 않는다.
- 웹 터미널과 SSH가 같은 tmux 세션(`agy`)을 공유한다. 한쪽에서 보던 화면을 다른 쪽에서 그대로 이어볼 수 있다(예: PC에서 작업 중 화면을 휴대폰에서 바로 확인).
- tmux 세션에서 빠져나오되 끊지 않으려면 `Ctrl+b` `d`.
- 컨테이너 시작 시 `workspace/tmux/tmux.conf`(`mouse on`, `history-limit 10000`)가 없으면 자동 생성되고 `/home/node/.config/tmux/tmux.conf`에 심볼릭 링크로 연결된다(기존 파일 내용은 덮어쓰지 않고 보존).

### 3) 스크린샷 / 웹 제어 (agy 안에서 자연어로)
```
https://example.com 에 접속해서 전체 화면 스크린샷을 찍어 줘
```
- 파일은 스택 폴더 안의 `workspace/screenshots/`에 저장된다(컨테이너 안에서는 `/workspace/screenshots/`). Dockge 스택 폴더를 File Browser로 열면 바로 보인다.
- 파일명을 지정하면 `screenshots`가 아니라 현재 작업 디렉터리에 저장된다(작성 PC에서 확인). 지정하려면 "`/workspace/screenshots/이름.png`로 저장"처럼 전체 경로로 말한다.
- `/mcp`로 playwright 서버가 enabled인지 확인한다. 사용 가능한 도구 이름은 서버 버전에 따라 다르다(확인 필요).

### 4) 파일시스템 MCP (agy 안에서 자연어로)
```
/workspace/report 폴더에서 .xlsx 파일을 모두 찾아 줘
```
- 공식 `@modelcontextprotocol/server-filesystem`을 사용한다. 접근 범위는 `/workspace`로 제한돼 있어 그 밖의 경로는 읽거나 쓸 수 없다.
- `/mcp`로 filesystem 서버가 enabled인지 확인한다.

### 5) Fetch MCP (URL 콘텐츠 조회)
```
https://example.com/notice 페이지 내용을 요약해 줘
```
- 공식 `mcp-server-fetch`(Python). 브라우저를 띄우지 않고 URL 응답을 바로 가져와 분석한다. 화면이 필요 없는 단순 조회는 Playwright보다 이 서버가 가볍다.
- `/mcp`로 fetch 서버가 enabled인지 확인한다.

### 6) Sequential Thinking MCP (복잡한 작업 스크래치패드)
- 공식 `@modelcontextprotocol/server-sequential-thinking`. agy가 여러 단계로 나뉘는 복잡한 작업을 할 때 생각을 단계별로 기록·수정·분기하도록 돕는다. 사용자가 직접 호출하는 게 아니라 agy가 필요할 때 내부적으로 쓴다.

### 작업물 저장 위치
- 모든 작업물은 스택 폴더 안의 `workspace/`에 저장되도록 설정돼 있다. 컨테이너의 작업 디렉터리가 `/workspace`이고, 시작할 때 `/workspace/AGENTS.md`에 저장 규칙을 만들어 둔다(agy가 항상 적용).
- 규칙은 AI에게 주는 지침이라 100% 강제는 아니다. 다른 곳에 저장했다면 "/workspace에 저장해 줘"라고 다시 요청한다.
- 규칙을 바꾸려면 `workspace/AGENTS.md`를 직접 고친다. 이미 있으면 컨테이너가 덮어쓰지 않는다.
- 컨테이너 안의 `/workspace` 밖(예: `/tmp`)에 저장된 파일은 컨테이너를 재생성하면 사라진다.

### 4) 비대화형 / 예약 실행
```
sudo docker exec -u node agy-agent agy -p "https://example.com 스크린샷을 찍어 줘" --dangerously-skip-permissions
```
- 비대화형은 도구 승인 질문에 답할 수 없으므로 `--dangerously-skip-permissions`가 필요하다. 신뢰하는 프롬프트에만 쓴다.
- 예약은 DSM 작업 스케줄러에 위 명령을 등록한다.

## 외부 접속 (보안)

웹 터미널은 컨테이너 안의 셸과 agy를 그대로 열어 주는 것이므로 노출 범위를 최소화한다.
- 기본은 `.env`의 `WEB_TERMINAL_BIND=0.0.0.0`으로 모든 인터페이스에 연다(사내망 접속용). 외부(인터넷)에서 쓰려면 `.env`에서 `WEB_TERMINAL_BIND=127.0.0.1`로 바꾸고(컨테이너 재시작 필요) DSM 제어판 > 로그인 포털 > 고급 > 역방향 프록시에서 HTTPS로 7681을 연결한다.
- DSM 방화벽을 켜 두었다면 7681 포트를 사내망 IP 대역만 허용한다.
- 포트포워딩으로 7681을 인터넷에 직접 열지 않는다. 필요하면 VPN 또는 DSM 방화벽의 IP 제한을 쓴다.
- 웹 터미널 PIN 로그인은 세션 쿠키 기반이나 HTTPS(역방향 프록시) 없이 외부에서 쓰면 PIN과 쿠키가 평문으로 전달된다.
- 이 셸에서는 `--dangerously-skip-permissions`를 쓰지 않으면 도구 실행마다 승인을 묻는다. 웹 터미널을 쓰는 사람이 승인 권한을 가진다.

## 인증 (Google 계정 로그인)

컨테이너에는 브라우저와 OS 키링이 없다. agy는 토큰을 Secret Service(D-Bus) 키링에 저장하므로, 컨테이너가 D-Bus 세션과 gnome-keyring을 띄우고 `KEYRING_PASSWORD`로 잠금을 해제한다. 토큰은 `keyrings` 볼륨에 남아 재시작해도 유지된다.

최초 1회 로그인(웹 터미널 또는 SSH 터미널에서):
1. `agy` 실행. SSH 환경으로 감지되면 인증 URL이 출력된다.
2. 터미널 창을 넓혀 URL이 줄바꿈되지 않게 하고, PC 브라우저에서 열어 로그인한다.
3. 브라우저에 표시된 인증 코드를 터미널에 붙여넣는다.
4. `docker restart agy-agent` 후 다시 로그인을 요구하지 않는지 확인한다.

로그인을 계속 요구하면 `~/.gemini/antigravity-cli/log/`에서 D-Bus/keyring 오류(`failed to unlock correct collection` 등)를 확인한다.
API 키 방식으로 바꾸려면 `.env`에 `GEMINI_API_KEY`를 넣는다. 컨테이너가 `settings.json`에 `"modelProvider": "gemini"`를 만들어 준다(파일이 없을 때만).

## 점검 순서 (처음 한 번)

```
sudo docker logs agy-agent                         # [entrypoint] 경고 확인
sudo docker exec -u node agy-agent agy mcp list    # playwright enabled 확인
sudo docker exec -u node agy-agent ttyd --version
sudo docker exec -u node agy-agent agy -p "1+1은?" --print-timeout 60s   # 모델 호출 확인
```

## 확인 필요

- 키링 방식 로그인은 미검증이다. 키링 없는 Linux에서 로그인이 유지되지 않는다는 이슈(google-antigravity/antigravity-cli #53, #57)가 있다.
- `KEYRING_PASSWORD`, `WEB_TERMINAL_PIN`은 `.env`에 평문으로 저장되므로 NAS 폴더 접근 권한을 제한한다.
- Playwright MCP 서버가 실제로 기동해 응답하는지. 작성 PC에서 핸드셰이크를 시도했으나 응답이 없었고 원인은 확인하지 못했다.
- ttyd는 GitHub 최신 릴리스 바이너리를 빌드 시 내려받는다. 빌드하는 네트워크에서 github.com이 막혀 있으면 실패한다(작성 PC의 사내망에서는 차단 페이지로 리다이렉트됐다).
- NAS가 사내망 안이면 모델 호출(`googleapis.com` 스트리밍)이 차단될 수 있다. 작성 PC에서는 로그인까지 되고 모델 호출 단계에서 연결이 끊겼다.
- NAS CPU 아키텍처(x86_64/arm64): agy 설치 스크립트와 ttyd 다운로드 모두 둘을 지원한다.
