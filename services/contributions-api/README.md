# @openconditions/contributions-api

Crowd-contribution service for OpenConditions: enrollment and Privacy Pass
tokens, intake of signed crowd reports and votes, the evidence each crowd
report earns, the reviewer surface, and the federation inbox.

This package is AGPL-3.0-or-later (a deployable network-commons server, like
`services/ingest`), in contrast to the Apache-2.0 reusable libraries it builds
on (`@openconditions/core`, `model`, `contrib-core`).

## Crowd reports

Every signed claim and sub-claim body carries the claim version as its top-level member `"v": 1`, inside the signed bytes (see [the wire contract](../../packages/contrib-core/README.md#claim-version)). A report or vote whose body lacks it or names another version is refused with `400` and `{ error, code: "CLAIM_VERSION_UNSUPPORTED" }` before its signature is checked.

- `POST /contrib/reports` — a signed model claim. A situation claim lands as a
  situation record of the `crowd` source (`landClaim`, then the write seam),
  with its first `report` evidence row; its evidence decides when it ends
  (`freshness.expiresAt`). The answer names the record, `{class, id}`, with its
  `evidenceState` and `routingEligible`.
- An observation claim (a charge point's status, a fuel price, a car park's
  occupancy) lands on the canonical feature and canonical component its
  subject stands for (`feature_canonical`, which a per-source or a canonical
  feature id both resolve through), at the survivor's location, as a crowd row
  of `observation_latest` beside the feeds' rows; the subject's fused rows
  (`@fused` and, where needed, `@fused-public`) are recomputed. A place (a
  regional fuel price) is accepted only where a feed already publishes that
  property for it, and takes that series' location. The
  answer is `{record: {class: "observation", id}, evidenceState}`. A replay is
  recognised by the key and nonce (`report_evidence.details.localId`); a
  second key reporting the same reading of the same subject at the same
  instant confirms it, and a different result is refused with
  `409 conflicting_report`. A report about a subject this instance does not
  hold is `422 unknown_subject`. Crowd readings are never federated: their
  subject is this instance's canonical feature.
- `POST /contrib/reports/{class}/{id}/{confirm|negate|flag}` takes signed votes naming the route's record. Confirm or negate a situation or crowd observation by record ID. Only situations enter the review queue. Flagging an observation returns `422 unsupported_record_class`.
- Evidence (`recomputeEvidence`, `recomputeObservationEvidence`): a
  replayable projection of the ledger onto the situation's (or the crowd
  observation row's) `evidence_state`, `confidence_score`, `corroborations` and
  expiry, under the kind's or property's crowd rules. An observation's
  evidence state is its fusion tier.
- Agreement: a report merges with an independent crowd report of the same
  phenomenon (`situationsAgree`; the later one is tombstoned `superseded`), and
  is routed when one of this instance's own feeds publishes the same situation.
  A crowd reading is resolved (`official_match`, which trains the reporter)
  when a feed of this instance published the same reading of any member of its
  canonical subject in force when it was made, or within its lifetime
  (`observationConfirms`); the cross-validation sweep retries live readings.
- Reviewer: `GET /contrib/reviewer/flagged`,
  `POST /contrib/reviewer/{class}/{id}/{accept|reject}`, the block list.

## Federation inbox

`@openconditions/contributions-api/federation/inbox` lands a peer's outbox page
record by record (`admitFederatedRecord`, then the write seam); a peer's crowd
report goes through the same evidence and agreement as a local one. The
federation service's `POST /peer/inbox` calls it. `eraseRecord` is the
operator's erasure (see `docs/federation-gdpr.md`).

## Configuration

| Variable                                       | Meaning                                                                                                                            | Default                            |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `DATABASE_URL`                                 | PostgreSQL/PostGIS connection URL, or a file named by `DATABASE_URL_FILE`. Required.                                               | none                               |
| `OPENCONDITIONS_GRANT_SECRET`                  | HMAC secret signing reporting grants. Required in production.                                                                      | ephemeral outside production       |
| `OPENCONDITIONS_REVIEWER_TOKEN`                | Bearer token of the reviewer surface. Required in production.                                                                      | ephemeral outside production       |
| `OPENCONDITIONS_SECRETS_KEY`                   | Key the issuer's private keys are encrypted with; the ingest service's. Required.                                                  | none                               |
| `OPENCONDITIONS_ISSUER_NAME`                   | TokenChallenge issuer name.                                                                                                        | `contributions.openconditions.org` |
| `OPENCONDITIONS_CROSS_VALIDATE_SWEEP`          | `off` stops the sweep that retries cross-validation of unresolved crowd reports.                                                   | on                                 |
| `OPENCONDITIONS_INSTANCE_ID`                   | This instance's id, the namespace of the crowd records it lands; the ingest service's. Required.                                   | none                               |
| `OPENCONDITIONS_CROWD_LICENSE`                 | Licence of this instance's crowd reports (an id of the licence registry); the ingest service's.                                    | `ODbL-1.0`                         |
| `OPENCONDITIONS_CROWD_SOURCE_URI`              | Link the crowd's credit carries, an http(s) URL; the ingest service's.                                                             | none                               |
| `OPENCONDITIONS_ALLOW_POLICE_CATEGORY`         | `true` lets crowd reports of police presence land.                                                                                 | off                                |
| `OPENCONDITIONS_DB_WRITE_BATCH_SIZE`           | Rows one bulk statement storing records sends at most, 1 to 1000; any other value stops the start.                                 | 1000                               |
| `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS`        | How long the service waits at start for the schema version, in milliseconds.                                                       | 300000                             |
| `OPENCONDITIONS_RELAY_TOKEN`                   | Bearer token of a trusted relay, at least 32 characters; the relay holds the same value.                                           | none (no relay trusted)            |
| `OPENCONDITIONS_RELAY_ENROLL_LIMIT_PER_MINUTE` | Enrollments a minute all requests bearing the relay token may make together.                                                       | 600                                |
| `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES` | Comma-separated addresses or subnets of every reverse proxy in front of the service. Only from them is `X-Forwarded-For` believed. | none (header ignored)              |

Each of the five secrets may instead be a file named by `<KEY>_FILE`. The secrets key is a copy of the ingest service's, never a newly generated one: after the schema version the service waits for the ingest service's key check (`conditions.secrets_key_check`) and refuses to start when its key does not open it; see [Secrets encrypted at rest](../../README.md#secrets-encrypted-at-rest). It then waits for the instance id the ingest service sealed (`conditions.instance_identity`) and refuses to start with another one; see [the instance id](../../README.md#the-instance-id). Under OpenMapX the service is a community service of the OpenConditions extension, and the operator sets none of the secrets. The extension (`extension.json`) generates the secrets key, the grant secret, the reviewer token and the relay token once and projects them onto this service: the secrets key is the value every OpenConditions service gets, and the relay token is the one the extension also gives its `crowd-reports` integration, which relays OpenMapX's crowd requests. The instance id, crowd licence and crowd source link come from the extension's settings too. OpenMapX mounts each secret as a file and sets `<KEY>_FILE`. `DATABASE_URL` is not a setting there: `service.json` requests the role `openconditions_contributions` (`use-schema:conditions`) in `requests.database.roles`, and the platform provisions it and mounts its connection as the file `DATABASE_URL_FILE` names. The remaining settings (`OPENCONDITIONS_ISSUER_NAME`, the sweep, the police category, the relay limit and the schema wait) are set in the admin services panel (`openconditions-contributions-api`), or as `SERVICE_OPENCONDITIONS_CONTRIBUTIONS_API_<KEY>` in OpenMapX's `.env`. Settings kept in OpenMapX's `.env` are applied with `pnpm openmapx services start openconditions-contributions-api` (which resets every setting saved only in the admin form, so keep all of them in one place). Settings saved in the form are applied with **Save & Apply**.

### Behind a relay

The service allows 10 enrollments (`POST /contrib/enroll`) per minute per client address. Behind an ordinary reverse proxy, name it in `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES`, or all its clients share one address's limit; see [running behind reverse proxies](../../docs/reverse-proxies.md). Report and vote limits apply per reporter. OpenMapX's API relays its users' requests from its own container and never forwards a user's address, so behind it every user would share one address's limit. With `OPENCONDITIONS_RELAY_TOKEN` set, a request whose `Authorization` header is `Bearer <that token>` (compared in constant time) is counted in one relay bucket of `OPENCONDITIONS_RELAY_ENROLL_LIMIT_PER_MINUTE` instead, and the relay limits its own clients per address. A request without the token, or with another bearer, keeps its address's limit, also from the relay's address. Set the same token on both sides; a set token shorter than 32 characters stops the boot. An enrollment that carries another bearer while a relay token is set, the sign of a relay whose token differs, is logged as a warning at most every ten minutes, naming neither the token nor the address. The relay must not send its token to `GET /contrib/reporter/me`, which reads the reporter's grant from the same header.

Each service process accepts up to 600 requests per minute per client address on `GET /contrib/reporter/me`. This includes requests with missing or invalid grants. Users behind a relay share that allowance. After a `429` response, wait the number of seconds in `Retry-After` before trying again.

The service applies no migrations. The ingest service migrates the `conditions` schema; at start this service waits until `conditions.__drizzle_migrations` records the latest migration this build ships, or a later one, polling every two seconds. After `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` it stops and names the version it expected and what it found. Its role needs no DDL rights. After every migrate the ingest service grants `openconditions_contributions` the read of that table and exactly the privileges the service's queries use. Under OpenMapX the platform provisions the role before the services start. A standalone deployment creates it itself, never as the PostgreSQL superuser, before the ingest service first starts; one created later gets its grants when the ingest service restarts. See [database roles and grants](../../docs/database-migrations.md#database-roles-and-grants).
