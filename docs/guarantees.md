# Guarantees and limits

What liquid promises, the test that checks each promise, and the limits that qualify it. A promise with no test says
so. Tests are in `packages/<name>/tests/`. Run them with `bun test`.

## 1. A failed change leaves the app running

**Promise.** A new version is staged, its `apply` and optional `health()` run, its services' registrations are
replayed onto it, and only then is it switched in. If any step fails, the old version keeps running with its services,
registrations and state, the generation does not change, and the failure is journaled and listed. `health()` also runs on
every other start of a component: the first load, a process restart and a rollback. There is no old version to keep
there, so an unhealthy component is FAILED and what it provided is withdrawn.

| Checked by | Test |
|---|---|
| a version whose `apply` throws, or whose file does not import, keeps the old one ACTIVE | core `lifecycle.spec.ts:77`, `swap.spec.ts:11`, `swap.spec.ts:631` |
| a failed check after taking the handover leaves the old http serving routes and streams | core `swap.spec.ts:387` |
| a replay that throws on the new version rejects the swap; the old one keeps the service | core `registrations.spec.ts:43` |
| a swap waiting for a service that is not there is staged, and the old version serves meanwhile | core `swap.spec.ts:279`; cli `cli.spec.ts "shows a swap waiting for a missing service"` |
| a new provider that lacks a method a consumer's registration needs is rejected, and the old one keeps the registration | core `recovery.spec.ts:143` |
| a replacement that fails its check does not take the old version's routes, commands or running trials with it | http `http.spec.ts:177`; trials `trials.spec.ts "replacement rejected"`, `trials.spec.ts "replacement accepted"` |
| a helper that failed while being evaluated is evaluated again on the next load | core `recovery.spec.ts:124` |
| a PENDING component says what it is waiting for | core `recovery.spec.ts:168` |
| a second provider of a service is refused and the first keeps serving; a component may take over a host service, and the host's is back when it goes | core `duplicate-provider.spec.ts:30`, `:49`; `capabilities.spec.ts:60`, `:70` |
| an async effect that rejects before the version is live (during `apply` or `health()`) fails it; after that it is journaled as `effect-failed`; the process does not exit | core `async-effect.spec.ts:35`, `:76` |
| a component that reports unhealthy on its first load does not go live, and what it provided is withdrawn; a check that throws counts as unhealthy, a slow one is waited for | core `robust.spec.ts "a component that reports unhealthy does not go live"`, `robust.spec.ts "a check that throws counts as unhealthy"` |
| a failed first load, or a takeover that cannot take a consumer's registration, leaves the host's service and its consumers running | core `capabilities.spec.ts "a failed first load that takes a host service over"`, `capabilities.spec.ts "a takeover of a host service"` |
| a failed replacement keeps the old version's panel | ui `panels.spec.ts "a failed replacement keeps the old panel"` |

**Limits.** `ctx.previous` is borrowed: a new version that changes the handed-over state during `apply` and then fails
leaves the old version running on the changed state (`@liquid/http` shows the safe pattern: take state over only in
the old version's disposer). A health check that fails for a passing reason (a database that is briefly down) leaves the
component FAILED until it is loaded again (a process restart loads it again). On a first load the service is visible
while the check runs, so a consumer can start on it before it is withdrawn. A component that crashes or hangs the whole
process (an infinite loop, `process.exit`) takes everything down: in-process code is not isolated. Section 3 covers
getting back after a crash.

## 2. Running things keep running across a swap

**Promise.** Consumers of a swapped service are not restarted: they keep their handles, and their registrations move to
the new provider. Work in flight finishes on the old version; the new version's tasks wait for it, up to a bound
(default 5 s), after which both run side by side. Open connections can be handed to the new version. A call to a service
that returned a promise counts as work of the version that got it: that version's effects are not undone until the call
settles. `ctx.signal` still aborts at once.

A service the new version no longer provides is released at the switch: the components that inject it go PENDING, or
start on the host's value when the host gave one. A service provided late (after an `await`, or from a timer) starts the
components waiting for it and completes staged swaps. A failed version is not asked for a handover.

An unload, and the sweep of a stop, share one drain bound D (5 s by default) over all the components they take down.
Once it has passed, each component still gets one short grace g (the smaller of 250 ms and D/10) for the rest of its
cleanup. N components take at most D + N·g to unload and 2D + N·g to stop. A version that has been torn down can make no
new registrations.

| Checked by | Test |
|---|---|
| a provider swapped during in-flight async work: the work finishes, the consumer is not restarted | core `swap.spec.ts:101` |
| a cursor-backed dispatcher swapped under load delivers every item exactly once | core `swap.spec.ts:37` |
| http swapped under load: no request fails; an SSE client keeps its connection, port and token | core `swap.spec.ts:158`, `swap.spec.ts:315` |
| `load()` returns at the switch while the old version drains | core `swap.spec.ts:250` |
| the drain is bounded, and work that ends after the bound still reaches its consumers | core `drain.spec.ts:23`, `:48`, `:67` |
| stop and unload share one drain bound, plus one short grace per component; stop waits for the operation in flight, and nothing loads or commits after it; a discarded version's late work cannot re-point a service; stop tears down consumers first | core `lifecycle-stop.spec.ts:40`, `:119`, `:148`, `:244` |
| several hanging components do not add up their bounds, and a clean disposer after a hung task still runs | core `lifecycle-stop.spec.ts "no longer than one drain bound"`, `lifecycle-stop.spec.ts "shares one drain bound"`, `lifecycle-stop.spec.ts "still gets its grace"` |
| a version that was torn down cannot register | core `lifecycle-stop.spec.ts "a registration through an injected handle throws"`, `lifecycle-stop.spec.ts "made reentrantly"` |
| a dropped service is released at the switch | core `swap.spec.ts "drops a service leaves its consumer PENDING"`, `swap.spec.ts "drops a host-backed service"` |
| a service provided late starts what waits for it | core `lifecycle.spec.ts "from a timer after its load returns"`, `swap.spec.ts "later completes a staged swap"` |
| an effect whose cleanup never settles is cut at the same bound | core `recovery.spec.ts:102` |
| a version's tasks finish before its effects are undone; `ctx.signal` aborts first so a task can stop, and one that ignores it is cut at the bound | core `teardown-order.spec.ts:35`, `:59`, `:85` |
| a call in flight finishes on the old version before its effects are undone, on a swap and on an unload; a call that never ends is cut at the bound; a failing call still rejects | core `robust.spec.ts "the call finishes on the old version"`, `robust.spec.ts "an unload waits for it too"`, `robust.spec.ts "a failing call still rejects"` |

**Limits.** In-memory state that a component does not hand over is lost on a swap (keep it on disk or pass it with
`handover`). After the drain bound, old and new tasks can run at once. When a *consumer* reloads, its registrations
are made again and go to the end of any ordered list. There is no versioning of stored data: a new version that reads
an old file format must handle it itself. Each swap keeps the old module in memory, about the size of its file (a module
cannot be unloaded once imported); a restart frees it. Only calls made through an injected handle that return a plain
promise (from this or another realm) are waited for. Streams and async iterators, methods of objects a service returned, and Promise subclasses are
not covered. After a swap the old version drains without a bound,
so a call that never settles keeps its effects in place.

## 3. Every change is recorded and can be undone

**Promise.** Every change that switches something commits a numbered generation, with a content-addressed snapshot of
each component file, and of the local code files it imports, under `<dir>/objects`. A restart loads the current
generation. Rollback brings back any earlier one, from its snapshots, even if the source files have since changed. The
journal records every attempt, failed ones too. The change has already happened when it is journaled, so a journal that
cannot be written is reported on stderr and does not undo it.

A generation records each component's config. A load without a config keeps the one the component has (or that of a
version still waiting staged); null takes it away. A config must survive JSON unchanged: a function, a `Date`, `NaN` or a
cycle is refused with its path (`config.a.b`) before anything is touched. The core keeps its own copy and gives `apply`
another, so a component that changes its config changes nothing recorded.

A rollback is all or nothing. A missing component snapshot is found before anything is touched. If a component of the
target does not start, what ran before is brought back, no generation is made and the call rejects. Components that had
failed in the target generation, or are failing now, do not block it. A component recorded as failed with no snapshot
stays FAILED on a restart or rollback, even if its file loads by then. A change that is undone also brings back the staged
swaps and the `lastError` there were.

A generation that kills the process within 10 s (`stableAfterMs`), twice in a row, is given up at the next start for the
last generation that ran that long. That is a new generation with op `recover`, journaled and printed. A clean stop
never counts. `liquid core generations|rollback N --offline` work without a running core.

Generation files, `current` and snapshots are flushed to disk (fsync) before they count. If `current` or its generation
file is damaged, the start uses the newest readable generation (before the damaged one, if its number is known) and
commits a `recover` generation. With none readable the start is refused and the files are left alone.

| Checked by | Test |
|---|---|
| rollback restores an earlier version from its snapshot, even when the source file is now garbage | core `generations.spec.ts:11`, `snapshot.spec.ts:13` |
| a restart restores the same set, failed components included | core `lifecycle.spec.ts:125` |
| rollback from the versions panel commits a rollback generation; an unknown generation is refused | ui `panels.spec.ts:118`, `:134` |
| snapshots rewrite only real imports, and import.meta still describes the original file | core `snapshot.spec.ts:32`, `:50`, `:60` |
| an edited helper is seen on reload, and rollback and restart run the helper the generation recorded | core `snapshot.spec.ts:83`, `:96`, `:113`, `:141` |
| a rollback discards staged swaps, so a later load cannot undo it | core `recovery.spec.ts:38` |
| a change whose generation cannot be written is undone, and a restart matches what runs | core `recovery.spec.ts:68` |
| a load without a config keeps the component's, null takes it away, staged and failed loads keep it, and rollback restores the recorded one | core `robust.spec.ts "a load without a config keeps the component's"`, `robust.spec.ts "it is kept through a load that fails to import"` |
| a rollback that cannot complete changes nothing and makes no generation; a missing snapshot is found first; a component already failed in the target does not block; a staged swap is still waiting afterwards | core `robust.spec.ts "a component of the target that cannot start"`, `robust.spec.ts "a missing snapshot is found"`, `robust.spec.ts "had already failed in the target generation"`, `robust.spec.ts "still waiting after a rollback was undone"` |
| after two early crashes the next start goes back to the last generation that ran; a load that kills the process while starting is never recorded; clean stops never count | core `robust.spec.ts "after two crashes on the same change"`, `robust.spec.ts "dies while it is being started"`, `robust.spec.ts "clean stops never count"` |
| a config JSON would change is refused; the recorded one cannot be changed by the component | core `lifecycle.spec.ts "a config JSON would change is rejected"`, `lifecycle.spec.ts "a rejected swap that mutates its config"` |
| a write that fails partway leaves the generation, the crash count and what runs in agreement | core `recovery.spec.ts "a commit that fails before current is moved"`, `recovery.spec.ts "a kill after current names a new generation"`, `recovery.spec.ts "while flushing the directory"` |
| a journal or `core.json` that cannot be written does not fail a change; a torn last line does not swallow the next | core `recovery.spec.ts "a journal that cannot be written"`, `recovery.spec.ts "a core.json mirror"`, `recovery.spec.ts "a torn last journal line"` |
| a failed component without a snapshot stays FAILED; an undone change keeps staged swaps | core `recovery.spec.ts "stays FAILED after a restart"`, `recovery.spec.ts "keeps staged swaps and lastError"` |
| generations can be listed and rolled back with no core running, and not while one runs | core `robust.spec.ts "rollbackOffline goes back without a running core"`; cli `cli.spec.ts "lists and rolls back a stopped core"`, `cli.spec.ts "takes --offline before the number"`, `cli.spec.ts "refuses while a core is running"` |
| a damaged `current` or generation file does not stop a start; with no readable generation the start is refused | core `robust.spec.ts "starts from the newest readable generation"`, `robust.spec.ts "no readable generation at all"` |

**Limits.** A snapshot pins relative imports of code files, recursively; packages, non-code files and the edge that closes an import cycle are read from disk. Data files are not part of a
generation: rollback brings back code and config, not the posts or state written since. A rollback that completes
discards swaps that were still staged; one that is undone keeps them.

A missing helper snapshot is found only when its component loads, and the rollback is then undone. Components that an
undone rollback removed and brought back were restarted, so their in-memory state is lost. If bringing them back also
fails, the error says so. An offline rollback runs no component, so it cannot tell whether they start.

A component that crashes later than 10 s after a change is not detected. Any other end within that time counts, a kill
included. Nothing restarts the process itself (use a supervisor). Without an earlier generation that ran that long there
is nothing to go back to. The journal is not flushed to disk, and a snapshot whose content is damaged is not detected
as such.

## 4. A change can be tried before it goes live

**Promise.** A trial forks the running system into a separate folder, runs it in a bwrap sandbox with the candidate
loaded, and scores it with a metric pinned (copied and hashed) when the trial was created. Only a passing trial can be
promoted, and the promotion is an ordinary load whose generation names the trial.

A candidate, and each file given as `replace`, is copied together with the local code files it imports, so generations
pin them. `promote` loads
a copy that the sandbox cannot write. A promoted candidate keeps the component's config, and ran with it in the trial.
A candidate is scored only while it is the version running in the trial, and a load, an eval and a promotion of one
trial take turns.

| Checked by | Test |
|---|---|
| writes and loaded candidates in a trial change nothing live | trials `trials.spec.ts "fork isolation"` |
| a good candidate passes, a bad one fails with score < 1 | trials `trials.spec.ts "scoring"` |
| a hostile candidate's escape attempts are blocked, and the metric still matches | trials `trials.spec.ts "hostile"` |
| a tampered metric copy makes evaluation refuse | trials `trials.spec.ts "tamper"` |
| a passing trial is promoted live; a failing one is refused | trials `trials.spec.ts "promotion"` |
| budgets: too many trials, or a trial past its time, are refused or ended | trials `trials.spec.ts "budget"` |
| a component can be replaced in the fork, and the replacement is pinned | core `fork.spec.ts "snapshots the replacement"`, `fork.spec.ts:36` |
| a component keeps its config in the trial and after promotion | trials `trials.spec.ts "keeps its config in the trial and after promotion"` |
| a promoted candidate keeps the helper it was tried with, after an edit and a restart | trials `trials.spec.ts "keeps the helper it was tried with"` |
| what goes live is what was handed in, whatever the sandbox writes over its copy | trials `trials.spec.ts "what goes live is what was handed in"` |
| a candidate the live system can only stage (it lacks a service) is not reported as promoted | trials `trials.spec.ts "can only stage is not reported"` |
| a pipe or a device handed in as a candidate or helper is not read | trials `trials.spec.ts "special files"` |
| links and directories planted in the box are not followed to the live core or its files | trials `trials.spec.ts "a directory at the copy"`, `trials.spec.ts "in place of the trial"` |
| a candidate the trial did not take is not scored; a load during an eval waits for it | trials `trials.spec.ts "a candidate the trial did not take is not scored"`, `trials.spec.ts "a load during an eval waits for it"` |
| a discard cannot overtake a promotion in progress | trials `trials.spec.ts "31. promote and discard"`, `trials.spec.ts "32. promote window"` |
| the live directory is masked when it is reached through a link | trials `trials.spec.ts "24. symlink data dir"`, `trials.spec.ts "25. symlink project root"` |
| a trial cannot redirect the host's requests, or answer with more than 16 MB | trials `trials.spec.ts "27. redirect"`, `trials.spec.ts "28. response limit"` |

**Limits.** **A trial does not judge a hostile candidate.** The candidate runs in the process that answers for the trial,
so it can fake what the trial reports as loaded, and what the metric sees. The sandbox keeps it from the live system
until it is promoted; then it runs live with full access. Read a candidate before you promote it.

A trial copies only the data files components declare (`forkFiles`). A trial of a swarm whose members call
a real model needs network access, which the sandbox denies by default, so such a trial scores 0 unless the runtime is
replaced with a mock (`replace`) or network is allowed. The sandbox is bwrap on Linux only. A candidate's pinning has the
limits of a snapshot (section 3): packages, non-code files and the edge that closes an import cycle are read from disk.

## 5. Agents get scoped access

**Promise.** Over HTTP every route needs a token, except GET and HEAD under `/` and `/public/*`, and a route without a
declared scope accepts only the owner's. Revoking a token takes effect at once, open event streams included.
Member tokens carry scopes (`read`, `post`, `trial`) and can be bound to one identity; none of these scopes can load,
unload or roll back code, or promote a trial. A `trial` token may pick a metric only from the folders the trials config
names (`metrics`), and candidate and `replace` files only from its `sources`, the local code files they import included.
No one may use a file from the live directory for any of these. A sandboxed member cannot read the owner's control file, token file,
control socket or trial metrics.

| Checked by | Test |
|---|---|
| default deny; read only observes; post writes; trial creates and evaluates but cannot promote; none changes the system | http `tokens.spec.ts:95`, `:112` |
| a token bound to one identity cannot act as another | http `tokens.spec.ts:153` |
| secrets are shown once and stored hashed; a revoked token gets 401 | http `tokens.spec.ts:168` |
| a write under `/public/*` needs a token and its scope; revoking a token closes its event streams | http `http.spec.ts:326`, `:341`, `:356` |
| a trial token cannot pick a metric outside `metrics`, or a candidate outside `sources`; a link planted in the box is not followed | trials `trials.spec.ts "when the trials config names no metrics folder"`, `trials.spec.ts "with the metric folder in the trials config"`, `trials.spec.ts "a trial token loads and replaces only from the sources"`, `trials.spec.ts "symlink"` |
| a trial token cannot bring in a helper from outside the sources | trials `trials.spec.ts "cannot bring a helper from outside the sources"`, `trials.spec.ts "30. replacement imports"` |
| a metric inside the live directory is refused, for the owner too | trials `trials.spec.ts "26. metrics"` |
| only the server's own origin may call it; `?token=` works only for the event stream | http `http.spec.ts:150`, `:214` |

**Limits.** Tokens limit HTTP only. The control socket `core.sock` is unauthenticated owner access, protected by the
data folder's `0700` permissions and by sandbox masks. A metric runs in the live process, so the `metrics` folders must
not be writable by agents. The `sources` check on imports covers relative imports of code files only: a candidate can
name a package, an absolute path or a non-code file outside them, and a promoted candidate runs live with it. Read a
candidate before you promote it. Components run in-process with full OS access whatever they
declare in `inject`; untrusted code must run in a sandboxed process.

## 6. The core can always be reached

**Promise.** The control socket is served by the core itself, not by a component, so `liquid core list|load|unload|
rollback|stop` works when components are broken. A stale socket from a crashed run is replaced at start. When the
process does not stay up, `generations` and `rollback N` work with `--offline` (section 3).

| Checked by | Test |
|---|---|
| list, load, unload and stop through the socket | core `lifecycle.spec.ts:171` |
| a stale socket file is replaced | core `lifecycle.spec.ts:198` |
| a second core on the same data folder is refused (`core.lock`); a lock left by a crashed core is not | core `lock.spec.ts:31`, `:44`, `:52`, `:63` |
| with no core to reach, the error names the `--offline` command; after crashes an offline rollback brings the system back | cli `cli.spec.ts "points to --offline when no core is reachable"`, `cli.spec.ts "recovers from a component that exits the process"` |

**Limits.** Tested with http broken, not with every component broken at once. A component that blocks the event loop
blocks the socket too, since both run in one process. If a core crashes and two start at the same moment, both can
replace its lock; a lock is only checked by pid, so a reused pid also blocks a start until the file is removed.

## Known gaps

- dependency cycles are not detected, because a PENDING component never ran, so what it would provide is unknown.

## Not tested

- Nothing tests a component that hangs the whole process (section 1's limit), because nothing contains it.
- No test cuts the power, so the flush to disk (section 3) is checked by reading the code only.
- `health()` is tested on a first load and on a swap, not on a process restart or a rollback.
