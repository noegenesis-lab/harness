# @noegenesis/harness-daemon

Central single-instance daemon, pluggable SQLite/Turso storage with append-only trace events, and localhost HTTP/SSE API for multi-host autonomous wakeups and multi-level recursive delegation (`L0 -> L1 -> L2`).

## CLI Usage

```bash
# Start with default zero-dependency SQLite (Node.js built-in node:sqlite)
noema daemon start --data-dir ~/.noema-daemon --port 43120

# Start with configurable Turso / libSQL backend (requires @libsql/client installed)
NOEMA_DAEMON_STORAGE=turso \
NOEMA_TURSO_URL=libsql://your-db.turso.io \
NOEMA_TURSO_AUTH_TOKEN=... \
noema daemon start

# Check status / stop
noema daemon status
noema daemon stop

# Import an existing state.json file (idempotent upsert)
noema daemon import-state ~/.gemini/noema-wakeup/state.json

# Run stateless stdio MCP proxy forwarding NOEMA_CALLER_DELEGATION_ID per tools/call
noema mcp --socket ~/.noema-daemon/daemon.sock
```

## Storage Configuration

| Env Variable | Default | Description |
| --- | --- | --- |
| `NOEMA_DAEMON_STORAGE` | `sqlite` | `sqlite` (built-in `node:sqlite`, WAL mode) or `turso` (optional `@libsql/client`). |
| `NOEMA_DAEMON_DATA_DIR` | `~/.noema-daemon` | Root directory for `daemon.sqlite`, `daemon.sock`, scripts, and spilled outputs. |
| `NOEMA_DAEMON_DB` | `<dataDir>/daemon.sqlite` | Override SQLite database file path. |
| `NOEMA_TURSO_URL` | `file:<dbPath>` | libSQL / Turso URL (`file:...`, `libsql://...`, or `https://...`). |
| `NOEMA_TURSO_AUTH_TOKEN` | — | Optional auth token for remote Turso Cloud (never persisted or logged). |
| `NOEMA_DAEMON_SOCKET` | `<dataDir>/daemon.sock` | Override Unix socket path (`0600`). |

## Localhost HTTP + SSE API & Dashboard

Binds strictly to `127.0.0.1` (default port `43120`). Open `http://127.0.0.1:43120/` in your browser for the built-in dashboard UI (DAG topology, per-harness metrics, node inspector with paginated full-output reader, live SSE trace timeline, `steer`/`abort`/`cancel`/subtree cancel controls, and daemon-hosted L0 launcher).

- `GET /` and `GET /dashboard/*` (static dashboard assets)
- `GET /health`
- `GET /api/state`
- `GET /api/rules`
- `GET /api/delegations` (`?rootRunId=&groupId=&parentSessionId=`)
- `GET /api/delegations/:id`
- `GET /api/delegations/:id/output` (`?turnIndex=&offset=&maxChars=&tail=true`)
- `POST /api/delegations/spawn`
- `POST /api/delegations/:id/steer`
- `POST /api/delegations/:id/abort`
- `POST /api/delegations/:id/cancel` (`{ cascade?: boolean }`)
- `POST /api/runs/:rootRunId/cancel`
- `GET /api/traces` (`?rootRunId=&delegationId=&sessionId=&type=&afterSeq=&limit=`)
- `GET /api/metrics/summary`
- `GET /api/events` (SSE live trace stream)
