---------------------------- MODULE LibraryIndex ----------------------------
(* app/library.mjs: configure(), forget(), rebuild() and the stale-job tests `this.cancel || this.gameDir !== gameDir`.
   A running index job asks isCancelled() now and then; when it ends, `.then` attaches the result only if `this.gameDir === gameDir`, and `.catch`
   marks it failed only then too. rebuild() returns early when indexState is already "building".
   Guarded = TRUE is the fix under test: every configure()/forget() starts a new epoch, a job of an older epoch is cancelled and can change nothing. *)
EXTENDS Naturals

CONSTANTS Folders, MaxJobs, Guarded

VARIABLES
  dir,      \* this.gameDir ("none" after forget)
  cancel,   \* this.cancel
  state,    \* this.indexState.state: "none" "building" "ready"
  epoch,    \* Guarded only: bumped by every configure() and forget()
  jobs,     \* buildIndex() calls that are still running: [id, d (its gameDir), ep (the epoch it started in)]
  started

vars == <<dir, cancel, state, epoch, jobs, started>>

Init == /\ dir = "none" /\ cancel = FALSE /\ state = "none" /\ epoch = 0 /\ jobs = {} /\ started = 0

\* configure(path): cancel = true; ...; gameDir = path; cancel = false (all in one turn, nothing can look in between); await #openIndex() -> rebuild().
Configure(f) ==
  /\ started < MaxJobs
  /\ dir' = f /\ cancel' = FALSE /\ epoch' = epoch + 1
  /\ IF ~Guarded /\ state = "building"
       THEN UNCHANGED <<state, jobs, started>>       \* rebuild(): `if (this.indexState.state === 'building') return;`
       ELSE /\ state' = "building" /\ started' = started + 1
            /\ jobs' = jobs \cup {[id |-> started + 1, d |-> f, ep |-> epoch + 1]}

\* forget(): cancel = true; ...; gameDir = null; indexState = none.
Forget == /\ dir # "none" /\ cancel' = TRUE /\ dir' = "none" /\ state' = "none" /\ epoch' = epoch + 1
          /\ UNCHANGED <<jobs, started>>

Cancelled(j) == IF Guarded THEN j.ep # epoch ELSE (cancel \/ dir # j.d)
Current(j)   == IF Guarded THEN j.ep = epoch ELSE dir = j.d

\* The job calls isCancelled(), sees true and throws; `.catch` changes nothing when the folder is not its own any more.
Die(j) == /\ j \in jobs /\ Cancelled(j) /\ jobs' = jobs \ {j} /\ UNCHANGED <<dir, cancel, state, epoch, started>>

\* The job finishes: `.then(index => { if (this.gameDir !== gameDir) return; attach; indexState = ready })`.
Complete(j) == /\ j \in jobs /\ jobs' = jobs \ {j}
               /\ IF Current(j) THEN state' = "ready" ELSE UNCHANGED state
               /\ UNCHANGED <<dir, cancel, epoch, started>>

Next == \/ \E f \in Folders : Configure(f)
        \/ Forget
        \/ \E j \in jobs : Die(j) \/ Complete(j)

Spec == Init /\ [][Next]_vars

TypeOK == /\ dir \in Folders \cup {"none"} /\ cancel \in BOOLEAN /\ state \in {"none", "building", "ready"}
          /\ epoch \in Nat /\ started \in 0..MaxJobs
          /\ \A j \in jobs : j.d \in Folders /\ j.ep \in Nat

\* indexState says "building" only while some job is left that can end it.
NotStuck == ~(state = "building" /\ jobs = {})
\* One job per folder (per epoch when Guarded): two would index and attach the same folder twice.
OneJobPerFolder == \A a, b \in jobs : (IF Guarded THEN (a.ep = epoch /\ b.ep = epoch) ELSE a.d = b.d) => a = b
=============================================================================
