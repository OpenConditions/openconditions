# Trust root of importer releases

An image trusts a publisher of importers only through the newest `<version>.root.json` in this directory, which the build copies to `dist/trust/root.json`. Without one it refuses every release from outside the image.

These roots are made in [the key ceremony](../../../docs/importer-publishing.md#create-the-keys) and reviewed like code. Keep every version: a deployment that still holds an older root follows the chain from there. They have nothing to do with the root that [federation](../../../docs/federation-registry.md) trusts. Private keys never belong in the repository.

`published.json` records the last publication and every withdrawal. Signing refuses whatever it supersedes. [Change it](../../../docs/importer-publishing.md#record-a-publication) only to what was published.
