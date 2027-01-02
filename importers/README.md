# Native importers

Readers of feeds too large for a TypeScript importer, written in Rust. Ingest runs them as child processes over the [importer protocol](../packages/importer-contract), the same as every other reader. A format has one implementation: the slot in its domain's descriptor says `target: "native"`, and no TypeScript reader stands in where the native one cannot run.

- `protocol/` is the child's side of the protocol: frames, strict JSON, messages, the service loop, and the containment a process enters before it reads anything. Its `host` feature is the other side, for tests.
- `datex2-measured/` reads DATEX II measured traffic and the site tables it joins (`roads/datex2-measured`).
- `confine/` is no importer. It starts the TypeScript ones on Linux, so that the kernel holds them where Node.js does not.

## Build and test

The toolchain is pinned in `rust-toolchain.toml` and the crates in `Cargo.lock`. From the repository root:

```bash
importers/build.sh
```

This builds static executables for Linux on arm64 and x64 into `importers/dist`, the importers and `confine`, with the licences of everything linked into them. The same sources make the same bytes on any machine of one CPU kind, wherever the checkout is. An arm64 machine makes other bytes than an x64 one, so compare digests of like builds. Without cargo, it builds in Docker with the image `services/ingest/Dockerfile` pins. The ingest build picks up what is there. Set `OPENCONDITIONS_NATIVE_IMPORTERS=required` to make a missing executable an error.

With cargo, run the checks from `importers/`:

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked
cargo test --workspace --locked
```

`cargo test` runs every byte vector of the contract and has a contained process reach for a file, a socket and another process. On Linux, the ingest tests then run each reader beside its reference in the domain package's tests, over fixtures and generated documents:

```bash
OPENCONDITIONS_NATIVE_IMPORTERS=required pnpm exec vitest run --project unit services/ingest/src/__tests__/native-measured.test.ts
```

Set `OPENCONDITIONS_TEST_SEED` to another number to generate other documents.

## Containment

A reader closes inherited descriptors, takes no environment, gives up new privileges and limits its memory. Landlock then denies it every file and socket, where the kernel has it. A system call filter ends the process on anything but reading standard input, writing standard output and error, and managing its own memory. If any part but Landlock is missing, it exits before the handshake and says why. The host checks the digest of the file, and asks the kernel whether the process it started is contained, before it sends a feed's data.

`unsafe` code is denied outside `protocol/src/contain.rs`, which needs it for three system calls.

An importer written in TypeScript runs in Node.js under its permission model, which denies it every file but its own, the network, processes, threads and addons. Ingest refuses to start one on a version that cannot deny the network, which is any before 25. The permission model does not cover signals, and the importer has the same user as ingest. On Linux, `confine` therefore gives up new privileges and installs a system call filter before it becomes Node.js. An importer under it cannot signal, trace or change any process but itself, change a priority or open a socket. The host asks the kernel about the filter before it sends any data. The image always has `confine`, and its build fails without it. It lies beside the service in `dist/launchers`, listed by its digest, and ingest checks those bytes each time it starts an importer. It is no part of an importer release, so a published release runs under the image's. A checkout has it after `importers/build.sh`.

What remains is this:

- On macOS, and on Linux without `confine`, only JavaScript keeps an importer from signalling ingest: the functions that do so are removed before its code is loaded. Ingest logs that once.
- Files are denied to a TypeScript importer by Node.js alone. A fault in Node.js that got around its permission model could read what ingest's user can, its environment in `/proc` included.
- Its heap is limited, its other memory is not. The container's memory limit is the bound for both.

## Answer as the reference does

Records must not depend on which reader made them, so numbers, white space and dates are read and written as ECMAScript does (`datex2-measured/src/js.rs`), and XML is held to the rules of `saxes` (`datex2-measured/src/xml.rs`). A publisher's time is no language's to read: both sides follow the grammar of `instantMs` in the contract and run its `instants.json`.

A site table is taken whole or not at all. It has to be well-formed to its last tag, a `MeasurementSiteTablePublication`, and have its publication and sites in a namespace of DATEX II v1 to v3. Otherwise the last good table stays. Measured data may leave its namespace out, but not name another. Both readers run `packages/roads/src/__tests__/fixtures/datex-references/cases.json`.

Change the reference and the reader together. Where they are meant to differ, say so here:

- A `period`, `lane`, value or vehicle type outside the `measurementSpecificCharacteristics` it belongs to is ignored. The reference can take it for a longitude.
- Text is held to the process's memory limit. A document with a single text longer than that ends the child, and the poll fails.
