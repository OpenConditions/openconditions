# Importer contract

The protocol between an OpenConditions host and the readers it runs in child processes. The same bytes serve a reader built from TypeScript and a native one.

- `src/` holds the message schemas, the frame codec, the rules a child's answer is held to and the types a slot describes itself with.
- `schema/` holds the JSON Schemas of the messages and of the artifact index, generated from `src/`.
- `vectors/` holds byte streams in both directions with `index.json`, which says what each shows and whether it is accepted. An implementation in another language runs every case.

A frame is a big-endian `u32` payload length, a kind byte and the payload. Kind 1 is a JSON message, kind 2 a chunk of the body being sent. The host opens with `hello`, the child answers `ready`, then one `invoke` at a time: the child names the inputs it lacks in `need`, the host sends each as chunks closed by `end`, and the child answers with `records`, artifacts and exactly one `done` or `failed`. An `invoke` decodes a payload of a slot, plans a slot's next requests, or runs an auxiliary operation: one body that is no payload of a feed, such as a map extract or a registry of feeds, read into `items`. Each side sends record batches and chunks only while it has `credit`.

Run `pnpm gen:importer-contract` after a change here and review the diff. `pnpm check:importer-contract` fails on a stale file.
