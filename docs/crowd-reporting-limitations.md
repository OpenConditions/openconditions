---
title: How much can you trust a crowd report?
sidebar_label: Evidence and privacy
description: Understand when a crowd report can affect routing, what a device signature proves and how long OpenConditions keeps reporter data.
---

# How much can you trust a crowd report?

A driver can report a crash before it appears in an official feed. The map may show the report immediately. Before using a crowd situation for routing, check that **`evidence.routingEligible` is true** on the current record. Agreement alone never makes a crowd situation eligible for routing.

## What changes a report's status?

| Evidence               | What a client can infer                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `self_reported`        | A key signed a claim. A new report has a short lifetime.                                                                                                        |
| `corroborated`         | Enough distinct keys agree under the applicable [model rules](model.md). Confirmation can extend the lifetime up to a limit.                                    |
| `externally_resolved`  | Independent evidence, such as a match from the instance's own feed or a reviewer's confirmation, supports the report. A confirmed situation can affect routing. |
| `negated` or `expired` | Stop showing the condition as current.                                                                                                                          |

The registry sets lifetimes, agreement thresholds and matching distances by situation kind and type or observed property. Votes that a condition has gone can shorten its lifetime. Enough distinct negative votes can end a report if they outnumber confirmations. Matching crowd situations can merge. A crowd report never overrides a feed record.

Only a feed situation that `/situations` lists and that has begun can confirm a report. Once it ends, is cancelled or its source goes silent, the service takes the confirmation back within a few minutes, and the report routes nothing on the strength of it. What other people or a reviewer said about the report stays, with the lifetime they give it. If the feed lists the situation again while the report is still live, it confirms the report again.

For readings, a feature's combined result prefers a fresh feed. A crowd reading can fill a gap when the feed is silent or stale. Place readings stay separate. If two people submit different values for the same subject and series at the same instant, the second submission fails. The first reading stands until superseded, resolved or expired. Crowd readings stay on the receiving instance.

## What a signature proves

A signature identifies the key that signed the claim. One person can create several keys, and people can coordinate false reports. OpenConditions cannot prove that keys belong to different people or prevent those attacks. Rate limits slow submissions. Blind tokens don't prove anyone's identity.

Reporter reputation changes only on external outcomes, including rejections. An outcome can also affect people who confirmed the report before the decision. The number a reporter or reviewer sees is a one-sided 90% lower credible bound on that key's reliability. It doesn't estimate the probability that a particular claim is true. Neither reputation nor device attestation controls publication.

Enrollment uses the key's history on this instance. It ignores client claims about account age. The default service gives no extra credit for sending an attestation or OpenStreetMap token. Only a configured verifier that confirms the signal can add weight. People without device attestation can still contribute.

Implausible travel between reports can flag a situation for [review](contributions.md#review-a-flagged-situation). The service logs such a warning for readings. It doesn't block a report on that basis. Repeated agreement between two keys can also reflect two real witnesses on the same road. The co-reporting analysis is for monitoring only. OpenConditions doesn't build a graph of nearby devices or require continuous tracking to report an incident.

## Privacy posture

Reports are **pseudonymous**. You don't need an account, phone number or real name. OpenMapX keeps a non-exportable signing key in the browser's IndexedDB and a temporary reporting grant in local storage. Clearing site data removes access to that identity. It doesn't delete previous submissions.

The operator can link submissions by key, and authorized reviewers may see the key ID, reasons for flags and reputation. The `crowd_pseudonym` record's reporter key is stripped from ingest reads in both scopes, published formats, archive exports and data sent to peers. Take care with the content itself.

- A situation includes the reported geometry and any text. Leave names, licence plates and other identifying details out of the report. Version 1 accepts no photos, media attachments or other undeclared fields.
- A reading includes the reporter's position so the server can check the distance to the subject. It drops the exact reporter point after checking. The record uses the subject's location or a coarse fallback. Evidence can include the roughly 1 km cell used for rate limits.
- A vote can include a reason and a position. The service stores both when supplied. Omit them if they aren't necessary.

The production registry has no crowd rules for the `authority` kind. Setting `OPENCONDITIONS_ALLOW_POLICE_CATEGORY=true` alone can't enable police reports. Even with a custom registry allowing them, `police_checkpoint` and `police_activity` require this explicit setting. That additional check applies only to police presence.

### Retention and deletion

The reporter row holds the public key, reputation, entitlement window and last enrollment time. It holds no email address or OpenStreetMap account ID. The [ingest sweep](storage.md) deletes the row when **both** the last enrollment and the end of entitlement are more than 12 months old. It also removes token quotas after their UTC day and spent tokens a day after the issuing key expires.

Deleting a reporter removes their votes, refusals and quotas. A database trigger removes the key from retained evidence, crowd readings, situations and revisions. Journal entries never contain it. The reports and keyless evidence have their own retention periods. Crowd readings have no revision history.

For a verified request to delete a reporter sooner, use an authorized database login. In `psql`, set `reporter_id` to the verified key ID. Take the crowd lock in the same transaction so a concurrent submission can't write the key back.

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('crowd'));
DELETE FROM conditions.reporter WHERE key_id = :'reporter_id';
```

Check for `DELETE 1` before issuing `COMMIT;`. On an unexpected result, use `ROLLBACK;` and investigate. Record the decision securely outside the database so you can [reapply it after a restore](backup-restore-upgrade.md).

Peers don't receive the key. A local block keeps its key ID as long as the block stands. Check backups and logs separately. If the **content** itself must go, follow [record erasure and peer notification](federation-gdpr.md) too. Erasing a site or a report also deletes the evidence and votes on it.
