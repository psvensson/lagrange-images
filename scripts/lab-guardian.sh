#!/bin/bash
# The lock holders' program of one lab run (beads lagrange-images-1abv, lagrange-images-idhw). The
# controller ships this file to each worker as `.lab/guardian.sh`, beside the supervisor
# (scripts/lab-supervisor.mjs).
#
# The remote script (renderRemoteScript in scripts/lab-suite.mjs) takes the machine's lock on fd 8 and
# the checkout's on fd 9. Two processes hold those same open file descriptions before anything of the
# run starts: the script, and the release keeper this file runs with `--keep`. Whichever of them
# survives keeps both locks until the run's one release gate has proven all four of its scopes
# settled: the keeper alone once the script is dead, the script alone once the keeper is lost (and
# then the release fails). Nothing re-opens or re-acquires a lock. The guardian, which launches the
# run, holds neither.
#
# The script also takes the run's in-flight lock (.lab/runs/<run id>.inflight) on fd 7, before the
# keeper exists, and everything it starts from then on holds it with it, but the keeper: each record's
# rename, each gate pass, each check, and the guardian's launcher, until the guardian has its go. Once
# the script is gone, the keeper decides nothing on what is absent (a release record, a go, a launch)
# until it can take that lock on a descriptor of its own (fd 6): only then has everything ended that
# could still write a record or start something of the run (beads lagrange-images-1abv,
# lagrange-images-idhw). It is not a lock on the machine: it only marks work in flight.
#
#   bash .lab/guardian.sh --keep <run id> <script pid> <script start time> <node>
#   bash .lab/guardian.sh <run id> -- <supervisor command...>
#   bash .lab/guardian.sh --verify <keeper|guardian> <run id> <launched pid> <machine lock> <checkout lock> <script pid> <script start time>
#   bash .lab/guardian.sh --observe <pid> <start time>
#   bash .lab/guardian.sh --start <pid>
#   bash .lab/guardian.sh --record <path> <node>
#
# The keeper runs in its own scope, lab-images-<run id>-keeper.scope, outside the four the gate proves,
# and its own session. It inherits fds 8 and 9 and starts nothing of the run. The remote script starts
# it with nothing of the run's environment but PATH, HOME, USER, LOGNAME, XDG_RUNTIME_DIR and
# DBUS_SESSION_BUS_ADDRESS (env -i; bead lagrange-images-meh4), and the guardian and every other
# holder the script starts without the bash startup state the script inherited. It:
#  1. writes its readiness record (.lab/runs/<run id>.keeper), which the script proves from outside
#     (`--verify keeper`: alive as recorded, fds 8 and 9 holding the two flocks, its own session and
#     scope, watching the script's own pid and start time) before anything of the run starts;
#  2. watches the script and the run's release record (.lab/runs/<run id>.released). The script
#     writes that record only once its gate has settled the run and it has proven the keeper still
#     holds both locks; the keeper then leaves. Only that record, whole as the script writes it and
#     the same byte for byte (`released=script`), lets it go: anything else there is no release, and
#     it says so once;
#  3. once the script is known to be gone, waits until it can take the run's in-flight lock (`waiting`,
#     said once): every record the script left is final then. A release record of the script's lets it
#     leave. With none, it takes the run over: it renames the holder record onto one that names it
#     (only if the record is still the script's), says so (`handoff`), waits until the guardian the go
#     record names has gone, if there is one, and runs the same release gate (`--gate keeper`: all four
#     scopes, the guardian's first) until it settles. Then it writes the release record, removes the
#     holder record and leaves. A guardian gone without its done record was lost, and it says so. A
#     script or guardian it cannot read is not gone, and a record it cannot read is not absent: it
#     waits, holding both locks, and says so once.
#
# The guardian runs in its own scope, lab-images-<run id>-guardian.scope, and its own session. The
# script starts it with fds 8 and 9 closed: it holds no lock, so nothing it starts inherits one. It:
#  1. writes its readiness record (.lab/runs/<run id>.guardian) and waits until the script, having
#     proven it from outside (`--verify guardian`, which also asks that it hold the in-flight lock),
#     writes a go record naming it. It starts nothing before that, and leaves after 30 s without one.
#     Told to go, it lets go of the in-flight lock: its launch is over, and nothing it starts holds it;
#  2. starts the supervisor in lab-images-<run id>-supervisor.scope, with the session's input and
#     output;
#  3. once the supervisor has exited, however it ended, records its code
#     (.lab/runs/<run id>.guardian-done) and leaves. A done record it cannot write it reports
#     (`unrecorded`); whoever runs the gate then takes it as lost.
# Every process of the run starts in the guardian's scope, so once the gate has proven that scope
# settled, nothing of the run can start again.
#
# What a holder knows of another process comes from one complete reading of its /proc/<pid>/stat
# (`stat_of`): `cat` succeeded, its first field is the pid, and every field up to the 23rd is there, so
# the 22nd, the start time, is whole. Anything else is no reading. Gone means another process under
# that pid (a different start time) or a zombie; with no reading, only a pid that is not there at all.
# Every record goes in whole or not at all (`put`): written beside its place, then renamed onto it. A
# record the keeper decides on is read by the run's record reader (`record`): whole, absent, or unknown.
# What it says is compared byte for byte (`[ = ]`), never through a pattern: `case`, `==` and `=~` follow
# the shell's options. The keeper's shell takes none from the run's environment (bead
# lagrange-images-meh4); the comparisons stay byte for byte all the same.
set -u

# The fields of /proc/<pid>/stat from the third on, in STAT (STAT[0] is field 3, STAT[19] field 22),
# from one complete reading only. Answers non-zero when there is none.
stat_of() {
  local s
  s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  [ "${s%% *}" = "$1" ] && [[ $s == *') '* ]] || return 1
  s=${s##*) }
  STAT=($s)
  [ "${#STAT[@]}" -ge 21 ] && [[ ${STAT[19]} =~ ^[0-9]+$ ]]
}
# One field of /proc/<pid>/stat, counted from 1 as proc(5) does, from a complete reading.
proc_field() { local STAT; stat_of "$1" || return 1; echo "${STAT[$(($2 - 3))]}"; }
# Whether pid $1 is alive and is the process that started at $2: a zombie has left.
alive_as() { local STAT; [ -n "$1" ] && [ -n "$2" ] && stat_of "$1" && [ "${STAT[19]}" = "$2" ] && [ "${STAT[0]}" != Z ] && [ "${STAT[0]}" != X ]; }
# What is known of the process that started at $2 under pid $1: alive, gone or unknown.
observe() {
  local STAT
  if [[ ${2:-} =~ ^[0-9]+$ ]] && stat_of "$1"; then
    if [ "${STAT[19]}" != "$2" ] || [ "${STAT[0]}" = Z ] || [ "${STAT[0]}" = X ]; then echo gone; else echo alive; fi
    return
  fi
  kill -0 "$1" 2>/dev/null || [ -e "/proc/$1" ] || { echo gone; return; }
  echo unknown
}
# Whether fd $2 of pid $1 is the lock file $3 and its open file description holds the flock.
holds_lock() {
  local ino target
  ino=$(stat -c %i -- "$3" 2>/dev/null) || return 1
  target=$(readlink "/proc/$1/fd/$2" 2>/dev/null) || return 1
  [ "$target" = "$(readlink -f -- "$3")" ] || return 1
  grep -qE "^lock:.*FLOCK +ADVISORY +WRITE +[0-9]+ +[0-9a-f]+:[0-9a-f]+:$ino " "/proc/$1/fdinfo/$2" 2>/dev/null
}
# What one of the run's records says (`record <path>`), as the run's record reader answers it: the
# supervisor run with `--record` (readRunRecord in scripts/lab-supervisor.mjs), which decides on the
# system's own error codes. Its answer is read whole, every byte kept, together with its exit status,
# and counts only if it is exactly one of the reader's three answers with status 0. Whole (0, its line
# in REC), absent (1) or unknown (2): a reader that cannot start, fails or is killed, and any other
# answer, is unknown.
record() {
  local LC_ALL=C answer= code=
  REC=
  { IFS= read -r -d '' -n 300 answer; IFS= read -r -d '' -n 8 code; } 2>/dev/null < <("$NODE" .lab/supervisor.mjs --record "$1" </dev/null 2>/dev/null; printf '\0%s\0' "$?")
  [ "$code" = 0 ] || return 2
  [ "$answer" = $'absent\n' ] && return 1
  REC=${answer#whole }
  REC=${REC%$'\n'}
  [ "whole $REC"$'\n' = "$answer" ] && [[ $REC =~ ^[!-~]+$ ]] && return 0
  REC=
  return 2
}

# ---------------------------------------------------------------------------------------------
# A start time from a complete reading: the script asks for its own.
if [ "${1:-}" = --start ]; then
  proc_field "${2:?}" 22
  exit
fi
# What is known of a process: alive, gone or unknown.
if [ "${1:-}" = --observe ]; then
  observe "${2:?}" "${3:-}"
  exit 0
fi
# What a record says, through the reader that <node> runs from .lab/: `whole <its line>`, `absent` or
# `unknown`.
if [ "${1:-}" = --record ]; then
  NODE=${3:?}
  record "${2:?}"
  case $? in 0) printf 'whole %s\n' "$REC" ;; 1) echo absent ;; *) echo unknown ;; esac
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# The script's proof that the keeper or the guardian is ready. Prints `<start time> <cgroup>` and
# exits 0, or prints why not and exits 1. The keeper must hold both locks, watch this script, and have
# the run's in-flight lock open on fd 6 without holding it; the guardian must have neither lock
# descriptor open, and hold the in-flight lock on fd 7.
if [ "${1:-}" = --verify ]; then
  ROLE=${2:?} RUN=${3:?} PID=${4:?} MLOCK=${5:?} CLOCK=${6:?} SHELL_PID=${7:?} SHELL_START=${8:?}
  no() { echo "$*"; exit 1; }
  case $ROLE in keeper|guardian) ;; *) no "no such holder: $ROLE" ;; esac
  READY=.lab/runs/$RUN.$ROLE
  INFLIGHT=.lab/runs/$RUN.inflight
  UNIT=lab-images-$RUN-$ROLE.scope
  ready() { sed -n "s/^$1=//p" "$READY" 2>/dev/null | tail -1; }
  [ -s "$READY" ] || no "no readiness record yet"
  [ "$(ready pid)" = "$PID" ] || no "the readiness record names $(ready pid), not the launched $PID"
  START=$(ready start)
  alive_as "$PID" "$START" || no "the $ROLE $PID is not alive as recorded"
  if [ "$ROLE" = keeper ]; then
    holds_lock "$PID" 8 "$MLOCK" || no "fd 8 of the keeper does not hold the machine lock"
    holds_lock "$PID" 9 "$CLOCK" || no "fd 9 of the keeper does not hold the checkout lock"
    [ "$(readlink "/proc/$PID/fd/6" 2>/dev/null)" = "$(readlink -f -- "$INFLIGHT")" ] || no "fd 6 of the keeper is not the run's in-flight lock"
    for fd in "/proc/$PID/fd/"*; do
      ! holds_lock "$PID" "${fd##*/}" "$INFLIGHT" || no "the keeper holds the run's in-flight lock on fd ${fd##*/}"
    done
    [ "$(ready script)" = "$SHELL_PID:$SHELL_START" ] || no "the keeper watches $(ready script), not the script $SHELL_PID:$SHELL_START"
  else
    ls "/proc/$PID/fd" >/dev/null 2>&1 || no "cannot read the guardian's descriptors"
    for fd in "/proc/$PID/fd/"*; do
      target=$(readlink "$fd" 2>/dev/null) || continue
      [ "$target" != "$(readlink -f -- "$MLOCK")" ] && [ "$target" != "$(readlink -f -- "$CLOCK")" ] ||
        no "the guardian has a lock open on fd ${fd##*/}"
    done
    holds_lock "$PID" 7 "$INFLIGHT" || no "fd 7 of the guardian does not hold the run's in-flight lock"
  fi
  SID=$(proc_field "$PID" 6)
  [ "$SID" = "$PID" ] || no "the $ROLE does not lead a session of its own (session $SID)"
  [ "$SID" != "$(proc_field "$SHELL_PID" 6)" ] || no "the $ROLE is in the script's session"
  CG=$(sed -n 's/^0:://p' "/proc/$PID/cgroup" 2>/dev/null)
  case "$CG" in */"$UNIT") ;; *) no "the $ROLE is not in $UNIT (cgroup $CG)" ;; esac
  [ "$CG" = "$(ready cgroup)" ] || no "the $ROLE's cgroup $CG is not the recorded $(ready cgroup)"
  echo "$START $CG"
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# The keeper and the guardian. A signal does not end either, and a closed session does not kill it.
# (Handlers, not ignored signals: what the guardian starts gets the default dispositions back at exec.)
trap ':' HUP INT TERM PIPE
if [ "${1:-}" = --keep ]; then
  ROLE=keeper RUN=${2:?} SHELL_PID=${3:?} SHELL_START=${4:?} NODE=${5:?}
else
  ROLE=guardian RUN=${1:?}
  shift
  [ "${1:-}" = -- ] && shift
fi
RUNS=.lab/runs
EVIDENCE=$RUNS/$RUN.jsonl
ME=$$
emit() { printf '%s\n' "$1" >> "$EVIDENCE" 2>/dev/null; printf 'LAB %s\n' "$1" 2>/dev/null || :; }
# A record, whole or not at all: `put <temporary> <record> <text>` writes the text beside the record
# and renames it onto the record, never into a directory of that name. When either step fails it
# answers non-zero and leaves no temporary file.
put() { { printf '%s\n' "$3" > "$1" && mv -fT -- "$1" "$2"; } 2>/dev/null || { rm -f -- "$1" 2>/dev/null; return 1; }; }
fact() { emit "{\"t\":\"$ROLE\",\"runId\":\"$RUN\",\"pid\":$ME,$1}"; }
ME_START=
for _ in 1 2 3 4 5 6 7 8 9 10; do ME_START=$(proc_field "$ME" 22) && break; ME_START=; sleep 0.1; done
[ -n "$ME_START" ] || { fact '"phase":"left","reason":"cannot read its own start time"'; exit 71; }
CGROUP=$(sed -n 's/^0:://p' "/proc/$ME/cgroup" 2>/dev/null)
READINESS="pid=$ME
start=$ME_START
sid=$(proc_field "$ME" 6)
cgroup=$CGROUP"

if [ "$ROLE" = keeper ]; then
  # The holder record lives beside the machine lock this keeper holds.
  LOCKDIR=$(dirname "$(readlink "/proc/$ME/fd/8" 2>/dev/null || echo ./none)")
  SHELL_RECORD=$RUNS/$RUN.holder
  RELEASED=$RUNS/$RUN.released
  MINE=
  # The record goes with the lock, and only while it is this run's: the script's, or the one this
  # keeper renamed onto it.
  remove_record() {
    local now
    now=$(cat "$LOCKDIR/machine.holder.json" 2>/dev/null) || return 0
    if [ "$now" = "$(cat "$SHELL_RECORD" 2>/dev/null)" ] || { [ -n "$MINE" ] && [ "$now" = "$MINE" ]; }; then
      rm -f "$LOCKDIR/machine.holder.json"
    fi
  }
  leave_released() {
    remove_record
    fact '"phase":"left","reason":"the run was released"'
    exit 0
  }
  # 1. Started, then its readiness record: the script's word that it is ready comes after both. The
  # run's in-flight lock, on a descriptor of its own: the keeper does not hold it, and takes it only to
  # learn that nothing of the script's is left.
  fact '"phase":"started"'
  if ! { exec 6<"$RUNS/$RUN.inflight"; } 2>/dev/null; then
    fact '"phase":"left","reason":"cannot open the in-flight lock"'
    exit 71
  fi
  if ! put "$RUNS/.$RUN.keeper.tmp" "$RUNS/$RUN.keeper" "$READINESS
script=$SHELL_PID:$SHELL_START"; then
    fact '"phase":"left","reason":"cannot write its readiness record"'
    exit 71
  fi

  # 2. Until the script has released the run, or is known to be gone. The release record is read as
  # every record the keeper decides on is, and the release that lets it go is the one it asks for once
  # the script is gone, the same line: only the script's own, whole and the same byte for byte.
  # Anything else keeps it here; it says so once that has stood for two readings.
  UNKNOWN=
  MARKED=0
  while :; do
    record "$RELEASED"
    case $? in
      0) [ "$REC" = released=script ] && leave_released ;;
      1) MARKED=-1 ;;
    esac
    MARKED=$((MARKED + 1))
    [ "$MARKED" != 2 ] || fact '"phase":"unknown","reason":"the release record cannot be read, or is not a release by the script: the keeper stays"'
    case $(observe "$SHELL_PID" "$SHELL_START") in
      gone) break ;;
      alive) UNKNOWN= ;;
      *)
        [ -n "$UNKNOWN" ] || fact '"phase":"unknown","reason":"cannot tell whether the script lives: nothing taken over"'
        UNKNOWN=1 ;;
    esac
    sleep 1
  done
  # Then, the script gone: whatever it started that could still write one of the run's records or start
  # something of the run holds the in-flight lock (a rename in flight, a gate pass, the guardian's
  # launcher before its go). Until the keeper can take that lock it decides nothing. Once it can,
  # every record of the script's is final, and the release record is read again: the script wrote it,
  # or left a rename of it in flight, only once its gate had settled the run and it had proven this
  # keeper's locks.
  WAITING=
  until flock -n 6; do
    [ -n "$WAITING" ] || fact '"phase":"waiting","reason":"the script is gone and its work is still in flight: nothing taken over"'
    WAITING=1
    sleep 1
  done
  UNKNOWN=
  while :; do
    record "$RELEASED"
    case $? in
      0) [ "$REC" = released=script ] && leave_released ;;
      1) break ;;
    esac
    [ -n "$UNKNOWN" ] || fact '"phase":"unknown","reason":"the release record cannot be read, or is not a release by the script: nothing taken over"'
    UNKNOWN=1
    sleep 1
  done

  # 3. The script is gone and never released the run: the keeper takes it over.
  theirs=$(cat "$SHELL_RECORD" 2>/dev/null)
  now=$(cat "$LOCKDIR/machine.holder.json" 2>/dev/null)
  if [ -n "$theirs" ] && [ "$now" = "$theirs" ]; then
    mine="${theirs%\"pid\":*}\"pid\":$ME}"
    if put "$LOCKDIR/.machine.holder.$ME.tmp" "$LOCKDIR/machine.holder.json" "$mine"; then
      MINE=$mine
      fact "\"phase\":\"handoff\",\"script\":$SHELL_PID"
    else
      fact "\"phase\":\"handoff\",\"script\":$SHELL_PID,\"record\":\"not rewritten: the write failed\""
    fi
  else
    fact "\"phase\":\"handoff\",\"script\":$SHELL_PID,\"record\":\"not this run's, left alone\""
  fi
  # A guardian told to go runs the run on while the session's input stays open: the gate waits until
  # it has gone. Without a go nothing of the run started, and the gate fences the guardian's scope.
  # The go record is final by now; one that cannot be read is not an absent one, and the gate waits
  # until it can read it. A guardian only from a whole one that begins with `go=` byte for byte.
  GPID=
  UNKNOWN=
  while :; do
    record "$RUNS/$RUN.go"
    case $? in
      0) [ "${REC:0:3}" = go= ] && [[ ${REC:3} =~ ^([0-9]+):([0-9]+)$ ]] && { GPID=${BASH_REMATCH[1]} GSTART=${BASH_REMATCH[2]}; break; } ;;
      1) break ;;
    esac
    [ -n "$UNKNOWN" ] || fact '"phase":"unknown","reason":"the go record cannot be read, or names no guardian: the gate waits"'
    UNKNOWN=1
    sleep 1
  done
  if [ -n "$GPID" ]; then
    UNKNOWN=
    while :; do
      case $(observe "$GPID" "$GSTART") in
        gone) break ;;
        alive) UNKNOWN= ;;
        *)
          [ -n "$UNKNOWN" ] || fact '"phase":"unknown","reason":"cannot tell whether the guardian lives: the gate waits"'
          UNKNOWN=1 ;;
      esac
      sleep 1
    done
    { record "$RUNS/$RUN.guardian-done" && [ "${REC:0:5}" = code= ]; } ||
      emit "{\"t\":\"guardian-lost\",\"runId\":\"$RUN\",\"pid\":$GPID,\"by\":\"keeper\",\"reason\":\"no done record\"}"
  fi
  # The release gate: both locks stay held until it proves every scope of the run settled, the
  # guardian's first. It reports after a second and then twice a minute.
  TRIES=0
  while :; do
    REPORT=
    [ $((TRIES % 30)) -eq 1 ] && REPORT=--report
    "$NODE" .lab/supervisor.mjs --settle --gate keeper --run-id "$RUN" --scopes "$RUNS/$RUN.scopes" --guardian "$RUNS/$RUN.guardian-scope" --evidence "$EVIDENCE" $REPORT </dev/null 2>/dev/null && break
    TRIES=$((TRIES + 1))
    sleep 1
  done
  if put "$RUNS/.$RUN.released.tmp" "$RELEASED" "released=keeper"; then
    emit "{\"t\":\"released\",\"runId\":\"$RUN\",\"gate\":\"keeper\",\"pid\":$ME}"
  else
    emit "{\"t\":\"unreleased\",\"runId\":\"$RUN\",\"gate\":\"keeper\",\"reason\":\"cannot write the release record\"}"
  fi
  remove_record
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# The guardian.
# Started before its readiness record, as the keeper.
fact '"phase":"started"'
if ! put "$RUNS/.$RUN.guardian.tmp" "$RUNS/$RUN.guardian" "$READINESS"; then
  fact '"phase":"left","reason":"cannot write its readiness record"'
  exit 71
fi

# 1. Nothing starts until the script has proven this guardian ready and says go.
GO_BY=$((SECONDS + 30))
until [ "$(cat "$RUNS/$RUN.go" 2>/dev/null)" = "go=$ME:$ME_START" ]; do
  if [ "$SECONDS" -ge "$GO_BY" ]; then fact '"phase":"left","reason":"the script did not confirm the guardian within 30 s"'; exit 71; fi
  sleep 0.1
done
fact '"phase":"go"'
# Told to go, its launch is over: it lets go of the run's in-flight lock, so that nothing it starts
# holds it, and the keeper can take the run over while the run goes on.
exec 7>&-

# 2. The supervisor, in its own scope, with the session's input.
systemd-run --user --scope --quiet --collect --unit="lab-images-$RUN-supervisor.scope" -- "$@" <&0 &
SUP=$!
while kill -0 "$SUP" 2>/dev/null; do sleep 1; done
# Reaped by now: its status is kept for `wait`.
wait "$SUP"
CODE=$?

# 3. Done: say so, and leave.
if put "$RUNS/.$RUN.guardian-done.tmp" "$RUNS/$RUN.guardian-done" "code=$CODE"; then
  fact "\"phase\":\"done\",\"code\":$CODE"
else
  fact '"phase":"unrecorded","reason":"cannot write its done record: the gate takes it as lost"'
fi
exit "$CODE"
