-- ==============================================================================
-- AI Hub 전용 작업큐 PostgreSQL 스키마 (7 테이블 풀스펙 + 자동 트리거 + 에이전트 헬퍼 함수)
-- - 외부 에이전트가 직접 SELECT / UPDATE 해도 타임스탬프·DAG 언락·SSE NOTIFY가 자동 동작
-- ==============================================================================

CREATE TABLE IF NOT EXISTS agents (
    id                TEXT PRIMARY KEY,
    display_name      TEXT NOT NULL,
    channel_type      TEXT NOT NULL DEFAULT 'api',
    role_tags         TEXT NOT NULL DEFAULT '[]',
    capabilities      TEXT NOT NULL DEFAULT '[]',
    cost_tier         TEXT NOT NULL DEFAULT 'oauth_free',
    max_concurrency   INTEGER NOT NULL DEFAULT 1,
    active_count      INTEGER NOT NULL DEFAULT 0,
    enabled           INTEGER NOT NULL DEFAULT 1,
    last_heartbeat_at TEXT,
    meta_json         TEXT NOT NULL DEFAULT '{}',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_orders (
    id                          TEXT PRIMARY KEY,
    idempotency_key             TEXT UNIQUE,
    parent_run_id               TEXT,
    title                       TEXT NOT NULL,
    prompt                      TEXT NOT NULL,
    role_tag                    TEXT NOT NULL DEFAULT 'general',
    required_capabilities_json  TEXT NOT NULL DEFAULT '[]',
    cost_tier                   TEXT NOT NULL DEFAULT 'oauth_free',
    priority                    INTEGER NOT NULL DEFAULT 5,
    depends_on_json             TEXT NOT NULL DEFAULT '[]',
    input_files_json            TEXT NOT NULL DEFAULT '[]',
    expected_output             TEXT NOT NULL DEFAULT 'markdown_report',
    acceptance_criteria         TEXT NOT NULL DEFAULT '',
    require_approval            INTEGER NOT NULL DEFAULT 0,
    status                      TEXT NOT NULL DEFAULT 'pending',
    claimed_by                  TEXT NOT NULL DEFAULT '',
    lease_token                 TEXT NOT NULL DEFAULT '',
    lease_until                 TEXT,
    retry_count                 INTEGER NOT NULL DEFAULT 0,
    max_retries                 INTEGER NOT NULL DEFAULT 3,
    result_markdown             TEXT NOT NULL DEFAULT '',
    output_file_path            TEXT NOT NULL DEFAULT '',
    quality_report_json         TEXT NOT NULL DEFAULT '{}',
    last_error                  TEXT NOT NULL DEFAULT '',
    created_at                  TEXT NOT NULL,
    updated_at                  TEXT NOT NULL,
    completed_at                TEXT
);

CREATE INDEX IF NOT EXISTS idx_wo_claim  ON work_orders(status, cost_tier, role_tag, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_wo_lease  ON work_orders(status, lease_until);
CREATE INDEX IF NOT EXISTS idx_wo_parent ON work_orders(parent_run_id);

CREATE TABLE IF NOT EXISTS work_order_deps (
    order_id      TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    depends_on_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    pass_output   INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (order_id, depends_on_id),
    CHECK (order_id <> depends_on_id)
);

CREATE INDEX IF NOT EXISTS idx_deps_upstream ON work_order_deps(depends_on_id);

CREATE TABLE IF NOT EXISTS work_order_attempts (
    id              BIGSERIAL PRIMARY KEY,
    order_id        TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    attempt_no      INTEGER NOT NULL,
    agent_id        TEXT NOT NULL,
    cost_tier       TEXT NOT NULL,
    lease_token     TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'running',
    output_markdown TEXT NOT NULL DEFAULT '',
    quality_passed  INTEGER,
    quality_reasons TEXT NOT NULL DEFAULT '[]',
    error_message   TEXT NOT NULL DEFAULT '',
    tokens_used     INTEGER NOT NULL DEFAULT 0,
    cost_usd        DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    started_at      TEXT NOT NULL,
    finished_at     TEXT,
    UNIQUE (order_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS work_order_artifacts (
    id             TEXT PRIMARY KEY,
    order_id       TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    direction      TEXT NOT NULL DEFAULT 'output',
    file_path      TEXT NOT NULL,
    mime_type      TEXT NOT NULL DEFAULT 'text/markdown',
    extracted_text TEXT NOT NULL DEFAULT '',
    source_channel TEXT NOT NULL DEFAULT 'api',
    created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_art_order ON work_order_artifacts(order_id, direction);

CREATE TABLE IF NOT EXISTS channel_deliveries (
    id                  TEXT PRIMARY KEY,
    order_id            TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    channel_type        TEXT NOT NULL,
    external_ref        TEXT,
    callback_token_hash TEXT,
    direction           TEXT NOT NULL DEFAULT 'outbound',
    delivery_status     TEXT NOT NULL DEFAULT 'sent',
    raw_payload         TEXT NOT NULL DEFAULT '',
    expires_at          TEXT,
    created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deliv_ext   ON channel_deliveries(channel_type, external_ref);
CREATE INDEX IF NOT EXISTS idx_deliv_token ON channel_deliveries(callback_token_hash);

CREATE TABLE IF NOT EXISTS work_order_events (
    id           BIGSERIAL PRIMARY KEY,
    order_id     TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    event_type   TEXT NOT NULL,
    actor        TEXT NOT NULL DEFAULT 'system',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_order ON work_order_events(order_id, id DESC);

-- 외부 에이전트가 직접 UPDATE work_orders 했을 때도 타임스탬프/완료시각 자동 갱신
CREATE OR REPLACE FUNCTION fn_work_orders_before_update() RETURNS TRIGGER AS $$
DECLARE
    now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
BEGIN
    IF NEW.updated_at IS NULL OR NEW.updated_at = OLD.updated_at THEN
        NEW.updated_at := now_txt;
    END IF;
    IF NEW.status = 'completed' AND (OLD.status IS DISTINCT FROM 'completed') THEN
        IF NEW.completed_at IS NULL OR NEW.completed_at = '' THEN
            NEW.completed_at := now_txt;
        END IF;
        NEW.lease_until := NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_work_orders_before_update ON work_orders;
CREATE TRIGGER trg_work_orders_before_update
    BEFORE UPDATE ON work_orders
    FOR EACH ROW EXECUTE FUNCTION fn_work_orders_before_update();

-- 선행 완료 시 후속 DAG 자동 언락 + AI Hub 실시간 SSE 통지(NOTIFY queue_events)
CREATE OR REPLACE FUNCTION fn_work_orders_after_write() RETURNS TRIGGER AS $$
DECLARE
    dep_rec RECORD;
    pending_cnt INTEGER;
    now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status = 'completed' AND (OLD.status IS DISTINCT FROM 'completed') THEN
        FOR dep_rec IN
            SELECT d.order_id, d.pass_output
            FROM work_order_deps d
            JOIN work_orders child ON child.id = d.order_id
            WHERE d.depends_on_id = NEW.id AND child.status = 'blocked'
        LOOP
            SELECT COUNT(*) INTO pending_cnt
            FROM work_order_deps d2
            JOIN work_orders parent ON parent.id = d2.depends_on_id
            WHERE d2.order_id = dep_rec.order_id AND parent.status <> 'completed';

            IF pending_cnt = 0 THEN
                UPDATE work_orders
                SET status = 'pending',
                    input_files_json = CASE
                        WHEN dep_rec.pass_output = 1
                             AND NEW.output_file_path IS NOT NULL
                             AND NEW.output_file_path <> ''
                             AND NOT (COALESCE(NULLIF(input_files_json, ''), '[]')::jsonb ? NEW.output_file_path)
                        THEN (COALESCE(NULLIF(input_files_json, ''), '[]')::jsonb || to_jsonb(NEW.output_file_path))::text
                        ELSE input_files_json
                    END,
                    updated_at = now_txt
                WHERE id = dep_rec.order_id AND status = 'blocked';
            END IF;
        END LOOP;
    END IF;

    PERFORM pg_notify(
        'queue_events',
        json_build_object(
            'op', TG_OP,
            'id', NEW.id,
            'status', NEW.status,
            'claimed_by', NEW.claimed_by
        )::text
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_work_orders_after_write ON work_orders;
CREATE TRIGGER trg_work_orders_after_write
    AFTER INSERT OR UPDATE ON work_orders
    FOR EACH ROW EXECUTE FUNCTION fn_work_orders_after_write();

-- 외부 에이전트용 원샷 Claim 함수 (FOR UPDATE SKIP LOCKED로 중복 선점 원천 차단)
CREATE OR REPLACE FUNCTION claim_next_work_order(
    p_agent_id TEXT,
    p_role_tag TEXT DEFAULT NULL,
    p_max_tier TEXT DEFAULT 'premium',
    p_lease_seconds INTEGER DEFAULT 600
) RETURNS SETOF work_orders AS $$
DECLARE
    v_max_rank INTEGER := CASE p_max_tier WHEN 'oauth_free' THEN 0 WHEN 'standard' THEN 1 ELSE 2 END;
    v_now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
    v_lease_txt TEXT := to_char((CURRENT_TIMESTAMP + make_interval(secs => p_lease_seconds)) AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
    v_token TEXT := 'lt_' || substr(md5(random()::text || clock_timestamp()::text), 1, 16);
    v_id TEXT;
BEGIN
    SELECT id INTO v_id
    FROM work_orders
    WHERE status = 'pending'
      AND (CASE cost_tier WHEN 'oauth_free' THEN 0 WHEN 'standard' THEN 1 ELSE 2 END) <= v_max_rank
      AND (p_role_tag IS NULL OR p_role_tag = '' OR role_tag = p_role_tag OR role_tag = 'general')
    ORDER BY priority DESC, created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1;

    IF v_id IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    UPDATE work_orders
    SET status = 'working',
        claimed_by = p_agent_id,
        lease_token = v_token,
        lease_until = v_lease_txt,
        updated_at = v_now_txt
    WHERE id = v_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

-- 외부 에이전트용 원샷 답변 제출 함수
CREATE OR REPLACE FUNCTION submit_work_order_answer(
    p_order_id TEXT,
    p_agent_id TEXT,
    p_answer TEXT,
    p_output_file TEXT DEFAULT ''
) RETURNS SETOF work_orders AS $$
DECLARE
    v_now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
BEGIN
    RETURN QUERY
    UPDATE work_orders
    SET status = 'completed',
        claimed_by = COALESCE(NULLIF(p_agent_id, ''), claimed_by),
        result_markdown = p_answer,
        output_file_path = COALESCE(p_output_file, ''),
        lease_until = NULL,
        updated_at = v_now_txt,
        completed_at = v_now_txt
    WHERE id = p_order_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;
