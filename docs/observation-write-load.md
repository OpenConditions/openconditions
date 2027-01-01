# Measure observation writes

Use these benchmarks to compare changes to the latest observation writer. First verify that both runs publish the same records and retain the same samples. An unchanged speed measured at a later time is still a new sample. Skipping it changes timestamps, history, histograms and baselines. The NDW workload keeps traffic speed history at site level while channel readings update latest state.

## Reproduce the workloads

Run from the repository root with dependencies installed and Docker available. Each benchmark starts and migrates a disposable PostGIS server with durability and full-page writes enabled. They take no database URL. The page-write tests also need readable cgroup v2 device counters in the container at `/sys/fs/cgroup/io.stat`. Run one at a time and keep receipts outside the checkout.

```sh
pnpm build
out=$(mktemp -d)
echo "$out"

OC_TEST_POSTGIS_PROFILE=pg18 \
OC_RUN_LATEST_WRITE_BENCHMARK=1 \
OC_LATEST_WRITE_BENCHMARK_RECEIPT="$out/latest-writes-pg18.json" \
pnpm exec vitest run --project integration \
  packages/storage/src/__tests__/latest-write-wal.integration.test.ts

OC_TEST_POSTGIS_PROFILE=pg18 \
OC_RUN_PAGE_WRITE_BENCHMARK=1 \
OC_PAGE_WRITE_BUFFERS_MB=96 \
OC_PAGE_WRITE_RECEIPT="$out/latest-page-writes-pg18.json" \
pnpm exec vitest run --project integration \
  packages/storage/src/__tests__/latest-page-writes.integration.test.ts

OC_TEST_POSTGIS_PROFILE=pg18 \
OC_RUN_FUSED_WRITE_BENCHMARK=1 \
OC_FUSED_BENCH_BUFFERS_MB=64 \
OC_FUSED_BENCH_RECEIPT="$out/compact-fused-lineage.json" \
pnpm exec vitest run --project integration \
  packages/storage/src/__tests__/fused-page-writes.integration.test.ts
```

Record the source revision, image digest, PostgreSQL version, architecture and settings with each receipt. The [profile list](../packages/test-database/src/profile.ts) defaults to `pg19`. Even with `pg18` selected, the pinned image differs from the older receipts below. Use the source and image recorded in each receipt for a historical comparison.

## Interpret the results

The benchmarks expand four [NDW reading shapes](../scripts/fixtures/ndw-latest-readings.json) for site and channel speed and volume (CC0). They use the production writer with a test adapter at the SQL boundary for the reference run. Compare complete reconstructed records and history digests within each pair. A cheaper write that loses attribution, changes identity or drops readings is a failure.

**Compact readings.** The [codec](../packages/core/src/observation-codec.ts) keeps shared fields in a template and varying fields in the reading. It reconstructs a regular observation's IDs from the local hash and namespace. Nonstandard identities stay whole. Changing aggregation or other shared metadata replaces the template and can increase writes.

The [compact reading receipt](receipts/observation-write-benchmark-pg18.json) covers 2,000 and 20,000 rows over eight cycles with autovacuum off on the disposable server. At both sizes write-ahead log (WAL) bytes fell 20.6%, heap size fell 25% and out-of-line storage (TOAST) stayed constant. Compare the first cycle after checkpoint separately from later cycles. The latter saved 20.3% WAL.

**Template lookup.** When hashes match, the [latest lookup](../packages/storage/src/observation-latest-lookup.ts) can reuse incoming credit without fetching the stored template. A mismatch falls back to stored credit. This saves buffer reads at the cost of preparing some incoming templates earlier. A bounded read of 1,000 NDW rows touched about 5,000 shared blocks instead of 20,025. Buffer accesses alone cannot establish physical writes.

The [96 MiB lookup receipt](receipts/latest-page-writes-pg18-96mb.json) uses 24,000 changing series, 8,000 unchanged series and 12 polls per run. Both versions prepare templates. Mean cgroup writes fell from 710 to 434 MB, relation writes from 638 to 287 MB and WAL from 251 to 238 MB. The candidate runs wrote 564 and 304 MB. Check vacuum timing and heap-only tuple (HOT) update counts before interpreting the mean. A [separate six-poll comparison](receipts/latest-page-writes-actual-baseline-pg18.json) with writer `0d18c74c` and 64 MiB buffers measured 389 versus 247 MB of cgroup writes, with WAL roughly unchanged at 119 MB.

**Fused observations.** The codec stores ordered contributor IDs once in `_ocFusionRecordIds` when it can reconstruct the exact provenance. It preserves duplicates and keeps nonstandard references intact. The [fused writer](../packages/storage/src/fused-rows.ts) reuses the template when its hash matches. The [64 MiB receipt](receipts/compact-fused-lineage-pg18-64mb.json) mixes 24,000 native series with 600 fuel sites and 900 fused rows per cycle, including restricted contributors and credit changes. Mean cgroup writes fell from 861 to 613 MB, relation writes from 979 to 750 MB and WAL from 321 to 278 MB. TOAST inserts and deletes each fell from 21,660 to 10,980.

Both page-write tests run reference, candidate, candidate, reference with autovacuum enabled and a final vacuum and checkpoint. The local ARM64 timings include adapter overhead. They cannot establish production AMD64 throughput.

To vary dimensions, set positive integers for `OC_PAGE_WRITE_ROWS`, `OC_PAGE_WRITE_CYCLES` or `OC_PAGE_WRITE_AUTOVACUUM_NAPTIME_SEC` (default 60 seconds). For fusion use `OC_FUSED_BENCH_NATIVE_ROWS`, `OC_FUSED_BENCH_CYCLES` and an even `OC_FUSED_BENCH_SITES`.

## Compare a running installation

`pnpm qualify:capacity` takes the snapshots below, checks that two windows match and prints the comparison. See [Measure your own hardware](capacity.md#measure-your-own-hardware). Use the steps here to look at single counters.

Keep the compatible SQL decoders `conditions.observation_record` and `conditions.observation_fusion_provenance` during [upgrades and rollback](backup-restore-upgrade.md). Older rows convert on their next changed reading. Avoid a bulk rewrite and exclude the initial template replacement from steady-state measurements.

For PostgreSQL 18, configure `psql` for the target database. Run this [read-only snapshot](../scripts/snapshot-observation-writes.sql) at both ends of each window, saving each result separately.

```sh
psql -X -v ON_ERROR_STOP=1 -qAt -f scripts/snapshot-observation-writes.sql > "writes-$(date -u +%Y%m%dT%H%M%SZ).jsonl"
```

1. Confirm several successful polls. Then compare matched 24-hour windows covering checkpoints, derivation, rollups and retention. Keep feed and database settings constant, including the [bundled database settings](compose.md#tuning-the-bundled-database). Change one at a time. Discard intervals crossing a restart or statistics reset.
2. Take deltas of cumulative WAL, checkpointer, relation I/O and table counters. Capture the container's physical-device `io.stat` separately. **Never add WAL, relation writes and device bytes together.** They overlap. Do not sum virtual and physical device layers either.
3. Compare successful polls, rejects, latest updates, HOT rate, history, maintenance and other applications' activity. Check IDs, timestamps, quality, provenance and rollup counts. Source publication counters cannot attribute physical writes to a feed.

The 289 snapshots from 6 to 7 November 2026 on a shared installation illustrate the difference. Over 24 hours it wrote 686.11 GB to the device, generated 120.73 GB of WAL and reported 497.32 GB of relation writes. Of 71.78 million latest updates, 95.03% were HOT. Device writes averaged 28.59 GB/hour versus 28.79 in earlier stable intervals. Source activity differed. This comparison showed no substantial production saving from the lookup change.
