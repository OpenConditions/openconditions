# Importer contract

The protocol between an OpenConditions host and the readers it runs in child processes. The same bytes serve a reader built from TypeScript and a native one.

- `src/` holds the message schemas, the frame codec, the rules a child's answer is held to and the types a slot describes itself with.
- `schema/` holds the JSON Schemas of the messages and of the artifact index, generated from `src/`.
- `vectors/` holds what an implementation in another language runs. `index.json` lists byte streams in both directions, with what each shows and whether it is accepted. Its `serve` cases are everything a host sends to one small test reader, with how each invocation has to end. `messages.json` holds thousands of small changes to valid messages and says which are still valid. `instants.json` holds texts with the instant each names, or none.

The Rust side checks messages with `importers/protocol/src/contract.rs`, which is generated from the same schemas.

A frame is a big-endian `u32` payload length, a kind byte and the payload. Kind 1 is a JSON message, kind 2 a chunk of the body being sent. The host opens with `hello`, the child answers `ready`, then one `invoke` at a time:

1. The child names the held inputs it lacks in `need`, once.
2. The host sends those in that order, then every stream, each as chunks closed by `end`. Meanwhile the child may send `records` and artifacts.
3. The child ends its answer with exactly one `done` or `failed`. A `done` is valid only after the host has sent every input whole. A `failed` may come at any time.
4. The host stops sending, in the middle of a body if need be, and sends `settle`.
5. The child drops what it was still being sent and answers `settled`. That is its last frame of the invocation.

The host accepts a result only once the invocation is settled. Any other frame after `done`, or a single byte between `settled` and the next `invoke`, ends the child and voids what it has not settled.

The `limits` of an invocation count all of it together. The host and the child count its inputs alike: each body once as sent, and each input once decoded, also when the child still has it from before. Sizes the invocation states are counted before anything is sent or held. A child that has run before therefore accepts exactly what a new one does.

Times that publishers write are read by one grammar, `instantMs` in `src/instants.ts`, in every language.

An `invoke` decodes a payload of a slot, plans a slot's next requests, or runs an auxiliary operation: one body that is no payload of a feed, such as a map extract or a registry of feeds, read into `items`. Each side sends record batches and chunks only while it has `credit`.

A reader whose next request depends on an answer declares its requests as operations in its slot descriptor and exports a `plan`. Each round hands it the answers since the last one and whatever it carried forward itself. It returns the next operation ids with typed arguments, `finish`, or `refuse` with the reason. It can state for each answer that it read it whole, with the publisher's id and clock. The host builds every request, checks where each argument occurred, applies the budgets in the descriptor and makes the requests while the child is free for other work. The `decode` then receives every answer in the order asked. A slot may keep a state between such polls, or none.

A slot with a `state` is given the current one, its revision and the poll it is of, and proposes the next. The host stores a proposal with the publication it belongs to and never keeps an older copy beside it. A reader names the versions it reads and the one it writes. If it cannot read the current version, the host refuses the poll before any request. To change a representation, first release a reader of both versions that still writes the current one. Release the one that writes the new version only when the reader you would roll back to can read it.

To [add an ordinary format](../../docs/adding-feeds.md#when-a-parser-is-missing), use a snapshot descriptor the receiving host already supports. See [Publish importer releases](../../docs/importer-publishing.md#qualify-a-core-patch) for host compatibility and the checks on supported pins.

Run `pnpm gen:importer-contract` after a change here and review the diff. `pnpm check:importer-contract` fails on a stale file.
