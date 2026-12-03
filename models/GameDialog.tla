---------------------------- MODULE GameDialog ----------------------------
(* The Interiors tab of app/game-ui.mjs (setupGame): the shared `ticket`, say(), the list pane, the detail pane and the Preview button.
   One action is one synchronous run of the code between two awaits. The promise: the banner never says "Exporting" when nothing is exporting,
   and the list never says "Reading" when nothing is reading. SeparateDrawTicket = TRUE is the fix under test (the list read gets a ticket of its own). *)
EXTENDS Naturals

CONSTANTS MaxTicket, SeparateDrawTicket

VARIABLES
  ticket,       \* the shared `ticket` of setupGame
  drawTicket,   \* the list read's own ticket (only moves when SeparateDrawTicket)
  banner,       \* parts.status: "none" or "exporting"
  listPane,     \* parts.list: "list" or "reading" (the "Reading the interiors of levels.rpf..." line)
  detail,       \* parts.detail: "count" ("N of M interiors. Choose one.") or "form" (the form of one interior)
  shown,        \* the model in the 3D view: "none" or "model"
  busy,         \* the Preview button of the current form is disabled
  form,         \* which form is on screen (chooseInterior makes a new one)
  exports,      \* game-interior requests in flight: {[t |-> ticket it took, f |-> its form]}
  draws         \* game-interiors (list) requests in flight: the tickets they took

vars == <<ticket, drawTicket, banner, listPane, detail, shown, busy, form, exports, draws>>

Current == IF SeparateDrawTicket THEN drawTicket ELSE ticket

Init == /\ ticket = 0 /\ drawTicket = 0
        /\ banner = "none" /\ listPane = "list" /\ detail = "count" /\ shown = "none"
        /\ busy = FALSE /\ form = 0 /\ exports = {} /\ draws = {}

\* chooseInterior(): ++ticket; clearPreview(); say(); a new form replaces the detail pane.
Choose == /\ listPane = "list" /\ ticket < MaxTicket
          /\ ticket' = ticket + 1
          /\ banner' = "none" /\ detail' = "form" /\ shown' = "none" /\ busy' = FALSE /\ form' = form + 1
          /\ UNCHANGED <<drawTicket, listPane, exports, draws>>

\* go.addEventListener('click'): go.disabled = true; clearPreview(); say('Exporting ...'); now = ++ticket; await lib('game-interior', ...).
Preview == /\ detail = "form" /\ ~busy /\ ticket < MaxTicket
           /\ ticket' = ticket + 1
           /\ busy' = TRUE /\ shown' = "none" /\ banner' = "exporting"
           /\ exports' = exports \cup {[t |-> ticket + 1, f |-> form]}
           /\ UNCHANGED <<drawTicket, listPane, detail, form, draws>>

\* The reply of game-interior: `if (now !== ticket) return;` skips say() and showModel(); finally { go.disabled = false }.
ExportDone(r) == /\ r \in exports
                 /\ exports' = exports \ {r}
                 /\ busy' = IF r.f = form THEN FALSE ELSE busy
                 /\ IF r.t = ticket THEN /\ banner' = "none" /\ shown' = "model" ELSE UNCHANGED <<banner, shown>>
                 /\ UNCHANGED <<ticket, drawTicket, listPane, detail, form, draws>>

\* The filter box (debounced input): draw() = `const now = ++ticket`, the list pane becomes "Reading...", await lib('game-interiors', ...).
Filter == /\ IF SeparateDrawTicket THEN drawTicket < MaxTicket ELSE ticket < MaxTicket
          /\ listPane' = "reading"
          /\ IF SeparateDrawTicket
               THEN /\ drawTicket' = drawTicket + 1 /\ draws' = draws \cup {drawTicket + 1} /\ UNCHANGED ticket
               ELSE /\ ticket' = ticket + 1 /\ draws' = draws \cup {ticket + 1} /\ UNCHANGED drawTicket
          /\ UNCHANGED <<banner, detail, shown, busy, form, exports>>

\* The reply of game-interiors: `if (now !== ticket) return;`, else listOf(...) and the detail pane becomes the "N of M interiors" line.
DrawDone(d) == /\ d \in draws
               /\ draws' = draws \ {d}
               /\ IF d = Current THEN /\ listPane' = "list" /\ detail' = "count" /\ shown' = "none"
                                 ELSE UNCHANGED <<listPane, detail, shown>>
               /\ UNCHANGED <<ticket, drawTicket, banner, busy, form, exports>>

Next == \/ Choose \/ Preview \/ Filter
        \/ \E r \in exports : ExportDone(r)
        \/ \E d \in draws : DrawDone(d)

Spec == Init /\ [][Next]_vars

TypeOK == /\ ticket \in 0..MaxTicket /\ drawTicket \in 0..MaxTicket
          /\ banner \in {"none", "exporting"} /\ listPane \in {"list", "reading"}
          /\ detail \in {"count", "form"} /\ shown \in {"none", "model"}
          /\ busy \in BOOLEAN /\ form \in 0..MaxTicket
          /\ exports \subseteq [t : 1..MaxTicket, f : 0..MaxTicket]
          /\ draws \subseteq 1..MaxTicket

\* "Exporting ..." stays on screen only while an export that will clear it is in flight.
BannerHasWork == banner = "exporting" => \E r \in exports : r.t = ticket
\* "Reading the interiors ..." stays only while a read that will replace it is in flight.
ListHasWork == listPane = "reading" => \E d \in draws : d = Current
=============================================================================
