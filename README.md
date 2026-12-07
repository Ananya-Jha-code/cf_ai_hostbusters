# cf_ai_hostbusters

## Status

Milestones 0 to 3 are done; Milestone 4 (release approval, `ReleaseWorkflow`, reconcile, circuit breaker) is in progress. In `manual` mode a release changes only HostBusters' own records and is labelled simulated.

**Next**, deferred from Milestone 4 (see `docs/DESIGN.md` section 19): `propose_release` and its chat card, with `system.v3` and an eval rerun; and the 6-hour re-check of approved rows during grace. Until then, releases are approved only in the hostname drawer.

## Trying the API

Start the dev server with `npm run dev`. It needs `COOKIE_SECRET` in `.dev.vars` (see `docs/RUNBOOK.md`). The API is at `http://localhost:5173/api/v1` and is described in `docs/DESIGN.md` section 11.

Three rules:

- **Keep the cookie.** The first request sets a signed visitor cookie, `__Host-hb_visitor`. Each visitor has its own data. With curl, store the cookie in a cookie jar (`-c` and `-b`).
- **Send `Origin`** on every `POST`, `PUT` and `PATCH`. Without it the request gets 403.
- **Keep the quotes in `If-Match`.** An ETag is a quoted string, such as `"settings.0"`, and the quotes are part of the value. Windows PowerShell 5.1 strips double quotes from the arguments it passes to `curl.exe`, so escape them as `\"`. A value without quotes gets 400 `invalid-request`.

These commands are for Windows PowerShell 5.1. In PowerShell 7.3 or later, write plain `"` with no backslashes; that variant is untested.

```powershell
$B = "http://localhost:5173/api/v1"; $jar = "$env:TEMP\hb-cookies.txt"
$O = "Origin: http://localhost:5173"; $J = "Content-Type: application/json"

curl.exe -s -c $jar -b $jar "$B/session"

# The first save needs If-Match "settings.0" (GET /settings returns the current ETag).
curl.exe -s -c $jar -b $jar -X PUT "$B/settings" -H $O -H $J -H 'If-Match: \"settings.0\"' -d '{\"saas_target\":\"www.microsoft.com-c-3.edgekey.net\",\"apex_ips\":[],\"grace_days_abandoned\":7,\"grace_days_captive\":1,\"demo_mode\":true,\"inventory_source\":\"manual\"}'

# Import takes a bare JSON array of rows.
curl.exe -s -c $jar -b $jar -X POST "$B/hostnames:import" -H $O -H $J -d '[{\"hostname\":\"www.microsoft.com\",\"customer_status\":\"active\"},{\"hostname\":\"github.com\",\"customer_status\":\"active\"}]'

curl.exe -s -c $jar -b $jar -X POST "$B/sweeps" -H $O
curl.exe -s -c $jar -b $jar "$B/sweeps/1"        # finished when finished_at is set
curl.exe -s -c $jar -b $jar "$B/hostnames"       # state, routes_to_us and etag per row
curl.exe -s -c $jar -b $jar "$B/hostnames/1/checks"
```

Live DNS changes, so the classes you get can differ from one run to the next.
