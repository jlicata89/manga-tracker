# Matching and calibration (MANGA-008)

Matching proposes a catalog release for a scanned CBZ file, shows its evidence, and decides whether the file needs review. It implements spec section 7. A raw score ranks candidates and is never a probability. Before a calibration has been demonstrated on held-out data, every fuzzy match goes to review.

Matching writes only its own tables and `audit_events`. It never writes a file, changes a catalog release, imports anything or touches manual ownership (`manual_tracking`).

## Modules

`packages/matching` (`@manga/matching`):

| File | Role |
|---|---|
| `normalize.ts` | Comparison keys: title keys (accents, punctuation, `&`, apostrophes), a looser romanization key (`ou`, `oo`, `uu`, leading articles), token similarity, and volume numbers (`Vol. 01`, `v1`, `001`, `1.5`, `1-3`) |
| `isbn.ts` | ISBN-13 and ISBN-10 validation, conversion and extraction from text. Only check-digit-valid ISBNs count as evidence; invalid ones are listed separately |
| `evidence.ts` | What a scanned file says about itself, with the source of every value: ComicInfo, filename, parent directory, or a user lock |
| `score.ts` | The transparent scorer: seven signals with the spec's provisional weights, per-feature evidence and conflicts |
| `decide.ts` | The hard gates and the decision |
| `calibration.ts` | The calibration model, held-out split, evaluation, interval and the demonstration requirements |
| `service.ts` | PostgreSQL: candidate retrieval, stored results, selections, locks, labels, settings and calibration runs |

`normalize.ts` to `calibration.ts` are pure, with no database, file or network access. `apps/api/matching.ts` serves the evidence API.

## Evidence

From the scanner's stored row (`library_files.comicinfo` and `path_evidence`):

- Titles: ComicInfo `Series` and the filename's series text. When both exist and do not resemble each other, the file's evidence is internally inconsistent, which is a title conflict.
- Number: ComicInfo `Number`, else `Volume` below 1000 (western comics use `Volume` for a series volume such as a year), and the filename's volume marker. Disagreeing sources are a number conflict. A chapter marker with no volume marks a chapter collection.
- ISBN: ComicInfo `GTIN` (v2.1), ISBNs written in `Notes` or `Web`, and filename tags. Two different valid ISBNs in one file are a conflict with every candidate, including one with no ISBN.
- Publisher: `Publisher`, and `Imprint` only when no publisher is named. A named publisher (or a lock) decides: an imprint that matches cannot hide a publisher that contradicts. Language: the primary subtag of `LanguageISO`.
- Edition words (omnibus, deluxe, collector's, box set, special edition) and format words (digital, print) from `Format`, `Series`, `Title` and the filename. "Variant cover" is not an edition.
- Year: ComicInfo `Year` and the filename's year tag, which is often the series' start year and is therefore weak.
- Context: `AlternateSeries`, `SeriesGroup` and the two nearest parent directories.

A field lock (`series`, `number`, `isbn`, `publisher`, `language`, `edition`, `format`) replaces every extracted value of that field. Locks live in `field_overrides`, so rescans and catalog refreshes never change them. An `edition` lock replaces only the edition words and a `format` lock only the format words: locking the edition keeps a file's "Digital" marker as evidence. An `edition` lock without an edition word asserts a standard edition.

The scanner keeps the value of a ComicInfo `GTIN` element in `comicinfo.identifiers`. For this, MANGA-008 raised `INSPECTOR_VERSION` to 2. The next scan of each root therefore hashes and inspects every file once, as a `full` scan would; later scans are incremental again.

## Candidates

Only reconciled scanner rows are matched. The scanner deletes an unreconciled row when it settles a move into an older row, so a match, lock or label on such a row could be lost. A request for one is refused with `409 file_not_reconciled` until a completed scan has reconciled it. Matching holds the file row `FOR SHARE` while it writes, so a scan cannot rewrite or delete the row underneath a decision.

For each file, the service collects candidate releases:

- always, whatever the cap below:
  - every release carrying one of the file's ISBNs;
  - the file's selected release;
  - releases the reviewer added by manual search (`includeReleaseIds`, at most 20 per request), kept in the stored match as `included_release_ids`;
- capped at 400 releases, best series first: the releases of the 50 series whose title, work title or aliases share the most whole words with the file's titles, with series targeted by an approved mapping for one of those titles ranked first.

The catalog's excluded releases (novels, conflicting classifications) are never candidates. A release counts as **authoritative** when it comes from a publisher adapter (`seven-seas`, `kodansha`, `viz-onix` and the other configured source ids) and has a source URL. Manual and fixture releases do not count.

The matcher checks contradictory listings for the same source, product and format. It compares ISBN, number, series identifier, publisher, edition and classification. Date disagreements alone do not change the identity gate. A newer clean observation supersedes the dispute for the fields it supplies. For optional ISBN and number the latest clean observation must explicitly confirm the catalog value. An omission can leave or bring the conflict back into review. Each distinct disagreement with the same citation appears once, even if multiple parser versions recorded it.

On upgrade, an unresolved identity dispute can invalidate the fingerprint of a stored match. A selection or rejection then returns `409 stale_evidence`. Run matching again and inspect the cited disagreements before deciding. The stored view is refreshed on rematch. A standalone match cannot satisfy the import-plan gate.

## Scoring

The policy version is `manga-008/provisional-2`. The conflict feature now includes unresolved publisher listing disputes. The new version separates training labels and calibration runs from the previous definition. Existing selections, labels and models remain in the database. The service uses only labels and demonstrated calibrations from the current policy. Each signal gives an agreement value in [0, 1]. Its contribution is weight × value, and the raw score is the sum of the contributions.

| Signal | Weight | Match | Conflict |
|---|---:|---|---|
| ISBN | 0.32 | The file's ISBN is the candidate's | A different ISBN; two ISBNs in the file |
| Title and aliases | 0.24 | Exact key 1.0, romanization variant 0.9, approved mapping 1.0; shared words at most 0.85 | No file title reaches 0.5; file titles disagree |
| Number | 0.18 | Same number or range; both unnumbered (one-shot) | Different number; chapter collection against a volume; file sources disagree |
| Publisher | 0.09 | Same publisher (word containment); a matching `Imprint` when no publisher is named | A different `Publisher` or locked publisher (an imprint alone is never a conflict) |
| Edition, format, language | 0.09 | Every stated aspect agrees; 0.5 when neither names a special edition | Language differs or is not English; format differs; an edition word the candidate lacks |
| Context | 0.05 | A directory or embedded series field names the series | None |
| Corroboration | 0.03 | ComicInfo year equals the release year (filename year 0.5) | None: dates are not identity |

The catalog holds no creator data yet, so corroboration compares years only. Each candidate also carries:

- source conflicts include recorded `release_identity_conflicts`, unresolved listing disputes and another release sharing its ISBN.
- its missing-field rate, the share of signals with no evidence.

## Hard gates

Every gate is evaluated for the top candidate, and each is tested on its own in `tests/matching.test.ts`.

| Gate | Passes when |
|---|---|
| `calibrated-confidence` | A demonstrated calibration is active and the candidate's calibrated confidence, at full precision, is at least the threshold |
| `candidate-margin` | A demonstrated calibration is active and the strongest alternative, the highest calibrated confidence among all other candidates (not the runner-up by raw score), is at most 1 − threshold |
| `no-isbn-conflict` | No ISBN conflict |
| `no-title-conflict` | No title conflict |
| `no-number-conflict` | No number conflict |
| `no-publisher-conflict` | No publisher conflict |
| `no-language-conflict` | No language conflict |
| `no-edition-conflict` | No edition or format conflict |
| `no-source-conflict` | No recorded identity conflict or unresolved listing dispute, and no other release with the same ISBN |
| `volume-identifiable` | The number signal matched (an explicit agreeing number, or both unnumbered) |
| `edition-identifiable` | The file states exactly the candidate's edition types: an omnibus or other special edition must be named by the file, and a standard edition must not be contradicted by an edition word. Series and number alone never identify a special edition (spec: "Volume/edition fully identifiable") |
| `archive-valid` | The archive inspected as valid |
| `not-duplicate` | No other present file has the same SHA-256, and no other file is already approved for this release |
| `path-valid` | The file is present (not unseen or missing) at a safe relative path |
| `authoritative-identity` | The release is authoritative, or a user-approved mapping links the file's title to its series |
| `import-plan-validated` | The import engine's dry-run of the metadata rewrite and destination passed |

A standalone match leaves `import-plan-validated` closed. The [MANGA-009 importer](importer.md) evaluates this gate only with a validated source, metadata proposal and collision-free destination. Automatic writes also require both opt-ins and an active calibration at the current threshold of at least 0.95. The importer excludes the exact-ISBN exception even if the scoring module has that option enabled.

## Decision

- `AUTO_APPROVED` by the **calibrated** rule: a demonstrated calibration is active and every gate passes.
- `AUTO_APPROVED` by the **exact-ISBN** rule, only when the owner has enabled it. Every one of these must hold:
  - the file carries exactly one valid ISBN and no invalid one;
  - it is the ISBN of an authoritative release that no other release shares;
  - the file states the same edition types as the candidate (none for a standard edition): an ISBN alone does not confirm an omnibus or special edition. The `edition-identifiable` gate applies the same requirement to the calibrated rule;
  - the candidate has no conflict of any kind;
  - every gate other than calibration and margin passes, including the agreeing volume number and the import plan.
- `NEEDS_REVIEW` otherwise, with every failed gate and the rule's refusal reason listed.

## Calibration

Labels (`match_labels`) come from review decisions. Each file has one label record per scoring-policy version, holding:

- the selected release, if any. A corrected selection replaces the earlier one, so a file never has two approved releases, and selecting a release removes it from the rejections;
- the explicitly rejected releases;
- the matcher's own candidates for the file, in raw-score order, with the features the scorer produced. This is the set the runtime would score without any reviewer input: it leaves out the selected release, releases added by manual search, and series mappings created by this file's own selections. The release a reviewer chose is only the outcome label, so a release the matcher never found makes the top candidate wrong (or, with no candidate at all, gives no evaluated decision); it is never evaluated as a candidate;
- whether the identity gates (the seven conflict gates, `volume-identifiable`, `edition-identifiable` and `authoritative-identity`) passed for the top candidate of that set;
- reporting groups: `omnibus`, `ambiguous` (a margin below 0.1), `no-isbn` and `one-shot`;
- the SHA-256 of the bytes the outcomes were reviewed on (`file_sha256`). Outcomes never carry over to other contents: after the file's bytes change, the next decision starts a new record with no selection and no rejections, so an approval of the old bytes never becomes a positive label for the new ones.

Only records of the current policy version are used. A file with a selection gives one training example per candidate: the selected release is right and every other candidate wrong. A file without one gives a wrong example for each rejected candidate only.

Fitting and evaluation:

- **Model**: logistic regression with L2 regularization, fitted by Newton's method. Its features are the raw score, the margin over the best other candidate, the missing-field rate, the number of conflicts and source quality. Features from correlated sources are not treated as independent evidence: the model learns their joint weight from labels.
- **Split**: deterministic, by hashing each file id with a seed, which is the scoring-policy version. A file therefore stays on the same side across runs, so rerunning cannot shop for a favorable held-out set, and the examples of one file never straddle training and held-out data. 30% of files are held out.
- **Evaluation** on held-out files only:
  - over candidate examples: ten reliability bins (mean predicted against observed rate), Brier score and expected calibration error;
  - over files: the decision the runtime would make, once per held-out file. The file is accepted when its identity gates passed, the top candidate's confidence is at least the threshold, and the strongest alternative's is at most 1 − threshold. An accepted file's outcome is verified when its top candidate was selected, another release was selected, or it was rejected. An accepted file without a verified outcome is `unverified`: it is never assumed right. The false-acceptance rate and its exact two-sided 95% Clopper-Pearson interval count every unverified acceptance as a false one. Reported: files with a known outcome, acceptances, false acceptances, unverified acceptances, the rate and interval, and false rejections;
  - per-group rates and intervals;
  - the list of false acceptances (file, release, confidence, groups), for error analysis.
- **Demonstrated** requires all of the following. These limits are fixed in code and no setting lowers them:
  - training data of at least 200 candidate examples, with at least 50 right and 50 wrong;
  - at least 100 held-out files with a known outcome, with at least 25 whose top candidate is right and 25 whose top candidate is wrong;
  - at least 60 held-out files accepted at the threshold with a verified outcome;
  - no held-out file accepted without a verified outcome (select or reject the top candidates of such files first);
  - the interval's upper bound no higher than 1 − threshold;
  - every group's observed false-acceptance rate within that bound;
  - expected calibration error at most 0.05.

Every run is stored in `calibration_runs`. A run takes effect only after an admin activates it, and only if it was demonstrated for the current policy version at the current threshold. Changing the threshold deactivates the active calibration, because its evaluation no longer applies. A calibration for another policy version is ignored.

## Settings

`matching_settings` holds:

- the threshold: default 0.95, allowed range (0.5, 1];
- the exact-ISBN rule: off by default;
- the active calibration.

Lowering the threshold, including back down to the default from a higher value, needs `confirmLowerThreshold` and a reason of at least 10 characters. The response warns when the threshold is below 0.95. Enabling the exact-ISBN rule needs `confirmExactIsbnRule` and a reason: this is the owner's approval. Every change is recorded in `audit_events` with before and after values.

## API

All endpoints are authenticated and restricted to the application origin, like the rest of `/api/v1`.

| Method and path | Purpose |
|---|---|
| `POST /library/files/:id/match` | Compute and store the file's match. Optional body `{includeReleaseIds}`: releases found by manual search, scored against the file and shown with their evidence |
| `GET /library/files/:id/match` | The stored match |
| `GET /library/matches?status=needs-review` | The review list (also `auto-approved`, `approved`) |
| `POST /library/files/:id/match/selection` | Approve a release or choose another. Body `{releaseId, revision}`, header `Idempotency-Key` |
| `POST /library/files/:id/match/rejections` | Label a candidate wrong. Body `{releaseId, revision}` |
| `PUT /library/files/:id/locks` | Set (`value`) or remove (`null`) a field lock, then rematch |
| `GET`, `PATCH /matching/settings` | Threshold, exact-ISBN rule, active calibration, warnings |
| `GET`, `POST /matching/calibrations` | List runs; run a calibration on the current labels |
| `POST /matching/calibrations/:id/activate` | Activate a demonstrated run |

The match response contains:

- the decision, the rule, the status and the revision;
- the policy version, the threshold and the calibration id;
- the explanation, the reasons and the gates;
- candidates ranked by raw score, each with its calibrated confidence (or null), release identity, per-feature evidence, conflicts, missing-field rate and source URLs (release, conflict and claim citations);
- the file's evidence and locks;
- `includedReleaseIds`, the releases added by manual search;
- `contentChanged`, true when the file's bytes changed after the match was computed;
- the manual selection, if any, with `current`: whether it was made on the file's current bytes.

Selections and rejections must quote the revision of the match the reviewer saw. A stale revision is refused with `409 stale_revision`. The decision is also bound to the evidence: every stored match keeps a SHA-256 fingerprint of the file row (path, size, mtime, hash, archive status, inspector version, ComicInfo, path evidence, presence), its locks, and the identity fields and cited source conflicts of every candidate, including releases added by manual search. A decision recomputes the fingerprint inside its transaction and is refused with `409 stale_evidence` when the file was replaced, a lock changed or a candidate was refreshed. Matching the file again shows the new evidence. After a catalog refresh, stored matches of affected files are therefore stale until they are matched again.

A decision may name only a release the reviewer was shown for that revision: one of the stored match's displayed candidates (the best ten, the selected release and releases added by manual search). A retrieved candidate ranked below the display cut is refused like any other unshown release, and is added the same way as a manual search result. A release found by manual search is first added with `POST /library/files/:id/match` and `includeReleaseIds`, which scores it, shows its evidence and puts it under the fingerprint; the selection then quotes that match's revision. Any other release is refused with `409 release_not_reviewed`. Decisions and locks keep the added releases; a plain rematch without `includeReleaseIds` drops them. An unknown file or release is `404 file_not_found` or `404 release_not_found`, checked before the idempotency key is claimed.

An approval is bound to the file's content. A selection stores the SHA-256 of the bytes it was made on (`file_match_selections.file_sha256`), and a file without a hash cannot be decided (`409 file_not_hashed`, for selections and rejections). When a rescan finds new bytes, the stored match reads as `needs-review` with `contentChanged: true` (also in the review list), before any rematch. Rematching keeps the selection on record with `current: false`, explains that it no longer approves the file, and leaves the status `needs-review` until the reviewer selects again on the new bytes. The selected release cannot be rejected while its selection is current (`409 selected_release`); once the selection is on other bytes, its release can be rejected like any other candidate. A selection or automatic approval of other bytes does not count against other files in the `not-duplicate` gate.

Idempotency keys live in `match_idempotency_keys` and are never deleted or overwritten. The key is claimed first, atomically, so a concurrent request with the same key waits for the first. Repeating a request with the same key returns the file's current stored match with `idempotent-replayed: true`. A key is refused with `409 idempotency_key_reused` for any other file or release, even after the selection has changed. A refused or failed request keeps no key.

A manual selection lives in `file_match_selections` and survives recomputation, catalog refreshes and rescans of unchanged bytes. Selecting a release also maps the file's title keys to the chosen series (`series_mappings`) for future similar files.

## Out of scope

Other packages handle the following work.

- import execution, staging and ComicInfo writes (MANGA-009);
- a review UI (MANGA-010);
- automatic matching after each scan;
- file-verified ownership.

Matching runs on request through the API and during stable inbox intake. An ordinary library scan remains read-only.

## Migration, operations and rollback

Migration `016_matching.sql` is additive: new tables only, plus one settings row. `INSPECTOR_VERSION` 2 makes the next scan of each root read every file once. Expect it to take about as long as a first scan.

For application rollback, stop the importer and preserve the database, including all matching tables and the audit trail now shared with imports. Restore compatible application images after taking a backup. See [import recovery](importer.md) before resuming work.

Rows written by inspector version 2 carry an extra `identifiers` key, which version 1 ignores. Version 1 re-inspects them anyway, because their version differs.
