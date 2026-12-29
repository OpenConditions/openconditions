# @openconditions/contributions-api

This AGPL-3.0-or-later service enrolls reporters, issues blind tokens and handles signed reports, votes and reviews. See [collect and review crowd reports](../../docs/contributions.md) for deployment, a signing example and reviewer instructions. The [OpenAPI document](openapi.json) describes the HTTP interface. [contrib-core](../../packages/contrib-core/README.md) defines the signed bytes.

## Configuration

Direct starts listen on `HOST` and `PORT` (defaults `0.0.0.0` and `4200`). Use `DATABASE_URL` for the `openconditions_contributions` role. Ingest migrates the database and grants access. This service checks the schema, [secrets key and instance ID](../../docs/identity.md) before listening.

The service accepts `DATABASE_URL`, `OPENCONDITIONS_SECRETS_KEY`, `OPENCONDITIONS_GRANT_SECRET`, `OPENCONDITIONS_REVIEWER_TOKEN` and `OPENCONDITIONS_RELAY_TOKEN` through matching `_FILE` variables. Production requires both the grant secret and reviewer token. Development generates temporary values if omitted, so grants can stop working on restart. The relay token is optional.

| Setting                                 | Default and effect                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` | `300000` for each startup wait                                                 |
| `OPENCONDITIONS_DB_WRITE_BATCH_SIZE`    | Up to `1000` rows per statement. Accepts 1 through 1000.                       |
| `OPENCONDITIONS_ISSUER_NAME`            | `contributions.openconditions.org` in the token challenge                      |
| `OPENCONDITIONS_CROSS_VALIDATE_SWEEP`   | Retry matches against feeds every three minutes. Set `off` to disable retries. |

Keep [crowd credit](../../docs/contributions.md#start-the-service) and [police reporting policy](../../docs/crowd-reporting-limitations.md#privacy-posture) consistent with the instance's settings. In Compose, put non-secret overrides in `contributions-api.env`. The [OpenMapX extension](../../docs/openmapx.md) supplies its own credentials and settings.

## Behind a relay

[Configure enrollment and read limits](../../docs/contributions.md#behind-a-relay) according to whether the service receives the original client's address. Keep reviewer requests off the public relay.

## Federation inbox

The federation service owns `POST /peer/inbox`. It imports `@openconditions/contributions-api/federation/inbox` to admit records and apply local evidence policy to peer reports. It can do this without a running contributions server. Use the [operator command](../../docs/federation-gdpr.md) for erasure.
