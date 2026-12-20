# Peer & Direct Hub API (`peer-daemon.js`)

컨테이너 내부 네트워크(`default`, 포트 `8790`, 호스트 비노출)에서 동작하는 경량 HTTP RPC/SSE API입니다.
- **Peer MCP (`peer-mcp.js`)**: 에이전트끼리(`agy-1` ↔ `agy-2` ↔ `agy-3`) 직접 대화·자동 라우팅·병렬 브로드캐스트에 사용
- **Agy Hub 완전통합 (레벨 2)**: Agy Hub 백엔드가 폴링 워커(`agy_bridge.py`) 없이 컨테이너에 직접 작업을 전송하고 SSE로 실시간 스트리밍할 때 사용

## 인증
모든 엔드포인트는 헤더 인증이 필요합니다.
```http
Authorization: Bearer <PEER_TOKEN>
```

## 엔드포인트

| Method | Path | 용도 |
|---|---|---|
| `GET` | `/health` | 생존 여부, `busy` (`peer-daemon` + `agy_bridge` 합산), `running_tasks`, `max_concurrent` |
| `GET` | `/info?fresh=1` | Agy Hub 워커 등록용 통합 정보 (`worker_id`, `display_name`, `available_models`, `quota`, `busy`, `workdir`) |
| `GET` | `/usage?fresh=1` | `agy usage` 원문 + 파싱된 구조화 `quota` 배열 (`group`, `window`, `remaining_pct`, `reset_at`) |
| `GET` | `/models?fresh=1` | `agy models` 파싱 결과 (`available_models`) |
| `POST` | `/tasks` | 비동기 작업 시작 (`depth` 생략 시 `0` = Hub 최상위 호출 → 에이전트가 1단계 Peer MCP 위임 가능) |
| `POST` | `/ask` | 동기 작업 실행 (`wait_sec` 기본 120초, 초과 시 `status="running"` + `task_id` 반환) |
| `GET` | `/tasks` | 최근 20개 작업 목록 조회 |
| `GET` | `/tasks/:id?wait_sec=15` | 작업 상태·결과(`output_markdown`, `conversation_id`, `attachments`) 조회 (최대 60초 long-poll) |
| `GET` | `/tasks/:id/stream` | **SSE 실시간 스트리밍** (`event: progress`, `event: done`) |
| `POST` | `/tasks/:id/cancel` | 실행 중인 작업 취소 (`SIGTERM` → 5초 후 `SIGKILL`) |

## `POST /tasks` 요청 예시 (Agy Hub → `http://agy-1:8790/tasks`)
```json
{
  "prompt": "시장 조사 결과를 /workspace/report.md로 작성해 줘",
  "conversation_id": "",
  "model": "",
  "workdir": "/workspace",
  "attachments": [
    { "name": "data.csv", "path": "/workspace/_work/data.csv" }
  ],
  "timeout_sec": 1200,
  "depth": 0
}
```

## `GET /tasks/:id` 완료 응답 예시
```json
{
  "task_id": "pt_a1b2c3d4e5f6",
  "peer_id": "agy-1",
  "peer_name": "agy-1",
  "status": "done",
  "conversation_id": "conv_...",
  "output": "...",
  "output_markdown": "...",
  "error": null,
  "error_text": "",
  "attachments": [
    {
      "name": "report.md",
      "path": "/workspace/report.md",
      "rel_path": "report.md",
      "mime_type": "text/markdown",
      "size": 4096
    }
  ],
  "exit_code": 0,
  "elapsed_sec": 24
}
```
