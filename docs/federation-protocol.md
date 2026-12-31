---
title: Federation wire protocol
description: Implement discovery, message signatures, subscriptions, journal replay and record reconciliation for OpenConditions protocol 0.3.
---

# Federation wire protocol

Use this reference to implement a peer for protocol **0.3**. To connect two existing instances, follow [exchange records with another instance](federation-onboarding.md). The [OpenAPI document](https://github.com/OpenConditions/openconditions/blob/main/services/federation/openapi.json) describes the HTTP routes.

Copyright 2026 Florian Rachmann. The project’s own specification text, examples and [test vector material](#11-test-vectors) are licensed under [Apache-2.0](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/LICENSE). [Third-party terms](https://github.com/OpenConditions/openconditions/blob/main/LICENSING.md#reusing-the-federation-protocol) apply to the RFC examples and other external material.

## 1. Scope and status

A publisher sends its own [model records](model.md) to a subscriber. Either side can publish. Both use `application/json`. Names such as `OrderedCollectionPage` and `orderedItems` come from ActivityStreams, but this protocol uses its own types and carries no `@context`. An ActivityPub client won't interoperate directly.

Start with these operations for a pull client.

1. [Verify the actor](#2-discovery) against a [trusted pin](#3-trust) and negotiate compatible schemas.
2. [Sign the request](#4-message-signing) to create a [pull subscription](#7-subscriptions). The subscription selects what the publisher delivers. The journal exists with or without subscribers.
3. Read [backfill and outbox pages](#6-reading-the-journal). Save the epoch and cursor together after applying each page. Use [record state](#the-publishers-record-state) to recover after a reset or missed window.

MUST and MUST NOT have their RFC 2119 and RFC 8174 meanings. Other details describe the reference implementation. The [test vectors](#11-test-vectors) take precedence if an example disagrees. Don't assume compatibility with earlier drafts.

## 2. Discovery

Append these unauthenticated paths to the public `baseUrl`, including any path prefix.

| Path                                     | Content                                 |
| ---------------------------------------- | --------------------------------------- |
| `/.well-known/openconditions/actor.json` | the actor document (`application/json`) |
| `/.well-known/openconditions/peers.json` | the peers document (`application/json`) |

Neither document is signed. A peer trusts an actor document only through the keys it pinned for that instance (§3).

### The actor document

| Field                   | Type             | Meaning                                                                                      |
| ----------------------- | ---------------- | -------------------------------------------------------------------------------------------- |
| `id`                    | string           | `<baseUrl>/.well-known/openconditions/actor.json`. Must match the pinned URL.                |
| `instanceId`            | string           | The instance ID its records carry. Older 0.3 documents can omit it.                          |
| `type`                  | array            | Always `["Service", "MobilityCommonsInstance"]`.                                             |
| `operator`              | string           | Who runs the instance.                                                                       |
| `jurisdiction`          | string           | Where the operator is established.                                                           |
| `transparencyReportUrl` | string, optional | HTTP or HTTPS URL.                                                                           |
| `publicKey`             | array            | Every instance key valid now (see below). Never empty.                                       |
| `outbox`                | string           | `<baseUrl>/peer/outbox`                                                                      |
| `inbox`                 | string           | `<baseUrl>/peer/inbox`                                                                       |
| `subscriptions`         | string           | `<baseUrl>/peer/subscriptions`                                                               |
| `backfill`              | string           | `<baseUrl>/peer/backfill`                                                                    |
| `stream`                | string           | `<baseUrl>/peer/stream`                                                                      |
| `coverage`              | object           | `iso3166` (array of strings) and/or `bbox` (`[west, south, east, north]`).                   |
| `capabilities`          | object           | See below.                                                                                   |
| `license`               | string           | The licence the operator states for what it publishes.                                       |
| `policyDocument`        | string, optional | HTTP or HTTPS URL.                                                                           |
| `trustTier`             | 0, 1 or 2        | The tier the operator states for itself. A receiver uses the tier it pinned, never this one. |
| `trustAnchor`           | array of strings | Governance key `publicKeyMultibase` values or an empty list.                                 |

Each `publicKey` entry uses `type: "Multikey"` and `owner` equal to the actor's `id`. Its own `id` is `<actor id>#<publicKeyMultibase>`.

For `publicKeyMultibase` prefix the 32-byte raw Ed25519 public key with the multicodec `ed25519-pub` bytes `0xed 0x01`. Encode the result as base58btc and prepend `z`. The [result](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/multibase.json) starts with `z6Mk`. Use the complete string as `keyid`.

An instance key lasts six months. With less than 30 days left the publisher creates an endorsed successor. It serves both during the overlap and waits seven days before signing with the new key.

Only the first key omits `endorsement`. The object's `by` field names the previous `publicKeyMultibase`. Verify the previous key's `signature` and the new key's `proof` before following a chain from a trusted key. Both are base64url Ed25519 signatures over the UTF-8 bytes of `openconditions-federation key endorsement\n<instanceId>\n<publicKeyMultibase>`, with a line feed at each `\n`. Trust learned keys only while their original pin remains configured.

### Capabilities

The build populates `capabilities` from its protocol implementation and registry. The operator sets `convergenceBound`.

| Field                 | Meaning                                                                          |
| --------------------- | -------------------------------------------------------------------------------- |
| `protocolVersion`     | Current protocol version, `"0.3"`                                                |
| `protocolVersions`    | Optional list of supported versions                                              |
| `schemaVersions`      | Registered schemas in the form `<key>@<major>.<minor>`, for example `kernel@2.0` |
| `wireFormats`         | `["application/json"]`                                                           |
| `deliveryModes`       | `["pull", "webhook", "sse"]`                                                     |
| `subscriptionFilters` | [Filter keys](#query-parameters) accepted on reads and subscriptions             |
| `convergenceBound`    | Journal lag warning threshold in seconds                                         |

Fetch the actor at startup and hourly. After verifying the pin, check each actor's `protocolVersion` and any versions listed in `protocolVersions`. Choose the highest version both advertise. Match version strings exactly and compare numeric segments as numbers. Require a common wire format and the same `kernel` major version. Exchange only schemas both actors advertise at the same major.

Keep the wire formats and delivery modes both peers support. Without a common delivery mode, negotiation can succeed but the peers can't set up a subscription. Use the larger `convergenceBound` for the pair. Each operator sets the local lag warning threshold.

If negotiation fails, the reference receiver doesn't store the new capabilities. Without previously verified schema versions it suspends pulls and returns `503` for pushes. Request only delivery modes in the freshly verified actor. The receiver chooses rate limits and client certificate requirements locally.

### The peers document

The `peers` array lists each trusted peer's `instanceId`, `actorUrl`, `trustTier` and `pinnedKeys`, including learned keys. Optional fields are `coverage`, `mtlsRequired` and `mtlsFingerprints`. Subscription and pull settings stay private.

## 3. Trust

Bind each `instanceId` to an independently authenticated `actorUrl` and at least one `publicKeyMultibase`. Each key can identify only one peer. A receiver MUST reject a mismatched advertised `instanceId` even if both URL and key match. Older actors can omit the ID. Confirm it out of band and never infer it from the hostname.

Operators can also authorize keys through a [verified registry](federation-registry.md). An actor document alone can't add or replace a pin. Attribute a signed message to a peer only after verifying it with a trusted key for that peer.

The receiver sets the tier. Unsigned outbox reads get tier 0. A peer can't raise its own limits.

| Tier | Meaning    | Journal served live                                     | Inbox entries per minute | Journal reads per minute |
| ---- | ---------- | ------------------------------------------------------- | ------------------------ | ------------------------ |
| 0    | public     | the last 24 hours                                       | 100                      | 100                      |
| 1    | peered     | the last 30 days                                        | 1000                     | 300                      |
| 2    | governance | at least 30 days (the reference service serves 30 days) | 2000                     | 600                      |

Count pushed entries against the inbox budget. Count requests to `/peer/outbox`, `/peer/backfill`, `/peer/state` and `/peer/records` together as journal reads. Pulling from another publisher consumes the allowance it grants you. It doesn't consume your inbox budget.

## 4. Message signing

Use Ed25519 [RFC 9421 HTTP Message Signatures](https://www.rfc-editor.org/rfc/rfc9421). The [signing vector](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json) gives the exact request and response bytes, signature bases and headers for a single outbox read.

### Parameters

Use exactly these parameters in the order shown.

| Parameter | Value                                                                  |
| --------- | ---------------------------------------------------------------------- |
| `created` | Unix seconds.                                                          |
| `expires` | `created` + 60.                                                        |
| `keyid`   | The signing key's publicKeyMultibase.                                  |
| `nonce`   | A fresh value per signature (the reference signer uses a random UUID). |
| `tag`     | `openconditions-federation`                                            |

The reference signer labels its signature `oc`. A verifier MUST NOT depend on this label. It MUST select by the `openconditions-federation` tag and verify exactly one matching signature. Reject zero matches with `tag-mismatch` and multiple matches with `ambiguous-signature`.

### Covered components

| Message  | Components, in the order the reference signer lists them                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Request  | `"@method"`, `"@target-uri"`, then `"content-type"` (when there is a body and the header is present) and `"content-digest"` (when there is a body).                                                                |
| Response | `"@status"`, `"@method";req`, `"@target-uri";req`, `"signature";req` (only when the request carried a `Signature` field), then `"content-type"` and `"content-digest"` as for a request, then `"etag"` on a `304`. |

The suffix `;req` binds a response to the request (RFC 9421 section 2.4). For signed requests the full `Signature` field binds each response to a particular signature, even if the same URL is requested twice. A parameterized component can't stand in for the unparameterized component.

Reject insufficient coverage with `insufficient-coverage`. Require the following components.

- Requests need `@method` and either `@target-uri` or all three of `@authority`, `@path` and `@query`.
- Responses need `@status`, `"@method";req` and `"@target-uri";req`. Require `"signature";req` if the request carried a `Signature` field.

### Target URI

The verifier appends the request path and exact query to its configured `baseUrl`. It ignores the incoming `Host`. The service strips trailing slashes from the base and rejects credentials, queries and fragments. For example, with `https://publisher.example/conditions/` sign `https://publisher.example/conditions/peer/outbox`. The proxy strips only `/conditions` and preserves the query.

Derive the peer base by removing the final `/.well-known/openconditions/actor.json` from its pinned actor URL. If that suffix is absent use the URL's origin. A webhook's `inboxUrl` MUST equal the subscriber's `<baseUrl>/peer/inbox`.

### Time and replay

Reject missing `created` or `expires`, creation over 30 seconds in the future or expiry over 30 seconds in the past with `expired`. Reject a missing nonce with `missing-nonce`. After successful verification retain each nonce per `keyid` for 90 seconds and reject reuse with `replayed`.

### Content-Digest

Cover an [RFC 9530](https://www.rfc-editor.org/rfc/rfc9530) `Content-Digest` for every body. The reference signer sends one `sha-256` member. Check any supplied digest against the received bytes before parsing, including an empty body. At least one of `sha-256` and `sha-512` MUST be present. Every such member MUST match. Ignore other algorithms. Reject missing, incorrect or unsigned body digests with `bad-digest`. See the [digest vectors](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/content-digest.json).

### What is signed

| Message                                                                                                                              | Signed                               |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| Requests to `/peer/backfill`, `/peer/state`, `/peer/records`, `/peer/subscriptions[/<id>]`, `/peer/stream`, `/peer/inbox`            | yes, required                        |
| Requests to `/peer/outbox`                                                                                                           | optional (unsigned reads get tier 0) |
| `200` and `304` answers of `/peer/outbox`, `200` answers of `/peer/backfill`, `/peer/state` and `/peer/records`                      | yes                                  |
| Webhook pushes (`POST` to the subscriber's inbox)                                                                                    | yes                                  |
| The actor and peers documents, subscription answers, inbox answers, the event stream, error answers, `/status` and `/status/journal` | no                                   |

### Failures

An authentication failure returns `401`, a `Federation-Reason` header and a JSON object with `error` set to `federation request authentication failed` and `reason` matching the header. An outbox request with either `Signature` or `Signature-Input` requires successful verification, even on the public route.

| Reason                  | Meaning                                                                     |
| ----------------------- | --------------------------------------------------------------------------- |
| `bad-digest`            | the `Content-Digest` is missing, does not match the body, or is not covered |
| `bad-signature`         | no or unparseable signature fields, or the signature does not verify        |
| `tag-mismatch`          | no signature tagged `openconditions-federation`                             |
| `ambiguous-signature`   | more than one signature tagged `openconditions-federation`                  |
| `expired`               | `created`/`expires` missing or outside the window                           |
| `missing-nonce`         | no `nonce`                                                                  |
| `unknown-key`           | no `keyid`, or one not trusted for any peer                                 |
| `insufficient-coverage` | the covered components are not enough (above)                               |
| `replayed`              | the nonce was used before                                                   |

Verify a signed response against the trusted peer key and the original request. The reference puller rejects unverifiable pages and counts them against peer health.

### Mutual TLS

For peers with `mtlsRequired`, check a verified client certificate after the signature. Where configured it must match one of the pinned `mtlsFingerprints`. Failure returns `403` with `Federation-Reason: mtls-required` or `mtls-fingerprint-mismatch`. See [proxy configuration](federation-onboarding.md#mutual-tls).

## 5. The journal

The journal carries situations. A publisher can [add features and offers](configuration.md#storage-and-retention). It carries no observations.

A cursor is `"<txid>.<seq>"`. Encode each number in decimal without leading zeros. The PostgreSQL transaction ID ranges from 0 to 2⁶⁴ − 1. The entry sequence number ranges from 0 to 2⁵³ − 1. Start at `"0.0"`. Compare transaction IDs numerically first, then sequence numbers. For example, `"1000.14"` precedes `"1001.11"`. See [cursor examples](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json).

A publisher serves an entry only when no open transaction can insert an earlier one. Even a transaction elsewhere on the database server can delay publication. Check [journal lag](federation-onboarding.md#journal-lag) if the cursor stops advancing.

Save each page's `highWaterMark` and use it as `after` next time. It identifies the last entry scanned, even when the filter excluded that entry. With nothing new settled it usually equals the requested cursor. A page outside the live window can advance it further. Keep one pull cursor per peer. A wider filter won't replay earlier entries.

### Epochs

Each page carries the publisher's database history as an opaque `epoch` of 1 to 64 characters. The reference service uses a UUID. On [database replacement or rollback](federation-onboarding.md#restoring-or-moving-the-database), the publisher starts another epoch and resets push cursors to `"0.0"`. It keeps deletes in order with their original `createdAt` and new cursors, then journals its current records again.

For a cursor beyond the journal, the publisher returns `cursorAhead: true`, no entries and the requested cursor as `highWaterMark`. A subscriber MUST save the epoch with its cursor and follow these rules.

1. Record the epoch on the first valid page. Reject missing or malformed epochs.
2. At `"0.0"`, treat `cursorAhead` as a publisher error. If only the epoch differs, store it and apply the page.
3. At any other cursor, if the epoch changes or `cursorAhead` is true, discard the page, save the new epoch and restart at `"0.0"`. Already applied entries are stale.

After a reset, a stateful subscriber MUST [compare its copies](#the-publishers-record-state) with the publisher. Replay misses records created and then lost in a rollback.

The reference puller allows at most one restart per pull and none within an hour of the last. It rejects further resets, retains its cursor and records a peer health failure. Publishers reset an advanced push cursor themselves. The webhook inbox doesn't act on the epoch. [Stream clients](#the-event-stream) keep their own cursors.

### Retention

The reference service removes entries older than 37 days at startup and daily. The [archive](archive.md) supplies snapshots for older gaps.

## 6. Reading the journal

### Routes

| Route                | Authentication                       | Serves                                                                     |
| -------------------- | ------------------------------------ | -------------------------------------------------------------------------- |
| `GET /peer/outbox`   | optional (unsigned reads get tier 0) | Changes after the cursor, within the tier window. Supports ETag and `304`. |
| `GET /peer/backfill` | required                             | Same page and tier window without ETag.                                    |

Use `/peer/backfill` from `"0.0"` and while following `next`. Switch to `/peer/outbox` once caught up. For a public request, the following URL matches the [signing example](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json).

```http
GET /peer/outbox?after=0.0&limit=100 HTTP/1.1
Host: publisher.example
```

### Query parameters

| Parameter                                          | Value                                                                             |
| -------------------------------------------------- | --------------------------------------------------------------------------------- |
| `after`                                            | Cursor, default `"0.0"`                                                           |
| `limit`                                            | Entries read per page. Minimum 1, default 100, capped at 500.                     |
| `bbox`                                             | `west,south,east,north`, four numbers                                             |
| `classes`                                          | Comma-separated list of `feature`, `situation`, `observation`, `offer`            |
| `kinds`, `domains`, `properties`, `privacyClasses` | comma-separated values                                                            |
| `minEvidenceTier`                                  | `self_reported`, `corroborated` or `externally_resolved`. Default `corroborated`. |
| `maxAgeSec`                                        | Maximum age since last statement in whole seconds (zero allowed)                  |
| `sourceLiveness`                                   | Include liveness entries (`true` or `false`, default `false`)                     |

Unknown or malformed parameters return `400` with an `error` naming the parameter. Filter names match `subscriptionFilters` in the actor. Deletes always pass the filter. With `kinds` or `properties` set, name the desired kinds and, for observations, properties. No filter can override redistribution restrictions.

### The page

| Field                | Meaning                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `type`               | `"OrderedCollectionPage"`                                                                                          |
| `partOf`             | `<baseUrl>/peer/outbox` or `<baseUrl>/peer/backfill`                                                               |
| `highWaterMark`      | a cursor (§5)                                                                                                      |
| `epoch`              | the journal's epoch (§5)                                                                                           |
| `orderedItems`       | the entries the filter kept, in cursor order                                                                       |
| `next`               | `<partOf>?after=<highWaterMark>` with the same filters and limit. Present when count or size limits stop the scan. |
| `cursorAhead`        | `true` when the requested cursor is ahead of the journal (§5)                                                      |
| `beyondWindow`       | `true` when entries after the cursor lie before the requester's window                                             |
| `archive`            | Latest snapshot, if available, on `beyondWindow` pages                                                             |
| `priorityRestricted` | only on pushed pages (§8)                                                                                          |

The [page vector](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/page.json) includes a change, retraction, erasure and liveness event.

Entries have a combined budget of 900,000 bytes, measured as UTF-8 JSON. This leaves room for the rest of the page under the receiver's 1 MiB cap. Before an entry would exceed the budget, stop and issue `next` at the preceding cursor. Skip an entry larger than the budget on its own and advance past it. The publisher logs the record ID.

An outbox ETag uses `"<highWaterMark>-<hash>"`. The hash includes the epoch, requested cursor, limit, filter, tier, archive `builtAt` and serialized page. A reading can age out even at an unchanged cursor. Matching `If-None-Match` returns a signed `304` covering `etag` and no body.

### Beyond the live window

An optional `archive` contains an ISO 8601 `builtAt` and a `files` object keyed by `feature`, `situation`, `offer` and `observation`. Each file has a `url`, `sha256` (64 lowercase hexadecimal digits) and `bytes`. A receiver MUST check the size and hash against the signed page before applying each file. Apply files in that order, then the page. The publisher can extend the live window back to the snapshot start by up to 36 hours.

On a `beyondWindow` page with `next`, keep the last scanned cursor. Without `next`, advance `highWaterMark` to the newest settled cursor before the window if it's higher. This skips only changes outside the window.

An archive omits deletes. A publisher may also have pruned the entries that would signal `beyondWindow`. A stateful subscriber MUST compare and repair its copies after a `beyondWindow` page, even without an archive, and after the first successful pull response following at least 30 days of silence.

### Entries

Every entry has `seq` (a number), `txid` (a decimal string), `operation` and `createdAt` (when it was journalled, ISO 8601).

| `operation`        | Further fields                                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`, `update` | `recordClass`, `recordId`, `canonicalId` (string or null), `kind`, `domain`, `record` with any reporter removed                                                                                       |
| `delete`           | Same identifying fields, `tombstone: true`, `reason` (`expired`, `withdrawn`, `superseded`, `cancelled`, `rights_revoked` or `rejected`) and final `revision` (optional for erasures). Omit `record`. |
| `liveness`         | `sourceId`, `domain`, `polledAt` (ISO 8601), optional `cadenceSec`. A successful poll keeps unchanged records current. Requires `sourceLiveness`.                                                     |

A withdrawn crowd report appears as a `delete` with reason `withdrawn` or `expired`.

### Receiving

Reject malformed entries individually. See [accepted and refused entries](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/entries.json).

- A change MUST carry `record`. A delete MUST NOT.
- Except for `rights_revoked`, a delete MUST include an integer `revision` of at least 1. Treat unknown reasons as `withdrawn`.
- Liveness MUST identify the source and a parseable `polledAt`. Ignore `cadenceSec` outside 1 second to 7 days.
- Require string `txid` and numeric `seq`. For record entries, `recordClass` MUST name a supported class and match `recordId`.

A situation, feature or offer ID MUST fit in 512 UTF-8 bytes including class and namespace. This also applies to references and the last scanned ID even if the filter hides it. Treat IDs as opaque and URL-encode them in paths and queries. The publisher escapes literal percent signs and line breaks once in raw local IDs. For oversized source IDs it uses a stable digest and preserves the original in provenance.

Require `provenance.instanceId` to match the sending peer. Refuse on-demand answers and fused rows. Apply the [schema rules](#10-versioning) and reject invalid records. Strip any reporter and add a receipt to the origin chain.

Don't overwrite another instance's record. A duplicate or older change is `stale`. A delete affects only the sender's copy and leaves later revisions alone. An [erasure](federation-gdpr.md) applies across revisions. Refuse redelivery from the erasing peer for 30 days by full record ID, even if the delete arrived first or omitted `canonicalId`. A local erasure blocks every peer for that ID.

### Pull retries

The reference puller validates the page signature, size, requested entry count, epoch and cursor range before advancing. Require `highWaterMark` at least as high as the requested cursor. Each entry must lie strictly after that cursor and at or before `highWaterMark`. On a local failure retry the whole page. Save the new cursor only after success.

Request 500 entries initially. If the page exceeds 1 MiB, retry from the same cursor with a quarter of the limit, minimum 1. Keep the smaller limit for this pull. Count an oversized one-entry page as a health failure. Allow 60 seconds per page by default.

Read while `next` remains, allowing each peer 20 seconds per round. Start another round immediately while work remains, otherwise after 30 seconds. On `429` or `503` with `Retry-After`, pause that peer for the indicated seconds (60 if unreadable) without counting a health failure.

### The publisher's record state

Use these routes to compare current situations, features and offers across the entire history. Observations have no state listing.

Both routes require the same signature, peer, certificate and journal budget checks as `/peer/backfill`, before parameter or body parsing. Successful responses are signed and request-bound. Public licence and source restrictions still apply.

#### List records with GET /peer/state

| Parameter                              | Value                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------- |
| `class`                                | Required. `feature`, `situation` or `offer`. Other values return `400`. |
| `after`                                | Optional record ID of 1 to 512 bytes. Resume strictly after this ID.    |
| `limit`                                | Rows scanned per page. Minimum 1, default and cap 1000.                 |
| [Filter parameters](#query-parameters) | Same rules as `/peer/outbox`. Invalid parameters return `400`.          |

Order and compare IDs by UTF-8 bytes (PostgreSQL `COLLATE "C"`). Scan live records the outbox may carry, then apply the filter as for `create`. Omit withdrawn crowd reports. This example scanned two situations and kept one.

```json
{
  "type": "RecordStatePage",
  "epoch": "3f0c2a5e-8b1d-4c7e-9a64-5d2f1b0e7c93",
  "class": "situation",
  "items": [
    {
      "id": "oc:situation:nl-ndw-events:NDW04_123456",
      "revision": 3,
      "recordedAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "through": "oc:situation:nl-ndw-events:NDW04_700000",
  "next": "https://publisher.example/peer/state?class=situation&after=oc%3Asituation%3Anl-ndw-events%3ANDW04_700000&bbox=4%2C51%2C6%2C53&limit=2"
}
```

Compare both `revision` and `recordedAt`. Each copy retains the original recording time. A page that scanned `limit` rows includes `through` and `next` even if `items` is empty. The page covers IDs above the requested cursor up to and including `through`. Without those fields it covers the remainder. The next URL preserves the class, filters and limit and sets `after` to the last scanned ID.

#### Fetch records with POST /peer/records

Send only `class` and `ids` as `application/json`. Use the same class choices and 1 to 100 distinct IDs, each 1 to 512 UTF-8 bytes. Invalid requests return `400`, bodies over 1 MiB return `413`.

```json
{
  "class": "situation",
  "ids": [
    "oc:situation:nl-ndw-events:NDW04_123456",
    "oc:situation:nl-ndw-events:NDW04_654321",
    "oc:situation:nl-ndw-events:NDW04_999999"
  ]
}
```

A [RecordsPage](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/records.json) carries `type`, `epoch`, `class`, `orderedItems`, `unknown`, `unanswered` and `withheld`. Require every requested ID exactly once, in an entry or one of the three lists, and no other IDs. This lookup applies publication rules without subscription filters.

- `orderedItems` carries entries in request order. A live, eligible record gets `create` with `txid: "0"`, `seq: 0` and `createdAt` set to the response time. An ended record a peer could hold gets `delete` with its reason and final revision. An erasure always gets a content-free `rights_revoked` delete.
- `unknown` includes missing IDs, another instance's records, on-demand results, fused rows, ineligible live records and ended records no peer could hold. Treat a live local copy as withdrawn.
- `unanswered` lists IDs beyond the 900,000-byte entry budget. Request these again.
- `withheld` lists records that exceed the budget individually. Leave their local copies alone.

A peer could hold a record if the journal contains an entry for it, or if the class has events and either the source is public or the publisher stored the record by the time the source last became restricted.

#### Repair a local copy

The reference subscriber waits for a successful pull to the live tail and negotiated protocol 0.3 or later. A cursor reset restarts comparison. For `beyondWindow` or a 30-day silence it avoids scheduling another if one is due or finished within 24 hours.

1. List features, situations and offers in order with the current pull filter. Verify every page. Stop if the epoch differs from the saved one.
2. **After** receiving each listing page, read the local copies in its ID range. Request missing or mismatched records and any locally live record omitted from the listing that still matches the filter. Skip locally rejected or superseded records and copies already ended at the listed version.
3. Apply the publisher's response even at a lower revision, unless the copy changed after the local read. Apply erasures and respect local refusals. Withdraw an `unknown` copy at its held revision. A later delivery at that revision or higher can restore it.

Save progress after each listing page. The reference subscriber works in 20-second slices and observes `Retry-After` as it does on pulls.

## 7. Subscriptions

Sign every request. The publisher identifies the subscriber by its signing key. Peers can manage only their own subscriptions. Even a client that only polls needs a `pull` subscription so the publisher captures matching changes.

| Route                             | Body                       | Success                                          |
| --------------------------------- | -------------------------- | ------------------------------------------------ |
| `POST /peer/subscriptions`        | the subscription to create | `201` with the subscription                      |
| `GET /peer/subscriptions`         |                            | `200` with a `subscriptions` array, newest first |
| `GET /peer/subscriptions/<id>`    |                            | `200` with the subscription                      |
| `PATCH /peer/subscriptions/<id>`  | the fields to change       | `200` with the subscription                      |
| `DELETE /peer/subscriptions/<id>` |                            | `204`                                            |

For example, send this JSON body to `POST /peer/subscriptions` to request two kinds of situation.

```json
{
  "deliveryMode": "pull",
  "filter": { "classes": ["situation"], "kinds": ["closure", "incident"] },
  "priorityOnly": false
}
```

The HTTP defaults are `filter: {}`, `deliveryMode: "pull"` and `priorityOnly: true`. A webhook needs `inboxUrl`. The [operator's peer configuration](federation-onboarding.md#add-push-or-change-a-filter) sets `priorityOnly` to false unless specified.

A subscription includes those fields plus `id`, `peerId`, `cursor` (push position), `pushFailures`, `revision`, `status` (`active` or `push_disabled`), `createdAt`, `updatedAt` and `expiresAt`.

### Validate a subscription

Use the [journal filter names](#query-parameters) with JSON values. Supply nonempty arrays of nonempty strings for lists. Naming `observation` in `classes` requires `properties`. Use four finite numbers for `bbox` with west < east and south < north, within ±180° longitude and ±90° latitude. Use a positive finite number for `maxAgeSec` and a boolean for `sourceLiveness`. For a configured pull, `pull.filter.maxAgeSec` must also be a safe integer because the subscriber sends it in a query string.

A webhook or stream needs at least one of `bbox`, `kinds`, `domains`, `properties`, `privacyClasses` or `maxAgeSec`. Classes alone don't narrow a push sufficiently.

Validation errors return `422` with `error` and `code`.

| Code                    | Cause                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-delivery-mode` | Mode outside `pull`, `webhook` and `sse`                                                                                            |
| `invalid-filter`        | Invalid filter object, unknown key or unsupported value                                                                             |
| `over-broad-filter`     | Unbounded push. The response includes a `recommended` filter using `kinds: ["closure", "incident"]`.                                |
| `inbox-required`        | Missing webhook `inboxUrl`                                                                                                          |
| `inbox-not-public`      | Inbox lacks public HTTPS and doesn't qualify for the [private host exception](federation-onboarding.md#peers-on-a-private-network). |

Each peer can have one `pull` subscription and one webhook per inbox URL. A duplicate returns `409` with `error` and `existingId`. Patch that subscription instead. The rule doesn't limit `sse` subscriptions. Expect `400` for a non-object request body, `404` for missing or expired subscriptions and `403` for another peer's subscription.

### Renew a lease

A lease lasts 30 days. Each successful `PATCH`, including an empty patch, renews it for 30 days. The publisher merges the changes, validates the result, resets `pushFailures` to zero and sets `status` to `active`. Delivery resumes at the existing cursor. To pick up unchanged records after widening a filter, [compare current state](#the-publishers-record-state).

At expiry the subscription disappears from listings and no longer drives delivery or liveness. The journal continues regardless. The reference subscriber checks hourly. It replaces missing subscriptions and patches changed or disabled ones, leases with 15 days left or less, and leases with a missing or unreadable expiry.

## 8. Push

### Webhooks

Every five seconds the reference publisher reads up to 100 entries per active webhook, after the saved cursor and within the peer's window. It sends a signed `POST` to `inboxUrl` with a JSON [outbox page](#the-page) and `partOf` set to `<baseUrl>/peer/outbox`. It advances over filtered entries without sending empty pages.

A `priorityOnly` subscription sets `priorityRestricted: true` and delivers incidents, situations closing a road or all lanes, and every delete. Pull to receive other changes. The publisher stops pushing to blocked or untrusted peers.

| Inbox answer                       | Publisher                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `2xx`                              | moves the cursor to the page's `highWaterMark`, sets `pushFailures` to 0                                                      |
| `429`, or `503` with `Retry-After` | Retries after the indicated seconds (60 when unreadable) without counting a failure.                                          |
| anything else, or no answer        | Counts a failure and keeps the cursor. After five in a row, sets `status` to `push_disabled` until the subscriber patches it. |

The receiver requires a signature on `POST /peer/inbox`.

| Status | When                                                                                                                       |
| ------ | -------------------------------------------------------------------------------------------------------------------------- |
| `200`  | Page applied. `{ accepted, stale, tombstoned, liveness, skipped: [{ recordId?, reason }], maxCursor }`                     |
| `400`  | the body is not JSON, or has no `orderedItems` array                                                                       |
| `401`  | the signature failed (§4)                                                                                                  |
| `403`  | the peer is blocked here, or fails mutual TLS                                                                              |
| `429`  | the peer is over its rate budget (§9)                                                                                      |
| `503`  | the receiver has not yet verified the peer's actor document (`Federation-Reason: capabilities-unknown`, `Retry-After: 60`) |

The `skipped` list identifies entries refused individually in an otherwise accepted page.

### The event stream

Sign `GET /peer/stream?subscriptionId=<id>[&after=<cursor>]` to receive server-sent events (`text/event-stream`). Missing `subscriptionId` or a malformed cursor returns `400`. Subscription access checks still apply. An unbounded filter returns `422 over-broad-filter` even for a pull subscription.

Save your own cursor. The publisher has no acknowledgement of individual events. It resumes after `after`, then falls back to `Last-Event-ID` and finally the stored subscription cursor. Prefer `after` because the request signature covers the target URI. The header and individual events rely on TLS.

Check the first event before applying any changes.

```text
event: journal
data: {"epoch":"3f0c2a5e-8b1d-4c7e-9a64-5d2f1b0e7c93","cursor":"7315.42"}
```

Compare `epoch` and `cursor` with your saved position. If the requested cursor was ahead, the event adds `"cursorAhead":true`, sets `cursor` to `"0.0"` and starts from the beginning. On an epoch change reconnect from the start. Follow the [epoch and repair rules](#epochs).

Each subsequent event has its cursor as the event ID. For example, this event retracts a situation.

```text
event: record
id: 7315.43
data: {"cursor":"7315.43","entry":{"seq":43,"txid":"7315","operation":"delete","recordClass":"situation","recordId":"oc:situation:nl-ndw-events:NDW04_654321","canonicalId":null,"kind":"incident","domain":"roads","createdAt":"2026-01-01T00:20:00.000Z","tombstone":true,"reason":"rights_revoked"}}
```

Liveness entries use `event: liveness`. The stream respects filters, `priorityOnly` and the tier window. Every three seconds it reads up to 500 entries and writes `: ping <cursor>` unless the connection is backed up.

Changes including renewals, deletion, expiry, a block or loss of key trust close the stream. Reconnect under the current policy with the last processed event ID.

## 9. Limits and errors

| Limit                                  | Value                                                     |
| -------------------------------------- | --------------------------------------------------------- |
| Page size (`limit`)                    | default 100, at most 500                                  |
| Entries of one page                    | 900,000 bytes total. Skip individually oversized entries. |
| Request body (inbox, subscriptions)    | 1 MiB (the server answers `413` above)                    |
| Page a puller accepts                  | the `limit` asked for (500), 1 MiB, 60 seconds            |
| Record state listing (`/peer/state`)   | 1000 records scanned per page                             |
| Records request (`/peer/records`)      | 1 to 100 ids of at most 512 bytes                         |
| Signature lifetime, skew, nonce memory | 60 s, ±30 s, 90 s                                         |
| Epoch length                           | 1 to 64 characters                                        |
| Subscription lease, renewal            | 30 days, renewed by the subscriber with 15 days left      |

[Tier budgets](#3-trust) use one-minute windows starting with the first request after the previous window ends. Unsigned outbox reads use tier 0 per IPv4 address or IPv6 /64. IPv4-mapped addresses count as IPv4. Checks run after authentication and before journal reads, so `304` counts. An unused inbox window accepts one page of up to 500 entries even if that exceeds the budget.

A `429` includes `Retry-After` in seconds, `Federation-Reason: rate-limited` and JSON fields `error` and `retryAfterSec`. Wait the indicated time. Two refusals in a window count as a violation. Three consecutive such windows, each starting within a minute of the previous end, lower the peer's rate by one tier for five minutes. Each further violation extends the penalty. A clean window or a single refusal resets the count. Accepted data stays in place.

Blocked peers receive `403` with `{"error":"peer is blocked","reason":"blocked"}` on authenticated routes and signed outbox reads. Disabled federation routes return `404`.

## 10. Versioning

The reference build advertises only `0.3` and refuses conflicting configuration. For example, if a future peer advertises both `0.4` and `0.3`, the peers [negotiate](#capabilities) `0.3`. If it advertises only `0.4`, negotiation fails. Use the negotiated version for [record comparisons](#the-publishers-record-state), available from 0.3.

Keep additions compatible with older peers where possible. Receivers ignore unknown page and entry fields, so you can add optional metadata there. An unknown query parameter returns `400`, so send a new filter only when the publisher lists it in `subscriptionFilters`.

Breaking changes require a new protocol version. Examples include making an optional field mandatory, removing a required field or changing its meaning. [Discuss the change](https://github.com/OpenConditions/openconditions/blob/main/CONTRIBUTING.md#interoperability-and-independent-projects) before implementation. Announce migration steps and any planned end of support before release. Give operators and independent implementers time to upgrade. Support both versions during the transition where practical.

Version record schemas separately as `<key>@<major>.<minor>`. Use a new minor for compatible additions and a new major for incompatible changes. A `kernel` major mismatch prevents all exchange. The current kernel is 2.0, so a peer advertising `kernel@1.2` is refused before either side sends a record. If only one record kind differs in major version, skip that kind. If the sender uses a newer minor, drop unknown fields and validate the rest of the record. Otherwise validate the whole record. Never discard an unknown effect kind or `affects` selector to make a record pass.

## 11. Test vectors

Use these JSON files to check a peer in any language. Start with [cursors.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json). Decode `1000.14` to transaction ID `1000` and sequence `14`. Reject `01.2` because the transaction ID has a leading zero.

The [reference tests](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/protocol-vectors.test.ts) use these files. Check the reason for each refusal. The wording can differ. Never deploy the public test key from RFC 9421 Appendix B.1.4.

| File                                                                                                                                            | What to check                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [actor.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/actor.json)                   | Build `actor` from `config`, the key in `signing.json` and `kernel@1.0`. Accept it with the supplied `pin`. Reject it if `pin.instanceId` is `publisher.example`.                                                    |
| [negotiation.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/negotiation.json)       | For `local` and `peer`, match `expected` or the refusal `reason`. Sort schema majors. List shared formats and modes once in local order. Versions above `0.3` and the alternative format are hypothetical.           |
| [signing.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json)               | Reproduce both `signatureBase` values and signed `headers` using `key` and the exact UTF-8 bytes of `response.body`. Verify at `created + 1`. Reject the response with a different request URL or at `expires + 31`. |
| [content-digest.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/content-digest.json) | Match `contentDigest` against the UTF-8 bytes of each `body`. An extra space must invalidate the digest.                                                                                                             |
| [multibase.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/multibase.json)           | Convert `publicKeyRawHex` to `publicKeyMultibase` and back.                                                                                                                                                          |
| [cursors.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json)               | Decode each `valid` string in `wire` to `txid` and `seq`, then encode it again. Reject `invalid` strings. Sort by transaction ID and sequence numerically to reproduce `ascending`.                                  |
| [page.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/page.json)                     | Read every entry in `page.orderedItems`. Accept changes from `publisherInstanceId` and refuse the same records from another instance.                                                                                |
| [state.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/state.json)                   | Accept `page` for `request`. Check that `through` names the last ID scanned, even when the filter excluded it. Reject this page for each request in `refused`.                                                       |
| [records.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/records.json)               | Check that `page` accounts for each requested ID once as live, ended or unknown. Reject that page for each request in `refused` because an ID is extra or missing.                                                   |
| [entries.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/entries.json)               | Read each `wire` value. Match `entry` for accepted inputs and `result.reason` for refusals.                                                                                                                          |

### Download the full set

To save the examples, specification and licence notices from the same commit, run these commands with Git in an empty directory. You don't need Node.js or a running peer.

```bash
git clone --depth 1 --filter=blob:none --no-checkout \
  https://github.com/OpenConditions/openconditions.git oc-vectors
git -C oc-vectors archive --format=zip --output=../openconditions-vectors.zip HEAD \
  docs/federation-protocol.md LICENSING.md packages/federation/LICENSE \
  packages/federation/src/__tests__/vectors
git -C oc-vectors rev-parse HEAD
```

Open `packages/federation/src/__tests__/vectors/` in `openconditions-vectors.zip`. Record the printed commit ID with your results. Keep the [licence and third-party notices](https://github.com/OpenConditions/openconditions/blob/main/LICENSING.md#reusing-the-federation-protocol) with any copies.
