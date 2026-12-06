# Declared heavy runs

The accepted load design (INF-1621 piece 2) puts heavy programs in one admission line on the computer that runs them.
It does not put crewmates in a load queue or change task placement.
The caller runs work directly only when it knows before launch that the whole run needs little CPU and memory.
For heavy or possibly heavy work, the caller judges and declares the entire run's processor and memory needs before launch, independent of process count; the app neither estimates a request nor enforces a running process's use.
`LoadLine` (`src/core/placed/loadLine.ts`) is the one writer of declarations, admission and saved group ownership on each computer.
The home owns its local line and each work computer owns its own line.

## Asking and running

The task's `infinitary-load-axi` command uses the existing task command channel ([AXI commands](axi-commands.md)).
A bare invocation reads only that task's declared runs.
`infinitary-load-axi run --processors <number> --memory-mib <number> -- <program> [arguments]` declares positive processor equivalents and memory in MiB, then waits for admission.
The launcher starts its waiting child in a native process group before asking, and the app verifies that group's live process identity.
The caller's program and arguments stay in that shell, never crossing the task channel.
After fresh admission the group leader becomes a small native supervisor, which creates the payload once in the same group with inherited input, output, error, environment, arguments and working directory.
The supervisor forwards termination and interrupt signals, waits for the payload and returns its exit status; it never stops a payload for load or a missing receipt.
It exports the inherited hold before payload creation; verified nesting execs in that same group without creating another supervisor or changing its startup charge.
A shell asynchronous payload would inherit ignored interrupt handling, so `scripts/load-supervisor.c` owns fork, signal forwarding and waiting instead.
The build compiles this helper for both Mac chips or the current Linux architecture, following the existing native git-launcher pattern, and ships it outside the archive in `load-bin`; Windows builds none ("On Windows").
Disposable native checks use the same compiled helper.
The waiting wrapper prints line facts on standard error, leaving the admitted program's standard output intact.
They include `waitedMinutes`, the whole minutes since the run joined the line; the wrapper prints the whole answer again only when the rest of it changes, and otherwise one `waitedMinutes` line at each fifth minute, so a long quiet wait still says how long it has waited.
When a run that waited starts, the wrapper prints one `state: running` line naming the whole minutes it waited, counted to its admission, before the program starts, so a crewmate reading the last line never takes a started run for one still waiting; a run admitted at its first claim prints nothing of the line's.
Claim requests bypass the shell's kept-answer mechanism; the waiting wrapper is itself the shell job.
Waiting is cheap, so a long line leaves the processors it waits for (INF-8835): the app answers a claim itself, with no command process ([AXI commands](axi-commands.md), "The command process").
A run's first claim answers at once, so the wrapper shows where it waits.
The line keeps each later claim from a waiting run until that run starts, leaves, or changes its place or reason, or for `CLAIM_HOLD_MS` (30 seconds), then answers; the wrapper asks again after the existing two-second cadence.
A start is still told only from a fresh identity check made when the claim answers, never from the wait itself.
A claim on an unverified caller, answered with `reason: unavailable`, is not kept: it asks again on the cadence.
A claim verifies its caller from the sampler's newest process table when that table is fresh and lists the caller, and lists the process table itself only for a caller the sampler has not seen yet, such as a wrapper that just started.
A claim that reaches its one-minute deadline, or that the app stops answering because the task's key was revoked or the app quits, answers with the typed `CLAIM_UNAVAILABLE` outcome and the same reading cadence.
A transport timeout on a claim carries that outcome too; a first transport timeout has already waited out its bound, and later attempts reuse the last cadence received.
The wrapper keeps the same process group and declaration and asks again, without a limit on how long it can remain queued.
The wrapper waits inside the caller's shell command, so a shell that stops a command after a time limit counts the wait against it.
The served words tell a crewmate to give a heavy run the longest limit its shell allows.
A Pi crewmate's background commands have no time limit.
A Claude crewmate's client counts a command's own limit from its start and stops the whole process tree when it passes, so every Claude coding session raises the longest limit a command may ask for to 3 days ([Claude client](claude-client.md), "The crewmate on Claude").
A lost claim reply may finish on the host later, but neither that reply nor a remembered admission starts the program: the wrapper still requires its own fresh successful admission answer.
Admission recovery applies only before payload creation, never to a payload launch or another command's effects; invalid requests, revoked keys, lost channels and owner refusals still end the waiting wrapper.
If a later process-table reading is unavailable, a previously verified caller with the same task, group and declaration keeps waiting in its existing place instead of treating the missing reading as proof it ended.
The reply grants no execution until a fresh reading verifies the caller, even if capacity has already admitted its saved hold; that reservation remains counted in the meantime.
Any other claim on an unavailable reading, a first claim, a changed declaration or a nested claim, answers a wait with no hold and the reading cadence: the reading proves nothing about the caller, so the wrapper asks again and nothing is held or started until a readable table checks it.
A process-table read can run out its time limit while the computer is busy, such as while simulators boot.
A caller absent from a readable table, and a changed declaration or an unverified nested claim on a readable one, still refuse.

A nested wrapper carries `INFINITARY_LOAD_HOLD` and reuses the outer declaration only when the app verifies the same task and process group.
A nested demand larger than the outer declaration refuses before starting its program, naming both declarations and the processors and MiB the outer run must declare at least.
A disconnected or revoked command cannot start a new program; a living, already admitted group keeps its memory growth reservation and any unconfirmed processor startup charge.
An app restart refuses the old command keys, but restores the reservations of living groups before admitting new work.

## Launch receipts

After creating the payload, the supervisor starts a same-group receipt worker with no caller streams.
The receipt names only task-bound hold, supervisor PID and durable birth identity, plus payload PID and birth identity; the command, arguments and environment stay local.
LoadLine verifies live group membership and both identities, rejects exited payloads, and saves the launch identity before acknowledging it.
Receipt birth stamps use Linux start ticks or a targeted UTC Mac reading, independent of the payload shell's timezone; existing saved group birth fields keep their original format.
Repeated exact receipts are idempotent; a different payload, changed identity, ended hold, revoked grant or failed store cannot clear a startup charge.
The native supervisor retains an exited payload's PID until receipt pursuit stops, preventing reuse during that handoff.
An interrupted receipt operation returns `RECEIPT_UNAVAILABLE`, separate from `CLAIM_UNAVAILABLE`.
Only that receipt repeats after launch, never admission or payload creation.
The worker stops on payload exit and cancels its pending transport or cadence wait; an unverified short-lived payload leaves the startup charge while its group remains.
Both operations carry stable operation identities and clear the shell cap and shell ID, avoiding unrelated kept answers without changing command or transport bounds.
A timeout is an unknown outcome, not evidence that the host did nothing.

## Capacity and pressure

Admission consumes the existing completed resource sample, not another CPU sampling loop.
The observation's age starts before sampling and must remain within the existing freshness allowance.
Missing or stale readings admit nothing.
The shared `resourceCapacity` owner retains the existing placement margins: 80 percent of observed idle processor capacity, and available memory minus the greater of 512 MiB or 10 percent of installed memory.
With no admitted run, the first waiting request starts when its memory declaration is at most installed memory less that same memory margin, regardless of processor load or today's available memory (INF-1685 and INF-2165, direction A).
It still needs a fresh reading with a memory figure and normal pressure.
A claim that declares more memory than that, read from a fresh reading, can never start, so the line refuses it at once with words naming the most it may declare in MiB, unless a recorded override passes its task (INF-6381).
A waiting run that can never fit, such as one saved before this rule or claimed without a fresh reading, leaves the line at the next fresh reading, and its next claim is refused.
Further requests need 80 percent of whole-computer observed idle processors, minus the full processor declarations of admitted starts not yet covered by a qualifying aggregate interval.
There is no admitted-group CPU add-back or persistent maximum-of-declared-and-measured charge after coverage.
Each admission spends and durably saves its startup declaration before answering, including repeated claims, observation callbacks, timer passes and reconsideration.
The sampler supplies the actual aggregate CPU interval endpoints and sampler lifetime locally, independently of its process window and the callback's request-start time.
An interval must begin strictly after the host verifies launch; a larger sample number, a reused endpoint or a process-window duration is not sufficient.
Duplicate, out-of-order or retired-lifetime intervals cannot advance coverage or refresh capacity.
A new sampler lifetime requires new coverage; missing per-group CPU counters alone do not defeat trustworthy aggregate readings.
Until coverage the full startup declaration remains, even when aggregate use already includes some startup work.
A covered living group still counts as admitted for the no-admitted-run exception.
Later processor bursts may slow running work; admission neither predicts them nor stops existing work.
Memory counts each admitted run once (INF-2165).
The available-memory reading already lacks a running group's resident memory, so the line adds that measured resident memory back to the headroom and then reserves the larger of the run's declared and resident memory.
Resident memory comes from the same process-table reading and needs no processor window.
A run with no measured memory reserves its declaration with nothing added back.
Memory a run uses outside its own processes' resident memory, such as a local model server running in another process group or GPU-only buffers, is in the reading but not in the group's measurement (INF-7518).
So the line remembers, when it first sees each run running with a readable process table, the memory counted as used outside every held group, and credits growth in that figure back to running runs, each up to its declaration less its resident memory.
Runs take that credit newest first, each only from growth since its own start that newer runs did not take, so no growth is credited twice; without a process table there is no credit.
Growth from programs outside the line can be taken for a run's declared memory, but never beyond the declarations of the runs running.
This memory starts again at a restart: a restored run's credit counts from its first reading after it.
This is admission accounting, not a prediction or a promise of physical isolation.
Runs start in arrival order, with one bounded exception (INF-6381, the captain's 10 minutes).
While the run first in line does not fit, a later run that fits the measured room beside the running runs may start ahead of it, during the first `PASSING_WINDOW_MS` (10 minutes) after that run became first in line.
After the window nothing passes until the first in line starts, so it waits at most the window plus the passing runs' lengths.
A passing run never starts through the no-admitted-run exception, which belongs to the first in line.
The window lives in memory: a run first in line restored after a restart counts as past its window, so a restart never lengthens its wait.
A macOS warning or critical pressure reading suspends new admissions, passing ones included; normal pressure and fresh capacity allow the same line to advance.
The resource-pressure Activity and first-mate wake carry the [file change service footprint](fseventsd.md) separately from resident memory when the Mac reports it.
Each memory warning is one thing with an ID: memory, the computer, and when the warning began on the home's clock (`memory-warning:<computer or home>:<began, ms>`).
A warning opens only on sustained pressure, the captain's numbers (INF-8213): a computer with no open warning opens one at a fresh warning or critical reading that comes at least 2 minutes after the first high reading of its stretch, or at a fresh critical reading at least 1 minute after the stretch's first critical one.
A stretch is the fresh warning and critical readings since the last fresh normal one; missing or stale readings neither end nor extend it.
The warning began at the stretch's first high reading, which gives its ID and the wake's since, and the wake says pressure has held since then; it is critical only when critical readings held their minute.
A stretch that has not opened lives in memory, so a restart starts it over.
On opening, the home writes one Activity line and queues one first-mate wake whose once-name is the ID (`src/core/placed/resourcePressure.ts`).
While it is open, later readings tell nothing: not a newly seen task, not new process use, not a newly recorded close report, not byte counts, not a flip to normal and back, not a restart.
The one exception is its first turn to critical: a fresh critical reading at least 1 minute after the first critical reading since the last normal one writes one more line and queues one more wake under the same ID (`<id>:critical`).
A warning ends when the computer reads normal after 30 minutes without a warning or critical reading, the captain's number; the check runs on each reading, and missing or stale readings never count as normal.
Its end queues one first-mate wake that asks for no card (`memory-warning-ended`, once-name `memory-clear:<computer or home>:<began, ms>`) and writes one Activity line without the warning tone.
A line is written only when its wake was queued, so a restart cannot repeat one.
Open warnings and their ends are read back from the inbox's once-names after a restart, and an open warning's quiet stretch starts again at the restart, since not knowing is not recovery.
The line names unresolved leftovers recorded at finished tasks' closes on that computer, when present, with current use explicitly unknown; otherwise it names the largest measured open-task share or the programs not linked to open tasks.
If macOS reports that fseventsd exceeds 1 GB, the line names that measured footprint in place of the generic unlinked-program attribution, while retaining any recorded leftovers or measured open-task share.
The wake keeps every measured task share separate from the recorded close outcomes.
It also carries what finished tasks left on that computer, when the list names anything (`docs/leftover-programs.md`, "What a close leaves").
When a finished task's run still counts as running in a computer's line while another run waits there, the first mate hears it once for that run (`line-blocked`, `LineBlocked` in `src/core/placed/leftBehindNotices.ts`), with the same list; this reads the line facts the resource feed already carries and stops nothing.
It tells only once that computer's own list names the run, which it does only after the task's close has finished its own cleanup there; a list that cannot be read, or a computer without the list, tells nothing.
A fresh line reading with a run still waiting after 30 minutes queues a first-mate wake (`line-wait`).
The home remembers the wake by computer and hold ID, including across restarts.
It names the run's declaration, wait, place and reason, the waiting computer's fresh sampled processor and memory room when known, and the running holds with their task state, declarations and time since admission when known.
It also names other computers that take work, have a fresh empty line, have no reported pressure that blocks admission, and whose fresh processor and memory room fit the declaration.
After checking where the task can move, the notice rereads the line and room.
If the run is no longer known to be waiting, the notice keeps the observed wait but omits sampled room and offers no move.
The first mate offers one card only when a computer with room also passes the task’s move checks; only the captain's choice can request a move.
With no such computer the first mate shows no card unless a run holding the line looks stuck.
The notice stops no work and changes no automatic placement.

No memory pressure change kills, pauses, slows or moves a running program.
The disk floor below is independent of memory pressure.
With Computer cleanup enabled, on a memory warning or a finished-task line blockage, the first mate offers a read-only cleanup look on the reporting computer before spending the captain’s plan’s allowance, and starts it only on yes.
The runbook owns that procedure, not the pressure wake: disabling it withdraws the offer guidance and the skill for new looks, without cancelling running conversations or suppressing the pressure facts.
It starts off on a fresh install (`docs/runbooks.md`, "Built-ins"), so there a warning still writes its Activity line and wakes the first mate with the same facts, and the first mate has no cleanup look to offer.
It offers at most one card per warning ID and reuses an open offer or look there; after an answer, a new offer needs a new warning ID, and a warning's end takes down an offer nobody answered.
The no-project look follows the bundled `computer-cleanup` skill: measured ownership, one card of finished-task leftovers and unowned programs with stopping costs, and only explicit picks stopped after identity checks.
Open tasks and CI are named, never offered; unowned programs are never recommended.
Recorded close outcomes are leads, never proof of current liveness, ownership or memory use.
The registered soft hold `load-line` passes only through the existing recorded captain override; the command has no bypass flag.

### A disk filling

When a disk reading is ready, the resource sampler adds free and total space on the distinct volumes that hold the app's data, work and task folders.
While the crew and resource views are idle, the home asks for disk facts alone every five seconds, including on paired computers that support the disk-only order.
The disk watch terminates stalled discovery processes and reuses their slots after they exit; previously readable roots retain separate slots.
A volume is filling when both the five-minute and one-minute rates would fill it within two hours and at least 1 GiB disappeared in five minutes.
A volume under 20 GiB is low even when it is steady.
A missing reading is unknown, not clear.
Rate and diagnosis history follow the mounted filesystem when a different work folder supplies its reading; an undelivered warning keeps its original cleanup location.
While filling or low and falling, the computer compares open regular files every 30 seconds and uses the same process owners as the memory reading.
It sends the task and root-relative file, program, size, growth and whether the writer also has it open to read.
For an unowned writer, it sends only its program and growth.
When open files explain less than half the fall, the computer compares its open tasks' temporary, evidence and working-copy folders a minute apart, with a time limit per task.
The comparison uses allocated bytes where available; on Windows, logical folder growth is only a lead.
Windows uses the folder comparison without reading open files.
The home records one Activity warning and wakes the first mate once per episode, including across a restart.
If it confirms a new open task’s file writer later, the home sends one internal steer request under the same warning, without an Activity line or another card allowance.
After 30 minutes of clear disk readings it wakes the first mate once to withdraw an unanswered offer, without asking for a card.
A fresh CPU and memory reply without disk facts does not count as a disk reading or break the quiet stretch by itself; a failed, incomplete or interrupted disk stream still resets the stretch.
The first mate steers an available crewmate when its task owns the writer and shows a card only when no task owns it, the data is needed, or no crewmate can act.
For an unowned writer or a low disk with no identified writer, it offers the disk look while Computer cleanup is on.
The captain’s yes authorizes a read-only look on the reporting computer and affected volume, not removal.
The warning itself neither stops a program nor deletes a file.
Starting and placing work and the heavy-run line do not depend on disk readings.

On a Mac, the computer checks open writers every 15 seconds while free space falls below the 10 GiB floor, even when a helper loses its link to the home.
A Linux computer pauses nothing: a program there can refuse to list its open files, which leaves the scan for other writers of the file incomplete.
It pauses one attributable writer with `SIGSTOP` only when the same open file grows in length at every reading over at least two minutes.
The file’s allocated growth over that window must also be fast enough to use the space left within 30 minutes.
An ambiguous inode, incomplete writer scan, steady tight disk, brief burst, unowned writer, app process or model client does not qualify.
An unnamed program cannot be paused, but its readable descriptors still count when checking whether another writer is the only one.
The descriptor must match a file inside the owning task’s folders on the same mounted volume.
Only the task-relative path is sent home.
The local record keeps the birth stamp, process number, file and time.
The home records one task and Activity line and sends one `:floor` wake, without the process number.
The computer never continues a writer automatically, even when free space recovers.
The owning crewmate can verify its identity and explicitly continue or end it in a local shell.
After an explicit continuation, another pause needs a fresh two-minute window.
An ordinary end request alone does not let a stopped process exit.
Closing the task checks the birth again, asks the writer to end, then continues it so it can exit.
The computer drops the pause record after the writer is gone and keeps the notice until the home acknowledges it.
The home acknowledges only notices it has recorded for the owning task.
A notice whose task is not yet known stays pending without delaying other notices in the same sample.

### A look for disk space

A move of the first mate that lacks disk space on either computer offers Look for space to free under its line while Computer cleanup is enabled (`docs/devices.md`, "The Ready list").
The press is the captain's yes to one read-only look on that computer on their plan's allowance, so the first mate asks nothing first: it starts one no-project look there with the bundled `disk-cleanup` skill, or steers a disk look already open there, with the free, needed and short figures in its brief.
The look reads names and sizes only, the app's own folders by part and task first, then the home folder from its largest folders down, skipping the places macOS guards and reporting them as not measured.
It offers finished tasks' leftovers, recommended, and files a tool makes again, never recommended; anything else large with no established owner, the first mate's record, open tasks' files and personal files are named, never offered.
It deletes only the captain's explicit picks, after reading each owner's status again and checking the folder is the one it measured, and then measures the free space again against the short figure.

## A whole group's lifetime

A reservation belongs to the whole process group, not the requesting HTTP connection, model turn or group leader.
The app checks group existence without sending a terminating or scheduling signal.
A completed process-table reading also detects an ended group or a reused group identifier with a different birth stamp.
The line releases a declaration only after the registered group ends.
A descendant that survives its leader therefore keeps its hold and explicit task attribution, including after an app restart.
The group leader is the supervisor that ran the admitted program, so a readable process table without that leader, or with it exited, means the program has ended (INF-2570).
From then on the hold reserves nothing beyond what its surviving processes measurably use, which the reading already includes: no processor startup charge, no declared memory, and it no longer counts as an admitted run for the lone-run exception.
Until the first reading after a restart, a restored hold keeps its full declaration.

A waiting run whose caller has gone leaves the line (INF-2570).
At its first claim the line records the waiting wrapper's parent process and birth stamp, unless that parent is the system's first process.
When a readable table shows that parent ended, changed birth stamp, or the wrapper now has another parent, the line removes the waiting hold and refuses that wrapper's next claim, which ends it.
A running group keeps its hold whatever becomes of its caller, and a hold saved without a caller learns it from the next claim of a wrapper whose parent is still alive.

A waiting run that leaves because its group or its caller ended keeps its place for `KEPT_PLACE_MS` (2 minutes), such as when a shell's time limit stopped its wrapper (INF-8949).
The next new claim from the same task with the same processors and memory within that time takes the kept place back: it rejoins ahead of every run that joined after it, keeps its first join time, so its wait counts on, and keeps its passing window's start if it was first in line.
A run that leaves for a task's move or because it can never fit keeps no place, and the kept places live in memory, so a restart drops them.
`ProcessRoots` registers group ownership separately from process roots, so an unrelated process that reuses the departed leader's PID cannot inherit its task attribution.

The line persists only the task id, request id, declaration, group id, birth stamp, waiting/running state, when the run joined the line, when it was admitted if known, optional verified payload identity and optional caller identity in its own `load/holds.json`, under the home or work data folder.
The join time is that computer's own wall clock in milliseconds, so a run's wait survives a restart.
It is additive: a hold saved without one takes the time the line first reads it after an update, saved once, and older code ignores the field.
Only that join-time save is best-effort: when it fails, the restored holds still show and the time is saved with the line's next change, while a failure to save any change to the holds themselves still stops the line as before.
It writes before answering admission and refuses admissions when its saved state cannot be read or written.
A failed declaration store leaves independent measured Use available and marks last-known declarations unavailable, never ended.
It stores no command, arguments, environment or credentials.
Legacy holds without verified launch evidence keep their processor declarations until the group ends.
Restored verified launches retain their startup charge until a current-lifetime interval covers the restart boundary; saved monotonic times are never compared across restarts.
Older code ignores the additive launch field and restores the full declaration conservatively.
Disposal ends observation, not running work, and leaves the saved reservations for restart reconciliation.

Processes that escape the group, including work a system service starts, cannot be contained or attributed by a process-group reservation.
The caller includes that work's needs in its declaration and keeps the wrapped run alive until it finishes.
This project's local virtual Macs borrow a virtual place through `borrow-virtual-mac` instead (`docs/testing.md`, "A virtual Mac as a runner").
Their phone and journey gates reuse `BORROWED_PLACE` and do not ask this load line; the virtual Mac appears here only as measured load.
Programs that never declare a run stay visible through measured resource use; the app does not pretend to contain them.

## A task that moves

While a task's move to another computer waits for its safe pause ([Running work for another Mac](helper.md), "A safe pause"), the line on the computer it leaves takes that task's waiting runs out and refuses its claims.
Nothing has started in a waiting run, so nothing is stopped: the hold leaves at the line's next pass, and the journal records the release and why.
Once that computer's line has the move, the wrapper's next claim, within its two-second cadence, is refused before any program starts, and the wrapper ends saying that nothing ran and that the crewmate should end its turn and run the command again once the task continues on the other computer.
A run the line has saved as running but whose wrapper has not yet been told it may start leaves the same way, since its program has not started either.
A run whose wrapper was told to start, including one restored as running after a restart, keeps its place, and the move still waits for it to finish.
A claim while the process table is unreadable is refused too, also when the move arrives during that read, since a moving task's claim is never granted whatever the table says.
Cancelling the move lets the task's claims in again.
The home's own line reads the task's move from its record; a computer that runs work reads the home's list of tasks moving off it from the `moving` field of the `inf:computer:load` order, beside the overrides.
The home sends that order at once when a move is asked for or cancelled, beside any round already on its way, rather than at its next two-second round.
That computer's claims follow the new list from when its line answers the order.
A move or a cancel counts only once that line answered an order carrying it (`ComputerLoads.confirm`, `SourceConfirmations`), so a computer that is slow or does not answer never looks as if it had the change.
Until then the answer to the move or the cancel says that computer has not confirmed it yet, and the task's record keeps it unconfirmed, so a restart asks that line again.
A move is written unconfirmed before anything reads it, and it does not look for its safe pause before that answer, at a turn's end, a command's exit or the shared tick alike; its footer says it moves once that computer confirms it.
So a run the line granted just before it had the move is read as running, and the move waits for it.
A cancel keeps the task's messages waiting until that answer; its footer and its timeline say the cancel is asked, not done, and the timeline adds that computer's confirmation once it comes; then what waited reaches the crewmate, so a run it starts on hearing it is not refused.
An answer settles only the move or cancel it was asked for: a cancel's late answer after the move was asked again brings nothing, the cancel's own answer says the move asked again stands, and that move waits for its own answer.
The two-second rounds keep carrying the change until that computer answers.
A move off a computer out of reach does not wait for an answer, since it leaves that computer as it is ([Running work for another Mac](helper.md)); if that computer is back before the move crosses, the move takes everything there and waits for that computer's answer first.
Such a move is on no list that computer reads, so its cancel counts at once, unless it replaced a move or an unconfirmed cancel that computer may still list (`ComputerMove.listed`); any other move's cancel waits for that computer's answer even while it is out of reach, since it may already have the move, and counts once that computer is back and answers.
A computer without that field ignores it, and a move off it waits for its waiting runs as before.

## On Windows

Windows has no process groups, so the app makes a named Windows job object stand in for each one (`WindowsJobs` in `src/core/placed/windowsProcesses.ts`).
The launcher runs under Git Bash, which numbers its programs itself, so it reads its Windows process number from `/proc/$$/winpid` and claims with that.
At the first claim the app makes the waiting wrapper lead a job of its own, named after the wrapper's number and birth stamp, and puts in it the programs the wrapper already started.
No program in the job may leave it, because Git Bash's programs leave every job that allows it, so a program the payload starts stays in it after its parent ends.
A program's group in the process table is the leader of the smallest job the app keeps that lists it, and 0 when none does.
A job is alive while it lists a living program; after a restart the app reopens a saved hold's job by its name, and one it cannot open has ended.
A crewmate's Pi shell starts detached, outside the job the app's process library puts its other children in, which would end every program in it when the app exits, so a run and a program a command left running outlive the app as they do on a Mac.
After admission the wrapper runs the payload as its child and exits with its status, with no native supervisor and no launch receipt.
It does not exec it: Git Bash's exec of one of its own programs, such as a script, ends the leader's Windows process, which the app reads as the run's end, so the leader lives exactly as long as the payload.
Windows may give an ended leader's number to a new program while its job still holds one; the app then keeps that job as the number's group and makes no new job under it, so the new program leads none.
The process table, birth stamps (`win:` and the creation time in 100-nanosecond ticks), processor time and resident memory come from the system itself, never from a program the app starts.
Windows keeps a program's parent number after the parent ends and may give that number to a newer program, so a parent missing from the table or born after its child reads as no parent.
The leader is started by an exec that Git Bash makes a new Windows program, so it reads as having no parent; the wrapper names its caller instead, the outer wrapper's Windows number from `/proc/$PPID/winpid`, as `claim --caller`.
The app takes a named caller only for a leader with no parent it can read, records it with its birth stamp, and takes the waiting run out of the line when that program ends, as it does on Mac and Linux.

## The journal

Beside its saved holds the line appends one JSON line per event to `load/journal.jsonl`, with the wall-clock time, task id, hold and declaration.
It records a run joining the line and how many runs wait ahead of it, each admission with the capacity it compared against and its basis (measured capacity, installed memory for a lone run, or a recorded override) and, for a run that passed the first in line, that run's hold, a blocked front with that capacity or a null capacity and the pressure level, a program that exited with its leftovers' resident memory, each release and why, and each refused claim and its words.
A blocked front is written when the front or its reason changes, not on every two-second pass.
The file keeps its newest lines within `JOURNAL_MAX_BYTES`; the oldest half drops.
The journal is a record for reading later: a failed write never changes admission, and the saved holds stay the truth.
It stores no command, arguments, environment, process identity or credentials.

## What the task shows

The task record keeps measured Use unchanged and adds a separate Run row for its declared runs.
Waiting says which computer, why it is waiting, and the declared processor and memory amounts.
A run behind others says how many runs wait ahead of it; running runs are not counted.
A waiting run says how long it has waited in whole minutes, or under a minute.
Every run carries its age (`ageMs`), the milliseconds since it joined, which the computer that owns the line computes from its own saved join time, so no two computers' clocks are compared.
A running hold also carries `runningMs`, the milliseconds since admission, when that time was saved.
The age moves with every reading, so neither the feed's push on a task change nor the home's presentation counts an age-only difference as runs that moved (`loadRunsKey`).
The first mate's crew line names a task's run waiting in its computer's line from a fresh reading: which computer, how many runs wait ahead, and when it joined (`line_wait`); `crew_status` says the same with the owner's latest time waited (`line`).
The join time is placed on the first mate's own clock from the owner's age and holds still while later estimates land within a minute of it, and a farther estimate replaces it; an age no date can place leaves `line_wait` out.
The run first in line, when it waits for room, says how many processors and how much memory are free, from the room the line last compared it with (`free` on the run); the waiting wrapper prints the same room to the crewmate.
Running shows the same declaration with its admitted state; it never calls that declaration measured use.
A lost connection preserves explicitly unavailable last-known run state instead of implying the run ended.
The row adds no control or task status.
Living declarations count as background work for the existing task witness, even after the requesting shell exits; a remote declaration must still have fresh contact.

The optional load facts ride the existing computer-resource view and its two-second feed.
The authenticated `inf:computer:load` order carries only already-recorded overrides and the tasks moving off that computer ("A task that moves"), and returns line facts, never process identities or commands.
The home reads standing overrides through `TaskService.passingOverridesForComputer`, seeking only non-null permission overrides and joining their execution computer and evidence head by task id, without composing task records.
Closed tasks remain eligible because a declared process group can survive its task closing; `overridePasses` retains the recorded hold and version scope.
Every computer that takes work runs the home's contract major, so the home asks each one for its load and grants it the load capability.
The iPhone and iPad app retains its existing surface and ignores these optional facts.

## Checks

`src/core/placed/loadLine.integration.test.ts` runs real native wrappers through the task channel with a recorded ordinary-use Mac reading and explicitly supplied pressure states.
It exercises queue order, a fitting run passing a blocked first in line only during its window, the room the first in line prints, the minutes a waiting wrapper prints, a run too big for its computer refused at once, unchanged streams and exit status, pressure admission, unknown and stale readings, interrupted claim commands retaining their identity and hold, revoked waiters, surviving descendants, restart restoration, failed state writes, nested demands and recorded overrides.
`src/core/axi/channel.test.ts` checks the launcher's transport-timeout classification and that an interrupted non-load action remains terminal rather than gaining retry permission.
`src/core/placed/loadLine.test.ts` covers how long a run has waited, read at the home as its owner counted it, and its join time across a restart, an update and a failed save, an exited program's reservation dropping to its leftovers' use, a waiter whose caller ended leaving the line, the journal's entries and size, a run too big for its computer refused and released, the passing window and its bound under a stream of small runs, and what "ahead" counts.
`src/core/placed/processResources.test.ts` exercises declared-group attribution, PID reuse and explicit nested roots using recorded process metadata.
`src/core/placed/windowsProcesses.integration.test.ts` runs only on Windows: it reads the real process table, connection table and working folders, and keeps a job's programs after its leader ends.
`src/core/placed/windowsProcessesHeavy.integration.test.ts` runs only on Windows: it covers stalled FFI worker recovery, runs a heavy run through the real launcher under Git Bash to its exit status, and cancels a waiting run when its caller ends.
This project's own local phone gate and journey runs declare their runs through this command (`docs/testing.md`, "A local heavy run's place").
