# Inactivity evidence and discoverable project archives

Status: approved by the user ("go").

## Intent

Help the user choose inactive projects to move off a nearly full Mac, find them
afterward, and distinguish verified remote storage from independent backup.
Extend the existing zero-dependency Node CLI and dashboard.

## Approaches

1. Reporting only: improve age estimates, but leave moved projects hard to find.
2. Extend existing scanning and verified archiving: recommended; add evidence,
   durable receipts, a catalog, and safe restoration within the existing tool.
3. Full backup automation: defer until a second destination and retention policy
   are selected. Rookstorage alone cannot provide an independent backup of itself.

## Proposed behavior

- Discover individual projects under grouping folders with bounded recursion and
  project markers. Stop at project boundaries; do not follow symlinks or traverse
  protected paths. Preserve unclassified folders for manual review and avoid
  overlapping item sizes.
- Report meaningful file modification time, latest Git commit, dirty/untracked
  state, and available Spotlight last-opened information as separate evidence.
  Ignore known generated directories for age calculations, not for archival.
  Failed or incomplete inspection means unknown, never inactive.
- Default age bands: recent under 30 days, review from 30 through 89 days,
  archive candidate from 90 days when evidence is sufficient. Age recommends
  review; it never authorizes deletion. Existing explicit staleDays settings
  remain supported and documented.
- Honor keep-local pins for project recommendations and removal as well as file
  offloading. Dirty/untracked projects require review rather than automatic
  archive recommendations; their contents remain included in transfers.
- Give each new project archive a unique remote destination to avoid overwriting
  earlier versions. Store a versioned receipt locally and remotely with original
  path, destination and drive identity, size, dates, verification result, and
  restore instructions. Publish these records before removing local data; a
  receipt-write failure keeps the source.
- Leave a small sibling `<project>.cleandrive-archive.json` receipt when local
  removal succeeds. Never overwrite an unrelated existing receipt. Record failed
  or partial removals honestly, rather than claiming the project is remote-only.
- Add a searchable `archives` CLI command (including JSON output), dashboard
  archive listing, and a restore command. Restore into a temporary sibling,
  verify, and publish only to an absent destination. Refuse destination conflicts
  and validate receipt fields as untrusted input. Restoration never deletes the
  remote archive. It is explicit, not transparent Finder hydration.
- Recheck archive source stability and open-file inspection immediately before
  local removal; failures or detected activity keep local data. Document that
  projects must be quiescent during archival: inspection is not an atomic snapshot.
- Display separate states for transfer verification and independent backup.
  Independent backup defaults to unknown; a successful transfer or second folder
  on rookstorage must not produce a backed-up badge. This release reports backup
  status and documents the second-copy workflow; it does not certify or schedule
  external backups.

## Scope and safety

No real files are cleaned or archived while developing this feature. Existing
archive records are not invented from old logs, and existing file-offload formats
remain readable. Existing approval, protected-path, mounted-drive, and checksum
gates remain enforced. Backups, credentials, and retention scheduling require a
separate configured destination and are outside this change.

## Verification

Use temporary fixture homes and mocked remote commands. Cover nested discovery,
generated-file noise, missing evidence, Git worktrees and dirty files, pins,
receipt-write/transfer/verification failures, source changes, destination
conflicts, restoration, unsafe receipt paths, and backward compatibility. Run
the existing safety suite and inspect the CLI and dashboard presentation.
