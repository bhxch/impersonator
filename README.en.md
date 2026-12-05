English | [简体中文](README.md)

# Impersonator Proxy

An AI model proxy gateway with multiple backends, multiple endpoints, model mapping, and Anthropic↔OpenAI protocol conversion.

## Highlights

Unlike switcher tools such as cc-switch or magpie — where only one endpoint configuration is active globally at any given moment — this project runs as a persistent service that **exposes multiple groups of mapped endpoints simultaneously**:

- Multiple preset endpoints coexist: set a different env (e.g. point `ANTHROPIC_BASE_URL` at a different entry) before launching an agent, and that session uses a different preset
- Different sessions on the same machine can run different mappings at the same time — no interference, no toggling configs back and forth
- Model mapping and Anthropic↔OpenAI protocol conversion all happen at the gateway, transparent to clients
- The per-endpoint `responseModel` option controls whether the model name in responses passes through the upstream name (default) or is rewritten to the name the client requested; supported for both direct passthrough and protocol conversion
- Built-in admin console at `/_admin`: inspect backend/endpoint configs with tokens masked, preview model mapping resolution in a Playground, optional password protection; an optional sudo mode unlocks web-based endpoint editing and timed traffic capture, plus live log and request-stream views

For concrete endpoint and mapping configuration, see `impersonator.env.example`. For a multi-session, multi-endpoint walkthrough, see [docs/multi-session-best-practices.en.md](docs/multi-session-best-practices.en.md).

## Admin Page

Open `http://<host>:<port>/_admin` in a browser:

- **Config inspection**: backends table and endpoint cards; all token fields (`apiKey` / `inboundBearer` / `inboundApiKey`) are masked and complete values never leave the server; credentials embedded in `backend.target` are stripped as well
- **Playground**: pick an endpoint, type a model name, and preview the mapping resolution (matched pattern, target backend, final model name, protocol conversion) without sending real requests — resolution mirrors proxy behavior
- **Access protection**: `ADMIN_PASSWORD` (optional) — when set, all admin APIs require password login (JWT session, 7 days, HttpOnly cookie scoped to `Path=/_admin`); when unset the page is fully open — **intranet use only; always set a strong password when exposing the service through a reverse proxy**. Login failures are rate-limited (5 consecutive failures in 15 minutes → 5-minute lockout per source). `ADMIN_COOKIE_SECURE=true` adds the `Secure` flag to the session cookie (for TLS-terminating reverse proxies)

Note: `admin.html` is a runtime-required page file and must be deployed alongside `impersonator.js`; if missing, the admin page becomes unavailable (logged at startup and on access) while proxying is unaffected. Endpoint `path` values starting with `/_admin` conflict with the admin page — such configuration is an error.

### Sudo mode (web endpoint editing & capture)

Set `SUDO_PASSWORD` (separate from the view-only `ADMIN_PASSWORD`; use different values) to unlock write capabilities in the admin console; without it the page stays read-only and every write API returns 403:

- **Privilege escalation**: write operations require entering the sudo password first (`POST /_admin/api/sudo`); the session lasts 15 minutes (HttpOnly cookie, independent of the login session) and must be renewed after expiry; sudo failures share the same per-source rate limiting as login. Even when `ADMIN_PASSWORD` is unset (open page), write APIs are still gated by the sudo password — write power has exactly one key
- **Web endpoint editing**: add/edit endpoints and mappings, plus bulk operations (find & replace across pattern / target_model, bulk retarget backends); saving runs full validation (submissions containing masked credential values, duplicate paths, invalid regex, or missing backend references are rejected with 400), then atomically writes `ENDPOINTS_FILE` with mode 0600 and hot-reloads, with an audit log throughout; an optimistic-lock `rev` prevents concurrent overwrites — stale submissions get 409 with the latest rev
- **Capture toggle**: see the [Capture](#capture) section below

**Prefer using `ENDPOINTS_FILE` together with `ENV_FILE`**: hot reload works in both setups — when `ENDPOINTS_FILE` is configured through systemd `Environment=` (process env) while `ENV_FILE` is unset, both SIGHUP and web saves re-read config normally; the combined setup remains recommended so all config stays under the multi-file split (root-trusted first file + writable endpoint file). Note that when `ENV_FILE` is set but every file in its list is unreadable, reload still degrades (only the admin page is refreshed, config is not re-read — nginx-style, guarding against partially broken file layers).

### Logs

The admin console provides two live stream views:

- **Logs**: incremental fetch from the in-process log ring buffer (`LOG_BUFFER_SIZE`, 1000 entries by default), filterable by level (info / warn / error) and type (model mapping / protocol conversion / rate limit / endpoint changes / auth changes / config reload / capture / audit / other); the page keeps the most recent 5000 entries locally, with auto-scroll / pause / clear. The full log of record remains `journalctl -u impersonator`
- **Request stream**: a live stream of request metadata while capture is on (method / path / endpoint / backend / model names / status / duration — no headers or bodies; login suffices, no sudo), starting from when the page is opened, keeping at most 200 entries locally; click an entry to lazily load its detail (sudo required), with virtual scrolling for large JSON and a download path beyond limits

Note: a successful config reload (`systemctl reload` / an admin-page save) also clears the ring buffer, so the web log view starts over (sequence numbers stay monotonic, so incremental polling is unaffected); the full history of record remains journald.

### Capture

Capture is for live troubleshooting: within a timed window it records request/response traffic passing through the proxy. It requires `CAPTURE_DIR` and is toggled from the admin console after sudo escalation:

- **Timed window**: 15 minutes by default (any positive integer of minutes allowed); it stops automatically on expiry and can be renewed or stopped immediately; the toggle takes effect immediately without reload, and the service starts with capture off after a restart
- **On disk**: records are zstd-compressed into rolling files `<CAPTURE_DIR>/capture-YYYYMMDD-NNN.zst` (per-file rotation at 100MB by default, plus day rollover); `CAPTURE_KEEP_DAYS` (7 by default) prunes expired files; `CAPTURE_MAX_BODY` (1MB by default) truncates each side of a record
- **Memory bound**: the disk write queue holds at most 64 pending records (once full, new records are dropped with a one-time warning); each record's request and response sides are each truncated to `CAPTURE_MAX_BODY`, so worst-case memory ≈ 64 × 2 × `CAPTURE_MAX_BODY` (~128MB with the 1MB default; ~12.8GB if raised to 100MB — budget memory before raising it)
- **Directory**: `CAPTURE_DIR` should default to `/var/tmp/impersonator`; if the path's last segment is exactly `impersonator` it is used as the dedicated directory, otherwise it is treated as a shared parent and an `impersonator/` subdirectory inside it is used; missing directories are created automatically (mode 0700)
- ⚠️ **Privacy warning**: captures contain full conversation payloads and headers (credential-type values such as `authorization` / `cookie` are masked; message bodies land on disk verbatim) in a directory with mode 700 owned by root — readable by root only; stop the window and clean up the files when done investigating

For concrete endpoint and mapping configuration, see `impersonator.env.example`. For a multi-session, multi-endpoint walkthrough, see [docs/multi-session-best-practices.en.md](docs/multi-session-best-practices.en.md).

## Deployment

- Runtime: Bun
- Management: systemd (`systemctl restart/stop/status/reload impersonator`; `reload` hot-reloads config without dropping in-flight requests)
- Logs: `journalctl -u impersonator` (the reload audit log — endpoint add/remove, auth changes — lands here too)

### Config hot reload

After editing config, run `systemctl reload impersonator` (sends SIGHUP): the new config applies to subsequent requests while in-flight streaming requests are untouched; invalid config keeps the old one and logs the error, leaving the service unaffected. See the header of `impersonator.env.example` for what is reloadable.

One-time enablement: update `impersonator.service` (adds `Environment=ENV_FILE=...` and `ExecReload=/bin/kill -HUP $MAINPID`) → `systemctl daemon-reload` → `systemctl restart impersonator` once; from then on, config changes no longer need a restart.

⚠️ The pre-upgrade process has no SIGHUP handler — a bare `kill -HUP` will terminate it via the default signal disposition. Do not send HUP manually before the upgrade is deployed.

### Multi-file split & permissions

`ENV_FILE` (set in the unit) accepts colon-separated files, **first file wins**:

- The first entry must be a root-trusted file: it carries **all sensitive keys** (`BACKENDS`/`ADMIN_PASSWORD`/`LISTEN_*`, root-owned with strict permissions) and must NOT contain ENDPOINTS;
- Writable files may follow, holding only non-sensitive keys like `ENDPOINTS`, owned by whoever maintains endpoints;
- Same-key changes conflicting with the first file are ignored — adding ENDPOINTS back to the first file revokes endpoint-management power at any time.

Trust boundary: endpoint maintainers may change endpoints/mappings/inbound auth within non-sensitive keys (quota-theft risk if the service is exposed publicly), but cannot override keys the first file defines, cannot define sensitive keys (violations are rejected at reload and logged to `journalctl`), and cannot read backend credentials (they live in the backend file).

Note: with `User=` set in the unit, the service user needs read access to **every** file in the ENV_FILE list — startup injection runs as systemd(root) while reload reads files as the service user; a missing read permission shows up as "starts fine, reload always fails".

## Files

| File | Description |
|---|---|
| `impersonator.js` | Proxy main program (includes `/_admin` admin routes and capture wiring) |
| `converter.js` | Anthropic↔OpenAI protocol conversion module |
| `admin.js` | Admin page pure-function module (token masking / JWT sessions / sudo sessions / mapping resolution) |
| `admin.html` | Admin console page (config inspection / endpoint editing / logs / request stream; runtime-required, deploy with the main program) |
| `config.js` | Config parsing & snapshot building (env file parsing / first-file-wins merge / validation) |
| `endpoints-store.js` | Endpoint config write side (credential merge / duplicate validation / atomic 0600 write / serialized save chain) |
| `logbuf.js` | Log ring buffer (data source for the admin log view) |
| `capture.js` | Capture module (directory probing / window state machine / zstd write pipeline / expiry pruning) |
| `impersonator.env.example` | Configuration example (annotated) |
| `impersonator.service` | systemd service unit file |
| `test-converter.js` | Protocol conversion unit tests |
| `test-admin.js` | Admin module unit tests (incl. admin.html static checks) |
| `test-admin-integration.js` | Admin page integration tests (spawns the real service) |
| `test-reload.js` | Config module unit tests |
| `test-reload-integration.js` | Config hot-reload integration tests (spawns the real service + SIGHUP) |
| `test-endpoints-store.js` | Endpoint write-side unit tests |
| `test-logbuf.js` | Log ring buffer unit tests |
| `test-capture.js` | Capture module unit tests |
