---
title: Supply provider credentials
sidebar_label: Supply credentials
description: Enter, replace and revoke provider keys without a restart, log in to an account and see what a feed still needs.
---

# Supply provider credentials

Some feeds need an account with their provider. [Feed credentials](feed-credentials.md) lists them with the registration page. Before you request a key, check the provider's fees, limits and permitted uses. Several feeds can share an account and its quota.

OpenConditions keeps credentials per provider account. The account `mobilithek`, for example, has the fields `cert` and `key` and serves many German feeds. Show the accounts that the installed importers know with the [`instance` command](feeds.md#approve-feeds). The output names each field and says whether a value is held. It never prints a value.

```bash
instance credentials
instance credentials sg-lta
```

## Enter a credential

Enter all fields of an account at once. Without further options the command asks for each value and doesn't show it.

If a feed already has approval and the account has deployment variables, include [`--access same` or `--access changed`](#replace-a-credential) even the first time you enter values here. The other ingest process may have used credentials from the deployment.

```bash
instance credentials set sg-lta --reason "own key"
```

For certificates and for scripts, name a file for each field. A `-` in place of the path reads the value from the standard input. Keep values out of command arguments, shell history and screenshots. With Compose, write the files into the container first and remove them afterwards. `docker compose cp` would hand a protected file to root with the mode it has, and ingest could not read it.

```bash
docker compose exec -T ingest sh -c 'umask 077; cat > /tmp/cert.pem' < cert.pem
docker compose exec -T ingest sh -c 'umask 077; cat > /tmp/key.pem' < key.pem
instance credentials set mobilithek --value cert=/tmp/cert.pem --value key=/tmp/key.pem --reason "new account"
docker compose exec -T ingest rm /tmp/cert.pem /tmp/key.pem
```

The values are encrypted with the [secrets key](identity.md#secrets-encrypted-at-rest) and stored in the database. Both ingest processes use them within seconds, without a restart. You can enter them before or after you [approve the feed](feeds.md#approve-feeds). A feed that lacks a credential isn't polled, and nothing is sent to its provider.

### Replace a credential

Enter the whole set again. It replaces the earlier one in one step, so leave no field out. Say whether the account is the same.

- `--access same` is for a new key of the same account with the same permissions. Approvals stay. A poll that is under way finishes with the old key, and the next one uses the new key. Revoke the old key at the provider after that.
- `--access changed` is for another account, or the same one with other permissions or a new contract. The feeds of the account stop, forget what they had cached and [wait for your review](feeds.md#when-a-feed-needs-another-review).

### Revoke a credential

If a credential leaked, take it away first and then revoke it at the provider.

```bash
instance credentials revoke sg-lta --reason "key was published"
```

Check that the answer names the right account. An account of which nothing is held here and that no approved feed uses is refused, so a mistyped name does not pass for a revocation. If ingest is down, [run the command in a one-off container](feeds.md#when-ingest-is-not-running). Requests under way with the old values store nothing, and no further ones start. The approvals stay, and the feeds go on once you enter a new set.

## Provision credentials with the deployment

You can keep credentials in your own secret store and give them to the ingest process instead. Each has a fixed variable, listed under [Feed credentials](feed-credentials.md). For example, set `SG_LTA_API_KEY_FILE` to the path of a protected file **inside the container** or use a [Compose secret](compose.md#other-settings-and-feed-credentials). A variable and its `_FILE` form together are refused. Give them to each process that polls a feed of the account, and to primary ingest for on-demand feeds. Restart the process after a change.

The image decides which variable belongs to which account. A provider that arrives with a later [importer release](importer-releases.md) has no variable until you update the image. Enter its credentials in the instance.

**Use one place per account.** If both the deployment and the instance hold values for an account, neither is used. Remove the variables and restart, or [revoke](#revoke-a-credential) the entered set.

Before a process starts using a different account, contract or set of permissions, run `instance credentials set <account> --access changed --reason "<why>"` in the container that has the variables. Leave out `--value`. Check that the affected feeds are waiting for review. Once both processes have the new credentials, [review those feeds again](feeds.md#when-a-feed-needs-another-review).

To revoke credentials that the deployment provides, run the same `revoke` command. They stay refused until the deployment provides others. If you ran it in a shell without those variables, the service can't compare them later. Confirm the new ones once with `instance credentials set <account> --access same --reason "<why>"` and no values. Run it in a container that has the variables. Anywhere else it is refused, because nobody gave a credential.

## Log in to an account

Some providers want you to log in and then issue tokens that expire. Ingest renews them itself. EUMETSAT's satellite feeds work this way. Start in a private terminal.

If the provider requires a client ID, check `instance credentials <account>` and enter any missing fields first. When you have already entered credentials or logged in, add [`--access same` or `--access changed`](#replace-a-credential) to the login or import command.

```bash
docker compose exec ingest node dist/instance.js login eumetsat --reason "satellite fires"
```

Open the printed address, log in and paste the authorization code promptly. It expires within minutes. Then check the account.

If the account or login settings changed while you were signing in, check the new settings and start again with a fresh code.

```bash
instance credentials eumetsat
```

Expect `login` to say `valid` with the time of the last renewal. The tokens are encrypted in the database and never printed. A login can lapse, for EUMETSAT after 30 days in which ingest didn't run. The feeds then stop and `instance status` asks for a new one. Ingest retries temporary errors by itself.

If the status reports an outstanding refresh or an unknown refresh outcome, the provider may already have replaced the token. Log in again with a fresh authorization code. Importing the old token risks spending it twice.

If you already have a refresh token, import it from a protected file on the host. The provider accepts it once. The command spends it and stores its replacement, so don't use the same token elsewhere.

```bash
docker compose exec -T ingest node dist/instance.js login import eumetsat --reason "moved from the old server" < token-file
```

## If a feed still waits

`instance status` prints the reason next to the feed, and [`/feeds/status`](feeds.md#check-the-result) lists the names under `missingCredentials`.

| Reason                                     | What to do                                                                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Missing credentials                        | Enter the set again with every required field.                                                                                                                                 |
| Entered here and in the deployment         | [Remove one of them](#provision-credentials-with-the-deployment).                                                                                                              |
| A file is empty or cannot be read          | Check the path inside the container and that UID 1001 can read it.                                                                                                             |
| Revoked                                    | Enter new values.                                                                                                                                                              |
| Not sealed by this instance's secrets key  | Check the [secrets key](identity.md#if-a-service-refuses-the-key). If it is lost, [replace it](identity.md#if-the-key-is-lost-or-compromised) and enter the credentials again. |
| Entered for another use                    | The release now sends the value in a more exposed way, for example in the address. Enter it again if you agree.                                                                |
| No login, a refused one or one that lapsed | [Log in again](#log-in-to-an-account).                                                                                                                                         |

A definition of [your own feed](configuration.md#catalogue-overrides) must name its credentials and never contain one. The instance refuses a definition with a literal key or password.
