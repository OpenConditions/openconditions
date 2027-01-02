---
title: Erase a record and notify peers
sidebar_label: Erasure and peer agreements
description: Handle erasure requests, check retained copies and agree on responsibilities before exchanging data.
---

# Erase a record and notify peers

When a verified request concerns a situation, feature or offer, use one command to remove the content from your instance and keep it out. It works with and without federation. A record's normal expiry can leave it in history and backups. Sending a deletion to peers doesn't tell you whether they removed every copy.

## Before you erase anything

1. Confirm the request and identify the full record ID, class and originating instance. Check provenance and `originChain` for upstream contacts. If a feed still supplies the content, arrange a correction at the source too. Your instance stops storing it, but the publisher goes on telling others.
2. Identify other copies, including archives, mirrors, derived outputs and backups. If you hold another instance's record, contact its operator. The command below deletes what peers sent you under that ID and refuses it from then on. It won't erase the original.
3. For a reporter key, use [reporter deletion](crowd-reporting-limitations.md#retention-and-deletion) separately. The command below doesn't accept observations or remove reporter keys. Investigate readings, logs and other retained data on their own terms.

## Erase and verify

Run `node dist/admin.js erase <class> <recordId>` with the [federation role and instance ID](federation-onboarding.md#operator-commands). Replace `<class>` with `situation`, `feature` or `offer`. Use the complete ID, including its namespace.

The command answers `erased`, `already erased`, `erased what was received from <instanceId>` or `nothing is held of it here: kept out from now on`. All four mean that the erasure stands. Check the ID for the last one, because a mistyped ID gives the same answer.

If you don't run the federation service, use the [`instance` command](feeds.md#approve-feeds) of ingest. It erases in the same way and takes several IDs at once. Expect `Removed what is held here`. It gives that answer for a mistyped ID as well.

```bash
instance setup erased <recordId> --reason "<why>"
```

An erasure has no end. While it stands, your instance stores nothing of the record again, whether a feed, an on-demand answer, a peer or a restored file brings it. To allow the record back, run `node dist/admin.js lift <recordId>`, or `instance setup lift <recordId> --reason "<why>"` without federation. What its publisher still states returns with the next poll. What was deleted does not.

**Lifting an erasure doesn't reach your peers.** Every peer that had the record keeps it out for 400 days, and longer while you send it. No command on their side brings it back. The record reaches them only if it is published under another ID. Check the ID before you erase.

### What goes with the record

- **The record and its past.** Its content, revisions and events go. Until the [history sweep](storage.md) purges it, the database keeps a row with class, kind, identifiers, source and terms, so that peers can be told. `GET /situations/<id>` and the other reads answer 404.
- **What was about it or made from it.** Offers on an erased site go, and so do its readings with their history and summaries, its free-flow speed and its place on the road graph. Congestion derived from its readings goes as well. Segment speeds and profiles it contributed to are deleted and worked out again without it. Other records stay without the reference, in their history and events too. This holds for your own and for those that peers sent or send later, also if their publisher erased nothing and goes on naming the record.
- **What people reported and voted on it.** The evidence and votes on an erased report go, with the reporters' keys in them. So do those on crowd readings of an erased site, including readings that a later one replaced. If another source describes the same site, a reading that fits its record stays with that one. Another report that the erased record confirmed or was merged into keeps its own evidence without the name. A confirmation by an erased record is taken back within a few minutes.
- **Archive files.** The archive index is withdrawn with the erasure, so peers are offered no file that may hold the record. Ingest then takes it [out of every kept file](archive.md#erasures). Replace the copies at mirrors yourself.
- **Raw files.** Ingest deletes every raw file of the record's source on [each volume](ingest.md#raw-payloads) and keeps no new ones while the erasure stands, because the publisher may send the record again. The addresses they came from and the error messages of the source's earlier polls go too, since both can name a record. A few pollers build on documents they keep or on a state of their own, such as the [JMA cache](jma-ingestion.md) and the last revisions of GeoNet's earthquakes. Those stay as long as the poller needs them, and can contain the record.
- **Peers.** For records you publish, the journal replaces the record and its events with an erasure that names only the record class and its position in the source. A peer that was given the record reads the erasure at its next check, normally within five minutes, and before any other data. If the two instances can't reach each other, the erasure arrives after the outage. Until then the peer can go on showing the record, but for no more than an hour after it last heard from you. It deletes the record, its events and every copy under your grants. This also works after its grant ended, for 60 days. A peer can erase only copies it supplied. Signed delivery authenticates the exchange, without establishing what the recipient did afterwards.

Answers from the API ask caches to [check every time](api.md#reuse-an-answer). A proxy or tile server that ignores this can go on serving the record, so clear it.

### How a record is recognised

`conditions.federation_tombstone` keeps a digest of the full record ID and, for a situation with a place, a digest of what it said. It keeps the ID's namespace but never the ID or the content. Neither the log nor an export names an erased record.

- A record with the erased ID stays out, also when its wording, kind or place changed.
- A new situation of the same source under another ID stays out if it says exactly the same. One that stood beside the erased one before is another report and stays.
- **A record with another ID and other words looks like a new one.** So does a site or an offer under another ID. If a publisher renumbers its records, check what it states now and erase the new ID as well.

When a peer sends an erasure, your instance keeps a digest of the position in that source and publication history, even if the record is still on its way. It also keeps a digest of the ID when known. These block that peer from delivering the record again for 400 days, and longer if it keeps sending it.

Notify recipients through the channels agreed with each operator. Record whom you contacted, their replies and any remaining copies. Keep a protected log of decisions separate from the backup. **Repeat erasures made after the backup when you restore an older database, before serving traffic.** The restore brings back such a record and has lost the decision. Erasures that the backup holds stand. A restored instance doesn't go on before everything it holds of an erased record is removed. Follow the [restore procedure](backup-restore-upgrade.md).

## Sample peering agreement

Agree on the data categories, rights contacts, legal roles, retention, notice periods and incident response before enabling exchange. The provenance chain helps find the parties involved. It cannot determine their legal roles. A report's expiry time is an operational limit, independent of any deadline for handling a request.

This sample covers road and traffic events. Review it for both jurisdictions and the actual data you plan to exchange, including any public archive or journal access. Agree separately on any required data processing arrangements. An offer to one peer doesn't restrict who can read a public record.

> ### Memorandum of Understanding for OpenConditions federation peering
>
> Between **[Operator A, legal name, address, jurisdiction]** ("A") and
> **[Operator B, legal name, address, jurisdiction]** ("B"), together "the
> parties".
>
> 1. **Purpose.** The parties operate OpenConditions instances
>    (`[instance-id-a]`, `[instance-id-b]`) and agree to exchange road- and
>    traffic-condition events (including their withdrawal and erasure) to
>    improve coverage for their users. No other data categories are
>    exchanged under this MoU.
> 2. **Data categories and lawful basis.** Exchanged events describe road
>    conditions, not persons. Where an event or its provenance chain could
>    contain personal data (e.g. a crowd report), each
>    party documents its lawful basis for onward sharing before enabling the
>    relevant event types.
> 3. **GDPR controller-role assessment.** The parties assess and record, per
>    Art. 26/28 GDPR, whether they act as independent controllers (the default
>    assumption for federated instances, each determining its own purposes),
>    joint controllers for any jointly determined processing, or in a
>    controller-processor relationship for any specific service. If any
>    exchanged category contains personal data, the parties conclude the
>    corresponding agreement (joint-controller arrangement or DPA) **before**
>    live exchange.
> 4. **Retention.** Each party applies its own documented retention schedule
>    to received events; federated TTL (`expiresAt`) and announced erasures
>    are technical minimisation measures, not the legal retention decision
>    (see federation-gdpr.md).
> 5. **Privacy and rights handling.** Each party names a contact
>    (`[privacy@…]`) for data-subject requests. A rights request affecting
>    federated data is routed along the provenance chain to the originating
>    instance; the receiving party applies the erasures its peer announces
>    without undue delay and confirms application. Both parties acknowledge
>    that an announced erasure is best-effort evidence of a good-faith
>    technical step, not proof that every copy is gone.
> 6. **Security and key exchange.** The parties exchange their instances'
>    Ed25519 `publicKeyMultibase` fingerprints in Annex 1 over an
>    authenticated channel and pin them bilaterally. Each instance rotates its
>    key every six months, the old key endorsing the new one, which the other
>    party's instance follows without a new pin; a suspected key compromise is
>    reported to the other party within [24] hours and the affected pins
>    removed immediately.
> 7. **Service expectations.** Exchange is best-effort; neither party
>    guarantees availability. Rate limits and capability negotiation follow
>    the federation protocol. Abuse-resistance actions (rate downgrades,
>    blocklisting) taken in good faith are not a breach of this MoU.
> 8. **Attribution and licensing.** Exchanged data carries source attribution;
>    each party preserves upstream attributions and licence obligations when
>    re-publishing.
> 9. **Termination.** Either party may terminate with [30] days written
>    notice, or immediately on material breach or key compromise. On
>    termination the parties remove each other's pins, and each applies its
>    documented retention/deletion schedule to already received data.
> 10. **Review.** The parties review this MoU on peering changes (new event
>     categories, tier changes) and at least every [12] months.
>
> **Annex 1. Key exchange.**
> Instance `[instance-id-a]`, actor URL `[…]`, pinned keys: `z6Mk…`, `z6Mk…`.
> Instance `[instance-id-b]`, actor URL `[…]`, pinned keys: `z6Mk…`.
>
> Signed: [name, role, date] / [name, role, date]
