---------------------------- MODULE IndexHost ----------------------------
(* app/game-host.mjs: start(), stop() and the 'close' handler of the background `opensix-preview.exe --game-index` process, with the app
   quitting and starting again (the worker is a child process that nothing kills when the app quits, `will-quit` only clears previews).
   The decoder's index builders take no folder lock (the lock of atomic.rs is only taken by exports), so two builders can run on one work folder.
   Guarded = TRUE is the fix under test: the close handler ignores a process that is not the current child, the worker takes the folder lock
   so a second start is refused, and the host finds a builder that outlived the last session. *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxProcs, Guarded

VARIABLES
  progress,   \* the host's `progress.state`: "idle" "running" "done" "failed"
  cause,      \* why it is "failed": "none" "bad" (the worker failed) "killed" (the host killed it itself)
  hostChild,  \* the host's `child` (a process number, 0 = null)
  procs,      \* worker processes that are alive (they outlive the app)
  own,        \* the ones that this app session started
  events,     \* 'close' events not yet delivered: <<process, code>>, code "ok" "bad" "killed"
  appUp,      \* the app is running
  started     \* how many processes were ever started (bounds the model)

vars == <<progress, cause, hostChild, procs, own, events, appUp, started>>

Init == /\ progress = "idle" /\ cause = "none" /\ hostChild = 0
        /\ procs = {} /\ own = {} /\ events = {} /\ appUp = TRUE /\ started = 0

\* start(): refused while progress is running; spawns the worker.
Start == /\ appUp /\ progress # "running" /\ started < MaxProcs
         /\ (Guarded => procs = {})
         /\ started' = started + 1
         /\ procs' = procs \cup {started + 1} /\ own' = own \cup {started + 1} /\ hostChild' = started + 1
         /\ progress' = "running" /\ cause' = "none"
         /\ UNCHANGED <<events, appUp>>

\* The worker ends by itself (exit code 0, or a crash such as the allocation failure at exit 127). Nobody hears of it when the app is down.
Ends(p, code) == /\ p \in procs
                 /\ procs' = procs \ {p}
                 /\ events' = IF appUp THEN events \cup {<<p, code>>} ELSE events
                 /\ UNCHANGED <<progress, cause, hostChild, own, appUp, started>>

\* child.on('close', code): `child = null; progress = code === 0 ? done : failed`. The code does not look at WHICH process closed.
Close(e) == /\ appUp /\ e \in events
            /\ events' = events \ {e}
            /\ IF Guarded /\ e[1] # hostChild
                 THEN UNCHANGED <<progress, cause, hostChild>>
                 ELSE /\ hostChild' = 0
                      /\ progress' = IF e[2] = "ok" THEN "done" ELSE "failed"
                      /\ cause' = IF e[2] = "ok" THEN "none" ELSE e[2]
            /\ UNCHANGED <<procs, own, appUp, started>>

\* stop() (called by library.forget()): child?.kill(); child = null; progress = idle.
Stop == /\ appUp
        /\ IF hostChild \in procs
             THEN /\ procs' = procs \ {hostChild} /\ events' = events \cup {<<hostChild, "killed">>}
             ELSE UNCHANGED <<procs, events>>
        /\ hostChild' = 0 /\ cause' = "none"
        /\ progress' = IF Guarded /\ (procs \ {hostChild}) # {} THEN "running" ELSE "idle"
        /\ UNCHANGED <<own, appUp, started>>

\* The user quits the app: the host's variables go, the worker processes stay, undelivered events are lost.
Quit == /\ appUp /\ appUp' = FALSE /\ events' = {} /\ own' = {} /\ hostChild' = 0
        /\ progress' = "idle" /\ cause' = "none"
        /\ UNCHANGED <<procs, started>>

\* The app starts again: a new host, progress idle. Guarded: it finds the builder that is still running.
Relaunch == /\ ~appUp /\ appUp' = TRUE
            /\ progress' = (IF Guarded /\ procs # {} THEN "running" ELSE "idle")
            /\ cause' = "none"
            /\ UNCHANGED <<hostChild, procs, own, events, started>>

\* Guarded only: status() sees that the builder of the last session is gone.
Probe == /\ Guarded /\ appUp /\ progress = "running" /\ hostChild = 0 /\ procs = {} /\ events = {}
         /\ progress' = "done" /\ UNCHANGED <<cause, hostChild, procs, own, events, appUp, started>>

Next == \/ Start \/ Stop \/ Quit \/ Relaunch \/ Probe
        \/ \E p \in procs, c \in {"ok", "bad"} : Ends(p, c)
        \/ \E e \in events : Close(e)

Spec == Init /\ [][Next]_vars

TypeOK == /\ progress \in {"idle", "running", "done", "failed"} /\ cause \in {"none", "bad", "killed"}
          /\ hostChild \in 0..MaxProcs /\ procs \subseteq 1..MaxProcs /\ own \subseteq 1..MaxProcs
          /\ events \subseteq (1..MaxProcs) \X {"ok", "bad", "killed"}
          /\ appUp \in BOOLEAN /\ started \in 0..MaxProcs

\* Two builders never write one work folder at once.
AtMostOneBuilder == Cardinality(procs) <= 1
\* While a builder is alive the host says so (also after a stop, a restart, a late 'close' of an earlier child).
BuilderMeansRunning == (appUp /\ procs # {}) => progress = "running"
\* The same for a builder that THIS session started (leaves out the orphans): only a late 'close' of an earlier, stopped child can break it.
OwnBuilderMeansRunning == (appUp /\ (own \cap procs) # {}) => progress = "running"
\* "failed" is only shown when the worker failed, not after the user stopped it.
FailedMeansCrash == progress = "failed" => cause = "bad"
=============================================================================
