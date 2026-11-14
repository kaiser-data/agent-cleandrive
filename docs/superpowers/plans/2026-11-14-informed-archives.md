# Informed Archives Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement task-by-task. Execution is authorized by the user's “go”; no further scope approval is required.

**Goal:** Explain project inactivity and make verified archives discoverable and restorable.
**Architecture:** Separate project evidence and archive lifecycle modules, integrated into existing scan/actions, CLI, and dashboard.
**Tech Stack:** Node >=20, stdlib, portable rsync, SSH, node:test.
**Spec:** `docs/2026-11-14-informed-archives-design.md`

## Global Constraints
- No real cleanup or transfers during development.
- Keep protected paths, explicit approvals, checksum verification, and drive checks.
- Unknown evidence stays unknown; independent backup defaults to unknown.
- Preserve existing offload receipts and unrelated working-tree changes.

## Review Focus
- Group folders with loose files must remain visible without double counting.
- Incomplete filesystem or Git inspections must not recommend archival.
- Receipts and paths are untrusted; restore must reject conflicts and symlink parents.
- Interrupted archive operations must retain recoverability and honest state.
- Concurrent operations must not overwrite a catalog or archive destination.

### Task 1: Project evidence
Files: `lib/projects.js`, `lib/scan.js`, `test/projects.test.mjs`.
Interfaces: `discoverProjects(roots, cfg)` returns disjoint project entries;
`inspectProject(path, cfg)` returns evidence, age band, recommendation and reason.
- [x] Write tests for nested boundaries, loose-file groups, generated noise, missing evidence, dirty repositories, and pins; run and observe failure.
- [x] Implement bounded discovery, evidence collection and scan integration.
- [x] Run `node --test test/projects.test.mjs`; expect all pass.

### Task 2: Archive lifecycle
Files: `lib/archives.js`, `lib/actions.js`, `test/archives.test.mjs`.
Interfaces: `archiveProject(item, options)`, `listArchives(query)`,
`restoreArchive(idOrReceipt, options)`; options allow command/drive injection in tests.
- [x] Write failing lifecycle tests for unique destinations, receipts, transfer and record failures, source changes, open files, restore conflicts and unsafe receipts.
- [x] Implement durable per-archive catalog records, receipts, locking, verification and staged restore; integrate execution and pins.
- [x] Run `node --test test/archives.test.mjs test/safety.test.mjs`; expect all pass.

### Task 3: Product integration
Files: `bin/cleandrive.js`, `lib/server.js`, `ui/index.html`, `config.example.json`, `README.md`, `skills/cleandrive/SKILL.md`.
- [x] Add archives search/JSON, explicit restore with preview, evidence in state, searchable dashboard archive listing and restore instructions.
- [x] Document inactivity defaults, archive discovery/recovery and independent backup workflow.
- [x] Run full `npm test`, syntax checks, diff whitespace check, and fixture CLI/dashboard checks.
- [x] Obtain a fresh code review; resolve material findings and rerun affected checks.

## Execution record
- Ruling: implement in the supplied workspace, preserving unrelated edits, and leave changes uncommitted for user review. No deployment or storage operations are part of implementation.

- Task 1 complete: project evidence and accounting tests pass, including small boundaries and residual groups.
- Task 2 complete: archive/restore lifecycle tests and existing safety tests pass; real local rsync roundtrip preserves contents, executable mode and internal symlinks.
- Task 3 complete: CLI, dashboard, README, example config, and skill instructions updated. Browser fixture confirmed archive rendering and matching/empty search.
- Ruling: retain grouping rows for loose content, with child sizes subtracted and actions disabled; omitting those rows would hide user files.
- Ruling: failed restore staging is retained with its path in the error, avoiding loss of partial recovered data.
- Ruling: independent backup remains unknown; no external backup schedule or certification was configured.
- Final review: fresh reviewer found noncanonical receipt paths, malformed display records, and small-child accounting. All three fixed with regression tests.
- Verification: npm test passed 38 tests; JavaScript syntax checks and git diff --check passed. No real cleanup or remote transfers performed.
