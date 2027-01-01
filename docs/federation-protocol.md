---
title: Federation wire protocol
description: Implement discovery, message signatures, grants, current state, ordered events and erasures for OpenConditions protocol 0.4.
---

# Federation wire protocol

Use this reference to implement a peer for protocol **0.4**. To connect two existing instances, follow [exchange records with another instance](federation-onboarding.md). The [OpenAPI document](https://github.com/OpenConditions/openconditions/blob/main/services/federation/openapi.json) describes the HTTP routes.

Copyright 2026 Florian Rachmann. The project’s own specification text, examples and [test vector material](#11-test-vectors) are licensed under [Apache-2.0](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/LICENSE). [Third-party terms](https://github.com/OpenConditions/openconditions/blob/main/LICENSING.md#reusing-the-federation-protocol) apply to the RFC examples and other external material.

## 1. Scope and status

A publisher sends its own [model records](model.md) to a subscriber. Either side can publish. Both use `application/json`. Names such as `OrderedCollectionPage` and `orderedItems` come from ActivityStreams, but this protocol uses its own types and carries no `@context`. An ActivityPub client won't interoperate directly.

Start with these operations for a pull client.

1. [Verify the actor](#2-discovery) against a [trusted pin](#3-trust) and negotiate compatible schemas.
2. [Sign a request](#4-message-signing) for [grants](#grants) of the sources you want. A publisher that can't keep a guarantee refuses it by name.
3. [Check](#checks) each grant when its source should have something new. Apply [erasures](#erasures-and-denial) first, then read the [current state](#current-state) and any [events](#events).
4. Follow the [exchange vector](#11-test-vectors) with your client, message by message, before you connect it to anyone.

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
| `instanceId`            | string           | The instance ID its records carry.                                                           |
| `type`                  | array            | Always `["Service", "MobilityCommonsInstance"]`.                                             |
| `operator`              | string           | Who runs the instance.                                                                       |
| `jurisdiction`          | string           | Where the operator is established.                                                           |
| `transparencyReportUrl` | string, optional | HTTP or HTTPS URL.                                                                           |
| `publicKey`             | array            | Every instance key valid now (see below). Never empty.                                       |
| `outbox`                | string           | `<baseUrl>/peer/outbox`                                                                      |
| `inbox`                 | string           | `<baseUrl>/peer/inbox`                                                                       |
| `subscriptions`         | string           | `<baseUrl>/peer/subscriptions`                                                               |
| `pull`                  | string           | `<baseUrl>/peer`, the base of the [pull routes](#5-reading-a-source)                         |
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
| `protocolVersion`     | Current protocol version, `"0.4"`                                                |
| `protocolVersions`    | Optional list of supported versions                                              |
| `schemaVersions`      | Registered schemas in the form `<key>@<major>.<minor>`, for example `kernel@2.0` |
| `wireFormats`         | `["application/json"]`                                                           |
| `deliveryModes`       | `["pull", "webhook", "sse"]`                                                     |
| `subscriptionFilters` | [Filter keys](#query-parameters) accepted on outbox reads and subscriptions      |
| `convergenceBound`    | Journal lag warning threshold in seconds                                         |

Fetch the actor at startup and hourly. After verifying the pin, check each actor's `protocolVersion` and any versions listed in `protocolVersions`. Choose the highest version both advertise. Match version strings exactly and compare numeric segments as numbers. Require a common wire format and the same `kernel` major version. Exchange only schemas both actors advertise at the same major.

Keep the wire formats and delivery modes both peers support. Without a common delivery mode, negotiation can succeed but the peers can't set up a [subscription](#7-subscriptions). Use the larger `convergenceBound` for the pair. Each operator sets the local lag warning threshold.

Two peers can read each other's sources whatever delivery modes they share. If negotiation fails, the reference receiver doesn't store the new capabilities. Without previously verified schema versions it suspends pulls and returns `503` for pushes. Request only delivery modes in the freshly verified actor. The receiver chooses rate limits and client certificate requirements locally.

### The peers document

The `peers` array lists each trusted peer's `instanceId`, `actorUrl`, `trustTier` and `pinnedKeys`, including learned keys. Optional fields are `coverage`, `mtlsRequired` and `mtlsFingerprints`. What an instance receives, offers and subscribes to stays private.

## 3. Trust

Bind each `instanceId` to an independently authenticated `actorUrl` and at least one `publicKeyMultibase`. Each key can identify only one peer. A receiver MUST reject a mismatched advertised `instanceId` even if both URL and key match. Never infer an ID from the hostname.

Operators can also authorize keys through a [verified registry](federation-registry.md). An actor document alone can't add or replace a pin. Attribute a signed message to a peer only after verifying it with a trusted key for that peer.

The receiver sets the tier. Unsigned outbox reads get tier 0. A peer can't raise its own limits.

| Tier | Meaning    | Events and journal served                               | Pages read | Walks of everything | Small requests | Entries pushed |
| ---- | ---------- | ------------------------------------------------------- | ---------- | ------------------- | -------------- | -------------- |
| 0    | public     | the last 24 hours                                       | 100        | 10                  | 60             | 100            |
| 1    | peered     | the last 30 days                                        | 300        | 60                  | 120            | 1000           |
| 2    | governance | at least 30 days (the reference service serves 30 days) | 600        | 120                 | 240            | 2000           |

The last four columns are budgets per minute, each counted on its own. Pages are `/peer/current`, `/peer/events` and `/peer/outbox`. The first page of a walk without a base also counts as a walk. Small requests are `/peer/products`, `/peer/grants`, `/peer/checks` and `/peer/controls`, so a peer that used up its pages still learns of an erasure. A signed request counts even if its message is invalid. Reading from another publisher consumes the allowance it grants you and none of your own.

## 4. Message signing

Use Ed25519 [RFC 9421 HTTP Message Signatures](https://www.rfc-editor.org/rfc/rfc9421). The [signing vector](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json) gives the exact request and response bytes, signature bases and headers for a single outbox read.

### Parameters

Use exactly these parameters in the order shown.

| Parameter | Value                                                                  |
| --------- | ---------------------------------------------------------------------- |
| `created` | Unix seconds.                                                          |
| `expires` | `created` + 60. Never more than 60 seconds after `created`.            |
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

Reject with `expired` a signature without `created` or `expires`, one that is good for no time or for more than 60 seconds, one created over 30 seconds in the future and one that expired over 30 seconds ago. Reject a missing nonce with `missing-nonce`. After successful verification keep each nonce per `keyid` until 30 seconds after the signature's own `expires`, which is the last instant at which it could be accepted, and reject reuse with `replayed`. Keep them where a restart doesn't lose them and every process that accepts requests sees them.

### Content-Digest

Cover an [RFC 9530](https://www.rfc-editor.org/rfc/rfc9530) `Content-Digest` for every body. The reference signer sends one `sha-256` member. Check any supplied digest against the received bytes before parsing, including an empty body. At least one of `sha-256` and `sha-512` MUST be present. Every such member MUST match. Ignore other algorithms. Reject missing, incorrect or unsigned body digests with `bad-digest`. See the [digest vectors](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/content-digest.json).

### What is signed

| Message                                                                                                                         | Signed                               |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Requests to the [pull routes](#5-reading-a-source), `/peer/subscriptions[/<id>]`, `/peer/stream` and `/peer/inbox`              | yes, required                        |
| Requests to `/peer/outbox`                                                                                                      | optional (unsigned reads get tier 0) |
| `200` and `409` answers of the pull routes, `200` and `304` answers of `/peer/outbox`                                           | yes                                  |
| Webhook pushes (`POST` to the subscriber's inbox)                                                                               | yes                                  |
| The actor and peers documents, subscription answers, inbox answers, the event stream, other error answers and the status routes | no                                   |

### Failures

An authentication failure returns `401`, a `Federation-Reason` header and a JSON object with `error` set to `federation request authentication failed` and `reason` matching the header. An outbox request with either `Signature` or `Signature-Input` requires successful verification, even on the public route.

| Reason                  | Meaning                                                                     |
| ----------------------- | --------------------------------------------------------------------------- |
| `bad-digest`            | the `Content-Digest` is missing, does not match the body, or is not covered |
| `bad-signature`         | no or unparseable signature fields, or the signature does not verify        |
| `tag-mismatch`          | no signature tagged `openconditions-federation`                             |
| `ambiguous-signature`   | more than one signature tagged `openconditions-federation`                  |
| `expired`               | `created`/`expires` missing, outside the window or too far apart            |
| `missing-nonce`         | no `nonce`                                                                  |
| `unknown-key`           | no `keyid`, or one not trusted for any peer                                 |
| `insufficient-coverage` | the covered components are not enough (above)                               |
| `replayed`              | the nonce was used before                                                   |

Verify a signed response against the trusted peer key and the original request. The reference subscriber rejects unverifiable answers and counts them against peer health.

### Mutual TLS

For peers with `mtlsRequired`, check a verified client certificate after the signature. Where configured it must match one of the pinned `mtlsFingerprints`. Failure returns `403` with `Federation-Reason: mtls-required` or `mtls-fingerprint-mismatch`. See [proxy configuration](federation-onboarding.md#mutual-tls).

## 5. Reading a source

A subscriber reads one source at a time under a grant. It learns what holds now, and the ordered changes of any class it asked for. Every message is a JSON body in a signed `POST` and gets a signed answer bound to that request.

| Route                 | Request           | Answer         | Purpose                                                |
| --------------------- | ----------------- | -------------- | ------------------------------------------------------ |
| `POST /peer/products` | `ProductsRequest` | `ProductsPage` | List the sources the publisher offers this peer        |
| `POST /peer/grants`   | `GrantsRequest`   | `GrantsAnswer` | State everything the subscriber wants                  |
| `POST /peer/checks`   | `ChecksRequest`   | `ChecksAnswer` | Ask whether anything changed, for up to 200 grants     |
| `POST /peer/controls` | `ControlsRequest` | `ControlsPage` | Read erasures, before anything else                    |
| `POST /peer/current`  | `CurrentRequest`  | `CurrentPage`  | Read one page of what holds now, or what changed in it |
| `POST /peer/events`   | `EventsRequest`   | `EventsPage`   | Read one page of ordered changes, with every gap named |

Each message carries its `type`, `protocol` (`"0.4"`), the publisher as `origin` and the subscriber as `audience`. Refuse a message between two other instances, even if its signature is valid. The [JSON Schemas](https://github.com/OpenConditions/openconditions/tree/main/packages/federation/schemas) define every field and, as `x-openconditions-max-bytes`, the most bytes each message may take. The [exchange vector](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/exchange.json) is one complete conversation with every message, in order, and what the subscriber holds after each answer.

A source moves through versions, one for each change its publisher commits. Within a version an `ordinal` orders single events and erasures. Compare the version first, then the ordinal, both as numbers. A record stands at a `position`, the place its publisher gave it when it stored the record first. Positions are counted per class and never used again in the same history.

### History

Every answer, refusals included, carries `history` with the `epoch` of the publisher's database history and the instant it `startedAt`. First verify the signature and envelope. For a batch, also check that the reply answers the whole request. Then check the history before applying any result and remember it for each peer.

- The same epoch changes nothing.
- A later `startedAt` under another epoch means that the publisher goes on from a new or an older database. Discard everything you received from it, in one transaction with remembering the new history: records, events, bases and positions, under grants that ended too. The publisher can no longer tell you what was erased of it. Then ask for your grants again and read each source from the beginning.
- An earlier or equal `startedAt` under another epoch comes from an installation that was replaced and still runs under the same name and key. Refuse the answer and change nothing.
- A `startedAt` more than a minute ahead of your own clock comes from a publisher whose clock was wrong when its history began. Refuse the answer and change nothing, or its successor would look like the earlier one.

Each grant also carries an `epoch`, the one of its source. It names the history its positions and versions belong to. Send it with every request about the grant.

### Grants

A selection names one `source` and, under `coverage`, the guarantee wanted for each record class. Optional fields narrow it.

```json
{
  "type": "GrantsRequest",
  "protocol": "0.4",
  "origin": "de.example.org",
  "audience": "nl.example.org",
  "selections": [
    {
      "source": "de-autobahn-events",
      "coverage": { "situation": "events" },
      "kinds": ["closure", "incident"],
      "area": [5.8, 50.3, 9.5, 53.9]
    }
  ]
}
```

| Field             | Meaning                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `coverage`        | `current` for what holds now. `events` adds the ordered changes the publisher keeps. Readings only have `current`.             |
| `kinds`           | Kinds of situations, features and offers. All of them if absent.                                                               |
| `properties`      | Required with `observation`, and only then.                                                                                    |
| `area`            | `[west, south, east, north]`. A record belongs if its geometry meets the box. West greater than east crosses the antimeridian. |
| `minEvidenceTier` | Weakest crowd evidence. Default `corroborated`.                                                                                |
| `uses`            | `display`, `alerts` or `routing`. Default `display`.                                                                           |

Name everything wanted in each request. The publisher releases a grant that no selection names again. It answers each selection in the order asked, with a `granted` object or with `refused` and a `detail`. Check the number and order of decisions and every granted selection before applying any part of the answer. Reject the whole answer if one grant ID names different selections. A selection takes at most 4096 bytes as JSON. An answer always has room for all 500 grants a request can ask for.

A granted object names the selection by its hash. To compute it, sort `kinds` and `properties` and drop duplicates, put `uses` in the order `display`, `alerts`, `routing`, sort the keys of every object, leave out what is absent, write it as JSON without spaces and take the first 32 hexadecimal digits of its SHA-256. Write numbers as [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785#section-3.2.2.3) does, so `5.0` becomes `5`. The `selections` in [pull.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/pull.json) give examples. Refuse an expired grant. Check the source, hash and `uses` against your request. Refuse a mismatch even if the hash is correct.

`aliases` are other sources the publisher offers you and holds for the same one. They're a hint for your operator. Never let them claim, rename or replace a source on your side. Read each source from one origin only.

`uses` is what the grant lets you do with the records. Without `display` don't show them to anyone. Without `alerts` don't send alerts made from them. Apply the publisher's redistribution and derivation terms and your own local restrictions under every alias you chose for the source.

The answer's `budget` says how many `pages` the publisher serves you in any one minute, and how many `walks` of everything you can begin among them. Count what you send and wait before you exceed it. With more sources than walks a minute, the first read takes several minutes.

| Refusal                 | Cause                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `unknown_source`        | The source doesn't exist, or the operator doesn't offer it to this peer                             |
| `not_published`         | Its terms forbid passing it on, it is read from elsewhere, or nothing of it has been published yet. |
| `guarantee_unsupported` | `every_value`, or `events` for readings. Values between two reads aren't kept for peers.            |
| `events_not_journalled` | The publisher keeps no events of that class for this source                                         |
| `use_unsupported`       | `routing`. The publisher can't vouch for the measured extent and matched parent of each reading.    |
| `too_many_selections`   | You asked for more than 5000 different selections, those that ended within 60 days included         |
| `invalid_selection`     | The selection contradicts itself or the source                                                      |

A grant lasts seven days. Asking again extends it when less than half its lifetime remains. Nothing received may be used after `expiresAt`, or more than seven days after the answer that gave the grant, whichever comes first. Apply that limit yourself by your own current clock, whatever the publisher states and whatever instant one of your readers asks about.

Show nothing of a grant for more than an hour after the publisher last answered a check of it. An answer that announces erasures counts from when you have read the last of them. Apply this limit when you read your records, so that it holds even if the process that asks is down. Keep what you hold and its base. The next answer shows the records again, each until its own deadline, and says whether anything changed. An erasure or a denial made while you couldn't reach each other arrives with that answer, and this hour is the longest it can wait unseen.

There is one grant for each selection. Its `grant` ID stays the same when it ends and you ask for it again. The `generation` rises then, and whenever the source's rights change. Everything read under another generation is void, except for events and the positions you read events and erasures to, which can stay while the epoch is the same and retention is allowed. A subscriber that restores its database must get fresh grants, read each selection in full and start its history requests again. Keep the erasure digests.

A `granted` object or a refusal can include `withdrawnThrough`, the last generation whose copies the publisher withdrew. Compare it with the generation you held for that selection, even if the grant ended. If yours is at or below it, delete the copies, events, event gaps and event position before using the new grant. Keep erasure digests and continue from the control position while the grant ID and epoch still match. This covers a withdrawal and restoration between checks, even if the refusal never arrived. Reject a new grant whose generation is at or below its own `withdrawnThrough`.

Check your own permission to keep history under every local alias before requesting events and again before storing them. If you lose permission, discard the events, their gaps and the event position. Stop requesting or acknowledging events. You can still read current records where permitted. Once retention is allowed again, start from the history the publisher can still supply.

### What a subscriber keeps

Keep these for each grant. Everything in this section is stated in terms of them.

| Value                        | At first | Changes                                                                                     |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `grant`, `generation`, epoch | granted  | With another generation or epoch the grant begins anew                                      |
| state                        | pending  | `current` once a walk finished. Show nothing while it is pending.                           |
| last answer                  | granted  | When a check was answered, and the erasures it announced were read                          |
| `base` and its version       | none     | From the last page of a finished walk, or from an `unchanged` check                         |
| walk under way               | none     | Its ID, page number, `next`, and the class and position read to                             |
| records by class, position   | empty    | From pages and pushes, each with its version and deadline                                   |
| missing positions            | empty    | Positions that were renewed but that you hold no record for                                 |
| positions left out           | empty    | Positions whose record you can't take or the publisher can't send, until one is stated anew |
| ended positions              | empty    | Positions that ended, with the version at which, until a finished walk has covered that one |
| evidence                     | none     | From checks and pages                                                                       |
| event position               | none     | `through` of the last page of events                                                        |
| control position             | none     | `through` of the last page of erasures. Goes on after the grant ended.                      |

A position that is `none` is left out of a request. It means from the beginning, which is what the publisher still has. Leave it out rather than sending zeros.

Apply each answer and the progress it makes in one transaction. In that transaction, compare the grant, generation, epoch, walk and page with what you hold, and that the grant has neither ended nor run out. Drop an answer that no longer matches. An answer can be lost at any time, and the same request can be sent again.

### Checks

Name each grant once. Send its control and event positions and its `base`. Omit the base during a walk, while positions are missing or while a push newer than the base awaits reconciliation. Before accepting `unchanged`, verify that no newer push arrived while the check was in flight. If one did, read the changes from your last proven base before accepting a new base or extending any deadline.

Require exactly one result per requested grant. If a result is missing, repeated or for another grant, reject the entire answer before recording its history, applying any result or scheduling the next check.

| `status`    | Meaning and what to do                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unchanged` | The base still describes the present, until the optional `boundary`. Keep `base` and `version` from the answer in place of yours if it carries them.                                                               |
| `changed`   | A walk would say something new. Begin one, or go on with the one under way.                                                                                                                                        |
| `pending`   | Hide this grant's records and events immediately. Keep its rows while the publisher rebuilds the source. Check again in a minute and read the selection in full before showing it again.                           |
| `stale`     | With `generation` the grant has another generation. Stop showing what you read under it and ask for the grant again. With `epoch` its source has another history. Discard what you read under it, events included. |
| `ended`     | The grant ended, for the `reason` in [erasures and denial](#erasures-and-denial).                                                                                                                                  |
| `invalid`   | The publisher doesn't know the `base` or `next` you sent. Forget both, keep showing what you hold and read everything, once. If the next one is `invalid` too, wait longer before each further attempt.            |

`controls` and `events` say that erasures or events are waiting. They come with any status, so an ended grant still learns of erasures.

### Evidence

`evidence` is the only thing that keeps received records alive. It says what the publisher's polls of the source carry and until when. Each instant is dated by the last accepted poll that read all of its kind. A poll that only read live states, for example, extends `readingsUntil` and leaves the others alone.

| Field           | Meaning                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `polledAt`      | When the last accepted poll finished                                                                                          |
| `pollStartedAt` | When that poll began, if the publisher still has the attempt. Use this only to schedule checks.                               |
| `cadenceSec`    | Seconds between poll starts. Add this to `pollStartedAt` to estimate the next poll, or to `polledAt` if the start is unknown. |
| `readingsUntil` | Until when a reading stands at most                                                                                           |
| `offersUntil`   | Until when an offer stands at most                                                                                            |
| `recordsUntil`  | Until when a situation or a feature stands at most                                                                            |

A record ends at the earliest of its own deadline, its instant in this table and the grant's `expiresAt`. Its own deadline is `freshness.expiresAt`, as the last [renewal](#current-state) moved it, and for a reading also its `validUntil`. When the source falls silent, records end here without another word from the publisher, at the same instant as for the publisher's own readers. A crowd report goes by its own deadline alone.

Take evidence over by how much of your state it covers.

- An `unchanged` check that still covers everything you hold replaces your evidence. Null means the source is never polled and nothing lapses for want of a poll.
- Apply shorter limits from a `changed` check or an unfinished walk immediately. During a walk, keep the earliest limit for each class across every page and intervening check, even after that limit passes. Save these limits with the walk so a restart preserves them.
- Once the walk is complete and no bodies are missing, replace your evidence with those accumulated limits. Only a later check or walk that covers the changes can extend them.

A successful exchange between two instances says nothing about whether the publisher still reaches its source, so never extend a record because a check succeeded.

### Current state

A read of a source is a walk over its records in the order of their positions. Choose a UUID as `walk` and ask for page 1. With the `base` of the last finished walk it states what changed since. Without one it states everything. Every later page repeats the publisher's `next` and no `base`, until a page carries `done`.

Refuse a page as an error of the publisher unless all of these hold.

- It repeats the grant, generation, epoch, walk and page number asked for, and names the grant's source.
- `baseVersion` is the version of the base you sent on page 1, or null if you sent none. `startVersion` is the same on every page of a walk, not lower than `baseVersion` and not higher than `version`.
- It carries either `next` or `done`.
- `intervals` go through the classes of the selection in the order `feature`, `situation`, `observation`, `offer`, and leave none out. In each class the first one has `after` 0 and every further one begins where the one before ended, across pages too. An interval can be empty.
- Every position in `items`, `ends` and all `renewals` lies strictly after `after` and at or before `through`. Each position occurs only once across these fields. Items appear in increasing position order.
- Every record in `items` or `bodies` has a version at or below the page's `version`.
- `changes` appear only in a walk with a base.
- With `done`, every class of the selection has been read.

An interval has one of two modes.

- `whole` states every record of the grant in the stretch, except those the page lists in `withheld`. Drop any record you hold there that it doesn't list, unless you hold it at a version after the page's. The publisher also uses it in a walk with a base, when it can no longer tell how a record in the stretch ended.
- `changes` lists new and changed records in `items`, the positions that ended in `ends` and the ones whose deadline alone moved in `renewals`, with the new `expiresAt` or null for none. Drop a record you hold at a version after the base and up to the page's version if it appears in neither `items` nor `renewals`.

If a push brought a newer version while the page was in flight, keep that record and its deadline. Ignore any older body, end, absence or renewal for its position.

If two grants cover a record, each grant authorizes only the version it received in that epoch. When a record moves out of one selection, a grant covering its new location cannot extend the first grant to that location. Apply this rule to readings and pushed changes too.

An end names only a position, so it tells nobody about a record they don't hold. Take no item at a version at or before one at which you know that its position ended.

A record past its own deadline isn't stated, and its source can renew it later. So a renewal can name a position you hold no record for. Keep such positions and ask for up to 200 of them in `bodies`, a list of `class` and `at`, on the next request for any page. The publisher goes through the list in order until the page is full. Each position it reaches is in exactly one of these fields.

| Field      | Meaning                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `bodies`   | The record                                                                                                   |
| `gone`     | It isn't in the grant any more, under any of the rules a walk goes by. Drop it.                              |
| `withheld` | It stands, but is larger than a page can be. Drop what you hold of it, since you can't have it as it is now. |

Name each position once. Reject unsolicited `bodies` or `gone` entries and repeated answers. A `gone` answer settles that position even if a renewal at the same source version also names it. A later version can renew it again.

Ask again for a position in none of these fields. A page that answers for no position asked for is an error of the publisher. `withheld` also lists records of the page's intervals that are too large, whether you asked for them or not. While requested bodies are missing, keep the last proven base and don't extend its deadlines or switch origins.

Leave out a record you can't take and go on with the walk. This is one whose kind, property, effect or selector you don't run in that major version, that your schemas reject, that the grant doesn't cover or whose geometry can't be right. Treat each position in `withheld` the same way. Drop what you hold there and note the position. A later item, end or `whole` stretch for it replaces the note, and until then a renewal is no reason to ask for the record. Tell your operator how many records are left out and why. Don't switch the origin of a source to a grant that leaves any out.

Refuse the whole page if a record on it breaks this contract. It is of another source, class or instance, or is another body for a version you hold. Such a page is an error of the publisher like one that fails the list above. Apply nothing of it, keep what you hold until its own deadlines, and ask for the same page again after a wait that grows each time.

A complete walk finishes with `done`. Keep `startVersion` with `done.base` and forget the ends up to that version. If the last page or a push shows a newer version, immediately request changes from `done.base`. This includes a webhook `exit` that arrived before the first page. Before switching origins, check that every required selection covers the latest change you received for it.

`done.boundary` says when the state changes although nothing is written, because a reading that is known already begins then. An observed reading that begins more than 60 seconds ahead isn't part of the state yet. If a feed replaces a reading with one that is yet to begin, the earlier one ends.

The reference subscriber starts a full read when it lacks more than 2,000 bodies.

The publisher examines at most 8192 rows, states at most 2000 records and says at most 900,000 bytes about rows on a page, including named answers. If the next record fits a fresh page but would exceed the remaining budget, resume at that record on the next page. The publisher ends a page after two seconds.

### Events

Events carry each change of a class granted as `events`, ordered by source version and then `ordinal`. Save `through` and continue after it. Each page repeats the position you asked `after`, or null, and its events lie after it and not after `through`. The operator of the publisher chooses [the classes and sources that have events](configuration.md#storage-and-retention). Situations have them by default.

Each event names the record's `id`, its `position` and the `revision`. `create` and `update` carry the public record at that change. `delete` carries its `reason`. `exit` means the record left the selection and continues elsewhere, because it moved, became another kind or lost the evidence asked for. What became of it isn't said. A record that enters the selection arrives as a `create`, whatever it was before. An [erasure](#erasures-and-denial) is never an event, and the events of the erased record are gone with it.

Check each event as you would a record of a page: its class is granted as `events`, its ID is one of the source and, if it carries a record, that is the one it names. Keep what your own check made of the record, without a reporter for example, and never the object as it was sent. Note a stretch whose event you refuse as a gap of your own.

The publisher names every stretch it can't give in `gaps`.

| Gap              | Meaning                                                   |
| ---------------- | --------------------------------------------------------- |
| `retention`      | The events were deleted when their retention ended        |
| `window`         | They are older than the peer's tier allows                |
| `not_journalled` | The class had no events at that time                      |
| `unproven`       | The publisher can't prove membership under current rights |
| `oversize`       | One event is larger than a page                           |

Keep events as history, and not for ever. The reference subscriber shows and keeps an event for 37 days after its `journalledAt`, however often the grant is renewed or the event is read again. Events never change what holds now, which comes from the current state alone. A delayed creation can't reopen a road whose closure has already ended.

### Erasures and denial

Read controls before any page. Each one names the `class` and `position` of a record that was erased, and never which record it was. `referred` says whether another record of the source named it, now or in an event. What is about an erased record, such as its readings and offers, has controls of its own. Controls cover the source, including classes outside the selection. An `observation` control names a series position. It can reach a subscriber that receives readings alone.

For each control, in the transaction that saves `through`, do the following.

1. Remember the erased position with its publisher, source, epoch and class even if you have never seen the record. Keep it across completed walks and renewed grants.
2. Look for its ID in current records, readings and events under every grant of that source from the publisher, including grants that ended.
3. If you find the ID, keep its digest. Immediately remove from all reads the record, its events, the readings and offers about it and whatever was derived from it. Take the relation to it out of the `relations` of every other record and event you hold, and keep the rest of them. Invalidate cached results. If you change the stored copies in batches, save the cleanup work in this transaction too.
4. If you find no ID and `referred` is false, there is nothing else to do. If it is true, you may hold a record that names the erased one and can't tell which. Hide the affected grants, keep their bases and give up a walk under way. Read what changed since the base, or learn from a check that nothing did, and show them again. Discard events with a `subject`, `relations` or `derivedFrom` and request the events from the beginning.

A message is signed, and no record in it by itself. What you keep is what your own checks made of a record, so you can take a relation out as you take out a reporter. The record's `contentHash` covered the relation. Work it out again or drop it. The publisher takes the relation out of its own records and events too, at the same version and ordinal for events, so there is nothing to ask for again.

Compare every later page, of events too, with the erasures you remember, in the transaction that stores the page. Treat what it brings in the same way: leave out the erased record and what is about it, and store anything else without the relation. Do this for records your own operator erased as well. Their publisher erased nothing and goes on naming them. Keep accepting controls during cleanup. Wait to store new data pages from the affected publisher until you have deleted the stored copies. Other publishers can continue sending data. The reference receiver resumes unfinished batches after a restart, even when exchange is disabled.

Erasures begin at the version at which you were first given the selection, so you learn nothing of what was erased before. Send `through` as `after`, with the epoch it came with. A grant that ended and that you ask for again goes on from where it was.

Keep asking under a grant that ended, at least every five minutes, for as long as you hold anything of it. The publisher answers for 60 days. What ended differs by reason.

| `reason`    | Cause                                            | What to do                                                     |
| ----------- | ------------------------------------------------ | -------------------------------------------------------------- |
| `denied`    | The publisher no longer lets you have the source | Hide it at once. Keep asking for erasures in the events kept.  |
| `expired`   | You didn't ask in time                           | The same                                                       |
| `released`  | You asked for grants without naming it           | The same                                                       |
| `withdrawn` | The rights to the source are gone                | Hide it at once and delete all of it, events included.         |
| `unknown`   | The publisher knows no such grant                | The same, since nobody can tell you of erasures in it any more |

Treat an end for any other reason like `denied`. A grant can first be released and later withdrawn. Act on the later reason too.

If the grant itself prevents a read, the publisher sends a signed `409` with a `GrantRefusal`, whose `status` and `reason` mean the same as in a check. A [delivery limit](#9-limits-and-errors) can prevent a read even when the grant is valid. `503` with `Retry-After` on a page means too many of your own pages are waiting. The reference service makes one page per peer at a time and gives the peers turns, so ask for the next page once you have the last. Any pull route can also answer `503` with `Retry-After: 1` if what may leave the publisher changed while the answer was made. Send the same request again.

End a grant on your side without waiting for the publisher when you no longer want it, when it runs out or when you stop trusting the peer. Delete everything received from a peer you no longer trust.

### When to ask

Batch the checks due for each peer. Check a few seconds after the source's next poll is due and repeat until the poll shows. The reference subscriber schedules ordinary checks 8 seconds to four minutes apart. The four minutes bound how long an erasure or a denial waits while the two instances reach each other. It retries a lost check after two seconds, then four, and so on up to a minute. Checks and erasures can proceed during a slow data request. A changed answer wakes the data reader so it can update current records before fetching more history.

Judge whether a selection can be kept current before you first show it and before you switch a source to it. Allow time for clock skew, a lost answer and the page that carries the change. Use the earliest deadline of the grant, the selected products and the records that need renewal, including records requested by position. If a situation or offer reaches `validity.end` or a reading reaches `validUntil` by the time its freshness expires, let it end without requiring the whole selection to renew by then. The reference subscriber gives up a selection that fails this test, tells its operator and waits ten minutes before asking for it again.

Once a selection is shown, don't give it up for time. If a source is late or you were away, each record ends at its own deadline and the rest stays. Don't extend a record before a complete read covers it. Keep checking, also when nothing is left to show. When a check says `changed`, read the changes even if earlier deadlines have passed.

A failed renewal or page delays its own retry. The wait starts at ten seconds and doubles up to ten minutes before jitter. Respect `Retry-After` on a `429` or `503`, up to an hour, while your process runs. A delay on pages leaves checks and erasures running. Name everything you hold in every request for grants, whatever you wait for. The publisher releases what a request leaves out.

## 6. The public journal

The journal is the publisher's one ordered record of situations across all its sources, kept for anyone who wants to follow changes without a grant. [Push](#8-push) uses it too. A publisher can [add features and offers](configuration.md#storage-and-retention). It carries no readings.

### Cursors

A cursor is `"<txid>.<seq>"`. Encode each number in decimal without leading zeros. The transaction fence `txid` ranges from 0 to 2⁶⁴ − 1. The entry sequence number ranges from 0 to 2⁵³ − 1. Start at `"0.0"`. Compare `txid` numerically first, then `seq`. For example, `"1000.14"` precedes `"1001.11"`. See [cursor examples](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json).

The cursor preserves `version` and `ordinal` order within each source, including across page boundaries. It does not establish a time order between sources. A publisher assigns the fence while it holds the source lock and serves an entry only when no open transaction can insert an earlier one. Even a transaction elsewhere on the database server can delay publication. Check [journal lag](federation-onboarding.md#journal-lag) if the cursor stops advancing.

After handling any [gap](#journal-gaps), save each page's `highWaterMark` and use it as `after` next time. It identifies the last entry scanned, even when the filter excluded that entry. With nothing new settled it usually equals the requested cursor. A page outside the live window can advance it further. A wider filter won't replay earlier entries.

### Epochs

Each page carries the publisher's database history as an opaque `epoch` of 1 to 64 characters. The reference service uses a UUID. On [database replacement or rollback](federation-onboarding.md#restoring-or-moving-the-database), the publisher starts another epoch and resets push cursors to `"0.0"`. The new journal begins empty and says nothing of what was in the one before, its deletes and erasures included. Every source gets a new epoch too, so grants are issued again and subscribers read each source from the beginning.

For a cursor beyond the journal, the publisher returns `cursorAhead: true`, no entries and the requested cursor as `highWaterMark`. A reader MUST save the epoch with its cursor and follow these rules.

1. Record the epoch on the first valid page. Reject missing or malformed epochs.
2. At `"0.0"`, treat `cursorAhead` as a publisher error. If only the epoch differs, store it and apply the page.
3. At any other cursor, if the epoch changes or `cursorAhead` is true, discard the page, save the new epoch and restart at `"0.0"`.

Delete what you keep of the former epoch when you restart. Nobody can tell you about erasures in it any more. Use a grant to learn what holds.

### Retention

The reference service removes entries older than 37 days at startup and daily. Subscribers with a grant can ask for an erasure for 67 days, as long as any grant that stood when it happened is still answered. The [archive](archive.md) supplies snapshots for older gaps.

### Read the outbox

`GET /peer/outbox` serves the changes after a cursor within the reader's tier window, with ETag and `304` support. A signature is optional. Unsigned reads get tier 0. For a public request, the following URL matches the [signing example](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json).

```http
GET /peer/outbox?after=0.0&limit=100 HTTP/1.1
Host: publisher.example
```

### Query parameters

| Parameter                            | Value                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `after`                              | Cursor, default `"0.0"`                                                           |
| `limit`                              | Entries read per page. Minimum 1, default 100, capped at 500.                     |
| `bbox`                               | `west,south,east,north`, four numbers                                             |
| `classes`                            | Comma-separated list of `feature`, `situation`, `offer`                           |
| `kinds`, `domains`, `privacyClasses` | comma-separated values                                                            |
| `minEvidenceTier`                    | `self_reported`, `corroborated` or `externally_resolved`. Default `corroborated`. |
| `maxAgeSec`                          | Maximum age since last statement in whole seconds (zero allowed)                  |

Unknown or malformed parameters return `400` with an `error` naming the parameter. Filter names match `subscriptionFilters` in the actor. An identifying `delete` or `exit` requires a match on the previous record under the current filter and redistribution rights. A move into the filter counts as a `create`. Erasures pass the filter because they identify only a place in a source.

### The page

| Field                | Meaning                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `type`               | `"OrderedCollectionPage"`                                                                                           |
| `partOf`             | `<baseUrl>/peer/outbox`                                                                                             |
| `highWaterMark`      | a [cursor](#cursors)                                                                                                |
| `epoch`              | the journal's [epoch](#epochs)                                                                                      |
| `orderedItems`       | the entries the filter kept, in cursor order                                                                        |
| `next`               | `<partOf>?after=<highWaterMark>` with the same filters and limit. Present when a limit or gap stops the scan early. |
| `gap`                | A [reset instruction](#journal-gaps) after the last item, including on an empty page                                |
| `cursorAhead`        | `true` when the requested cursor is ahead of the journal                                                            |
| `beyondWindow`       | `true` when entries after the cursor lie before the requester's window                                              |
| `archive`            | Latest snapshot, if available, on `beyondWindow` pages                                                              |
| `priorityRestricted` | only on pushed pages ([push](#8-push))                                                                              |

The [page vector](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/page.json) includes a change, a retraction and an erasure.

Entries have a combined budget of 900,000 bytes, measured as UTF-8 JSON. This leaves room for the rest of the page under the receiver's cap of 1,048,576 bytes. Before an entry would exceed the budget, stop and issue `next` at the preceding cursor. If one entry exceeds the whole budget, advance past it with an `oversize` gap. Only the publisher logs its ID.

An outbox ETag uses `"<highWaterMark>-<hash>"`. The hash includes the epoch, requested cursor, limit, filter, tier, archive `builtAt` and serialized page. A record can age out even at an unchanged cursor. Matching `If-None-Match` returns a signed `304` covering `etag` and no body.

### Journal gaps

A peer's journal skips sources outside its offer. If the publisher removes a source from that offer, the journal reports a `restricted` gap even if no record changed. Resuming from a cursor before the withdrawal repeats the reset. Save the new cursor after applying it.

A page can end with `"gap": {"reason": "restricted", "reset": true}`. The publisher could not send a change or an identifying withdrawal. It sends no source, record ID or position for the missing change. The reason is `restricted` when the source, class or record is unavailable under current publication rules, `unproven` when the journal cannot establish what the reader may receive, or `oversize` for a single entry over the budget.

Process `orderedItems` first, including any erasures. Before saving `highWaterMark` or acknowledging delivery, discard the state you maintain from this journal subscription and record the need to refresh it. Keep erasure instructions. Resume after `highWaterMark` for later changes. A gap can outlast the journal window, so replay alone cannot establish what holds now. Use a fresh [current read](#current-state) under a grant for that. A gap does not cancel separate grants or prove that any particular record ended.

### Beyond the live window

An optional `archive` contains an ISO 8601 `builtAt` and a `files` object keyed by `feature`, `situation`, `offer` and `observation`. Each file has a `url`, `sha256` (64 lowercase hexadecimal digits) and `bytes`. Check the size and hash against the signed page before using a file. The publisher can extend the live window back to the snapshot start by up to 36 hours. An OpenConditions instance never loads a peer's archive into its own records.

On a `beyondWindow` page with `next`, keep the last scanned cursor. Without `next`, advance `highWaterMark` to the newest settled cursor before the window if it's higher. This skips only changes outside the window.

### Entries

Every entry has `seq` (a number), `txid` (a decimal string), `operation`, `recordClass` and `createdAt` (when it was journalled, ISO 8601). `sourceId`, `sourceEpoch`, `version` and `ordinal` give its place among the changes of its source, as in the [events](#events) of a grant. `position` is where the record stands among the source's records of its class. Keep it with what you store.

| `operation`        | Further fields                                                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`, `update` | `recordId`, `canonicalId` (string or null), `kind`, `domain`, `record` with any reporter removed                                                                                                                     |
| `exit`             | `recordId`, previous `kind` and `domain`, and `revision` when available. Remove the record from this subscription. A wider selection may still include it.                                                           |
| `delete`           | The identifying fields of a change, `tombstone: true`, `reason` (`expired`, `withdrawn`, `superseded`, `cancelled` or `rejected`) and final `revision`. Omit `record`.                                               |
| `erase`            | None. Delete everything you keep of the record at the class and position of the source, its entries included, and never take it again. An erasure names no record, so that it tells nobody about one they never had. |

Every earlier entry of an erased record is gone from the journal.

A withdrawn crowd report appears as a `delete` with reason `withdrawn` or `expired`.

### Check what you receive

These rules apply to every record a peer sends, under a grant or pushed. Reject malformed entries individually. See [accepted and refused entries](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/entries.json).

- A change MUST carry `record`. A delete or exit MUST NOT. Treat unknown reasons as `withdrawn`. An erasure MUST NOT carry `recordId` or `record`.
- An entry MUST name its source, the source's epoch, an integer `version` and an integer `position`, both at least 1. `recordClass` MUST name a class that has events and match `recordId`.
- `record` MUST be the record the entry names, of the class and source stated.
- An ID MUST belong to its source. It is `oc:<class>:<source>:<local part>`. For a crowd report the publisher's instance ID stands in place of the source. Refuse any other ID, in changes, deletes, events and pages alike, or one source could replace another's records.

A situation, feature or offer ID MUST fit in 512 UTF-8 bytes including class and namespace. This also applies to references. Treat IDs as opaque and URL-encode them in paths and queries. The publisher escapes literal percent signs and line breaks once in raw local IDs. For oversized source IDs it uses a stable digest and preserves the original in provenance.

Require `provenance.instanceId` to match the sending peer, so nothing is relayed. Refuse on-demand answers and fused rows. Apply the [schema rules](#10-versioning) and reject invalid records. Strip any reporter and add a receipt to the origin chain. Store what these checks leave, never the object as it was sent. Set `evidence.routingEligible` to false, since a publisher decides only for itself whether a crowd report may steer traffic. Apply the [erasure rules](federation-gdpr.md#how-a-record-is-recognised) to the ID, references and any new situation that repeats a locally erased statement.

## 7. Subscriptions

A subscription asks the publisher to push journal entries. Reading a source under a [grant](#grants) needs none. Sign every request. The publisher identifies the subscriber by its signing key. Peers can manage only their own subscriptions.

| Route                             | Body                       | Success                                          |
| --------------------------------- | -------------------------- | ------------------------------------------------ |
| `POST /peer/subscriptions`        | the subscription to create | `201` with the subscription                      |
| `GET /peer/subscriptions`         |                            | `200` with a `subscriptions` array, newest first |
| `GET /peer/subscriptions/<id>`    |                            | `200` with the subscription                      |
| `PATCH /peer/subscriptions/<id>`  | the fields to change       | `200` with the subscription                      |
| `DELETE /peer/subscriptions/<id>` |                            | `204`                                            |

For example, send this JSON body to `POST /peer/subscriptions` to have two kinds of situation pushed.

```json
{
  "deliveryMode": "webhook",
  "inboxUrl": "https://subscriber.example/peer/inbox",
  "filter": { "classes": ["situation"], "kinds": ["closure", "incident"] },
  "priorityOnly": false
}
```

The HTTP defaults are `filter: {}`, `deliveryMode: "pull"` and `priorityOnly: true`. A webhook needs `inboxUrl`. A `pull` subscription delivers nothing by itself and only holds a filter that a [stream](#the-event-stream) can use. The [operator's peer configuration](federation-onboarding.md#add-push) sets `priorityOnly` to false unless specified.

A subscription includes those fields plus `id`, `peerId`, `cursor` (push position), `pushFailures`, `revision`, `status` (`active` or `push_disabled`), `createdAt`, `updatedAt` and `expiresAt`.

### Validate a subscription

Use the [journal filter names](#query-parameters) with JSON values. Supply nonempty arrays of nonempty strings for lists. `classes` can name `situation`, `feature` and `offer`. Use four finite numbers for `bbox` with west < east and south < north, within ±180° longitude and ±90° latitude. Use a positive finite number for `maxAgeSec`.

A webhook or stream needs at least one of `bbox`, `kinds`, `domains`, `privacyClasses` or `maxAgeSec`. Classes alone don't narrow a push sufficiently.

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

A lease lasts 30 days. Each successful `PATCH`, including an empty patch, renews it for 30 days. The publisher merges the changes, validates the result, resets `pushFailures` to zero and sets `status` to `active`. Delivery resumes at the existing cursor, so a wider filter brings only later changes.

At expiry the subscription disappears from listings and no longer drives delivery. The journal continues regardless. The reference subscriber checks hourly. It replaces missing subscriptions and patches changed or disabled ones, leases with 15 days left or less, and leases with a missing or unreadable expiry.

## 8. Push

### Webhooks

Every five seconds the reference publisher reads up to 100 entries per active webhook, after the saved cursor and within the peer's window. It pushes to several peers at once and to each of them one page at a time. It sends a signed `POST` to `inboxUrl` with a JSON [outbox page](#the-page) and `partOf` set to `<baseUrl>/peer/outbox`. It advances over filter misses without a POST. A [gap](#journal-gaps) always requires a POST and acknowledgement, even when `orderedItems` is empty.

A `priorityOnly` subscription sets `priorityRestricted: true` and delivers incidents, situations closing a road or all lanes, and deletes that match the previous record. A change that loses priority or leaves the filter sends an `exit` without the new body. Push can arrive before the next poll. Read the source under a grant for complete coverage. The publisher stops pushing to blocked or untrusted peers.

On a webhook, `gap.classes` repeats the subscription's class filter if it has one. Otherwise the gap covers all journal classes. Include `gap.scope`, an opaque identifier of 64 lowercase hexadecimal digits for the subscriber, inbox URL and remaining filters. Keep it stable when renewing or recreating a lease with the same settings. The class list and `priorityRestricted` distinguish separate channels within that scope.

End the page at the reset. Leave later filter misses for the next page so a retry keeps the same `highWaterMark`. Use the journal UUID as the webhook's `epoch`.

Process entries first, including erasures on a retry. For each peer and channel, save the latest reset's `highWaterMark` with the journal `epoch` verified by pull. In the same transaction, hide grants from that peer covering any affected class until a full read succeeds. A grant for readings alone stays current. Acknowledge after commit. If the reset cursor is the same or earlier in that history, acknowledge without hiding repaired grants again. Ignore resets from a previous history.

| Inbox answer                       | Publisher                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `2xx`                              | moves the cursor to the page's `highWaterMark`, sets `pushFailures` to 0                                                      |
| `429`, or `503` with `Retry-After` | Retries after the indicated seconds (60 when unreadable) without counting a failure.                                          |
| anything else, or no answer        | Counts a failure and keeps the cursor. After five in a row, sets `status` to `push_disabled` until the subscriber patches it. |

The receiver requires a signature on `POST /peer/inbox`. It applies a pushed entry only under a current grant it holds of the peer for that source, epoch, class and area. The entry has to be newer than the version the last finished walk covers, than the record held at its position and than any end known of that position. Otherwise an old creation that arrives late would bring back what has ended. Remember an authoritative delete even if you hold nothing at that position. While you still have erasures to read under a grant, keep pushed records out of it but apply deletes and exits at once. The same goes for a pushed change that moves a record out of your selection, which ends it there. The publisher doesn't repeat them after you acknowledge the page. For an `exit`, refresh the affected selection under its grant. A covering current read can still include that record at the same version. A push extends no deadline and moves no base. The next walk states the record again or removes it. An erasure always applies, also under a grant that ended.

| Status | When                                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | Page applied. `{ landed, unused, skipped: [{ recordId?, reason }] }`                                                            |
| `400`  | the body is not JSON, has no `orderedItems` array or carries an invalid reset                                                   |
| `401`  | the signature failed (§4)                                                                                                       |
| `403`  | the peer is blocked here, or fails mutual TLS                                                                                   |
| `429`  | the peer is over its rate budget (§9)                                                                                           |
| `503`  | the receiver has not yet verified the peer's actor document (`Federation-Reason: capabilities-unknown`, `Retry-After: 60`)      |
| `503`  | the receiver is still deleting data for this publisher. Keep the cursor and retry the page after one second (`Retry-After: 1`). |

`unused` counts entries no newer than what is held or outside every grant. The `skipped` list identifies entries refused individually in an otherwise accepted page.

### The event stream

Sign `GET /peer/stream?subscriptionId=<id>[&after=<cursor>]` to receive server-sent events (`text/event-stream`). Missing `subscriptionId` or a malformed cursor returns `400`. Subscription access checks still apply. An unbounded filter returns `422 over-broad-filter` even for a pull subscription.

Save your own cursor. The publisher has no acknowledgement of individual events. It resumes after `after`, then falls back to `Last-Event-ID` and finally the stored subscription cursor. Prefer `after` because the request signature covers the target URI. The header and individual events rely on TLS.

Check the first event before applying any changes.

```text
event: journal
data: {"epoch":"3f0c2a5e-8b1d-4c7e-9a64-5d2f1b0e7c93","cursor":"7315.42"}
```

Compare `epoch` and `cursor` with your saved position. If the requested cursor was ahead, the event adds `"cursorAhead":true`, sets `cursor` to `"0.0"` and starts from the beginning. On an epoch change reconnect from the start and follow the [epoch rules](#epochs).

Each subsequent event has its cursor as the event ID. For example, this event retracts a situation.

```text
event: record
id: 7315.43
data: {"cursor":"7315.43","entry":{"seq":43,"txid":"7315","sourceId":"nl-ndw-events","sourceEpoch":"8d1f6a2c-04b7-4e5a-b1c3-7f2e9d60a514","version":15,"ordinal":1,"position":5021,"operation":"delete","recordClass":"situation","recordId":"oc:situation:nl-ndw-events:NDW04_654321","canonicalId":null,"kind":"incident","domain":"roads","createdAt":"2026-01-01T00:20:00.000Z","tombstone":true,"reason":"withdrawn"}}
```

An `event: gap` frame carries the [reset instruction](#journal-gaps) and the cursor to resume from. Handle the reset before saving that event ID.

```text
event: gap
id: 7315.44
data: {"cursor":"7315.44","reason":"oversize","reset":true}
```

The stream respects filters, `priorityOnly` and the tier window. Every three seconds it looks for new entries, reads up to 500 and writes `: ping <cursor>` unless the connection is backed up. Each read counts as a page against the [budget](#3-trust) that your own page requests share, and waits for its turn among them. A stream with nothing new costs none. Without budget left, a stream pauses until the next minute.

A peer can have four streams open and the reference service keeps 64 in all. One more gets `503` with `Retry-After: 60`.

Changes including renewals, deletion, expiry, a block or loss of key trust close the stream. Reconnect under the current policy with the last processed event ID.

## 9. Limits and errors

| Limit                                                                        | Value                                                          |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `GrantsRequest`, `GrantsAnswer`                                              | 2,097,152 and 4,194,304 bytes                                  |
| `ProductsPage`, `ChecksRequest`, `ChecksAnswer`, `CurrentPage`, `EventsPage` | 1,048,576 bytes                                                |
| `CurrentRequest`, `ControlsPage`                                             | 65,536 bytes                                                   |
| Every other message of a pull route                                          | 4096 bytes                                                     |
| One selection                                                                | 4096 bytes                                                     |
| One granted object, one product                                              | 8192 bytes and 20 `aliases`                                    |
| Products on one page                                                         | 100                                                            |
| Selections in one grants request                                             | 500, which is all a peer can hold                              |
| Grants in one check                                                          | 200                                                            |
| Erasures on one page                                                         | 200                                                            |
| Grant lifetime                                                               | 7 days, extended by asking again                               |
| A page of current state                                                      | 8192 rows, 2000 records, 900,000 bytes said of rows, 2 seconds |
| Records asked for by position                                                | 200 in one request, all classes together                       |
| Outbox page size (`limit`)                                                   | default 100, at most 500                                       |
| Entries of one outbox page                                                   | 900,000 bytes total. Skip individually oversized entries.      |
| Request body (inbox, subscriptions)                                          | 1,048,576 bytes (the server answers `413` above)               |
| Signature lifetime and skew                                                  | 60 s, 30 s either way                                          |
| Event streams                                                                | 4 for each peer                                                |
| Journal epoch length                                                         | 1 to 64 characters                                             |
| Subscription lease, renewal                                                  | 30 days, renewed by the subscriber with 15 days left           |

Bytes are those of the message's JSON in UTF-8. Send nothing larger and read no body further.

[Tier budgets](#3-trust) use one-minute windows starting with the first request after the previous window ends. Unsigned outbox reads use tier 0 per IPv4 address or IPv6 /64. IPv4-mapped addresses count as IPv4. Budgets apply after authentication and before any read, so `304` counts. An unused inbox window accepts one page of up to 500 entries even if that exceeds the budget.

A rate limit returns `429` with `Retry-After` in seconds, `Federation-Reason: rate-limited` and JSON fields `error` and `retryAfterSec`. Wait the indicated time. Two refusals in a window count as a violation. Three consecutive such windows, each starting within a minute of the previous end, lower the peer's rate by one tier for five minutes. Each further violation extends the penalty. A clean window or a single refusal resets the count. Accepted data stays in place.

The [pull routes](#5-reading-a-source) can also return `429` when a response exceeds the publisher's [delivery budget](capacity.md#when-space-runs-out). These answers are unsigned. They carry no grant decision and advance no position. Delay only the affected request. Keep checking grants, reading erasures and requesting other pages that may still fit.

- `Federation-Reason: delivery-day-spent` means the response fits the full daily limit but exceeds what remains. `Retry-After` and `retryAfterSec` give the seconds until midnight UTC.
- `Federation-Reason: delivery-too-large` means the response exceeds the full daily limit. There is no `Retry-After`. Tell the operator to narrow the request or ask the publisher to raise the limit. The reference subscriber checks again after ten minutes in case the data or limit changed.

Blocked peers receive `403` with `{"error":"peer is blocked","reason":"blocked"}` on authenticated routes and signed outbox reads. Disabled federation routes return `404`.

## 10. Versioning

The reference build advertises only `0.4` and refuses conflicting configuration. For example, if a future peer advertises both `0.5` and `0.4`, the peers [negotiate](#capabilities) `0.4`. If it advertises only `0.5`, negotiation fails. A pull route refuses a message of any other version with `400`.

Keep additions compatible with older peers where possible. Whoever receives an answer, an outbox page or an entry ignores fields it doesn't know, at any depth, and never stores them. So you can add optional metadata there. A publisher refuses an unknown field in a pull request, at any depth, since ignoring it could send more than was asked for. An unknown query parameter returns `400`, so send a new filter only when the publisher lists it in `subscriptionFilters`.

Breaking changes require a new protocol version. Examples include making an optional field mandatory, removing a required field or changing its meaning. [Discuss the change](https://github.com/OpenConditions/openconditions/blob/main/CONTRIBUTING.md#interoperability-and-independent-projects) before implementation. Announce migration steps and any planned end of support before release. Give operators and independent implementers time to upgrade. Support both versions during the transition where practical.

Version record schemas separately as `<key>@<major>.<minor>`. Use a new minor for compatible additions and a new major for incompatible changes. A `kernel` major mismatch prevents all exchange. The current kernel is 2.0, so a peer advertising `kernel@1.2` is refused before either side sends a record. If only one record kind differs in major version, skip that kind. If the sender uses a newer minor, drop unknown fields and validate the rest of the record. Otherwise validate the whole record. Never discard an unknown effect kind or `affects` selector to make a record pass.

## 11. Test vectors

Use these JSON files to check a peer in any language. [exchange.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/exchange.json) is a complete conversation that takes a source from its first read through changes, ends, a late push, an erasure, silence and a replaced history to the loss of its rights. Its UUIDs and tokens are stand-ins. Compare them and read nothing into them. The repository's [test subscriber](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/independent-consumer.ts) follows it in one file without using any of the service's code.

For the parts below it, start with [cursors.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json). Decode `1000.14` to transaction ID `1000` and sequence `14`. Reject `01.2` because the transaction ID has a leading zero.

The [reference tests](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/protocol-vectors.test.ts) use these files. Check the reason for each refusal. The wording can differ. Never deploy the public test key from RFC 9421 Appendix B.1.4.

| File                                                                                                                                            | What to check                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [actor.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/actor.json)                   | Build `actor` from `config`, the key in `signing.json` and `kernel@1.0`. Accept it with the supplied `pin`. Reject it if `pin.instanceId` is `publisher.example`.                                                                      |
| [negotiation.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/negotiation.json)       | For `local` and `peer`, match `expected` or the refusal `reason`. Sort schema majors. List shared formats and modes once in local order. Versions above `0.4` and the alternative format are hypothetical.                             |
| [signing.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json)               | Reproduce both `signatureBase` values and signed `headers` using `key` and the exact UTF-8 bytes of `response.body`. Verify at `created + 1`. Reject the response with a different request URL or at `expires + 31`.                   |
| [content-digest.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/content-digest.json) | Match `contentDigest` against the UTF-8 bytes of each `body`. An extra space must invalidate the digest.                                                                                                                               |
| [multibase.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/multibase.json)           | Convert `publicKeyRawHex` to `publicKeyMultibase` and back.                                                                                                                                                                            |
| [cursors.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json)               | Decode each `valid` string in `wire` to `txid` and `seq`, then encode it again. Reject `invalid` strings. Sort by transaction ID and sequence numerically to reproduce `ascending`.                                                    |
| [page.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/page.json)                     | Read every entry in `page.orderedItems`. Accept changes from `publisherInstanceId` and refuse the same records from another instance.                                                                                                  |
| [exchange.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/exchange.json)             | Follow `steps` in order as the `subscriber` of `publisher`. At `at`, send each `request` exactly as given, take the `answer` or the `pushed` page, and show what `holds` lists until the instant in `until`. Keep what `events` lists. |
| [convergence.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/convergence.json)       | Branch from `exchange.json` after the step named by `after`. Deliver `beforeAnswer` while the request is in flight. Compare the visible headlines, base version and retained events and gaps after each step.                          |
| [pull.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/pull.json)                     | Refuse every message in `refused`. Each is one change away from a message in `exchange.json`. Match each `selections` entry's `hash`, whatever your language makes of `5.0`.                                                           |
| [entries.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/entries.json)               | Read each `wire` value. Match `entry` for accepted inputs and `result.reason` for refusals.                                                                                                                                            |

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
