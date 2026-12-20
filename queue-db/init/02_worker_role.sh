#!/bin/sh
set -e

WORKER_USER="${QUEUE_WORKER_USER:-queue_worker}"
WORKER_PASS="${QUEUE_WORKER_PASSWORD:-}"

if [ -z "$WORKER_PASS" ]; then
  echo "[queue-db] QUEUE_WORKER_PASSWORD not set; skipping least-privilege worker role creation."
  exit 0
fi

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v worker_user="$WORKER_USER" -v worker_pass="$WORKER_PASS" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE', :'worker_user', :'worker_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'worker_user')\gexec

SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'worker_user', :'worker_pass')\gexec

GRANT USAGE ON SCHEMA public TO queue_worker;
GRANT SELECT, INSERT, UPDATE ON
    agents,
    work_orders,
    work_order_deps,
    work_order_attempts,
    work_order_artifacts,
    channel_deliveries,
    work_order_events
TO queue_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO queue_worker;
GRANT EXECUTE ON FUNCTION claim_next_work_order(TEXT, TEXT, TEXT, INTEGER) TO queue_worker;
GRANT EXECUTE ON FUNCTION submit_work_order_answer(TEXT, TEXT, TEXT, TEXT) TO queue_worker;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM queue_worker;
EOSQL
echo "[queue-db] Least-privilege role '$WORKER_USER' configured (SELECT/INSERT/UPDATE only, no DROP/DELETE)."
