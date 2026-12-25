# Library scanner (MANGA-004)

`packages/library` indexes the CBZ archives under configured library roots, incrementally and read-only (spec section 5). It records what is on disk; it does not match files to releases, mark anything owned, import, move, rename, delete or write any file. Matching (MANGA-008) and importing (MANGA-009) build on its tables.

## Modules

| File | Role |
|---|---|
| `paths.ts` | Checkpoint ordering, root overlap checks, CBZ and excluded-directory names. Pure. |
| `walk.ts` | Read-only depth-first walk of one root with sorted listings, resumable after a checkpoint. Pure filesystem code. |
| `evidence.ts` | Series, volume, chapter, year, tags and edition words from the file name and parent directories. Pure. |
| `fingerprint.ts` | `lstat` fingerprint (size, `mtime_ns`, device and inode) and bounded concurrency. |
| `read.ts` | Opens a file once, without following a final link, and only if it is still the walked file inside the root; SHA-256 of that handle with an optional throttle; read-error classification. |
| `scan.ts` | `scanRoot(rootId, options)`: the scanner, on PostgreSQL. |
| `roots.ts` | Adding, listing and enabling roots. |
| `cli.ts` | `npm run library -- …` administration until the settings page (MANGA-010). |

The worker runs scans on a separate `library` queue, one at a time, so disk-heavy scans never hold up publisher crawls (spec section 13). With `LIBRARY_SCAN_INTERVAL_MS` set (at least 60000), it scans every enabled root on that interval; unset, nothing is scheduled.

## Data model (migration `015_library.sql`, additive)

- `library_roots`: label, absolute path, `library` or `inbox`, enabled, `missing_grace` (default 24 hours), extra excluded directory names, last completed scan, last time the root was unavailable.
- `scan_jobs`: mode, status (`running`, `completed`, `root-unavailable`, `failed`), the lease of the caller running it, checkpoint (including the root's device and inode), counters, message. A partial unique index allows one running scan per root.
- `library_files` (inspector version 2 since MANGA-008, whose ComicInfo summary keeps the value of a v2.1 `GTIN` element in `identifiers`; the first scan after upgrading re-reads every file once): one row per `(root, relative path)`: size, `mtime_ns`, device and inode, SHA-256, archive status (`valid`, `corrupt`, `unreadable`), page count, inspection problems, a ComicInfo summary, path evidence, inspector version, first and last scan seen, `unseen_since`, `missing_since`, and `reconciled` (false until a completed, accepted scan has decided whether the row is a new file or a moved one).
- `library_file_events`: append-only history: `added`, `changed`, `moved`, `unseen`, `missing`, `restored`.

Manual ownership (`manual_tracking`) is untouched: file presence and manual ownership stay separate, and file-verified ownership comes later from matching.

## How a scan works

1. **Root check.** The root must exist and be a readable directory. Otherwise the scan is recorded as `root-unavailable` and nothing else changes.
2. **Walk.** Directories are listed in sorted order and descended depth-first, which gives every CBZ file a fixed position. The walk:
   - skips hidden directories (including the ComicInfo writer's `.comicinfo-staging-…`), `@eaDir`, `#recycle`, `#snapshot`, `$RECYCLE.BIN`, `System Volume Information`, `lost+found` and the root's extra names;
   - reports symbolic links and Windows junctions, and never follows them, so a scan cannot leave its root or loop. A directory is checked with `lstat` before it is listed and again after, so one replaced by a link after its parent was listed is not descended;
   - is anchored to the verified root. The scanner opens the root once and takes its device and inode from that open handle; the walk refuses to start if the root's path no longer names that directory. Every directory is then opened from its parent's open handle (`/proc/self/fd/N/name`, without following a final link), checked to be the directory `lstat` saw, listed through its own handle, and kept open while its entries are visited. No path is resolved again from the top, so a root replaced or remounted at any point of the scan, or an ancestor swapped for a link, cannot bring other files into the index;
   - requires each directory to still be at its expected path when it is listed and when each of its files is reported. One that left the root is reported as `outside`, one renamed within it as skipped; nothing more under it is indexed, and its rows are protected for the scan. If the root itself was moved, the scan ends as `root-unavailable`. A mount placed over the root does not move it: the scan keeps reading the verified directory and ends as `root-unavailable` at the final root check. Batches committed before then describe only the verified root. These rules hold for unchanged files and reused hashes too, which are never opened;
   - needs Linux (`/proc/self/fd`). A scan refuses to start (`ListingUnsupportedError`, before any job is recorded) on a host such as Windows or macOS, so scans run in the Linux containers. A by-path walk with checks before and after exists only for the Windows unit tests, which must opt into it;
   - reports names that are not valid Unicode and leaves them out. Names are kept exactly, including a leading U+FEFF;
   - reports unreadable directories and files as skipped and continues past them;
   - stops the scan on any other I/O error (`EIO`, `ESTALE`, `ENOTCONN`…). Nothing is marked missing then.
3. **Change detection.** In batches (default 250), each file's size and `mtime_ns` are compared with its row.
   - Unchanged files are only marked seen: no content is read.
   - New and changed files are hashed (SHA-256) and inspected with the MANGA-003 inspector, with contents verified, two at a time by default. Each file is opened once, from the root's open handle and without following a final link, and read only if the open file has the device and inode the walk saw and its real path (`/proc/self/fd` on Linux) is inside the root. The hash and inspection read that same handle. A file that became a link or left the root is not read (`replaced`) and its row is protected for this scan.
   - Permission errors make a retryable `unreadable` row. Any other I/O error (`EIO`, `ESTALE`, `ENOTCONN`…), from the walk, the hash or the inspector, stops the scan as `failed` (or `root-unavailable`) with nothing marked missing; the inspector throws such errors instead of reporting a corrupt archive.
   - When one file's read fails, the batch takes no new file and the reads in flight stop at their next check: before each 1 MiB read, and every 100 ms of a throttle wait (an inspection already under way finishes its archive). The scan ends only after every read has stopped and closed its file, so no read outlives the scan, its root handle or its worker job, and the next job cannot overlap it. The first failure is the one reported.
   - A file whose device, inode, size and `mtime_ns` match another row (a hard link, or a moved file) reuses that row's hash and inspection.
   - A file that changes while it is read is stored as `unreadable` and read again on the next scan.
4. **Checkpoint and lease.** Each batch is committed in one transaction together with the scan's checkpoint (the last path processed) and counters. The running scan holds a lease and renews its heartbeat every 30 seconds in the background, also during slow reads. Every write is fenced on the lease, so a scan that lost it stops without writing more.
   - An interrupted scan (crash, restart, database outage) stays `running`. Once its heartbeat is older than 10 minutes, one caller takes it over atomically and resumes after the checkpoint; a concurrent caller is told a scan is in progress.
   - A scan in another mode supersedes it, and so does a resume on a root whose device and inode changed (a remount or an empty mount point): that scan starts over.
5. **Completion.** The root must still have the device and inode it had at the start. Then, in one transaction that also records the scan as completed:
   - **Hold decision first.** From the files absent before any reconciliation, the scan decides whether it is held (see below). A held scan applies no move, `added`, unseen or missing change; its new rows stay unreconciled, so a later accepted scan still finds their moves.
   - **Moves.** An unreconciled file seen in this scan (first seen now, or by an earlier scan that failed or was held) whose SHA-256 and size match exactly one row no longer at its old path takes over that row. The row keeps its id and history (including events recorded under the new path), gets a `moved` event and counts as reconciled, even if an unfinished first scan had indexed it, so a later scan does not report it as added. Ambiguous matches are left as a new file plus an unseen one. No moves are made when too many paths were unreadable to remember: that overflow holds the scan by itself, even when no previously present file is absent, because rows already missing are still move candidates.
   - **Unseen and missing.** A row not seen in this completed scan becomes `unseen`. It becomes `missing` once it has been unseen for the root's grace period. Rows under skipped directories are neither. A file that comes back is `restored`.
   - **Duplicates.** Groups of present files with the same SHA-256 are counted (`npm run library -- duplicates` lists them). Nothing is ever deleted.

### Offline roots and mass disappearance

An unavailable share is not a deletion:

- A missing or unreadable root is recorded as `root-unavailable` before anything is read.
- A root that lists no CBZ files although rows were present is treated as an empty mount point: `root-unavailable`, and nothing changes.
- A root that disappears during the scan, or whose walk stops on an I/O error, leaves every row as it was.
- The scanner checks the fraction of absent paths twice, once across all previously present files and once across just the previously reconciled files. If either exceeds `massMissingFraction` (default 0.5), the scan completes but holds the changes to missing status and moves. Until any present paths have been reconciled, the second check protects paths indexed by interrupted scans instead. New paths from a held scan cannot dilute that check on the next pass. For example, if six of ten paths disappear and ten new ones appear, rescanning still holds the six until the share recovers or you explicitly accept the change with `--allow-mass-missing`.
- If more than 1,000 paths could not be read, nothing is marked moved, unseen or missing.

Restoring the share and rescanning finds the files unchanged.

### Failed scans and automation

A scan's result is always recorded in `scan_jobs`. How it reaches a caller depends on its status:

| Status | Worker job | CLI exit code |
|---|---|---|
| `completed` (also when held) | Completed | 0 |
| `root-unavailable` | Completed: an offline share is an expected outcome | 0 |
| `failed` (an I/O error stopped it) | Failed, with the scan's id and message | 1, after printing the result |

The scheduled `scan-all` job scans every enabled root first, then fails if any of their scans failed.

### Modes

- `incremental` (default) reads only new and changed files.
- `full` re-hashes and re-inspects every file: the reindex and repair mode.
- `dry-run` walks and compares fingerprints, then reports `wouldInspect` and `wouldBeUnseen` without hashing, inspecting or writing file rows. `wouldBeUnseen` counts the same files a real scan would: present rows outside unreadable paths that were not seen.

## Configuration

Run these inside the worker or API container (for example `docker compose exec worker npm run library -- …`); `scan` refuses to run on a host without `/proc/self/fd`.

```bash
npm run library -- add-root manga /library --grace-hours 24      # roots may not overlap
npm run library -- scan manga --mode dry-run
npm run library -- scan manga
npm run library -- scans manga
npm run library -- duplicates
```

Pass scan options as separate arguments, for example `--mode dry-run` or `--hash-mib-per-second 0.5`. The hash rate must be positive and finite. The CLI rejects unknown options, extra arguments, duplicate options (except repeated `--exclude` for `add-root`) and invalid rates before starting a scan, with exit code 2.

Mount library directories read-only into the worker and API containers (for example `/mnt/user/Manga:/library:ro`). The repository's Compose file mounts no library. Roots must not contain one another, including through links. A scan reads file contents only to hash and inspect new or changed files. While a scan runs it keeps the root open, so the share cannot be unmounted normally until the scan stops. Use `--hash-mib-per-second` to throttle a full scan on a NAS or parity array.

## Verification

- `tests/library-walk.test.ts` (unit) covers:
  - walk order and resume after every checkpoint;
  - excluded and hidden directories, non-ASCII names, links not followed, unreadable directories and unavailable roots;
  - checkpoint helpers, root overlap, path evidence, hashing and the throttle;
  - the batch helper settling only after every call in flight has, and asking them to stop; a throttled hash stopping during its wait.
- `tests/library-scan.integration.ts` (PostgreSQL, Integration stage) covers:
  - migrations applied twice, and root overlap through a link;
  - the first scan, with corrupt, duplicate, non-ASCII and ComicInfo files;
  - incremental rescans with changes, additions and renames, and full mode;
  - the grace period and restore, offline and empty-mount roots, the mass-disappearance hold, unreadable directories, resume after a simulated crash and dry runs;
  - a root replaced before the walk, after the first batch, and only while a directory is listed; the walk closing every handle it opened;
  - a file failing with a real I/O error (`ENAMETOOLONG`) while another is read: the scan fails only after that read has stopped early and closed its file;
  - the benchmark.
- `tests/library-jobs.integration.ts` (PostgreSQL and Redis) covers a failed scan failing its BullMQ job and the CLI, the other roots still being scanned, and an offline root not counting as a failure.

The benchmark generates 100,000 small synthetic CBZ files (1,000 directories of 100). It scans them, measuring heap after garbage collection at each tenth, then rescans incrementally. It fails if the heap grows by 64 MiB or more between the first and last tenth, or if the heap after garbage collection reaches 32 MiB at any tenth (it was 13 MiB when the ceiling was set). The benchmark runs in every Integration validation, by owner decision, so a change that raises memory use fails testing. `LIBRARY_BENCH_FILES` changes the count. Results are recorded in AGENT_PROGRESS.md with their environment; there is no speed target.

## Rollback

The migration only adds tables. To roll back, stop the worker, revert the code, and leave the tables or drop them (`library_file_events`, `library_files`, `scan_jobs`, `library_roots`, in that order) after a database backup. No library file is ever modified, so the library itself needs no rollback.
