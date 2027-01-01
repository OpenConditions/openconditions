# Enter credentials, administer over HTTP and restore a setup

Provider credentials no longer need an environment variable. An operator enters them per provider account with the [`instance` command](../credentials.md), and both ingest processes use them without a restart. Deployments that provision secrets keep their variables. An account supplied both ways serves no feed until one of the two is gone.

- `dist/feed-auth.js` and the `feed-auth` package script are gone. Use `instance login <account>`, `instance login import <account>` and `instance credentials`.
- `/feeds/status` reports `missingCredentials` with names such as `sg-lta.api_key` instead of `missingEnv`.
- A feed definition of your own that contains a literal key or password is refused.
- The [administration API](../administration-api.md) offers the operations of the `instance` command to a trusted server. It is off by default and has its own port and token.
- [`instance setup`](../backup-restore-upgrade.md#save-the-setup) writes an encrypted file with what the operator decided and restores the instance from it into an empty database. The restored instance is held until the operator confirms that later denials are repeated and the earlier installation is stopped.
- Federation answers to grants and checks carry `history`. A peer without it is refused, so upgrade both sides. A peer tells a restored publisher from the installation it replaced and records the gap in its events.
