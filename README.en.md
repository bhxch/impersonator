English | [简体中文](README.md)

# Impersonator Proxy

An AI model proxy gateway with multiple backends, multiple endpoints, model mapping, and Anthropic↔OpenAI protocol conversion.

## Highlights

Unlike switcher tools such as cc-switch or magpie — where only one endpoint configuration is active globally at any given moment — this project runs as a persistent service that **exposes multiple groups of mapped endpoints simultaneously**:

- Multiple preset endpoints coexist: set a different env (e.g. point `ANTHROPIC_BASE_URL` at a different entry) before launching an agent, and that session uses a different preset
- Different sessions on the same machine can run different mappings at the same time — no interference, no toggling configs back and forth
- Model mapping and Anthropic↔OpenAI protocol conversion all happen at the gateway, transparent to clients
- The per-endpoint `responseModel` option controls whether the model name in responses passes through the upstream name (default) or is rewritten to the name the client requested; supported for both direct passthrough and protocol conversion
- Built-in read-only admin page at `/_admin`: inspect backend/endpoint configs with tokens masked, preview model mapping resolution in a Playground, optional password protection

For concrete endpoint and mapping configuration, see `impersonator.env.example`. For a multi-session, multi-endpoint walkthrough, see [docs/multi-session-best-practices.en.md](docs/multi-session-best-practices.en.md).

## Admin Page

Open `http://<host>:<port>/_admin` in a browser:

- **Config inspection**: backends table and endpoint cards; all token fields (`apiKey` / `inboundBearer` / `inboundApiKey`) are masked and complete values never leave the server; credentials embedded in `backend.target` are stripped as well
- **Playground**: pick an endpoint, type a model name, and preview the mapping resolution (matched pattern, target backend, final model name, protocol conversion) without sending real requests — resolution mirrors proxy behavior
- **Access protection**: `ADMIN_PASSWORD` (optional) — when set, all admin APIs require password login (JWT session, 7 days, HttpOnly cookie scoped to `Path=/_admin`); when unset the page is fully open — **intranet use only; always set a strong password when exposing the service through a reverse proxy**. Login failures are rate-limited (5 consecutive failures in 15 minutes → 5-minute lockout per source). `ADMIN_COOKIE_SECURE=true` adds the `Secure` flag to the session cookie (for TLS-terminating reverse proxies)

Note: `admin.html` is a runtime-required page file and must be deployed alongside `impersonator.js`; if missing, the admin page becomes unavailable (logged at startup and on access) while proxying is unaffected. Endpoint `path` values starting with `/_admin` conflict with the admin page — such configuration is an error.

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
| `impersonator.js` | Proxy main program (includes `/_admin` admin routes) |
| `converter.js` | Anthropic↔OpenAI protocol conversion module |
| `admin.js` | Admin page pure-function module (token masking / JWT sessions / mapping resolution) |
| `admin.html` | Read-only config admin page (runtime-required, deploy with the main program) |
| `config.js` | Config parsing & snapshot building (env file parsing / first-file-wins merge / validation) |
| `impersonator.env.example` | Configuration example (annotated) |
| `impersonator.service` | systemd service unit file |
| `test-converter.js` | Protocol conversion unit tests |
| `test-admin.js` | Admin module unit tests (incl. admin.html static checks) |
| `test-admin-integration.js` | Admin page integration tests (spawns the real service) |
| `test-reload.js` | Config module unit tests |
| `test-reload-integration.js` | Config hot-reload integration tests (spawns the real service + SIGHUP) |
