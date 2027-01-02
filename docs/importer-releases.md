---
title: Update importers
description: Install a newer importer release without replacing the service, carry it to an offline server, go back and react to a withdrawn release.
---

# Update importers

Importers read what publishers send and turn it into records. Together with the feed catalogue they form an importer release. Every published ingest image carries a complete one and installs it on first start, so a server needs no download to work. A newer release can arrive in two ways, with a new image or on its own between two versions of the service.

**No importer release has been published on its own yet.** Until the first one, importers change only with a new image. `instance check` and `instance import` end with an error, because the image trusts no publisher.

Ingest never looks for releases by itself. It contacts the release address only when you run `instance check`. The commands below use the [`instance` shell function](feeds.md#approve-feeds).

## See what is installed

```bash
instance status
```

`release` names the installed release by its number and the start of its digest, `this image` the one the image carries and `previous` the one you can go back to. Below each process you see whether it runs and took up the current state. To compare individual importer versions, run `instance status --json` and look under `release.packages`. Each family has one digest across all its platforms. An unreadable release has no package list.

A custom build without bundled importers can run an installed release. The primary, worker and raw replay command read its verified importers from storage. If the build also omits the release manifest, status omits `this image` and `--release image` is unavailable. Check that `release` shows the expected digest before starting work.

## Get a release

With internet access, ask for the newest one.

```bash
instance check
```

For an offline server, fetch the same file on a connected machine. The address leads to the repository's `importers` branch, which carries the publisher's current decision, including renewals and withdrawals. A numbered release asset stays as it was on publication day. Its signatures can expire after 60 days and it can miss a withdrawal even before then.

In an empty directory on the connected machine, run

```bash
curl --fail --location --proto-redir =https --max-time 600 --max-filesize 587202560 \
  --output openconditions-importers.bundle \
  https://openconditions.org/importers/openconditions-importers.bundle
```

If you [trust another publisher](#trust-another-publisher), use its configured HTTPS address. If the download fails, discard the file. Otherwise carry it to the offline server. From the directory with your Compose file, copy it into ingest and import it.

```bash
docker compose exec -T ingest sh -c 'cat > /tmp/importers.bundle' < openconditions-importers.bundle &&
  instance import /tmp/importers.bundle
```

Check the publisher, expiry and withdrawals in the result. A withdrawal can arrive without a replacement. Run `instance status --json` and check `trust.offered` and `staged` before choosing a release. Both check and import verify the signatures and the release contents before staging. Neither command installs a release or approves a feed. An image without a trust root refuses outside releases.

If the command reports that the release needs a capability or was not tested with your version of Core, it leaves the release unstaged. Use a release qualified for this image or [upgrade the service](backup-restore-upgrade.md#upgrading). Ingest still applies any signed withdrawals it received.

If the command prints `Withdrawal committed at revision`, the affected feeds have already stopped. The command can still exit with code 1 if it cannot stage the replacement. Run `instance status --json` and compare the digest under `staged` with the release you expected. If it is missing or different, check the bundle or available storage as directed, then repeat the check or import. The withdrawal stays in force.

## Install it

```bash
instance preview --release staged
```

The preview names the importers that would change, the feeds that would be read another way, feeds that would stop and wait for your review and everything that prevents the change. If the release brings code your image does not carry, it lists each new importer with its digest. Ingest runs each importer as a separate process without credentials, network access or other files. What holds them to that is part of the image and never of a release. These limits contain mistakes. They are no protection against a hostile publisher, and an importer decides which records your instance shows. Accept the code only if you trust the publisher the preview names.

Run the `instance apply` command it prints with your reason. What the release takes away, such as a use its terms no longer allow, is in force first and stays so. Each running ingest process then tries the new importers. If one of them cannot run them, nothing is installed. Otherwise every process takes up the release within seconds. Polls that are not affected carry on, and a changed feed keeps its stored state.

Confirm that `instance status` shows the new number and that each process is `up to date`. Then [check a feed](feeds.md#check-the-result) that changed.

## Go back

```bash
instance preview --release previous --downgrade
```

Apply the command it prints. An importer can only continue from stored state it understands. If a feed has state the older release cannot read, the preview names the feed and a way out, usually to pause that feed first or to install a release in between. State versions belong to one importer format. If the format changes, keep the old format for that feed ID or use a new feed ID. Pausing a feed leaves its state in place.

Going back to a published release also needs current information on whether its publisher still offers it. Run `instance check` or import a newer bundle if the preview says that this has expired.

If you no longer have the release, [import the current decision](#get-a-release) first. Check that `trust.offered` in `instance status --json` still lists the exact number and digest you need. Download `openconditions-importers-<number>.bundle` from the matching `importers-<number>` tag on the [release page](https://github.com/OpenConditions/openconditions/releases). Copy and import that file the same way. Ingest can use the archived contents under the current decision even if the archive's own timestamp has expired. Check the staged digest and run `instance preview --release staged --downgrade`.

For a restore that takes one file, or if the archive lacks intervening root keys, [prepare a bundle with the current decision](https://github.com/OpenConditions/openconditions/blob/main/docs/importer-publishing.md#prepare-an-older-release-for-offline-use). If the publisher no longer offers that digest, choose another release. Check for [withdrawals](#when-a-release-is-withdrawn) before you proceed.

An ended approval stays ended after going back. [Review the feed again](feeds.md#when-a-feed-needs-another-review).

## With a new image

When you start a newer image, it installs its own release by the same rules. It tries the new importers first, also in the heavy process if that runs, and checks the [limits you declared](capacity.md#declare-limits). The start can take a minute longer for this. Feeds whose terms or requests changed wait for your review. If the release cannot take over, for example because an importer does not run here or it cannot read stored state, the service keeps the installed one. The log and `instance status` say why and what to do. What the new terms no longer allow ends all the same. If a [definition of your own](configuration.md#catalogue-overrides) is in the way, the reason names the feed. Adapt the definition or take it back with `--undefine <feed>`, then restart ingest or apply `--release image`. An image with an older release never replaces a newer one.

When changing images, follow the [upgrade order](backup-restore-upgrade.md#upgrading). Stop the heavy worker before the primary and start the new primary first. Wait for a healthy `GET /status` before starting the matching heavy worker. If an older worker was still running, it may have refused the new release even when the importer files were identical. Once both processes support the release, run `instance preview --release image`, review the result and apply the command it prints. Check `instance status` for the expected release and both processes marked `up to date`.

To keep the installed release whatever the image carries, add `--pin` to a preview and apply it. `--unpin` follows the images again. To install the release of the running image yourself, use `--release image`.

## When a release is withdrawn

A publisher can withdraw a release or a single importer, for instance after finding a security problem. The next `instance check` or import stops the affected feeds at once, even if the same bundle also brings a new release. Within seconds, each running process also ends what runs the withdrawn code and starts it for nothing else, whether that is a poll, the import of roads or a command you run. `instance status` lists the withdrawal with its reason and the feeds as `withdrawn`. Their records stay until they expire.

Install a release without the withdrawn part. Its feeds continue under the approvals they have. Check regularly. For an offline server, bring over the [current branch bundle](#get-a-release) again even when the release number stays the same. A disconnected server can restart with its installed release, but it learns of a withdrawal only when it receives the decision.

## Trust another publisher

To run importers you or someone else publishes, set `OPENCONDITIONS_IMPORTER_TRUST_ROOT` to the path of that publisher's root file in the container and `OPENCONDITIONS_IMPORTER_ORIGIN` to the HTTPS address of their bundle. The root replaces the image's. Get the file over a channel you trust and compare its SHA-256 digest with the publisher. Mount it read-only. A production image refuses a root its own user could change and a root made for tests. Both ingest processes need the same settings.

```yaml
services:
  ingest:
    environment:
      OPENCONDITIONS_IMPORTER_TRUST_ROOT: /run/importers/root.json
      OPENCONDITIONS_IMPORTER_ORIGIN: https://importers.example.org/importers.bundle
    volumes:
      - ./importers-root.json:/run/importers/root.json:ro
```

To serve the project's releases from a mirror, set only the address. The mirror cannot change a release without breaking its signatures. It can hold back news, which `instance status` shows as outdated `trust` once the signed information expires. Publishing your own is described in the [publishing guide](https://github.com/OpenConditions/openconditions/blob/main/docs/importer-publishing.md).

## If a command is refused

Each refusal names the reason and what to do. Nothing of the change is in force unless the answer says that only a restriction is.

- **The change comes to something else or the instance is at another revision.** Someone or something changed the instance after your preview. Preview again.
- **It cannot be applied.** Follow the line below each reason. A feed you can do without can be paused or deselected in the same preview.
- **A process cannot take it up.** That process did not answer or could not run an importer. Check its log and platform. Stop it if it is no longer needed, or pause its feeds.
- **Trust metadata is refused.** The bundle is damaged, expired, older than what the server knows or from another publisher. Download it again. If a fresh download fails too, don't replace the root. Ask the publisher.
- **The installed release cannot be read.** If the reason names a feed you defined, adapt or remove that definition. Otherwise run `instance repair --reason "<why>"`. It restores what the image carries and seals a published release again if its signatures still check out. It changes no approval. If it says that the release still cannot be read, run `instance check` or import the publisher's current bundle. After a lost secrets key, [replace the key](identity.md#if-the-key-is-lost-or-compromised) first.
- **A feed is not polled because its release was built against another description.** The service and the installed importers don't belong together for this format. Install a release made for this service, for example with `--release image`.
