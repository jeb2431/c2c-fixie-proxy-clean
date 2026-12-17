# Array sandbox proxy rollout

This change stages a read-only proof of the static-IP route. It does not move onboarding, credit reports, alerts, score insights or other widgets yet.

1. Verify in Render that the running service is linked to this repository and that Fixie is configured.
2. Set the same new, random **server-only** `ARRAY_PROXY_SHARED_SECRET` (32 characters minimum) in Render and Base44. Do not reuse an Array credential. Keep `CD_PROXY_URL` pointing at the existing C2C Render service.
3. With approval, deploy the additive Render route first; no change to the other vendor routes. Then apply the paired Base44 preflight change.
4. From Base44 Main Preview, run **Admin → Array Customer Preflight Test → Run safe preflight test**. A passing read-only Array check requires HTTP 200 through Render/Fixie and the exact saved synthetic user ID in Array's response; only product codes are returned.
5. If Array still denies the request, verify that the Fixie egress IP is allowlisted by Array for the sandbox credentials. Do not retry direct, change a production setting, or order a report.

Next, inventory and explicitly allowlist the individual backend operations such as report reads, token renewal, and report ordering, preserving current verifications, byte handling, and order guards. Public vendor widget scripts are not authenticated requests. The browser-facing data endpoints are separate: confirm the vendor-supported relay pattern and bind it to the signed-in user and approved report. Never expose the server token or proxy secret to a browser or create a generic relay.
