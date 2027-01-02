---
title: Collect and review crowd reports
sidebar_label: Crowd reports
description: Run the contributions API, sign a report, handle refusals and review flagged situations.
---

# Collect and review crowd reports

People using OpenMapX can report a situation such as a crash. Other clients can also send readings such as fuel prices. Both use the optional contributions API. Collecting reports doesn't require federation.

Accepted reports can appear before anyone reviews them. Read [how OpenConditions handles evidence and personal data](crowd-reporting-limitations.md) before inviting contributors.

## Report a condition in OpenMapX

If your map offers **Crowd reports**, you can send a report without an account. When it's safe to do so, select **Report a condition** in the map controls.

1. Choose what you saw, for example **Road closed** or **Object on road**.
2. Check **Location**. The report starts at the centre of the map. Choose **Pick on map** to move the point or **Current location** if your device has a location fix.
3. Under **Where is it?**, choose how far the condition extends. For example, choose **Back of the queue** if that's the only part of a traffic jam you can see. Check the suggested severity. You can change or clear it.
4. Select **Submit**. The dialog closes on success. If it stays open with an error, check your connection before retrying.

During navigation, **Is it still there?** can appear near a report. **Still there** and **Gone** send a signed vote. **Dismiss** closes the prompt without voting. Even without sending your coordinates, an answer can suggest where you were at the time.

## Start the service

Under [OpenMapX](openmapx.md), use the local ingest and contributions services. The extension provisions their database access and secrets and runs a relay for the **Crowd reports** integration. Pointing a map at a remote read API alone doesn't enable reporting.

For [standalone Compose](compose.md), start with a working ingest deployment. Stop the stack with its existing profiles before adding the service. Use the same project and database.

1. Add `contributions` to `COMPOSE_PROFILES`. Set `OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL` to the connection URL for `openconditions_contributions`. If you add the role to a running instance, follow the [database setup](database-migrations.md) and restart ingest so it grants access.
2. In the project's private `.env`, set `OPENCONDITIONS_GRANT_SECRET` and `OPENCONDITIONS_REVIEWER_TOKEN`. Run `openssl rand -hex 32` separately for each. The service refuses to start with fewer than 32 characters. The first signs reporting grants. The second gives a reviewer access to pseudonymous data and the power to remove reports.
3. Keep the existing `OPENCONDITIONS_INSTANCE_ID` and `OPENCONDITIONS_SECRETS_KEY`. The service waits for ingest to migrate the schema and checks both values against the database. A mismatch stops startup. Restore the original values before retrying.
4. Choose the [licence and attribution](licensing.md) for contributions. Use the same `OPENCONDITIONS_CROWD_LICENSE` and optional `OPENCONDITIONS_CROWD_SOURCE_URI` in `ingest.env` and `contributions-api.env`. Use a registered licence ID and an HTTP or HTTPS credit link. **The default licence, `ODbL-1.0`, excludes crowd records from public-scope results.** Check `scope` and `crowd` on [GET /sources](api.md#access-and-errors) before treating a missing report as a failed write.

Start the project with your usual Compose files. With the profile enabled, check the service on its default host port.

```sh
docker compose up --detach --wait
curl -fsS http://127.0.0.1:4200/status
curl -fsS http://127.0.0.1:4200/contrib/issuer-keys
```

Look for `"status":"ok"` and a response listing public issuer keys. These checks don't post anything. Keep the reviewer routes private when [configuring the proxy](reverse-proxies.md). Use HTTPS for clients, and exclude authorization headers and request bodies from logs.

## Behind a relay

A reverse proxy and an application relay affect rate limits differently.

- **Reverse proxy.** Set `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES` to the comma-separated addresses or networks of the proxies you control. Otherwise the service ignores `X-Forwarded-For` and clients share the proxy's allowance.
- **Application relay.** OpenMapX forwards enrollments without the user's address. Both ends need the same `OPENCONDITIONS_RELAY_TOKEN`, at least 32 characters. OpenMapX supplies it automatically. For a custom relay, [mount a dedicated secret](compose.md#other-settings-and-feed-credentials) on each side and send it as a bearer token on `POST /contrib/enroll`. Limit clients at the relay too. Never send this token to the browser.

Direct enrollment allows 10 requests a minute per client IP address per process. All enrollments with the correct relay token share `OPENCONDITIONS_RELAY_ENROLL_LIMIT_PER_MINUTE` (default 600). A wrong token falls back to the address limit. Look for an enrollment warning in the service logs if a relay hits the limit after only a few requests. The warning appears at most once every ten minutes.

`GET /contrib/reporter/me` uses the **reporter's grant** as its bearer token. This direct endpoint returns the reporter's own advisory reputation. Each process allows 600 reads a minute per IPv4 address or IPv6 /64, including failed attempts. A custom relay forwarding these reads shares that allowance. On `429` wait for `Retry-After`.

## Sign a report

This example uses the browser-compatible client and verifies the signature locally. Run it at the root of a [built OpenConditions checkout](development.md). It generates a temporary key and sends nothing to a server.

```sh
node --input-type=module <<'JS'
import { generateDeviceKey, signReport } from "@openconditions/contrib-client";
import { productionRegistry } from "@openconditions/model-registry";
import { verifyReport } from "./packages/contrib-core/dist/index.js";

const key = await generateDeviceKey();
const report = await signReport({
  v: 1,
  claimClass: "situation",
  kind: "incident",
  type: "accident",
  geometry: { type: "Point", coordinates: [7.09, 50.73] },
  fuzziness: "exact",
  reportedAt: new Date().toISOString(),
  nonce: crypto.randomUUID()
}, key);

console.log((await verifyReport(productionRegistry(), report, key.publicJwk)).ok);
JS
```

Expect `true`. In a real client, use `loadOrCreateDeviceKey` with a persistent key store. The [signature format](https://github.com/OpenConditions/openconditions/blob/main/packages/contrib-core/README.md) and [contributions OpenAPI document](https://github.com/OpenConditions/openconditions/blob/main/services/contributions-api/openapi.json) define the full request bodies.

## Submit a report or vote

Send the following JavaScript objects as JSON using `Content-Type: application/json`. Send only real reports to a live instance.

1. Call `POST /contrib/enroll` with `{pubJwk: key.publicJwk, proof: {keyId: key.keyId}}`. Save the returned `reportingGrant`. It lasts 24 hours and applies to this key on this instance. Never upload the private key.
2. Sign the claim and call `POST /contrib/reports` with `{report, reportingGrant}`. Reuse the same signed report on a network retry. A new report needs a new nonce.
3. Keep the returned `record.class` and `record.id`. A response includes `evidenceState` and, for situations, `routingEligible`. This is the state at submission. A matching feed can confirm a report immediately. If reports merge, the later one ends as `superseded`. The service retries feed matches every three minutes unless `OPENCONDITIONS_CROSS_VALIDATE_SWEEP=off`. In the same interval it takes back a match whose feed situation is over, whatever that setting says.

For a **reading**, sign an `observation` claim about an existing feature or component. Either a source feature ID or its canonical ID works. For a place, the instance must already have the corresponding feed series. Include the property, any qualifiers, the result and the reporter's position. Someone else submitting the same value at the same instant confirms the reading. A different value for that instant returns `409 conflicting_report`.

To vote, use `signSubClaim` and send `{subClaim, reportingGrant}` to `POST /contrib/reports/{class}/{id}/{action}`. Sign `v: 1`, `subject`, `claimType`, `reportedAt` and a fresh `nonce`. The subject and action must match the request. If the signed subject includes `componentKey`, supply the same value as `?component=…`.

Use `confirm` or `negate` for a situation or crowd reading. The original reporter can withdraw an unresolved report with `negate`. Votes can't change a feed's own assessment. Use `flag` to send a situation for review. A flag doesn't count as a vote against the report.

Blind token issuance at `POST /contrib/tokens` is separate. A client requesting tokens needs a grant and a blinded request. The issuer allows 20 per key per UTC day. Report and vote requests use grants directly.

### Why was a request refused?

| Response                        | Check                                                                                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400 CLAIM_VERSION_UNSUPPORTED` | Include `v: 1` inside `report.claim` or `subClaim` before signing.                                                                                        |
| `401` or `403`                  | Check the grant, signing key, enrollment and any local block.                                                                                             |
| `404` or `409` on a vote        | Fetch the current record. It may have ended, merged or already been resolved.                                                                             |
| `422`                           | Look for `unknown_subject`, `out_of_reach` or `expired_on_arrival` in `issues`. See the [model](model.md). A reading cannot be flagged.                   |
| `429` on a report               | Wait before retrying. Each key gets 10 reports in a rolling minute, at most four in one roughly 1 km cell. Recorded refusals and matching readings count. |

Check the device clock too. A report more than five minutes ahead or 24 hours behind the server falls outside the submission window. The reported condition itself may expire much sooner.

## Review a flagged situation

Use the contributions API directly, with `Authorization: Bearer <reviewer token>`. Keep this credential separate from the ingest operator token. After ten requests a minute without the right token, an address gets `429`. The right token always works. The OpenMapX crowd relay doesn't forward reviewer requests.

1. Read `GET /contrib/reviewer/flagged`. The newest flags come first. The default page has 50 items, with a maximum of 200. Pass `nextBefore` and `nextBeforeId` together as `before` and `beforeId` for the next page. An automatic flag can have zero user flags. Some items have no reporter details.
2. Check the incident against evidence independent of the reporter. Accepting a crowd situation can make it eligible for routing. If the only evidence is agreement between keys, leave it unresolved.
3. Send `POST /contrib/reviewer/situation/{id}/accept` to confirm a crowd report or clear a flag on a feed record. Send `POST /contrib/reviewer/situation/{id}/reject` to withdraw a crowd report and retain its evidence for audit. Correct a faulty feed at its source. On `409`, refresh the queue before deciding what to do next.

To block a key, send `{keyId, reason}` to `POST /contrib/reviewer/blocklist`. The reason is optional. Verify the block with `GET /contrib/reviewer/blocklist`. Remove it with `DELETE /contrib/reviewer/blocklist/{keyId}`. Blocking applies locally and leaves earlier reports in place. Handle [deletion requests](crowd-reporting-limitations.md#privacy-posture) separately.
