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
- Management: systemd (`systemctl restart/stop/status impersonator`)
- Logs: `journalctl -u impersonator`

## Files

| File | Description |
|---|---|
| `impersonator.js` | Proxy main program (includes `/_admin` admin routes) |
| `converter.js` | Anthropic↔OpenAI protocol conversion module |
| `admin.js` | Admin page pure-function module (token masking / JWT sessions / mapping resolution) |
| `admin.html` | Read-only config admin page (runtime-required, deploy with the main program) |
| `impersonator.env.example` | Configuration example (annotated) |
| `impersonator.service` | systemd service unit file |
| `test-converter.js` | Protocol conversion unit tests |
| `test-admin.js` | Admin module unit tests (incl. admin.html static checks) |
| `test-admin-integration.js` | Admin page integration tests (spawns the real service) |
