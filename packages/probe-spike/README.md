# Speed probe experiment

OpenConditions does **not** collect probe speeds. This private package tests whether a device could contribute one speed measurement without sending its journey to a server. It takes synthetic measurements as input. There is no mobile matcher, network client, collector, public probe route or write to `segment_observation`. [Crowd reports](../../docs/contributions.md) work independently.

Keep this package and its pinned libraries out of production dependencies. The [import checks](../../scripts/check-import-boundaries.ts) enforce the boundary. The distributed aggregation protocol (DAP) and the verifiable distributed aggregation function (VDAF) have separate versions. The experiment uses `@divviup/prio3` and `@divviup/vdaf` 0.8.0 from the DAP draft-09 / VDAF draft-08 stack. Local share tests establish no interoperability with a deployed DAP service.

## Reproduce the experiment

From the repository root with dependencies installed, build the workspace and run the unit tests. The last command requires Docker and a disposable PostGIS container.

```sh
pnpm build
pnpm exec vitest run --project unit --silent=false packages/probe-spike/src/__tests__
pnpm exec vitest run --project integration packages/probe-spike/src/__tests__/tokenAdmission.integration.test.ts
```

The [benchmark](src/__tests__/benchmark.test.ts) encodes 90 km/h 40 times per method. Its Utrecht fixture uses segment index 3, 16 segments, eight speed buckets and a single one-hour window.

| Encoding           | Visible partition                                                       | Bytes across shares |
| ------------------ | ----------------------------------------------------------------------- | ------------------: |
| A (Prio3Histogram) | Region and window. One private cell selects a segment and speed bucket. |               2,992 |
| B (Prio3Sum)       | Public segment or region and window. Only rounded speed is private.     |                 736 |

`reportBytes` counts the public share and both input shares. Add the 16-byte nonce, encryption and transport overhead separately. `meanEncodeMs` measures elapsed time on the test host. It gives no estimate of mobile battery use.

Both [encoders](src/encoding.ts) reject nonfinite speeds and values outside 0 to 200 km/h. The [aggregation tests for method A](src/__tests__/oneHot.test.ts) check that a report can select only one cell. Method B's eight-bit sum alone permits values up to 255. It also discloses more location information and serves only as a comparison. See the [metadata visible to each aggregator](src/disclosure.ts).

The [admission test](src/__tests__/tokenAdmission.integration.test.ts) injects the contributions service's Privacy Pass verifier. It explicitly caps issuance at **one token per admitted key and epoch**. The public token endpoint issues up to 20 blind tokens per key per UTC day for the report purpose. It refuses probe requests. The [gate](src/submissionGate.ts) redeems a token bound to purpose, task and epoch before inserting a report ID. A duplicate in the same batch burns the token. Another batch can contain that ID after separate admission.

## What the release tests cover

The [release simulation](src/dp/release.ts) runs separately on synthetic tuples with an opaque privacy unit ID. Its [recording mechanism](src/dp/mechanism.ts) provides **no differential privacy**. Never publish its output or add a device identifier to the shares to connect these two experiments.

- A fixed [manifest](src/dp/manifest.ts) lists public segments and non-overlapping windows. The simulation clamps speed, substitutes the lower bound for nonfinite input, keeps the lowest bounded speed per unit and cell, and caps partitions per unit. It drops a unit's contribution if the [budget](src/dp/budget.ts) cannot cover the cumulative ε and δ charges.
- Every cell, even an empty one, gets a selection query and a bounded sum. Only selected cells return a sum. The exact count stays out of the result and never serves as a divisor. The [audit](src/__tests__/dpGreyBoxAudit.test.ts) compares the recorded call schedule and public parameters when one device-key epoch is added or removed. It cannot certify timing or all internal branches.
- A retry returns the saved result for that manifest version without another query or charge. The store lives in memory. Recovery after a crash and atomic accounting across workers remain untested.

## Evidence needed before collecting anything

Keep probes disabled until independent review and device measurements support the entire design. Do not substitute server-side GPS matching, plaintext tuples, individual values released above a threshold, or a single operator holding both shares.

**On the device.** Match to OSM way and direction locally, trim about 200 m from both ends of a trip, and form candidates in fixed UTC windows of roughly five minutes. Sample at most one bounded measurement per entitlement epoch across all segments. Delete plaintext candidates. Inspect serialized reports and a real device capture after randomized upload delays. Reject coordinates, plaintext measurements, sequences, origins, destinations, stops and identifiers. Only encrypted shares and approved public metadata may leave the device. Never expose nearby users.

These measurement targets await operator and reviewer agreement. No phone has qualified through this experiment.

| Test                                                                                                                                                       | Proposed target                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two matched multi-hour drives on a mid-range phone, matcher off and on. Hold radios, screen and GPS constant. Log charge and temperature every 15 minutes. | At most five extra percentage points per hour and no sustained throttling. Also measure total cost for someone who would otherwise leave GPS off. |
| Build, download and refresh routing tiles for one metro area.                                                                                              | At most 400 MB on disk using the app's tile update path.                                                                                          |
| Compare each fix of a labelled test drive with an offline Valhalla Meili reference on the same trace. Include tunnels, dense streets, stops and U-turns.   | At least 90% agreement on `way_id` and 95% correct `f`/`b` direction. Check both against the labels.                                              |

**Trust and retention.** DAP alone leaves the uploader's IP visible. Require an independently operated [Oblivious HTTP relay](https://www.rfc-editor.org/rfc/rfc9458), no IP logs and no persistent probe pseudonym. Treat even short-lived keyed abuse identifiers as personal data, rotate keys and enforce deletion. Confidentiality depends on independent, non-colluding Leader and Helper operators. The [configuration guard](src/helperIndependence.ts) catches matching operator IDs, endpoints and pinned key IDs. Establish independence separately, exchange keys out of band and agree in writing on task expiry, rotation, deletion, incident response, termination and emergency migration.

**Release review.** Pin maintained DAP and VDAF implementations and test interoperability vectors. Review the trusted Collector's noise mechanism, partition selection, minimum batch size and composed privacy budget across all affected cells, resolutions and windows. Fix the manifest before observing data. Require a durable release and accounting receipt, retries without fresh noise, and auditable suppression. If a cell is too sparse, suppress it or use a coarser, predeclared and budgeted window. Keep corridor results off individual segments. Any eventual publication needs machine-readable bounds, mechanism and accountant versions, privacy unit and adjacency, with no exact count. Use add/remove-one-device-key-epoch adjacency in the review. A proposed floor of ten keys cannot establish anonymity. One person can hold multiple keys, and sparse or repeated releases can reveal trips.

Before launch, publish a data protection impact assessment, threat model and passing independent privacy review including the chosen parameters. Require an appointed data protection officer, cyber insurance, a contracted independent Helper and evidence that crowd reporting is durable in production.

## Research references

The initial comparison flagged dense-street accuracy as the main device uncertainty. Route-length error from a completed trace cannot establish the per-fix targets above. See Newson and Krumm (2009), Millard-Ball, Hampshire and Weinberger (2019), Wöltche (2023), the [Meili architecture](https://valhalla.github.io/valhalla/meili/algorithms/), [Valhalla tile discussion](https://github.com/valhalla/valhalla/discussions/4816) and [Valhalla Mobile](https://github.com/Rallista/valhalla-mobile). OsmAnd's track-recording power reports and roads-only map sizes concern different workloads.

For location disclosure risks, review the Strava heatmap incident, _Trajectory Recovery from Ash_ and _Ghost Riders_. The experiment has no approved privacy parameters. Candidate implementations for review include [libprio-rs](https://github.com/divviup/libprio-rs), [OpenDP](https://github.com/opendp/opendp) and [Google Differential Privacy](https://github.com/google/differential-privacy).
