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
| `expired`               | `created`/`expires` missing or outside the window                           |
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

Each message carries its `type`, `protocol` (`"0.4"`), the publisher as `origin` and the subscriber as `audience`. Refuse a message between two other instances, even if its signature is valid. The [JSON Schemas](https://github.com/OpenConditions/openconditions/tree/main/packages/federation/schemas) define every field. The [pull vectors](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/pull.json) give accepted and refused examples.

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
| `uses`            | `display`, `alerts` or `routing`                                                                                               |

A granted object's `aliases` are other sources the publisher offers you and holds for the same one. They're a hint for your operator. Never let them claim, rename or replace a source on your side.

The answer's `budget` says how many `pages` the publisher serves you in any one minute, and how many `walks` of everything you can begin among them. Count what you send and wait before you exceed it. With more sources than walks a minute, the first read takes several minutes.

Name everything wanted in each request. The publisher releases a grant that no selection names again. It answers each selection with a `granted` object or with `refused` and a `detail`.

| Refusal                 | Cause                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `unknown_source`        | The source doesn't exist, or the operator doesn't offer it to this peer                          |
| `not_published`         | Its terms forbid passing it on, or nothing of it has been published yet.                         |
| `guarantee_unsupported` | `every_value`, or `events` for readings. Values between two reads aren't kept for peers.         |
| `events_not_journalled` | The publisher keeps no events of that class                                                      |
| `use_unsupported`       | `routing`. The publisher can't vouch for the measured extent and matched parent of each reading. |
| `invalid_selection`     | The selection contradicts itself or the source                                                   |
| `too_many_grants`       | The grants asked for don't fit one answer. Ask for fewer, or for shorter selections.             |

A grant lasts seven days and asking again extends it. It binds the source's rights, its place in the publisher's history (`epoch`) and a `generation`. When the rights or the history change, the generation rises and everything read under the earlier one is void. Nothing received may be used after `expiresAt`, or more than seven days after the answer that gave the grant, whichever comes first. Apply that limit yourself, whatever the publisher states.

The answers to grants and checks carry `history`, with the `epoch` of the publisher's database history and the instant it `startedAt`. Remember both for each peer. A later history replaces an earlier one. Note a `restore` gap for the events you were reading, since nobody can tell any more what came after them. Refuse an answer from a history that began before the one you know. It comes from an installation that was replaced and still runs under the same name and key.

### Checks

Send the `base` from the last finished read of each grant, plus the last control and event positions. Leave `base` out while you still lack a record you were told of, or while a read is under way. The answer is `changed` then, so nothing you are missing is ever called unchanged. The publisher answers without building a page.

- `unchanged` means the base still describes the present, until the optional `boundary`. If the answer carries a `base`, keep it in place of yours. It also carries `evidence`, which says until when the publisher's last accepted poll of the source lets records stand.
- `changed` means a read would say something new.
- `pending`, `stale`, `ended` and `invalid` mean no data can be given now. `reason` says why. After a restore, a source stays `pending` with `rebuilding` until the publisher has read it completely once. For `stale` ask for the grant again. For `invalid` the publisher doesn't know the `base` or `next` you sent. Forget both and read everything, once. If the next one is `invalid` too, wait longer before each further attempt.
- `controls` and `events` say that erasures or events are waiting.

`evidence` is the only thing that keeps received records alive. It comes with an `unchanged` answer and with the last page of a read, where it speaks for the source as it was when the read began. Use the evidence of the last answer, even if its instants are earlier than those you hold. A successful exchange between two instances says nothing about whether the publisher still reaches its source, so never extend a record because a check succeeded.

| Field          | Meaning                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `polledAt`     | When the last accepted poll finished                                                                                                   |
| `cadenceSec`   | How often the source was polled then, in seconds. The next poll is due that long after `polledAt`.                                     |
| `statesUntil`  | Until when a reading of a [change-only property](registry.md) from a feed stands, if it has no `validUntil` of its own                 |
| `recordsUntil` | Until when anything else stands at most, a situation, feature, offer or measurement alike. Crowd reports only have their own deadline. |

A record ends at the earliest of its own deadline, its instant in this table and the grant's `expiresAt`. Its own deadline is `freshness.expiresAt`, as the last [renewal](#current-state) moved it, or the `validUntil` of a reading. When the source falls silent, records end here without another word from the publisher.

The publisher's own readers use the same `statesUntil`, whatever the poll covered. A poll that had to leave one broken reading out, or that only listed changes, carries every state the source hasn't ended. A state the source did end is a change, and arrives with a `validUntil`. `evidence` is null for a source that is never polled, and nothing lapses for want of a poll then.

### Current state

A read of a source is a walk over its records in the order they were first stored. Choose a UUID as `walk`, start at page 1 and repeat the publisher's `next` token until a page carries `done`. Without a `base` the walk states everything. With the `base` of the last finished walk it states what changed.

Each page holds `intervals`, which are stretches of one class from `after` to `through`.

- `whole` states every record of the grant in the stretch, except those the page lists in `withheld`. Drop any held record it doesn't list.
- `changes` lists new and changed records in `items`, the positions that ended in `ends` and the ones whose deadline alone moved in `renewals`, with the new `expiresAt` or null for none. Drop a record you hold at a version after the base if its position is in neither `items` nor `renewals`.

`at` is the record's position. An end names only a position, so it tells nobody about a record they don't hold.

A record past its own deadline isn't stated, and its source can renew it later. So a renewal can name a position you hold no record for. Keep such positions and ask for them in `bodies`, a list of `class` and `at`, on the next request for any page. The publisher goes through the list in order until the page is full. Each position it reaches is in exactly one of these fields.

| Field      | Meaning                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `bodies`   | The record                                                                                                   |
| `gone`     | It isn't in the grant any more. Drop it.                                                                     |
| `withheld` | It stands, but is larger than a page can be. Drop what you hold of it, since you can't have it as it is now. |

Ask again for a position in none of them. A page that answers for no position asked for is an error of the publisher. `withheld` also lists records of the page's intervals that are too large, whether you asked for them or not. Tell your operator, as the publisher tells its own.

A subscriber that lacks very many records can read everything instead. The reference subscriber does above 2,000, so a source that renews more records than that which it refuses is read whole after every poll.

Apply a page and its progress in one transaction. Before storing anything, compare the grant, generation, epoch, walk and page again and discard an answer that no longer matches. A lost page can be asked for again. Don't show a source until its first walk finishes. Keep `done.base` for the next check.

The publisher examines at most 8192 rows, states at most 2000 records and sends at most 900,000 bytes of records on a page. It ends a page after two seconds. An observed reading that begins more than 60 seconds ahead isn't part of the state yet, and `boundary` says when it will be. If a feed replaces a reading with one that is yet to begin, the earlier one ends.

### Events

Events carry each change of a class granted as `events`, ordered by source version and then `ordinal`. Save `through` and continue after it. Situations have events by default. [Features and offers](configuration.md#storage-and-retention) have them if the publisher enables it.

`create` and `update` carry the public record at that change. `delete` carries its reason. `exit` means the record left the selection and continues elsewhere, because it moved, became another kind or lost the evidence asked for. What became of it isn't said. A record that enters the selection arrives as a `create`, whatever it was before. An [erasure](#erasures-and-denial) is never an event, and the events of the erased record are gone with it.

The publisher names every stretch it can't give in `gaps`.

| Gap              | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| `retention`      | The events were deleted when their retention ended      |
| `window`         | They are older than the peer's tier allows              |
| `not_journalled` | The class had no events at that time                    |
| `unproven`       | Whether the record was in the selection can't be proved |
| `oversize`       | One event is larger than a page                         |
| `restore`        | The publisher's history started again                   |

Keep events as history. They never change what holds now, which comes from the current state alone. A delayed creation can't reopen a road whose closure has already ended.

### Erasures and denial

Read controls before any page, also for a grant that ended. The publisher answers for an ended grant for 60 days. Controls begin at the source version at which you were first given the selection, so you learn nothing of what was erased before. A grant that lapsed and that you ask for again goes on from where the earlier one began, and you can keep your position.

A publisher that came back from an older copy of its database has forgotten the grants it made after that copy, and what they gave. So in a history that began with a restore, it answers each erasure at or before the start of your grant with `repair`, which names no record. Delete what you still hold of ended grants of the source with it, because nobody can tell you about those any more.

The publisher judges an erasure by what the record was in each of its events, not only by what it was last. You're told of a record you received as an incident even if it was erased as roadworks.

Save `through` and send it as `after`, with the `epoch` it came with. A position from another epoch starts over.

- `erase` names one record. Delete its content and its events and never take it again. Compare every later page, of events too, with the erasures you hold, in the transaction that stores the page. Let no page be stored while you apply an erasure, or the record comes back with it.
- `repair` means an erased record may have been in the grant. It doesn't name the record. Delete everything held under the grant, events included, and read the source again.

When a grant ends, hide what was received at once. For `withdrawn` also delete it, events included. `denied`, `expired`, `released` and `unknown` only end its use.

A request under a grant that can't be answered gets a signed `409` with a `GrantRefusal`. `503` with `Retry-After` means too many of your own pages are waiting. The reference service makes one page per peer at a time and gives the peers turns, so ask for the next page once you have the last.

### When to ask

Check a source a few seconds after its next poll is due and repeat until the poll shows. The reference subscriber never checks one grant more often than every 10 seconds or less often than every five minutes, so a denial or erasure never waits for a slow source. It batches the checks due for a peer, reads one page at a time and lets any due check or control go first. Each peer has its own pace. After a failure the subscriber waits 10 seconds and doubles the wait, up to ten minutes. A `429`, or a `503` for a page, isn't a failure. Hold back pages until `Retry-After`, but never wait longer than an hour, and keep sending checks and controls, or an erasure waits with them.

## 6. The public journal

The journal is the publisher's one ordered record of situations across all its sources, kept for anyone who wants to follow changes without a grant. [Push](#8-push) uses it too. A publisher can [add features and offers](configuration.md#storage-and-retention). It carries no readings.

### Cursors

A cursor is `"<txid>.<seq>"`. Encode each number in decimal without leading zeros. The PostgreSQL transaction ID ranges from 0 to 2⁶⁴ − 1. The entry sequence number ranges from 0 to 2⁵³ − 1. Start at `"0.0"`. Compare transaction IDs numerically first, then sequence numbers. For example, `"1000.14"` precedes `"1001.11"`. See [cursor examples](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json).

A publisher serves an entry only when no open transaction can insert an earlier one. Even a transaction elsewhere on the database server can delay publication. Check [journal lag](federation-onboarding.md#journal-lag) if the cursor stops advancing.

Save each page's `highWaterMark` and use it as `after` next time. It identifies the last entry scanned, even when the filter excluded that entry. With nothing new settled it usually equals the requested cursor. A page outside the live window can advance it further. A wider filter won't replay earlier entries.

### Epochs

Each page carries the publisher's database history as an opaque `epoch` of 1 to 64 characters. The reference service uses a UUID. On [database replacement or rollback](federation-onboarding.md#restoring-or-moving-the-database), the publisher starts another epoch and resets push cursors to `"0.0"`. It keeps deletes in order with their original `createdAt` and new cursors. Every source gets a new epoch too, so grants are issued again and subscribers read each source from the beginning.

For a cursor beyond the journal, the publisher returns `cursorAhead: true`, no entries and the requested cursor as `highWaterMark`. A reader MUST save the epoch with its cursor and follow these rules.

1. Record the epoch on the first valid page. Reject missing or malformed epochs.
2. At `"0.0"`, treat `cursorAhead` as a publisher error. If only the epoch differs, store it and apply the page.
3. At any other cursor, if the epoch changes or `cursorAhead` is true, discard the page, save the new epoch and restart at `"0.0"`.

A replay misses records created and then lost in a rollback. Use a grant to learn what holds.

### Retention

The reference service removes entries older than 37 days at startup and daily. An erasure stays for 67 days, as long as anyone who held a grant when it happened can still ask for it. The [archive](archive.md) supplies snapshots for older gaps.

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

Unknown or malformed parameters return `400` with an `error` naming the parameter. Filter names match `subscriptionFilters` in the actor. Deletes always pass the filter. No filter can override redistribution restrictions.

### The page

| Field                | Meaning                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `type`               | `"OrderedCollectionPage"`                                                                                          |
| `partOf`             | `<baseUrl>/peer/outbox`                                                                                            |
| `highWaterMark`      | a [cursor](#cursors)                                                                                               |
| `epoch`              | the journal's [epoch](#epochs)                                                                                     |
| `orderedItems`       | the entries the filter kept, in cursor order                                                                       |
| `next`               | `<partOf>?after=<highWaterMark>` with the same filters and limit. Present when count or size limits stop the scan. |
| `cursorAhead`        | `true` when the requested cursor is ahead of the journal                                                           |
| `beyondWindow`       | `true` when entries after the cursor lie before the requester's window                                             |
| `archive`            | Latest snapshot, if available, on `beyondWindow` pages                                                             |
| `priorityRestricted` | only on pushed pages ([push](#8-push))                                                                             |

The [page vector](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/page.json) includes a change, a retraction and an erasure.

Entries have a combined budget of 900,000 bytes, measured as UTF-8 JSON. This leaves room for the rest of the page under the receiver's 1 MiB cap. Before an entry would exceed the budget, stop and issue `next` at the preceding cursor. Skip an entry larger than the budget on its own and advance past it. The publisher logs the record ID.

An outbox ETag uses `"<highWaterMark>-<hash>"`. The hash includes the epoch, requested cursor, limit, filter, tier, archive `builtAt` and serialized page. A record can age out even at an unchanged cursor. Matching `If-None-Match` returns a signed `304` covering `etag` and no body.

### Beyond the live window

An optional `archive` contains an ISO 8601 `builtAt` and a `files` object keyed by `feature`, `situation`, `offer` and `observation`. Each file has a `url`, `sha256` (64 lowercase hexadecimal digits) and `bytes`. Check the size and hash against the signed page before using a file. The publisher can extend the live window back to the snapshot start by up to 36 hours. An OpenConditions instance never loads a peer's archive into its own records.

On a `beyondWindow` page with `next`, keep the last scanned cursor. Without `next`, advance `highWaterMark` to the newest settled cursor before the window if it's higher. This skips only changes outside the window.

### Entries

Every entry has `seq` (a number), `txid` (a decimal string), `operation` and `createdAt` (when it was journalled, ISO 8601). `sourceId`, `sourceEpoch`, `version` and `ordinal` give its place among the changes of its source, as in the [events](#events) of a grant.

| `operation`        | Further fields                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`, `update` | `recordClass`, `recordId`, `canonicalId` (string or null), `kind`, `domain`, `record` with any reporter removed                                                               |
| `delete`           | Same identifying fields, `tombstone: true`, `reason` (`expired`, `withdrawn`, `superseded`, `cancelled`, `rights_revoked` or `rejected`) and final `revision`. Omit `record`. |

A withdrawn crowd report appears as a `delete` with reason `withdrawn` or `expired`.

### Check what you receive

These rules apply to every record a peer sends, under a grant or pushed. Reject malformed entries individually. See [accepted and refused entries](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/entries.json).

- A change MUST carry `record`. A delete MUST NOT. Treat unknown reasons as `withdrawn`.
- An entry MUST name its source, the source's epoch and an integer `version` of at least 1. `recordClass` MUST name a class that has events and match `recordId`.
- `record` MUST be the record the entry names.

A situation, feature or offer ID MUST fit in 512 UTF-8 bytes including class and namespace. This also applies to references. Treat IDs as opaque and URL-encode them in paths and queries. The publisher escapes literal percent signs and line breaks once in raw local IDs. For oversized source IDs it uses a stable digest and preserves the original in provenance.

Require `provenance.instanceId` to match the sending peer, so nothing is relayed. Refuse on-demand answers and fused rows. Apply the [schema rules](#10-versioning) and reject invalid records. Strip any reporter and add a receipt to the origin chain. Set `evidence.routingEligible` to false, since a publisher decides only for itself whether a crowd report may steer traffic. Refuse an [erased](federation-gdpr.md) record under its full ID.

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

Every five seconds the reference publisher reads up to 100 entries per active webhook, after the saved cursor and within the peer's window. It pushes to several peers at once and to each of them one page at a time. It sends a signed `POST` to `inboxUrl` with a JSON [outbox page](#the-page) and `partOf` set to `<baseUrl>/peer/outbox`. It advances over filtered entries without sending empty pages.

A `priorityOnly` subscription sets `priorityRestricted: true` and delivers incidents, situations closing a road or all lanes, and every delete. Push is an early word and never the whole of a source. Read the source under a grant to receive everything. The publisher stops pushing to blocked or untrusted peers.

| Inbox answer                       | Publisher                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `2xx`                              | moves the cursor to the page's `highWaterMark`, sets `pushFailures` to 0                                                      |
| `429`, or `503` with `Retry-After` | Retries after the indicated seconds (60 when unreadable) without counting a failure.                                          |
| anything else, or no answer        | Counts a failure and keeps the cursor. After five in a row, sets `status` to `push_disabled` until the subscriber patches it. |

The receiver requires a signature on `POST /peer/inbox`. It applies a pushed entry only under a current grant it holds of the peer for that source, class and area, and only if the entry is newer than its last finished walk. A push extends no deadline. The next walk states the record again or removes it. An erasure always applies.

| Status | When                                                                                                                       |
| ------ | -------------------------------------------------------------------------------------------------------------------------- |
| `200`  | Page applied. `{ landed, unused, skipped: [{ recordId?, reason }] }`                                                       |
| `400`  | the body is not JSON, or has no `orderedItems` array                                                                       |
| `401`  | the signature failed (§4)                                                                                                  |
| `403`  | the peer is blocked here, or fails mutual TLS                                                                              |
| `429`  | the peer is over its rate budget (§9)                                                                                      |
| `503`  | the receiver has not yet verified the peer's actor document (`Federation-Reason: capabilities-unknown`, `Retry-After: 60`) |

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
data: {"cursor":"7315.43","entry":{"seq":43,"txid":"7315","sourceId":"nl-ndw-events","sourceEpoch":"8d1f6a2c-04b7-4e5a-b1c3-7f2e9d60a514","version":15,"ordinal":1,"operation":"delete","recordClass":"situation","recordId":"oc:situation:nl-ndw-events:NDW04_654321","canonicalId":null,"kind":"incident","domain":"roads","createdAt":"2026-01-01T00:20:00.000Z","tombstone":true,"reason":"rights_revoked"}}
```

The stream respects filters, `priorityOnly` and the tier window. Every three seconds it reads up to 500 entries and writes `: ping <cursor>` unless the connection is backed up.

Changes including renewals, deletion, expiry, a block or loss of key trust close the stream. Reconnect under the current policy with the last processed event ID.

## 9. Limits and errors

| Limit                                  | Value                                                     |
| -------------------------------------- | --------------------------------------------------------- |
| Message of a pull route, either way    | 1 MiB                                                     |
| Selections in one grants request       | 500, which is all a peer can hold                         |
| Grants in one check                    | 200                                                       |
| Grant lifetime                         | 7 days, extended by asking again                          |
| A page of current state                | 8192 rows, 2000 records, 900,000 bytes, 2 seconds         |
| Records asked for by position          | 200 in one request, all classes together                  |
| Outbox page size (`limit`)             | default 100, at most 500                                  |
| Entries of one outbox page             | 900,000 bytes total. Skip individually oversized entries. |
| Request body (inbox, subscriptions)    | 1 MiB (the server answers `413` above)                    |
| Signature lifetime, skew, nonce memory | 60 s, ±30 s, 90 s                                         |
| Journal epoch length                   | 1 to 64 characters                                        |
| Subscription lease, renewal            | 30 days, renewed by the subscriber with 15 days left      |

[Tier budgets](#3-trust) use one-minute windows starting with the first request after the previous window ends. Unsigned outbox reads use tier 0 per IPv4 address or IPv6 /64. IPv4-mapped addresses count as IPv4. Budgets apply after authentication and before any read, so `304` counts. An unused inbox window accepts one page of up to 500 entries even if that exceeds the budget.

A `429` includes `Retry-After` in seconds, `Federation-Reason: rate-limited` and JSON fields `error` and `retryAfterSec`. Wait the indicated time. Two refusals in a window count as a violation. Three consecutive such windows, each starting within a minute of the previous end, lower the peer's rate by one tier for five minutes. Each further violation extends the penalty. A clean window or a single refusal resets the count. Accepted data stays in place.

Blocked peers receive `403` with `{"error":"peer is blocked","reason":"blocked"}` on authenticated routes and signed outbox reads. Disabled federation routes return `404`.

## 10. Versioning

The reference build advertises only `0.4` and refuses conflicting configuration. For example, if a future peer advertises both `0.5` and `0.4`, the peers [negotiate](#capabilities) `0.4`. If it advertises only `0.5`, negotiation fails. A pull route refuses a message of any other version with `400`.

Keep additions compatible with older peers where possible. Receivers ignore unknown fields in answers, outbox pages and entries, so you can add optional metadata there. A publisher refuses an unknown field in a pull request, since ignoring it could send more than was asked for. An unknown query parameter returns `400`, so send a new filter only when the publisher lists it in `subscriptionFilters`.

Breaking changes require a new protocol version. Examples include making an optional field mandatory, removing a required field or changing its meaning. [Discuss the change](https://github.com/OpenConditions/openconditions/blob/main/CONTRIBUTING.md#interoperability-and-independent-projects) before implementation. Announce migration steps and any planned end of support before release. Give operators and independent implementers time to upgrade. Support both versions during the transition where practical.

Version record schemas separately as `<key>@<major>.<minor>`. Use a new minor for compatible additions and a new major for incompatible changes. A `kernel` major mismatch prevents all exchange. The current kernel is 2.0, so a peer advertising `kernel@1.2` is refused before either side sends a record. If only one record kind differs in major version, skip that kind. If the sender uses a newer minor, drop unknown fields and validate the rest of the record. Otherwise validate the whole record. Never discard an unknown effect kind or `affects` selector to make a record pass.

## 11. Test vectors

Use these JSON files to check a peer in any language. Start with [cursors.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json). Decode `1000.14` to transaction ID `1000` and sequence `14`. Reject `01.2` because the transaction ID has a leading zero.

The [reference tests](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/protocol-vectors.test.ts) use these files. Check the reason for each refusal. The wording can differ. Never deploy the public test key from RFC 9421 Appendix B.1.4.

| File                                                                                                                                            | What to check                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [actor.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/actor.json)                   | Build `actor` from `config`, the key in `signing.json` and `kernel@1.0`. Accept it with the supplied `pin`. Reject it if `pin.instanceId` is `publisher.example`.                                                    |
| [negotiation.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/negotiation.json)       | For `local` and `peer`, match `expected` or the refusal `reason`. Sort schema majors. List shared formats and modes once in local order. Versions above `0.4` and the alternative format are hypothetical.           |
| [signing.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/signing.json)               | Reproduce both `signatureBase` values and signed `headers` using `key` and the exact UTF-8 bytes of `response.body`. Verify at `created + 1`. Reject the response with a different request URL or at `expires + 31`. |
| [content-digest.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/content-digest.json) | Match `contentDigest` against the UTF-8 bytes of each `body`. An extra space must invalidate the digest.                                                                                                             |
| [multibase.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/multibase.json)           | Convert `publicKeyRawHex` to `publicKeyMultibase` and back.                                                                                                                                                          |
| [cursors.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/cursors.json)               | Decode each `valid` string in `wire` to `txid` and `seq`, then encode it again. Reject `invalid` strings. Sort by transaction ID and sequence numerically to reproduce `ascending`.                                  |
| [page.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/page.json)                     | Read every entry in `page.orderedItems`. Accept changes from `publisherInstanceId` and refuse the same records from another instance.                                                                                |
| [pull.json](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/__tests__/vectors/pull.json)                     | Read each message of the [pull routes](#5-reading-a-source). Accept or refuse it as stated.                                                                                                                          |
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
