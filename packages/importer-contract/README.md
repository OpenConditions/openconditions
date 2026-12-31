# Importer contract

The protocol between an OpenConditions host and the readers it runs in child processes. The same bytes serve a reader built from TypeScript and a native one.

- `src/` holds the message schemas, the frame codec, the rules a child's answer is held to and the types a slot describes itself with.
- `schema/` holds the JSON Schemas of the messages and of the artifact index, generated from `src/`.
- `vectors/` holds byte streams in both directions with `index.json`, which says what each shows and whether it is accepted. An implementation in another language runs every case.

A frame is a big-endian `u32` payload length, a kind byte and the payload. Kind 1 is a JSON message, kind 2 a chunk of the body being sent. The host opens with `hello`, the child answers `ready`, then one `invoke` at a time: the child names the inputs it lacks in `need`, the host sends each as chunks closed by `end`, and the child answers with `records`, artifacts and exactly one `done` or `failed`. An `invoke` decodes a payload of a slot, plans a slot's next requests, or runs an auxiliary operation: one body that is no payload of a feed, such as a map extract or a registry of feeds, read into `items`. Each side sends record batches and chunks only while it has `credit`.

A reader whose next request depends on an answer declares its requests as operations in its slot descriptor and exports a `plan`. Each round hands it the answers since the last one and whatever it carried forward itself. It returns the next operation ids with typed arguments, `finish`, or `refuse` with the reason. It can state for each answer that it read it whole, with the publisher's id and clock. The host builds every request, checks where each argument occurred, applies the budgets in the descriptor and makes the requests while the child is free for other work. The `decode` then receives every answer in the order asked.

A slot with a `state` is given the current one, its revision and the poll it is of, and proposes the next. The host stores a proposal with the publication it belongs to and never keeps an older copy beside it. A reader names the versions it reads and the one it writes. If it cannot read the current version, the host refuses the poll before any request. To change a representation, first release a reader of both versions that still writes the current one. Release the one that writes the new version only when the reader you would roll back to can read it.

Run `pnpm gen:importer-contract` after a change here and review the diff. `pnpm check:importer-contract` fails on a stale file.
