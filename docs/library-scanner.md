# Library scanner (MANGA-004)

`packages/library` indexes the CBZ archives under configured library roots, incrementally and read-only (spec section 5). It records what is on disk; it does not match files to releases, mark anything owned, import, move, rename, delete or write any file. Matching (MANGA-008) and importing (MANGA-009) build on its tables.

## Modules

| File | Role |
|---|---|
| `paths.ts` | Checkpoint ordering, root overlap checks, CBZ and excluded-directory names. Pure. |
| `walk.ts` | Read-only depth-first walk of one root with sorted listings, resumable after a checkpoint. Pure filesystem code. |
| `evidence.ts` | Series, volume, chapter, year, tags and edition words from the file name and parent directories. Pure. |
| `fingerprint.ts` | `lstat` fingerprint (size, `mtime_ns`, device and inode), streaming SHA-256 with an optional throttle, bounded concurrency. |
| `scan.ts` | `scanRoot(rootId, options)`: the scanner, on PostgreSQL. |
| `roots.ts` | Adding, listing and enabling roots. |
| `cli.ts` | `npm run library -- …` administration until the settings page (MANGA-010). |

The worker runs scans on a separate `library` queue, one at a time, so disk-heavy scans never hold up publisher crawls (spec section 13). With `LIBRARY_SCAN_INTERVAL_MS` set (at least 60000), it scans every enabled root on that interval; unset, nothing is scheduled.

## Data model (migration `015_library.sql`, additive)

- `library_roots`: label, absolute path, `library` or `inbox`, enabled, `missing_grace` (default 24 hours), extra excluded directory names, last completed scan, last time the root was unavailable.
- `scan_jobs`: mode, status (`running`, `completed`, `root-unavailable`, `failed`), checkpoint, counters, message. A partial unique index allows one running scan per root.
- `library_files`: one row per `(root, relative path)`: size, `mtime_ns`, device and inode, SHA-256, archive status (`valid`, `corrupt`, `unreadable`), page count, inspection problems, a ComicInfo summary, path evidence, inspector version, first and last scan seen, `unseen_since` and `missing_since`.
- `library_file_events`: append-only history: `added`, `changed`, `moved`, `unseen`, `missing`, `restored`.

Manual ownership (`manual_tracking`) is untouched: file presence and manual ownership stay separate, and file-verified ownership comes later from matching.

## How a scan works

1. **Root check.** The root must exist and be a readable directory. Otherwise the scan is recorded as `root-unavailable` and nothing else changes.
2. **Walk.** Directories are listed in sorted order and descended depth-first, which gives every CBZ file a fixed position. The walk:
   - skips hidden directories (including the ComicInfo writer's `.comicinfo-staging-…`), `@eaDir`, `#recycle`, `#snapshot`, `$RECYCLE.BIN`, `System Volume Information`, `lost+found` and the root's extra names;
   - reports symbolic links and Windows junctions, and never follows them, so a scan cannot leave its root or loop;
   - reports names that are not valid Unicode and leaves them out;
   - reports unreadable directories and files as skipped and continues past them;
   - stops the scan on any other I/O error (`EIO`, `ESTALE`, `ENOTCONN`…). Nothing is marked missing then.
3. **Change detection.** In batches (default 250), each file's size and `mtime_ns` are compared with its row.
   - Unchanged files are only marked seen: no content is read.
   - New and changed files are hashed (SHA-256) and inspected with the MANGA-003 inspector, with contents verified, two at a time by default.
   - A file whose device, inode, size and `mtime_ns` match another row (a hard link, or a moved file) reuses that row's hash and inspection.
   - A file that changes while it is read is stored as `unreadable` and read again on the next scan.
4. **Checkpoint.** Each batch is committed in one transaction together with the scan's checkpoint (the last path processed) and counters. An interrupted scan (crash, restart, database outage) stays `running`. The next scan of the root and mode resumes after the checkpoint once the heartbeat is older than 10 minutes. A scan in another mode supersedes it.
5. **Completion.** The root is checked again. Then, in one transaction:
   - **Moves.** A file first seen in this scan whose SHA-256 and size match exactly one row no longer at its old path takes over that row. The row keeps its id and history and gets a `moved` event. Ambiguous matches are left as a new file plus an unseen one.
   - **Unseen and missing.** A row not seen in this completed scan becomes `unseen`. It becomes `missing` once it has been unseen for the root's grace period. Rows under skipped directories are neither. A file that comes back is `restored`.
   - **Duplicates.** Groups of present files with the same SHA-256 are counted (`npm run library -- duplicates` lists them). Nothing is ever deleted.

### Offline roots and mass disappearance

An unavailable share is not a deletion:

- A missing or unreadable root is recorded as `root-unavailable` before anything is read.
- A root that lists no CBZ files although rows were present is treated as an empty mount point: `root-unavailable`, and nothing changes.
- A root that disappears during the scan, or whose walk stops on an I/O error, leaves every row as it was.
- If more than half of the present files (`massMissingFraction`) were not found, the scan completes but holds them (`missingHeld`) as a likely mount or permission problem. Rescan with `--allow-mass-missing` to accept the disappearance.
- If more than 1,000 paths could not be read, nothing is marked unseen.

Restoring the share and rescanning finds the files unchanged.

### Modes

- `incremental` (default) reads only new and changed files.
- `full` re-hashes and re-inspects every file: the reindex and repair mode.
- `dry-run` walks and compares fingerprints, then reports `wouldInspect` and `wouldBeUnseen` without hashing, inspecting or writing file rows.

## Configuration

```bash
npm run library -- add-root manga /library --grace-hours 24      # roots may not overlap
npm run library -- scan manga --mode dry-run
npm run library -- scan manga
npm run library -- scans manga
npm run library -- duplicates
```

Mount library directories read-only into the worker and API containers (for example `/mnt/user/Manga:/library:ro`). The repository's Compose file mounts no library. Roots must not contain one another, including through links. A scan reads file contents only to hash and inspect new or changed files. Use `--hash-mib-per-second` to throttle a full scan on a NAS or parity array.

## Verification

- `tests/library-walk.test.ts` (unit) covers:
  - walk order and resume after every checkpoint;
  - excluded and hidden directories, non-ASCII names, links not followed, unreadable directories and unavailable roots;
  - checkpoint helpers, root overlap, path evidence, hashing and the throttle.
- `tests/library-scan.integration.ts` (PostgreSQL, Integration stage) covers:
  - migrations applied twice, and root overlap through a link;
  - the first scan, with corrupt, duplicate, non-ASCII and ComicInfo files;
  - incremental rescans with changes, additions and renames, and full mode;
  - the grace period and restore, offline and empty-mount roots, the mass-disappearance hold, unreadable directories, resume after a simulated crash and dry runs;
  - the benchmark.

The benchmark generates 100,000 small synthetic CBZ files (1,000 directories of 100). It scans them, measuring heap after garbage collection at each tenth, then rescans incrementally. It fails if the heap grows by 64 MiB or more between the first and last tenth, or if the heap after garbage collection reaches 32 MiB at any tenth (it was 13 MiB when the ceiling was set). The benchmark runs in every Integration validation, by owner decision, so a change that raises memory use fails testing. `LIBRARY_BENCH_FILES` changes the count. Results are recorded in AGENT_PROGRESS.md with their environment; there is no speed target.

## Rollback

The migration only adds tables. To roll back, stop the worker, revert the code, and leave the tables or drop them (`library_file_events`, `library_files`, `scan_jobs`, `library_roots`, in that order) after a database backup. No library file is ever modified, so the library itself needs no rollback.
