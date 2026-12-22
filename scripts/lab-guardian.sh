#!/bin/bash
# The lock guardian of one lab run (bead lagrange-images-1abv). The controller ships this file to
# each worker as `.lab/guardian.sh`, beside the supervisor (scripts/lab-supervisor.mjs).
#
# The remote script (renderRemoteScript in scripts/lab-suite.mjs) holds the machine's lock on fd 8
# and the checkout's lock on fd 9. If it were their only lasting holder, its death (an OOM kill, a
# `kill -9` of the session) would release both while the run's scopes may still be live or their
# settlement unresolved, and another run, a Core worker unaware of Images included, could enter.
# So the script starts this guardian, through `systemd-run --scope` (its own scope,
# lab-images-<run id>-guardian.scope) and `setsid` (its own session). The guardian inherits fds 8
# and 9 at fork: it holds the same open file descriptions, and nothing re-opens or re-acquires a
# lock. A signal to the script's process group, or a kill of the script's own cgroup, leaves it alive.
#
#   bash .lab/guardian.sh <run id> <script pid> <node> -- <supervisor command...>
#   bash .lab/guardian.sh --verify <run id> <launched pid> <machine lock> <checkout lock> <script pid>
#
# The guardian:
#  1. writes its readiness record (.lab/runs/<run id>.guardian) and waits until the script, having
#     proven it from outside (`--verify`: the launched process, alive, fd 8 and fd 9 each holding its
#     flock, a session and the guardian's scope of its own), writes a go record naming it. It starts
#     nothing before that; a readiness record it cannot write, a script that is gone or a go that does
#     not come ends it here;
#  2. starts the supervisor in lab-images-<run id>-supervisor.scope, with the session's input and
#     output;
#  3. once the supervisor has exited, however it ended, runs its release gate
#     (`supervisor.mjs --settle --gate guardian`) until it proves the run's three scopes empty or
#     gone. It holds both locks until then. The gate is the only place that decides; the guardian
#     decides nothing itself;
#  4. records that it settled (.lab/runs/<run id>.guardian-done) and leaves. If that record cannot be
#     written, it says so: the script then takes it as lost, and its own gate stops and settles the run.
# Throughout, once the script is known to be gone it takes the holder record over (only if the record
# is still the one the script wrote), so the record names the holder that is left, and as the last
# holder it removes the record before it leaves. A record it cannot rewrite still names the script, and
# it says so. A script that outlives the guardian removes the record itself. Gone means no process of
# the script's pid, another process under it (a different start time), or a zombie. A script it cannot
# read is not gone: the guardian takes nothing over and leaves the record alone, and says so.
# Every record goes in whole or not at all (`put`): written beside its place, then renamed onto it.
#
# The script, after the guardian has left, runs the same gate with the guardian's scope first. Every
# process of the run starts in that scope, so this also fences a start the guardian left in flight.
# A guardian that left without its done record was lost: the script's gate then stops and settles
# the run.
set -u

# One field of /proc/<pid>/stat, counted from 1 as proc(5) does.
proc_field() { local s; s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1; s=${s##*) }; local a=($s); echo "${a[$(($2 - 3))]}"; }
# Whether pid $1 is alive and is the process that started at $2: a zombie has left.
alive_as() { [ -n "$1" ] && [ -n "$2" ] && [ "$(proc_field "$1" 22 2>/dev/null)" = "$2" ] && [ "$(proc_field "$1" 3 2>/dev/null)" != Z ]; }
# Whether fd $2 of pid $1 is the lock file $3 and its open file description holds the flock.
holds_lock() {
  local ino target
  ino=$(stat -c %i -- "$3" 2>/dev/null) || return 1
  target=$(readlink "/proc/$1/fd/$2" 2>/dev/null) || return 1
  [ "$target" = "$(readlink -f -- "$3")" ] || return 1
  grep -qE "^lock:.*FLOCK +ADVISORY +WRITE +[0-9]+ +[0-9a-f]+:[0-9a-f]+:$ino " "/proc/$1/fdinfo/$2" 2>/dev/null
}

# ---------------------------------------------------------------------------------------------
# The script's proof that the guardian is ready. Prints `<start time> <cgroup>` and exits 0, or
# prints why not and exits 1.
if [ "${1:-}" = --verify ]; then
  RUN=${2:?} PID=${3:?} MLOCK=${4:?} CLOCK=${5:?} SHELL_PID=${6:?}
  READY=.lab/runs/$RUN.guardian
  UNIT=lab-images-$RUN-guardian.scope
  no() { echo "$*"; exit 1; }
  ready() { sed -n "s/^$1=//p" "$READY" 2>/dev/null | tail -1; }
  [ -s "$READY" ] || no "no readiness record yet"
  [ "$(ready pid)" = "$PID" ] || no "the readiness record names $(ready pid), not the launched $PID"
  START=$(ready start)
  alive_as "$PID" "$START" || no "the guardian $PID is not alive as recorded"
  holds_lock "$PID" 8 "$MLOCK" || no "fd 8 of the guardian does not hold the machine lock"
  holds_lock "$PID" 9 "$CLOCK" || no "fd 9 of the guardian does not hold the checkout lock"
  SID=$(proc_field "$PID" 6)
  [ "$SID" = "$PID" ] || no "the guardian does not lead a session of its own (session $SID)"
  [ "$SID" != "$(proc_field "$SHELL_PID" 6)" ] || no "the guardian is in the script's session"
  CG=$(sed -n 's/^0:://p' "/proc/$PID/cgroup" 2>/dev/null)
  case "$CG" in */"$UNIT") ;; *) no "the guardian is not in $UNIT (cgroup $CG)" ;; esac
  [ "$CG" = "$(ready cgroup)" ] || no "the guardian's cgroup $CG is not the recorded $(ready cgroup)"
  echo "$START $CG"
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# The guardian. A signal does not end it, and a closed session does not kill it. (Handlers, not
# ignored signals: what it starts gets the default dispositions back at exec.)
trap ':' HUP INT TERM PIPE
RUN=${1:?} SHELL_PID=${2:?} NODE=${3:?}
shift 3
[ "${1:-}" = -- ] && shift
RUNS=.lab/runs
EVIDENCE=$RUNS/$RUN.jsonl
ME=$$
ME_START=$(proc_field "$ME" 22)
emit() { printf '%s\n' "$1" >> "$EVIDENCE" 2>/dev/null; printf 'LAB %s\n' "$1" 2>/dev/null || :; }
# A record, whole or not at all: `put <temporary> <record> <text>` writes the text beside the record
# and renames it onto the record, never into a directory of that name. When either step fails it
# answers non-zero and leaves no temporary file.
put() { { printf '%s\n' "$3" > "$1" && mv -fT -- "$1" "$2"; } 2>/dev/null || { rm -f -- "$1" 2>/dev/null; return 1; }; }
fact() { emit "{\"t\":\"guardian\",\"runId\":\"$RUN\",\"pid\":$ME,$1}"; }

# The holder record lives beside the machine lock this guardian holds.
LOCKDIR=$(dirname "$(readlink "/proc/$ME/fd/8" 2>/dev/null || echo ./none)")
SHELL_RECORD=$RUNS/$RUN.holder
MINE=
TOOK=
# The script's start time, read once its own: only while the script is this guardian's parent.
SHELL_START=
# What this guardian knows of the script, by its pid and start time:
#  alive    the process that started this guardian, and not a zombie;
#  gone     no process of that pid, another process under it, or a zombie;
#  unknown  anything else: it could not be read, or this guardian never learned its start time.
script_state() {
  local s a
  s=$(cat "/proc/$SHELL_PID/stat" 2>/dev/null)
  if [ -z "$s" ]; then
    kill -0 "$SHELL_PID" 2>/dev/null || [ -e "/proc/$SHELL_PID" ] || { echo gone; return; }
  else
    s=${s##*) }; a=($s)
    if [[ ${a[19]:-} =~ ^[0-9]+$ ]]; then
      [ -z "$SHELL_START" ] || [ "${a[19]}" = "$SHELL_START" ] || { echo gone; return; }
      case ${a[0]} in Z|X) echo gone; return ;; esac
      [ -z "$SHELL_START" ] || { echo alive; return; }
    fi
  fi
  echo unknown
}
UNKNOWN=
# Once the script is gone, the record names this guardian: rewritten whole, and only if it is still
# the one the script wrote. A script it cannot read changes nothing.
take_over() {
  [ -z "$TOOK" ] || return 0
  case $(script_state) in
    gone) ;;
    alive) UNKNOWN=; return 0 ;;
    *)
      [ -n "$UNKNOWN" ] || fact '"phase":"unknown","reason":"cannot tell whether the script lives: nothing taken over"'
      UNKNOWN=1
      return 0 ;;
  esac
  TOOK=1
  local theirs now mine
  theirs=$(cat "$SHELL_RECORD" 2>/dev/null)
  now=$(cat "$LOCKDIR/machine.holder.json" 2>/dev/null)
  if [ -n "$theirs" ] && [ "$now" = "$theirs" ]; then
    mine="${theirs%\"pid\":*}\"pid\":$ME}"
    if put "$LOCKDIR/.machine.holder.$ME.tmp" "$LOCKDIR/machine.holder.json" "$mine"; then
      MINE=$mine
      fact "\"phase\":\"takeover\",\"script\":$SHELL_PID"
    else
      fact "\"phase\":\"takeover\",\"script\":$SHELL_PID,\"record\":\"not rewritten: the write failed\""
    fi
  else
    fact "\"phase\":\"takeover\",\"script\":$SHELL_PID,\"record\":\"not this run's, left alone\""
  fi
}
# The last holder removes the record, while it still holds the lock and only if it is this run's.
remove_record() {
  local now
  now=$(cat "$LOCKDIR/machine.holder.json" 2>/dev/null) || return 0
  if [ "$now" = "$(cat "$SHELL_RECORD" 2>/dev/null)" ] || { [ -n "$MINE" ] && [ "$now" = "$MINE" ]; }; then
    rm -f "$LOCKDIR/machine.holder.json"
  fi
}
leave() {
  take_over
  [ -z "$TOOK" ] || remove_record
  exit "$1"
}

# The script that started this guardian is its parent while it lives. A start time that cannot be read
# is read again; one that still cannot, or a script this guardian cannot tell gone, ends it here
# without touching the record: nothing of the run starts, and the script, which holds both locks,
# refuses the run. A script already gone never confirms this guardian: nothing of the run starts, and
# it leaves as the last holder.
if [ "$PPID" = "$SHELL_PID" ]; then
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    SHELL_START=$(proc_field "$SHELL_PID" 22)
    [[ $SHELL_START =~ ^[0-9]+$ ]] && break
    SHELL_START=
    sleep 0.1
  done
  if [ -z "$SHELL_START" ]; then fact '"phase":"left","reason":"cannot read the start time of the script that started it"'; exit 71; fi
elif [ "$(script_state)" = gone ]; then
  fact '"phase":"left","reason":"the script was gone before the guardian started"'; leave 71
else
  fact '"phase":"left","reason":"cannot tell whether the script that started it lives"'; exit 71
fi

CGROUP=$(sed -n 's/^0:://p' "/proc/$ME/cgroup" 2>/dev/null)
if ! put "$RUNS/.$RUN.guardian.tmp" "$RUNS/$RUN.guardian" "$(printf 'pid=%s\nstart=%s\nsid=%s\ncgroup=%s' "$ME" "$ME_START" "$(proc_field "$ME" 6)" "$CGROUP")"; then
  fact '"phase":"left","reason":"cannot write its readiness record"'; leave 71
fi
fact '"phase":"started"'

# 1. Nothing starts until the script has proven this guardian ready and says go.
GO_BY=$((SECONDS + 30))
until [ "$(cat "$RUNS/$RUN.go" 2>/dev/null)" = "go=$ME:$ME_START" ]; do
  if [ "$(script_state)" = gone ]; then fact '"phase":"left","reason":"the script left before it confirmed the guardian"'; leave 71; fi
  if [ "$SECONDS" -ge "$GO_BY" ]; then fact '"phase":"left","reason":"the script did not confirm the guardian within 30 s"'; leave 71; fi
  sleep 0.1
done
fact '"phase":"go"'

# 2. The supervisor, in its own scope, with the session's input. While it runs, the guardian takes
# the record over once the script is gone.
systemd-run --user --scope --quiet --collect --unit="lab-images-$RUN-supervisor.scope" -- "$@" <&0 &
SUP=$!
while kill -0 "$SUP" 2>/dev/null; do take_over; sleep 1; done
# Reaped by now: its status is kept for `wait`.
wait "$SUP"
CODE=$?

# 3. The release gate: both locks stay held until it proves every scope of the run settled. It
# reports after a second and then twice a minute.
TRIES=0
while :; do
  take_over
  REPORT=
  [ $((TRIES % 30)) -eq 1 ] && REPORT=--report
  "$NODE" .lab/supervisor.mjs --settle --gate guardian --run-id "$RUN" --scopes "$RUNS/$RUN.scopes" --evidence "$EVIDENCE" $REPORT </dev/null 2>/dev/null && break
  TRIES=$((TRIES + 1))
  sleep 1
done

# 4. Settled: say so, and leave.
put "$RUNS/.$RUN.guardian-done.tmp" "$RUNS/$RUN.guardian-done" "code=$CODE" ||
  fact '"phase":"unrecorded","reason":"cannot write its done record: the script takes it as lost"'
fact "\"phase\":\"settled\",\"code\":$CODE"
leave "$CODE"
