# JEEprakriti Relay Server

High-availability Express API server for **JEEprakriti** running on a rolling 5-hour auto-restart GitHub Actions workflow with persistent **Supabase PostgreSQL** storage and HTTPS edge tunneling.

## Security
- Zero credentials, API keys, or database URLs are stored in this repository.
- All runtime secrets (`DATABASE_URL`, `RELAY_GH_PAT`, optional `AI_API_KEY`) are injected exclusively through encrypted GitHub Actions Secrets.
- Question bank assets are hosted on Release `data-v1`.
- The active public tunnel URL is published to Release `live` (`endpoint.json`) and synced via heartbeat into `jee_server_runtime` in PostgreSQL.
