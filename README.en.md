English | [简体中文](README.md)

# Impersonator Proxy

![CI](https://github.com/bhxch/impersonator/actions/workflows/ci.yml/badge.svg)

An AI model proxy gateway with multiple backends, multiple endpoints, model mapping, and Anthropic↔OpenAI Chat / Anthropic↔OpenAI Responses protocol conversion.

## Highlights

Unlike switcher tools such as cc-switch or magpie — where only one endpoint configuration is active globally at any given moment — this project runs as a persistent service that **exposes multiple groups of mapped endpoints simultaneously**:

- Multiple preset endpoints coexist: set a different env (e.g. point `ANTHROPIC_BASE_URL` at a different entry) before launching an agent, and that session uses a different preset
- Different sessions on the same machine can run different mappings at the same time — no interference, no toggling configs back and forth
- Model mapping and protocol conversion (Anthropic↔OpenAI Chat / Anthropic↔OpenAI Responses) all happen at the gateway, transparent to clients
- The per-endpoint `responseModel` option controls whether the model name in responses passes through the upstream name (default) or is rewritten to the name the client requested; supported for both direct passthrough and protocol conversion
- Endpoint aliases (`alias_target`) let multiple entries share one endpoint config and be retargeted at runtime; per-mapping `target_protocol` overrides the conversion target for individual mappings; endpoints and mappings accept `disabled` to be temporarily turned off
- Built-in admin console at `/_admin`: inspect backend/endpoint configs with tokens masked, preview model mapping resolution in a Playground, optional password protection; an optional sudo mode unlocks web-based endpoint editing and timed traffic capture, plus live log and request-stream views and an archive browser for the capture files already written to disk

For concrete endpoint and mapping configuration, see `impersonator.env.example`. For a multi-session, multi-endpoint walkthrough, see [docs/multi-session-best-practices.en.md](docs/multi-session-best-practices.en.md).

## Request Body Handling & Compressed Payloads

The proxy handles request bodies in three tiers depending on endpoint configuration:

- **Fast path** (no model mapping, no `responseModel: requested` need, no protocol conversion): the request body is **not read**; headers such as `Content-Length`/`Content-Encoding` and the body are **passed through byte-for-byte**. Invalid JSON and oversized (>100MB) request bodies are no longer intercepted by the gateway — semantics are left to the upstream.
- **Read model name only** (`mappings` configured, or the model name must be taken from the body): buffer and decode on demand, pick the top-level `model` with the incremental JSON scanner, and forward the **original bytes** (compressed bodies included as-is); invalid JSON → `400 Invalid JSON body`; wire bytes >100MB or decoded output >100MB → `413 Payload too large`.
- **Rewrite / protocol conversion** (`target_model` match / anthropic-compat): on a mapping hit **only the top-level `model` value is replaced** (every other byte — whitespace, key order, other fields — preserved byte-for-byte); protocol conversion still converts in full.

For JSON request bodies with `Content-Encoding` (gzip/deflate/br/zstd, multiple layers supported in order): a tier that needs processing **decodes in reverse order of the declared chain → processes → recompresses along the original chain** (`Content-Encoding` kept, `Content-Length` recomputed); tiers whose content is unchanged **pass the original compressed bytes through as-is** (no decompress→recompress). When the header claim does not match the actual bytes (a "lying" header): if not a single layer decoded and the original bytes are valid JSON → treat as plaintext and strip `Content-Encoding`; if at least one layer decoded before the failure → `400`. Decompression output is capped at 100MB (anti zip-bomb; over the cap → `413`).

`Accept-Encoding` passes through untouched; it is dropped only for `responseModel: requested` rewrites or protocol conversion (so the response needs no decompression/byte-level search).

## Protocol Conversion

When an endpoint uses `anthropic-compat`, the gateway picks the conversion target from the **effective protocol**: by default the matched backend's `backend.protocol` (including a backend selected through model mapping); when a mapping declares `target_protocol`, the mapping wins (precedence: mapping `target_protocol` > backend `protocol`):

- `openai` (default): Anthropic Messages ↔ OpenAI Chat Completions; path `/messages` → `/chat/completions`
- `openai-responses` (config alias `responses`): Anthropic Messages ↔ OpenAI Responses; path `/messages` → `/responses`
- `anthropic`: native Anthropic passthrough, no conversion

Protocol conversion only applies to Anthropic Messages paths: request paths ending in `/messages` (`/messages`, `/v1/messages`, or the same with an endpoint prefix) and `/messages/count_tokens`. Other paths on the same endpoint (for example the OpenAI Chat path `/v1/chat/completions`) pass through as OpenAI form untouched — request body, response, and credential headers are all left as-is.

Mapping-level `target_protocol` accepts `openai` / `openai-responses` (input shorthand `responses` is normalized automatically) / `anthropic`; invalid values are rejected by config validation, and when absent the backend `protocol` applies. It only affects requests hitting that mapping. `anthropic` means no conversion for that mapping — native passthrough (path not rewritten, conversion headers not stripped), matching the "anthropic-compat endpoint + anthropic backend" behavior. This override only takes effect on `anthropic-compat` endpoints — `passthrough` endpoints still do zero conversion.

When a mapping omits `target_backend`, it now falls back to the endpoint's `default_backend` (previously such config was valid but always returned 502 at runtime); when both are empty the gateway still returns 502 `Backend not configured`. The fallback applies to every mapping without `target_backend` (not only those with `target_protocol`), and Playground follows the same rule.

Non-streaming JSON, SSE streams and error bodies are all converted back to Anthropic form; `count_tokens` is estimated locally on conversion endpoints; `responseModel: requested`, model mapping, peak gating, capture and the admin surfaces keep working as usual. For both conversion targets, outbound requests rewrite `x-api-key` to `Authorization: Bearer` (when `Authorization` is already present it is kept and `x-api-key` is removed) and strip Anthropic-specific and SDK headers (`anthropic-version`, `anthropic-beta`, `x-stainless-*`, etc.). On the Responses response side, parsing is tolerant of simplified event streams common to third-party gateways (missing `response.created`, only `output_text.delta`, only `output_item.done`/`response.completed` carrying the full output, `[DONE]` termination, missing usage, etc.).

Known losses:

- `stop_sequences` has no effect (Responses has no equivalent parameter)
- `thinking` / `redacted_thinking` in assistant history is not forwarded; response thinking blocks carry `signature: ''`
- `cache_control` is not mapped (no `prompt_cache_key` is sent)
- Responses `annotations` (`url_citation`) are not converted to Anthropic citations; `refusal` becomes a text block and `stop_reason` may be `refusal`
- Anthropic server / built-in tools are skipped (not mapped to Responses built-in tools); sanitized upstream function tool names are restored in responses
- Unknown output item types and unknown message block types are ignored without error
- If a third-party gateway is incompatible with standard fields such as `reasoning.summary`, `text.format` or `store`, that is the gateway's own implementation difference; the gateway does not perform automatic fallback retries

## Endpoint Aliases (alias_target)

Adding `alias_target` (value = a target endpoint path, exact match) to an endpoint makes it an alias endpoint — a **thin pointer**, not a copy of the config: a request hitting the alias resolves to the target endpoint at runtime and behaves exactly like hitting the target directly, except for the entry path, inbound auth and observation fields. The target must be a non-alias endpoint; alias chains and cycles are forbidden (self-reference included); reference integrity is validated at config time — failures reject startup/reload and keep the old config; prefix overlap between an alias path and another endpoint path only logs a warning (routing is first-match in array order).

- **Allowed fields**: only `path`, `alias_target`, `stripPathPrefix`, `inboundBearer`, `inboundApiKey`, `disabled`. All behavior fields (`protocol`, `mappings`, `default_backend`, `responseModel`, `peak`, `maxRetryAfter`) are inherited from the target; declaring a **substantive override** for them on the alias is rejected by config validation, while default-equivalent values (`protocol: "passthrough"`, `mappings: []`, `default_backend`/`peak`/`maxRetryAfter` absent or null, `responseModel: "upstream"`) are accepted (for admin-page round-trip serialization)
- **Behavior inheritance**: protocol mode, mappings, default_backend, responseModel, peak and maxRetryAfter all come from the target endpoint; **path stripping uses the alias's own path** and `stripPathPrefix` (default false). Aliases combine with mapping-level `target_protocol`: access through an alias behaves the same as direct access to the target
- **Inbound auth is autonomous**: the alias's `inboundBearer` / `inboundApiKey` are independent of the target — when unset, the alias is **unauthenticated** (matched by path alone; anyone who can reach the service can call it). ⚠️ Security note: configure inbound credentials for aliases when exposed, or keep them intranet-only; retargeting never changes the alias's inbound key
- **Shared peak windows**: aliases do not open a separate peak pool — endpoint- and mapping-level peak binding keys for requests through an alias use the **target endpoint path**, so they share the same windows (and exemptions) as direct access
- **Retargeting at runtime**: (1) edit `ENDPOINTS_FILE` by hand then `systemctl reload impersonator` (SIGHUP) or call `POST /_admin/api/endpoints/reload` (sudo required); (2) use the alias card's "切换别名目标端点" dropdown in the admin console → "保存" (the existing PUT save chain). Both apply immediately to subsequent requests
- **Observability**: the log `入口:` field and the capture `endpoint` tag use the **alias (entry) path** (the door the client actually knocked on); whether the log records a Token depends on whether the entry endpoint has inbound credentials configured (Token is recorded only when unset, unrelated to the target); capture records additionally carry `resolvedAliasTarget` (target endpoint path, `null` for direct access); the large-body page's `X-Capture-Endpoint-Protocol` uses the target endpoint's protocol

## Endpoint and Mapping Disabling (disabled)

Both endpoint objects and mapping objects accept an optional boolean field `disabled` (absent or `false` = enabled; non-boolean values are rejected by config validation):

- **Disabled endpoint**: requests that select it (including through an alias whose target is disabled) get `404` `{"error":"Endpoint disabled"}` — they do not fall through to later endpoints and are not forwarded upstream. Inbound credential matching precedes the disabled check (credential mismatch keeps existing 401 / later-endpoint behavior).
- **Disabled mapping**: skipped during mapping resolution; resolution continues to later mappings and falls back to `default_backend` with the model name unchanged when none match. Disabling every mapping is equivalent to having no mappings (passthrough fast path); a disabled mapping's mapping-level peak does not gate requests.
- **Aliases**: an alias can be disabled itself; disabling the target endpoint also makes aliases pointing to it return 404. `disabled` is an allowed alias field.
- **Peak**: disabled endpoints/mappings are omitted from the peak bindings panel, and `once` exemptions for them return 404; existing exemptions are lazily pruned during config polling (including pre-granted `until` entries) and are not restored on re-enable.
- **Reload and audit**: stored in `ENDPOINTS` or `ENDPOINTS_FILE`; SIGHUP, `POST /_admin/api/endpoints/reload`, and admin-page saves all apply it and log `禁用状态变更` audit lines; invalid values reject the whole config (reload keeps the old one).
- **Admin page**: disabled cards/mapping rows show an `已禁用` badge (aliases whose target is disabled show `目标端点已禁用`) and are greyed out; edit mode offers one-click 禁用/启用 toggles on cards/rows and a `disabled` checkbox in the endpoint/mapping editors (click "保存" to apply); Playground marks effectively disabled endpoints `（已禁用）` and reports the endpoint as disabled.

```json
{ "path": "/api", "disabled": true, "mappings": [
  { "pattern": "^legacy-.*$", "target_model": "new-model", "disabled": true }
] }
```

## Admin Page

Open `http://<host>:<port>/_admin` in a browser. The console has five page entries:

- **`/_admin` — configuration management**: masked inspection plus web editing, with escalation / capture / Playground in the top bar (see below)
- **`/_admin/log` — live log stream**: a scrolling view of admin runtime logs with search and per-category filters
- **`/_admin/capture` — request stream**: a read-only observation page for capture records
- **`/_admin/archive` — archive browser**: browse the capture files already written to disk (pick a file → browse its records → filter / search → inspect one record → export it)
- **`/_admin/capture/body` — large-body page**: truncated or over-2MB bodies are read with virtual scrolling on their own page (`?id=&file=&side=`; fetching the body requires sudo escalation)

**Configuration management** (`/_admin`):

- **Config inspection**: backends table and endpoint cards; all token fields (`apiKey` / `inboundBearer` / `inboundApiKey`) are masked and complete values never leave the server; credentials embedded in `backend.target` are stripped as well
- **Collapsing**: the "Backends" and "Peak hours" blocks carry a fold button on their title row that collapses the whole block down to the title (the state is remembered in browser localStorage across reloads); the "Endpoints" title row carries "Fold all" / "Unfold all" buttons that open or close every endpoint card at once (sharing the same per-path memory as the cards' own fold buttons; while filtering, endpoints are always expanded and both buttons are disabled)
- **Playground**: pick an endpoint (including alias endpoints; results show the "经别名 → /target" delegation chain), type a model name, and preview the mapping resolution (matched pattern, target backend, final model name, protocol conversion — a mapping `target_protocol` override is tagged "映射覆盖") without sending real requests — resolution mirrors proxy behavior
- **Access protection**: `ADMIN_PASSWORD` (optional) — when set, all admin APIs require password login (JWT session, 7 days, HttpOnly cookie scoped to `Path=/_admin`); when unset the page is fully open — **intranet use only; always set a strong password when exposing the service through a reverse proxy**. Login failures are rate-limited (5 consecutive failures in 15 minutes → 5-minute lockout per source). `ADMIN_COOKIE_SECURE=true` adds the `Secure` flag to the session cookie (for TLS-terminating reverse proxies)

Note: two things must be deployed alongside `src/`. First, `public/admin.html` (the page itself; the main program reads it from `public/`, a sibling of its own `src/` directory — if missing, the admin page becomes unavailable, logged at startup and on access, while proxying is unaffected). Second, `src/viewer/` — the pure-logic modules **shared by browser and node** (incremental JSON scanner / SSE assembler / family parsers), which the admin page loads via `/_admin/viewer/<name>.js`; without them the family-specific views, SSE assembly and large-body incremental scanning are unavailable. The admin console's CSP is correspondingly relaxed by one notch to `script-src 'unsafe-inline' 'self'` — `'self'` only permits the same-origin modules this service itself serves, and the page still references no external CDN. Endpoint `path` values starting with `/_admin` conflict with the admin page — such configuration is an error.

### Sudo mode (web endpoint editing & capture)

Set `SUDO_PASSWORD` (separate from the view-only `ADMIN_PASSWORD`; use different values) to unlock write capabilities in the admin console; without it the page stays read-only and every write API returns 403:

- **Privilege escalation**: write operations require entering the sudo password first (`POST /_admin/api/sudo`); the session lasts 15 minutes (HttpOnly cookie, independent of the login session) and must be renewed after expiry; sudo failures share the same per-source rate limiting as login. Even when `ADMIN_PASSWORD` is unset (open page), write APIs are still gated by the sudo password — write power has exactly one key
- **Web endpoint editing**: add/edit endpoints and mappings, plus bulk operations (find & replace across pattern / target_model, bulk retarget backends); endpoint cards are collapsible (remembered per path) and endpoints/mapping rows support drag-and-drop reordering (mouse drag on the handle; long-press then drag on touch — order is written through the existing save chain; ↑/↓ buttons remain); saving runs full validation (submissions containing masked credential values, duplicate paths, invalid regex, or missing backend references are rejected with 400), then atomically writes `ENDPOINTS_FILE` with mode 0660 and hot-reloads, with an audit log throughout; an optimistic-lock `rev` prevents concurrent overwrites — stale submissions get 409 with the latest rev; alias endpoint cards carry an "别名 → target path" badge and a "切换别名目标端点" dropdown (save via "保存" to apply), the add/edit endpoint modal offers `alias_target` (empty = normal endpoint), and the mapping editor has a "协议覆盖" dropdown (follow backend / openai / openai-responses / anthropic); save validation also covers alias allowed fields and reference integrity; endpoint cards and mapping rows support a `disabled` toggle (showing `已禁用` / `目标端点已禁用` badges and greyed out, and a `disabled` checkbox in the editors; click "保存" to apply)
- **Reload config**: the toolbar "Reload config" button (`POST /_admin/api/endpoints/reload`) re-reads only `ENDPOINTS_FILE` and hot-reloads, keeping the env layer as-is (under systemd-style hosting the process env is already fixed — re-reading env files is unnecessary) — after an agent/script edits the config JSON directly, call it to apply changes without SIGHUP; full validation runs before reload (JSON syntax → config rules), failures keep the old config and return the first concrete error, and unsaved page changes are confirmed for discard first; reload syncs disabled state in the page and logs `禁用状态变更` audit lines for changes
- **Capture toggle**: see the [Capture](#capture) section below

**Prefer using `ENDPOINTS_FILE` together with `ENV_FILE`**: hot reload works in both setups — when `ENDPOINTS_FILE` is configured through systemd `Environment=` (process env) while `ENV_FILE` is unset, both SIGHUP and web saves re-read config normally; the combined setup remains recommended so all config stays under the multi-file split (root-trusted first file + writable endpoint file). Note that when `ENV_FILE` is set but every file in its list is unreadable, reload still degrades (only the admin page is refreshed, config is not re-read — nginx-style, guarding against partially broken file layers).

### Peak-hours rejection

The peak-hours feature makes the gateway locally short-circuit requests with 429 (without forwarding upstream) inside configured time windows — for standing down during peak / rate-limited hours of metered upstreams. Bindings exist at three levels; any level inside a window blocks (evaluated fine-to-coarse: mapping → endpoint → backend):

- **Backend**: `BACKENDS[id].peak` (env config) or the `backendPeaks` section of `ENDPOINTS_FILE` (file config) — consuming requests to that backend are rejected inside the window
- **Endpoint**: `endpoint.peak` — consuming requests through that entry are rejected inside the window
- **Mapping**: `mapping.peak` — only requests hitting that mapping are rejected

For requests arriving through an alias endpoint, endpoint- and mapping-level binding keys use the **target endpoint path**, sharing the same peak windows (and exemptions) as direct access; an alias itself cannot configure peak.

Config shape `{ "tz": "Asia/Shanghai", "windows": [{ "start": "08:30", "end": "00:30" }] }`: `tz` is optional (server-local time zone by default); `HH:MM` is strictly two-digit 24-hour (`8:30` / `24:00` rejected); 1..16 windows, pairwise non-overlapping **after spill extension** (adjacent edges allowed); `start` must differ from `end`, and `start > end` means a window crossing midnight. Around-the-clock blocking is expressed as two windows: `00:00–12:00` + `12:00–00:00` (requires `"spillMin": 0` — any spill would make the extended windows overlap).

**Window spill (`spillMin`, integer minutes 0..30, default 1)**: the effective blocking window extends the configured window by this many minutes on both ends (official `01:00–04:00` + 1 → `00:59–04:01`) — upstreams actually enter/exit their peak a minute or two off the official times, so boundary buffering is on by default; set `0` to disable. `Retry-After`, exempt-until-window-end, Playground verdicts and the admin page's window summary all use the extended windows; for windows with `days`, a spill crossing midnight belongs to the start day (consistent with the existing cross-midnight semantics).

The gate exempts only GET/HEAD/OPTIONS requests: list-style requests such as `GET /v1/models` pass as usual, while `POST` consumption requests are still blocked (including models given in the path; mapping-level peaks only take part in gating for requests with a parseable JSON body — non-JSON POSTs never reach mapping resolution and are only caught by the endpoint/backend levels). The 429 response carries `Retry-After` (seconds to the end of the current window) and `{"error":"Rate limited: peak hours"}`.

**Exemptions (sudo escalation required)**: the admin console's "Peak hours" panel operates per binding — "exempt once" (until the end of the current window occurrence, or the next one when outside a window), "exempt until…" a given instant (crossing multiple windows), and "revoke"; the corresponding APIs are `POST /_admin/api/peak/exempt` (`{"level","key","mode":"once"}` or `{"mode":"until","until":<epoch ms>}`) and `POST /_admin/api/peak/revoke`. Exemptions are purely in-memory: never written back to config, preserved across SIGHUP reloads, and **lost on process restart**; every operation is audit-logged (the "audit" filter in the admin log view and journald).

Other admin entries: the "Peak" button in the backends table and the peak fields in the endpoint/mapping editors handle configuration; Playground results include the peak verdict (a three-level simulation of a POST at the current instant). When a backend peak configured via env is overridden by `ENDPOINTS_FILE`, the panel shows it as an "ineffective" entry with operations disabled (billing-safe default: overridden means not enforced, with a warning log) — maintain backend peaks in the file's `backendPeaks` section in that case.

Note: `BACKEND_PEAKS` is a reserved key, injected only by the service when loading `ENDPOINTS_FILE`; hand-writing it in any env file or the process environment is a configuration error (reload rejected / startup exits).

⚠️ After upgrading, refresh the admin page before editing: a tab opened before the upgrade has no peak fields in memory, and saving from it silently drops endpoint/mapping peak config (the rev optimistic lock only guards against "someone else changed the config", not this missing-field case).

### Logs

The admin console provides two live stream views:

- **Logs**: incremental fetch from the in-process log ring buffer (`LOG_BUFFER_SIZE`, 1000 entries by default), filterable by level (info / warn / error) and type (model mapping / protocol conversion / rate limit / endpoint changes / auth changes / config reload / capture / audit / other); the page keeps the most recent 5000 entries locally, with auto-scroll / pause / clear. The full log of record remains `journalctl -u impersonator`
- **Request stream**: a live stream of request metadata while capture is on (method / path / endpoint / backend / model names / status / duration — no headers or bodies; login suffices, no sudo), starting from when the page is opened, keeping at most 200 entries locally; click an entry to lazily load its detail (sudo required) — body sections pick their rendering by size (small bodies inline with syntax highlighting, large ones with virtual scrolling, oversized ones get a "view on its own page" entry), and each section can be switched between three views (see below)

Note: a successful config reload (`systemctl reload` / an admin-page save) also clears the ring buffer, so the web log view starts over (sequence numbers stay monotonic, so incremental polling is unaffected); the full history of record remains journald.

### Capture observation page (`/_admin/capture`)

This is the "request stream" page described above. Opening a record renders each body section by size: small bodies inline with syntax highlighting, large ones with virtual scrolling, and oversized ones get a "view on its own page" entry — truncated or over-2MB bodies are read with virtual scrolling on the standalone page `/_admin/capture/body?id=&file=&side=`, alongside a download path. That page shows scan progress at the top ("扫描中（已扫 N%）"), ending at "扫描完成（已扫 100%）": a large JSON is scanned in background slices, so the main thread stays responsive while it scans.

Records that have been written to disk (their row carries the file name) also get an **"archive" link** on the card row, straight to that file in the archive browser — no page switching and hunting.

Each body section has three switchable views:

- **Structured**: a **family-specific view** — see below
- **JSON**: the JSON shape; for an SSE response body this is the **assembled result** (see below)
- **Raw**: the text as stored on disk for that side (compressed payloads appear as decoded plaintext; response headers keep the original `content-encoding`); for an SSE response body this is the original event stream

There are **eight family-specific viewers**: Anthropic Messages / OpenAI Chat / OpenAI Responses × request body / response body (the structured tab renders a family-specific timeline), plus generic JSON and plain text as the two fallbacks (the `JSON` and `Raw` tabs) — broadly alike with small differences, and distinct from ordinary JSON and ordinary text. The family is **detected automatically**; when it cannot be determined nothing is guessed, and the page instead offers a family selector for manual choice.

**SSE assembly result**: the event stream is assembled per protocol into "the object the client eventually receives" (including usage and the stop reason), so it can be compared against the original event stream. Events the assembler does not recognize are never silently dropped — the page states that they were "not included in the assembly".

### Capture

Capture is for live troubleshooting: within a timed window it records request/response traffic passing through the proxy. It requires `CAPTURE_DIR` and is toggled from the admin console after sudo escalation:

- **Timed window**: 15 minutes by default (any positive integer of minutes allowed); it stops automatically on expiry and can be renewed or stopped immediately; the toggle takes effect immediately without reload, and the service starts with capture off after a restart
- **On disk**: records are zstd-compressed into rolling files `<CAPTURE_DIR>/capture-YYYYMMDD-NNN.zst` (per-file rotation at 100MB by default, plus day rollover); `CAPTURE_KEEP_DAYS` (7 by default) prunes expired files; `CAPTURE_MAX_BODY` defaults to `-1` (no truncation: every side is captured in full); set it to a positive number of bytes (`[1024, 104857600]`) to truncate each side and flag it. On-disk files are read from the archive browser, and **the file currently being written cannot be read** (its compressed frame is not finalized — see the "Archive browser" section below)
- **Memory bound**: the disk write queue holds at most 64 pending records (once full, new records are dropped with a one-time warning). A record carries up to **four** body sides: request body / response body / client response body are each bounded by `CAPTURE_MAX_BODY` (with the default `-1` they are not truncated and are kept in full), while the **upstream request body is not truncated** (it holds the full body after protocol conversion, bounded only by the 100MB inbound read limit). With the default of no truncation there is no fixed memory bound (it grows with traffic); **set `CAPTURE_MAX_BODY` to a positive byte count if you need a bound**: in a protocol-conversion deployment the worst case per record ≈ 3 × `CAPTURE_MAX_BODY` + 100MB, and the queue's worst case ≈ 64 × (3 × `CAPTURE_MAX_BODY` + 100MB) (~6.6GB at 1MB; ~25.6GB at 100MB) — budget memory before raising it. On a direct connection there is neither a client side nor an upstream request body; this bound holds only when `CAPTURE_MAX_BODY` is explicitly set to a positive value, in which case the worst case ≈ 64 × 2 × `CAPTURE_MAX_BODY`
- **Directory**: `CAPTURE_DIR` should default to `/var/tmp/impersonator`; if the path's last segment is exactly `impersonator` it is used as the dedicated directory, otherwise it is treated as a shared parent and an `impersonator/` subdirectory inside it is used; missing directories are created automatically (mode 0700)
- **Record contents**: every record carries `captureFile` (the on-disk file name, used by the archive browser to locate it), `endpoint` (the entry path; alias path when accessed via an alias) and `resolvedAliasTarget` (the alias target endpoint path, `null` for direct access), plus three body sides (request body / upstream request body / response body). When protocol conversion (Anthropic↔OpenAI Chat / Responses) or model-name rewriting applies, **one extra copy of the response body the client actually received** is recorded as `clientResponseBody`; the archive browser lists it as its own body section in a record's detail, so it can be read against the raw upstream bytes to see what the conversion changed. On a direct connection with no rewriting it is not recorded twice (client bytes == upstream bytes). **Each body side is recorded as the plaintext decoded per `Content-Encoding`** (directly usable by the page / archive search / SSE assembly); if decoding fails it falls back to the raw collected bytes and a `*DecodeError` field; `CAPTURE_MAX_BODY` truncation counts decoded bytes, with the default `-1` meaning unlimited (bodies carrying a decodable encoding still face a 100MB hard anti-zip-bomb cap)
- ⚠️ **Privacy warning**: captures contain full conversation payloads and headers (credential-type values such as `authorization` / `cookie` are masked; message bodies land on disk verbatim) in a directory with mode 700 owned by root — readable by root only; stop the window and clean up the files when done investigating

### Archive browser (`/_admin/archive`)

Browse the capture files already written to disk: pick a file → browse its records (virtual scrolling list) → filter (status code / time range / truncated only) → **search the body text by keyword** → inspect a single record → **export a single record** (verbatim from disk, not re-serialized).

Gating: the file list and record metadata need only a login session; **record details / search / body retrieval / force-flush need sudo escalation** (the same key as starting a capture).

⚠️ **On-disk files must be "finalized" before they can be read**: a capture file is "one zstd stream" and the compressor **never flushes** — the whole frame only lands on disk when the window stops or the file rolls over → **while capture is running, the current file is 0 bytes on disk and its contents cannot be read**. The file currently being written is therefore marked "writing" in the list (opening it says "this file is still being written"), and gets a **"Flush" button** (`POST /_admin/api/capture/flush`, sudo escalation required) — one click finalizes it, after which it can be read; capture then continues into a **new file** (the old one is not appended to).

The same force-flush endpoint also has a **"立即落盘" (flush now) button at the top of the capture page** (`/_admin/capture`), disabled while capture is not running or no file is being written: one click finalizes the current file, the page reports "已落盘 <file name>" and links straight to that file in the archive browser — no need to switch pages and hunt for the entry marked "writing".

For concrete endpoint and mapping configuration, see `impersonator.env.example`. For a multi-session, multi-endpoint walkthrough, see [docs/multi-session-best-practices.en.md](docs/multi-session-best-practices.en.md).

## Deployment

- Runtime: Bun (`deploy/impersonator.service` uses `ExecStart=/usr/local/bin/bun ...`) — production and tests both run on bun ≥ 1.5.0: `bun test` for unit + integration, `bunx playwright test` for e2e
- Node compatibility: the code is compatible with Node ≥ 22.15 (archive retrieval uses `zlib.createZstdDecompress()`, an API that only exists from Node 22.15), but **the tests do not run under Node** — measured: on Node 22/23/24 `node --test <directory>` tries to require the directory as a module, while Node 26 onwards supports the directory argument, so the test suite goes through bun
- Management: systemd (`systemctl restart/stop/status/reload impersonator`; `reload` hot-reloads config without dropping in-flight requests)
- Logs: `journalctl -u impersonator` (the reload audit log — endpoint add/remove, auth changes — lands here too)

### Config hot reload

After editing config, run `systemctl reload impersonator` (sends SIGHUP): the new config applies to subsequent requests while in-flight streaming requests are untouched; invalid config keeps the old one and logs the error, leaving the service unaffected. See the header of `impersonator.env.example` for what is reloadable. Peak config (`BACKENDS[*].peak`, endpoint/mapping `peak` inside `ENDPOINTS`, and `ENDPOINTS_FILE`'s `endpoints` + `backendPeaks`) hot-reloads together with the key that carries it; the exemption table is in-memory state, preserved across reloads and cleared on restart.

One-time enablement: update `impersonator.service` (adds `Environment=ENV_FILE=...` and `ExecReload=/bin/kill -HUP $MAINPID`) → `systemctl daemon-reload` → `systemctl restart impersonator` once; from then on, config changes no longer need a restart.

⚠️ The pre-upgrade process has no SIGHUP handler — a bare `kill -HUP` will terminate it via the default signal disposition. Do not send HUP manually before the upgrade is deployed.

⚠️ After upgrading to a version with peak-hours rejection, refresh the admin page before editing endpoints/mappings: a tab opened before the upgrade has no peak fields in memory, and saving from it silently drops that config (see "Peak-hours rejection").

⚠️ Before rolling back, check `ENDPOINTS_FILE`: once endpoints have been saved through the web UI, the file is in object form `{endpoints, backendPeaks}` — an older pre-peak process parses it as a bare array, fails, and exits at startup. Restore the file to array form by hand (or point `ENDPOINTS_FILE` at a backup) before rolling back.

### Multi-file split & permissions

`ENV_FILE` (set in the unit) accepts colon-separated files, **first file wins**:

- The first entry must be a root-trusted file: it carries **all sensitive keys** (`BACKENDS`/`ADMIN_PASSWORD`/`LISTEN_*`, root-owned with strict permissions) and must NOT contain ENDPOINTS;
- Writable files may follow, holding only non-sensitive keys like `ENDPOINTS`, owned by whoever maintains endpoints;
- Same-key changes conflicting with the first file are ignored — adding ENDPOINTS back to the first file revokes endpoint-management power at any time.

Trust boundary: endpoint maintainers may change endpoints/mappings/inbound auth within non-sensitive keys (quota-theft risk if the service is exposed publicly), but cannot override keys the first file defines, cannot define sensitive keys (violations are rejected at reload and logged to `journalctl`), and cannot read backend credentials (they live in the backend file).

Note: with `User=` set in the unit, the service user needs read access to **every** file in the ENV_FILE list — startup injection runs as systemd(root) while reload reads files as the service user; a missing read permission shows up as "starts fine, reload always fails".

## Directory Layout

| Path | Description |
|---|---|
| `src/impersonator.js` | Proxy main program (includes `/_admin` admin routes and capture wiring) |
| `src/converter.js` | Protocol conversion public entry (re-exports `src/converters/`, keeping the existing exports compatible) |
| `src/converters/` | Protocol conversion implementation (`shared.js` shared helpers / `chat.js` Anthropic↔OpenAI Chat / `responses.js` Anthropic↔OpenAI Responses) |
| `src/peak.js` | Peak-hours pure-function core (config validation/parsing / time-zone wall clock / window math / binding keys & gate hit) |
| `src/holidays.js` | China statutory-holiday calendar (holiday-cn multi-source fetch / off-day lookup / pending & alert state) |
| `src/admin.js` | Admin page pure-function module (token masking / JWT sessions / sudo sessions / mapping resolution) |
| `src/config.js` | Config parsing & snapshot building (env file parsing / first-file-wins merge / validation) |
| `src/endpoints-store.js` | Endpoint config write side (credential merge / duplicate validation / atomic 0660 write / serialized save chain) |
| `src/logbuf.js` | Log ring buffer (data source for the admin log view) |
| `src/capture.js` | Capture module (directory probing / window state machine / zstd write pipeline / expiry pruning) |
| `src/capture-archive.js` | Capture archive reading module (file enumeration / async chunked scanning into an index / record retrieval / body search) |
| `src/viewer/` | Pure-logic modules shared by browser and node (incremental JSON scanner / SSE assembler / family parsers); **must be deployed alongside `src/`** — the admin page loads them via `/_admin/viewer/<name>.js` |
| `public/admin.html` | Admin console page (config inspection / endpoint editing / logs / request stream / archive browser / large-body page; runtime-required, deployed to `public/` alongside `src/`) |
| `tools/mock-backend.js` | Mock upstream server with programmable responses (for tests / troubleshooting); runnable as a CLI or reused in-process via `createMockServer()`; SSE supports the `sse.family: 'openai-responses'` event stream (Responses family in addition to Anthropic) |
| `deploy/impersonator.service` | systemd service unit file |
| `impersonator.env.example` | Configuration example (annotated) |
| `tests/unit/converter.test.js` | Anthropic↔OpenAI Chat protocol conversion unit tests |
| `tests/unit/converter-shared.test.js` | Shared protocol conversion helper unit tests (conversionTarget / error normalization / tool-name sanitization / service_tier / SSE expansion) |
| `tests/unit/converter-responses.test.js` | Anthropic↔OpenAI Responses protocol conversion unit tests (request / non-streaming response / streaming transformer) |
| `tests/unit/peak.test.js` | Peak module unit tests (validation / window math / gate hit) |
| `tests/unit/holidays.test.js` | Holiday calendar unit tests |
| `tests/unit/admin.test.js` | Admin module unit tests (incl. admin.html static checks) |
| `tests/unit/reload.test.js` | Config module unit tests |
| `tests/unit/endpoints-store.test.js` | Endpoint write-side unit tests |
| `tests/unit/logbuf.test.js` | Log ring buffer unit tests |
| `tests/unit/capture.test.js` | Capture module unit tests |
| `tests/unit/capture-archive.test.js` | Capture archive module unit tests |
| `tests/unit/body-codec.test.js` | Content-Encoding chain codec unit tests (declaration parsing / reverse-order decoding / lying detection / size limits) |
| `tests/unit/json-scan.test.js` | Incremental JSON scanner unit tests |
| `tests/unit/viewer-families.test.js` | Family table / family detection / family parsers unit tests |
| `tests/unit/viewer-sse.test.js` | SSE event parsing and assembly unit tests |
| `tests/integration/peak-integration.test.js` | Peak gate & exemption route integration tests (spawns the real service) |
| `tests/integration/admin-integration.test.js` | Admin page integration tests (spawns the real service) |
| `tests/integration/reload-integration.test.js` | Config hot-reload integration tests (spawns the real service + SIGHUP) |
| `tests/integration/reload-endpoints-integration.test.js` | Endpoint config reload API integration tests (`POST /_admin/api/endpoints/reload`, spawns the real service + ENDPOINTS_FILE deployment shape) |
| `tests/integration/capture-archive-integration.test.js` | Capture archive API integration tests (spawns the real service) |
| `tests/integration/viewer-modules-integration.test.js` | Browser shared-module static route and CSP integration tests (spawns the real service) |
| `tests/integration/proxy-api-integration.test.js` | Proxy forwarding contract tests (via the mock upstream: error codes / outbound headers / path assembly / model detection / response rewriting) |
| `tests/integration/proxy-function-integration.test.js` | Proxy forwarding functional tests (via the mock upstream: protocol conversion end-to-end / credential lifecycle / large-response round trip) |
| `tests/integration/proxy-responses-integration.test.js` | openai-responses backend protocol conversion end-to-end integration tests (via the mock upstream: non-streaming/streaming flow / error bodies / output shapes / Chat regressions) |
| `tests/integration/mapping-protocol-override-integration.test.js` | Mapping-level target_protocol override and target_backend fallback integration tests (via the mock upstream) |
| `tests/integration/alias-integration.test.js` | Endpoint alias delegation integration tests (auth / prefix stripping / mappings / shared peak windows / retargeting / capture) |
| `tests/integration/disable-integration.test.js` | Endpoint & mapping disable integration tests (routing refusal / mapping skip / reload & PUT / peak bindings & exempt cleanup) |
| `tests/integration/admin-api-integration.test.js` | Admin API contract tests (route-by-route × auth tier × parameter validation matrix) |
| `tests/integration/capture-api-integration.test.js` | Capture & archive API contract tests (filtering / paging / path traversal / protocol signal headers) |
| `tests/integration/peak-api-integration.test.js` | Peak-hour gating & exemption contract tests (three binding layers / exemption / revocation / bindings view) |
| `tests/integration/capture-function-integration.test.js` | Capture observation full business-loop functional tests (open window → flush → archive → search → export) |
| `tests/helpers/mock-harness.js` | Shared integration-test harness (inlined mock upstream + service under test + login/sudo + port-range registry) |
| `tests/e2e/` | Playwright end-to-end tests (own package.json, see its README) |
| `.github/workflows/ci.yml` | CI gate pipeline (syntax check / unit + integration tests / e2e; triggered by pull requests and pushes to `main`) |
| `docs/` | Design documents and historical plans |

## Development & Tests

```bash
npm start                # run the service locally (bun src/impersonator.js)
npm test                 # unit + integration tests (bun test, needs bun ≥ 1.5.0)
npm run test:unit        # unit tests only
npm run test:integration # integration tests only (spawns the real service, needs bun)
npm run test:e2e         # Playwright end-to-end (cd tests/e2e && bunx playwright test)
```

CI gate: `.github/workflows/ci.yml` runs the syntax check, unit + integration tests and e2e automatically on pull requests and pushes to `main`; all three must be green (the workflow can also be re-run manually from GitHub). Deployment is not part of this pipeline (intranet systemd, manual `rsync` + `systemctl restart`).

⚠️ `bun test` must be given a directory filter (e.g. `bun test tests/unit`): a bare `bun test` also collects the Playwright files under `tests/e2e/specs/` as test cases (bun does not read `playwright.config.js`), producing a pile of confusing errors.
