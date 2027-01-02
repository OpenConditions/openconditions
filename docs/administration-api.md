---
title: Administer an instance over HTTP
sidebar_label: Administration API
description: Switch on the administration listener, give a trusted server its own token and review, apply and revoke from your own tools.
---

# Administer an instance over HTTP

The administration API does what the [`instance` command](feeds.md#approve-feeds) does for a running instance, with the same previews, checks and results. [Saving and restoring the setup](#what-stays-on-the-host) stays on the host. Use the API to build administration into a server you run, such as the admin area of a map. For work on the host, the command is enough and needs nothing switched on.

**Whoever holds the token controls the instance.** They can change which publishers it contacts, install importers and enter credentials. Give it to one trusted server. Never put it into a browser, an extension or a program that only reads data.

## Switch it on

The API is off by default. It has its own port on primary ingest, and no path of the public API leads to it.

| Variable                     | What to set                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCONDITIONS_ADMIN_PORT`  | A free port, for example `4101`. Empty turns the API off. Browsers and the `fetch` of Node.js refuse [some ports](https://fetch.spec.whatwg.org/#port-blocking), such as 4190. |
| `OPENCONDITIONS_ADMIN_TOKEN` | At least 32 characters, for example from `openssl rand -hex 32`. Required with a port. It must differ from the operator and metrics tokens and the secrets key.                |
| `OPENCONDITIONS_ADMIN_HOST`  | `127.0.0.1` by default, which only the same host or container reaches. Set `0.0.0.0` if your server runs in another container of a private network.                            |

Use `OPENCONDITIONS_ADMIN_TOKEN_FILE` to read the token from a protected file. With Compose, put the port and address into `ingest.env` and [mount the token as a secret](compose.md#other-settings-and-feed-credentials). Do not publish the port and do not route a public proxy to it. Traffic to it is plain HTTP, so keep it on one host or a private network, or put TLS in front.

Restart primary ingest. Ask for the status from a shell that can reach the listener.

```bash
admin=http://127.0.0.1:4101/admin/v1
call() {
  curl -sS -H "Authorization: Bearer ${OPENCONDITIONS_ADMIN_TOKEN:?Set the administration token}" \
    -H "openconditions-instance: ${OPENCONDITIONS_INSTANCE_ID:?Set the instance id}" \
    -H 'Content-Type: application/json' "$@"
}
call "$admin/status" | jq '{revision, release, roles, feeds: (.feeds | length)}'
```

Every request needs both headers. The second one names the instance it is meant for. Another instance refuses it with HTTP 421, even if it has the same token.

## Review and apply a change

Decisions take two requests. The first shows what would happen and changes nothing. The second applies exactly that. This example approves a feed.

```bash
change='{"feeds": {"fi-digitraffic-events": {}}}'
call "$admin/preview" -d "{\"change\": $change}" > preview.json
jq '{revision, digest, unchanged, differences, restricts, blockers, feeds}' preview.json
```

Show a person all of it before they decide.

- `differences` lists everything the configuration would hold otherwise, with the value before and after. Nothing else of it changes. This matters most for a whole `configuration`, which takes out the feeds, limits and definitions it does not name.
- `feeds` says what follows for each feed, with the terms, destinations and requests of an approval. `restricts` is what is taken away first.
- `blockers` keep the change from being applied.
- `unchanged` is `true` if applying it would change nothing.

When a feed has `held` and the action `wait`, show the withheld uses, reason and date. An ordinary approval leaves them withheld. If the operator has evidence for the stored records as well, add `"retained": ["fi-digitraffic-events"]` beside the same `change` or `configuration` and preview again. Use the exact ID of one feed the request approves. A change that marks a feed with `retained: true` cannot also name it or another feed in the list.

Check for `approve` and a review ending in `+retained`. Show the original `held` alongside `retained.kept` and compare `retained.before` with `retained.after`. These count current records and latest readings the source policy allows for operator reads (`read`), public reads (`share`) and archive or federation copies (`copy`). Raw files and fused readings are listed separately. Record rights, validity and peer grants still apply. The counts do not predict delivery to peers.

Include the same `retained` list when applying that preview. If the operator withdraws the choice or the preview goes stale, remove the list and preview again before asking for approval.

If the person accepts, send the same request with the `revision` and `digest` of that preview.

```bash
jq --argjson change "$change" '{change: $change, expected: {revision, digest},
  actor: "ada", reason: "roadworks for the north"}' preview.json |
  call "$admin/apply" -d @- | jq '{outcome, revision, result}'
```

- `committed` means that the change is in force. `restricted` means that only the part that takes something away is. `refused` changed nothing, and `result.blockers` says why.
- HTTP 409 with `stale` means that something else changed since the preview. Preview again and show the new one.
- A new importer release can need your approval of its code. The preview lists it under `release.code`. Send its publisher and digests under `code`, and allow a minute for the answer, since each ingest process tries the importers first.
- A change can cost more than anyone can tell. The preview lists this under `capacity.uncertain`. Show it to the operator and send `uncertainCost: true` if they accept it. If the list changes, preview again and ask the operator to review the new risks. The decision records what the operator accepted.
- Each feed to approve lists under `sends` whose credentials go to which hosts. `elsewhere` names hosts that neither the release nor an approval in force sends that account to, which only a [definition of your own](configuration.md#catalogue-overrides) can cause. Warn the operator: whoever runs such a host receives the credentials. If they accept it, send the account with each host under `credentialHosts`, for example `{"mobilithek": ["proxy.example.org"]}`. Without it the change is refused with the blocker `credential_host`.

### If you lose the answer

Give each new attempt a unique `request` name, such as a random UUID. This optional field takes 16 to 63 ASCII letters, digits, `-` or `_`. Keep the name until you know the outcome. If the connection breaks, the request times out or you get a 5xx status, the decision may still have been made. Look it up by name. For an apply without a name, use the preview digest of 64 lowercase hexadecimal characters.

```bash
call "$admin/attempts/${ATTEMPT:?Set the name of the attempt or the digest}" | jq
```

- `decided` comes with the `decision`. For a check or upload, read `decision.result.intake` to see what the service took in.
- `running` means that a local request is active or a restriction took effect while the remaining change is still undecided. The restriction stands even if the original process stopped. Ask again later and send nothing new meanwhile. If the owner stopped, use [the host command](feeds.md#approve-feeds) to close the attempt with `instance interrupt <baseRevision>.<preview> --reason "<why>"` from the included decision.
- `claimed` means the service reserved the request name but has no decision to show. Another listener may still be working. Look up the name again and do not retry. If the original process stopped, check the service state, the decision history and any effects at the provider before taking further action. The name stays reserved even if the process never recorded a decision.
- `none` means the service sees no work, claim or decision for this key. The outcome is still unknown. A delayed request can still arrive.

If you see `none` and retry, use the same name, operation, actor, reason and inputs, including the exact bytes of an upload. Never give a retry a new name. The service can return a recorded result after a restart. If it cannot verify a match, it refuses the retry with HTTP 409 and `conflict`. Look up the original attempt again and check the current state before deciding what to do next.

### Decide about what you saw

Someone else can decide in between. Send along what the person saw, so that their decision doesn't land on something else.

- To enter credentials or end a login, send the account's `version` and `identity` from `GET /credentials` as `seen`.
- To have a paused feed go on, send its `version` from `GET /feeds`.

If it changed, you get HTTP 409 with `stale` and nothing happens. Show the current state and ask again. Pausing, denying and revoking need none of this. They only take away and always take effect. If a feed was paused already, pausing it again answers `committed` with `result.unchanged`.

If your server keeps anything made of the instance's data, read `GET /status` every few seconds. Its `restricted` is another number after each denial, revocation, withdrawal and erasure. Drop what you kept then.

`actor` is the person your server has authenticated. The instance records it as `api:<actor>` with the reason, beside the decisions made on the command line. Read them with `GET /decisions`.

## Operations

All paths start with `/admin/v1`.

| Task                                                            | Request                                                                                |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| See the instance and what stands still                          | `GET /status`                                                                          |
| List feeds, read one with its terms                             | `GET /feeds`, `GET /feeds/{id}`                                                        |
| Review and apply a change                                       | `POST /preview`, `POST /apply`, `GET /decisions/{digest}`                              |
| Find out what became of a request                               | `GET /attempts/{name}`                                                                 |
| Get [importers](importer-releases.md)                           | `POST /check`, `POST /import`                                                          |
| Go back to the release before                                   | `GET /rollback`, then preview and apply what it returns                                |
| Stop a feed, or let it go on                                    | `POST /pause`, `POST /resume`                                                          |
| [Deny a feed](feeds.md#withdraw-a-feed-in-an-emergency) at once | `POST /deny`                                                                           |
| Enter or revoke [credentials](credentials.md)                   | `GET /credentials`, `PUT /credentials/{account}`, `POST /credentials/{account}/revoke` |
| [Log in](credentials.md#log-in-to-an-account) to an account     | `POST /logins/{account}`, then `/complete` or `/import` below it                       |
| Repair, list decisions, keep the choices                        | `POST /repair`, `GET /decisions`, `GET /configuration`                                 |

In the status, three facts about a feed are easy to confuse. `adoption` says whether the process that should work for it has taken it up. `running` is a request under way at this moment, and there is none between polls. `data` says how current what it brought is. If the last poll was held, `data.held` has a `reason` code and a `message`. [What a held feed waits for](capacity.md#what-a-held-feed-waits-for) explains each code. Show a general text for a code you don't know.

`overdue` appears when work on [past readings](storage.md#observations) was missed more than once. Each entry names the work and since when it is due. Ingest keeps trying by itself. If an entry stays for hours, check the log of the primary process.

`GET /feeds/{id}` lists under `choices` what you can set for a feed, such as the outputs you can leave out and the shortest interval of each endpoint. `settings` holds what is set now. Messages are in English. To word them yourself, use the `code`, `why` or `reason` beside them.

`GET /openapi.json` describes every request and answer. The [same document](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/admin-openapi.json) is in the repository for generating a client. Ignore fields you don't know, since answers can gain some. A change that would break a client gets another path than `/admin/v1`.

Credentials only go in. No answer contains a credential, a provider token or the administration token.

## What stays on the host

These operations of the `instance` command have no counterpart in the API.

| Operation                                                                                            | Why                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [`setup export` and `setup verify`](backup-restore-upgrade.md#save-the-setup)                        | They need the recovery key. Together with the export it opens every credential, so it must not pass through a server that browsers talk to.    |
| [`setup restore`](backup-restore-upgrade.md#restore-the-setup)                                       | It needs the same key and an empty database, which has no running service yet.                                                                 |
| [`setup rekey`](identity.md#if-the-key-is-lost-or-compromised)                                       | It replaces the secrets key while every service is stopped.                                                                                    |
| [`setup hold`](backup-restore-upgrade.md#hold-the-instance-yourself)                                 | It belongs to restoring a database, before any service starts.                                                                                 |
| [`setup erased`, `setup lift` and `setup resume`](backup-restore-upgrade.md#have-the-instance-go-on) | Whoever resumes vouches that no process of the earlier installation runs and that later erasures are in. Both can be checked only on the host. |

`GET /status` shows their state. `setup` describes the last local file the command wrote, verified and recorded. It is missing until then. `exportedAt` starts the replay window. `current` compares the instance revision with the exported revision. Trust, blocks and erasures can change while that revision stays the same. Keep a separate log and check the copy you take off the host. For a restored instance, `recovery` says from what it was restored, what it waits for under `holds` and what it still has to be given under `needs`.

## If a request is refused

Refusals have the form `{"error": "<kind>", "message": "<text>"}`.

| Status | Meaning                                                                                                                                                |
| -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
|    400 | A field is missing or malformed. The message names it without repeating what you sent.                                                                 |
|    401 | The token is missing or wrong. The operator and metrics tokens don't work here.                                                                        |
|    403 | The request comes from a browser. It carries a cookie, an `Origin` or a `Sec-Fetch` header other than `Sec-Fetch-Mode`. Call the API from your server. |
|    404 | The path, feed, account or decision doesn't exist. The installed release defines which feeds and accounts there are.                                   |
|    409 | `stale` means the state changed. Look again. `busy` means other work is running. For `conflict`, [look up the attempt](#if-you-lose-the-answer).       |
|    413 | The body is too large. The limit is 256 KiB, 4 MiB for a preview or apply and the size of a release for an import.                                     |
|    421 | The `openconditions-instance` header is missing or names another instance.                                                                             |
|    422 | The instance can't do what you ask, for example because a credential field is unknown. The message says what to change.                                |
|    429 | More than 120 requests a minute, or more than 10 without a valid token. Wait for `Retry-After`.                                                        |
|    500 | The service failed. [Look up](#if-you-lose-the-answer) what became of the request.                                                                     |
|    502 | The publisher or provider that had to be asked didn't answer usefully. Nothing was decided.                                                            |

If nothing listens, check that the port is set on **primary** ingest. The [second process](ingest.md#a-second-ingest-process) has no administration API. A weak or reused token stops ingest at startup with a message that names the variable.
