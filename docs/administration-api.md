---
title: Administer an instance over HTTP
sidebar_label: Administration API
description: Switch on the administration listener, give a trusted server its own token and review, apply and revoke from your own tools.
---

# Administer an instance over HTTP

The administration API does what the [`instance` command](feeds.md#approve-feeds) does, with the same previews, checks and results. Use it to build administration into a server you run, such as the admin area of a map. For work on the host, the command is enough and needs nothing switched on.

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
jq '{revision, digest, blockers, feeds}' preview.json
```

Show a person the terms, destinations and requests under `feeds` and everything under `blockers`. If they accept, send the same change with the `revision` and `digest` of that preview.

```bash
jq --argjson change "$change" '{change: $change, expected: {revision, digest},
  actor: "ada", reason: "roadworks for the north"}' preview.json |
  call "$admin/apply" -d @- | jq '{outcome, revision, result}'
```

- `committed` means that the change is in force. `restricted` means that only the part that takes something away is. `refused` changed nothing, and `result.blockers` says why.
- HTTP 409 with `stale` means that something else changed since the preview. Preview again and show the new one.
- If you lose the answer, send the same request again. It returns the decision already made, a `restricted` one as well, and applies nothing twice. While a `restricted` change is still being tried, its only blocker is `undecided`. Ask for the decision again later.
- A new importer release can need your approval of its code. The preview lists it under `release.code`. Send its publisher and digests under `code`, and allow a minute for the answer, since each ingest process tries the importers first.
- A change can cost more than anyone can tell. The preview lists this under `capacity.uncertain`. Show it to the operator and send `uncertainCost: true` if they accept it. The record of the decision keeps what was accepted.

`actor` is the person your server has authenticated. The instance records it as `api:<actor>` with the reason, beside the decisions made on the command line. Read them with `GET /decisions`.

## Operations

All paths start with `/admin/v1`.

| Task                                                        | Request                                                                                |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| See the instance and what stands still                      | `GET /status`                                                                          |
| List feeds, read one with its terms                         | `GET /feeds`, `GET /feeds/{id}`                                                        |
| Review and apply a change                                   | `POST /preview`, `POST /apply`, `GET /decisions/{digest}`                              |
| Get [importers](importer-releases.md)                       | `POST /check`, `POST /import`                                                          |
| Go back to the release before                               | `GET /rollback`, then preview and apply what it returns                                |
| Stop a feed, or let it go on                                | `POST /pause`, `POST /resume`                                                          |
| [Deny a feed](feeds.md#change-or-stop-a-feed) at once       | `POST /deny`                                                                           |
| Enter or revoke [credentials](credentials.md)               | `GET /credentials`, `PUT /credentials/{account}`, `POST /credentials/{account}/revoke` |
| [Log in](credentials.md#log-in-to-an-account) to an account | `POST /logins/{account}`, `POST /logins`, `POST /logins/{account}/import`              |
| Repair, list decisions, keep the choices                    | `POST /repair`, `GET /decisions`, `GET /configuration`                                 |

`GET /feeds/{id}` lists under `choices` what you can set for a feed, such as the outputs you can leave out and the shortest interval of each endpoint. `settings` holds what is set now. Messages are in English. To word them yourself, use the `code`, `why` or `reason` beside them.

`GET /openapi.json` describes every request and answer. The [same document](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/admin-openapi.json) is in the repository for generating a client. Ignore fields you don't know, since answers can gain some. A change that would break a client gets another path than `/admin/v1`.

Credentials only go in. No answer contains a credential, a provider token or the administration token. [Saving and restoring the setup](backup-restore-upgrade.md#save-the-setup) is not part of the API, because it needs the recovery key. Run it on the host.

## If a request is refused

Refusals have the form `{"error": "<kind>", "message": "<text>"}`.

| Status | Meaning                                                                                                                                                |
| -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
|    400 | A field is missing or malformed. The message names it without repeating what you sent.                                                                 |
|    401 | The token is missing or wrong. The operator and metrics tokens don't work here.                                                                        |
|    403 | The request comes from a browser. It carries a cookie, an `Origin` or a `Sec-Fetch` header other than `Sec-Fetch-Mode`. Call the API from your server. |
|    404 | The path, feed, account or decision doesn't exist. The installed release defines which feeds and accounts there are.                                   |
|    409 | `stale` asks for a new preview. `busy` means that another import is running.                                                                           |
|    413 | The body is too large. The limit is 256 KiB, 4 MiB for a preview or apply and the size of a release for an import.                                     |
|    421 | The `openconditions-instance` header is missing or names another instance.                                                                             |
|    422 | The instance can't do what you ask, for example because a credential field is unknown. The message says what to change.                                |
|    429 | More than 120 requests a minute, or more than 10 without a valid token. Wait for `Retry-After`.                                                        |
|    502 | The publisher or provider that had to be asked didn't answer usefully.                                                                                 |

If nothing listens, check that the port is set on **primary** ingest. The [second process](ingest.md#a-second-ingest-process) has no administration API. A weak or reused token stops ingest at startup with a message that names the variable.
