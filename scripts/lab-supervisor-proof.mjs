#!/usr/bin/env node
// The lab proof of the run supervisor (bead lagrange-images-idhw). It runs on a lab host, never in
// CI: it needs a systemd user manager, cgroup v2 with cgroup.kill, and a Lagrange thermal owner.
//
//   LAB_PROOF_OWNER=<path to the owner, as .mjs> node scripts/lab-supervisor-proof.mjs
//   LAB_PROOF_MUTANT=<name> ...      the same cases against a broken supervisor: some must fail
//
// Each case runs the real remote script (renderRemoteScript), the real holders' program
// (scripts/lab-guardian.sh: the release keeper and the guardian), the real supervisor, its thermal
// reader, the release gate, real transient scopes and the real owner's readThermalHeadroom. What is not
// real:
// - the driver is a harmless tree of sleeping processes;
// - the readings come from a simulated sysfs tree that the case writes. A sensor file replaced by a
//   FIFO is a read that never returns;
// - some cases put a stand-in first on PATH: a `systemctl` that fails while a flag file exists, or
//   fails only to look up the guardian's unit, a `cat` that fails or cuts short one read of the
//   remote script's /proc stat by the keeper, or every read of the script's own, a `systemd-run` that
//   puts a different memory limit in force than the one asked for, for the keeper's or the
//   guardian's startup a `systemd-run` or `setsid` that is slow, fails, waits until the script is
//   gone, or does not give it its own scope, session or (for the keeper) lock descriptors, or gives
//   the guardian a lock descriptor, and an `mv` that cannot rename onto one of the run's records;
// - a record that cannot be written is a read-only file in the place where it is first written, and
//   a holder record that cannot be renamed into place may also be a directory of that name;
// - one case gives the script its input from a FIFO whose writer is the proof alone, so that the
//   writer outlives the script: a session whose input stays open. It models that condition, not what
//   sshd does. Elsewhere the proof's own pipe is the input, and Node closes it when the script exits.
// Nothing heats the machine. The machine lock the cases take lives in a temporary LAB_LOCK_DIR, so
// the proof itself runs under the host's real lock, taken by whoever starts it.
//
// The tree has:
// - a direct child;
// - a process in its own session that changed its working directory;
// - an orphan whose parent exited;
// - a loop that ignores SIGTERM and restarts its sleep whenever it dies.
// The tree closes any lock descriptor it inherited. The guardian is started without either lock, and
// every case that starts the tree checks that neither the guardian nor the supervisor has one open, so
// only the remote script and the keeper can keep the machine held. Outside the scopes, a sibling with
// the same command line, working directory and environment must survive every stop.
//
// The proof judges a scope by its own reading: systemd's answer for the unit and the cgroup's
// `cgroup.events`. A cgroup it cannot read counts as populated. Every process that carries the
// case's token in its environment must be gone, whatever the scopes say, and so must every process of
// the keeper's scope, every launch of a keeper one of the proof's stand-ins recorded, and the keeper
// its readiness record names: the keeper starts with nothing of the run's environment but its
// allow-list, the token not among it (meh4). The proof's cleanup signals only what it established as
// the case's own, never a process for a record alone, which may name any process (gm2a; C1, and C2 its
// control). Each case that read the keeper's environment while the keeper ran (those that start the
// tree through startedTree, and L1 and L1f) ends by checking it against that allow-list; the cases that
// start a tree otherwise (L3go, A4, A5) do not read it.
//
// The holder cases (G, K, H1, D) kill a holder of the locks, the remote script or the keeper, or the
// guardian, and check with two independent contenders, one blocked in flock on each lock from before
// the fault, that neither lock is free until the release gate has said the run is settled, and that
// both are free promptly after. A contender records the time it got its lock and the state of the run's
// cgroups at that moment. The settlement each case waits for is the one that counts for its run: the
// gate's over all four scopes, run by the script, or by the keeper once the script was gone and it took
// the run over. Each case also checks that the controller's choice (settlementOf in lab-suite.mjs) is
// that answer. The K0 cases make the keeper fail each clause of its readiness: the run is refused before
// the guardian starts.
//
// G10, G10s and O1-O4 fail or cut short one read of the live remote script's start time by the keeper,
// after go and as it starts: an unreadable script is not a gone one, so the keeper takes nothing over
// and the record stays the script's.
//
// The L cases (E3e) kill the remote script while work it started is still in flight: the guardian's
// launcher before the guardian's scope, the rename of the go record or of the release record. The
// keeper acts on no absence until that work has ended, which it learns by taking the run's in-flight
// lock (.lab/runs/<run id>.inflight), and a record it cannot read (L2e-L2g) is not an absent one.
// G0g and K0h make the guardian's and the keeper's part of that lock fail their readiness. E3f: a
// release record that is not the script's own lets no keeper go (L4a, L4b). E3g: the keeper reads each
// record itself, every byte of it (L4c: a NUL byte inside the script's own text is no release), and
// takes a record for absent only when a lookup in a directory it can search finds nothing: a go record
// it cannot read, also with QUOTING_STYLE=shell-always in its environment (L2e, L2f), or one cut short
// (L2g), keeps the run going with both locks held. L2e-L2g replace E3e's and E3f's L2a-L2d, whose
// stand-ins for cat and grep a reader that starts no program never meets. E3h: the keeper decides on a
// record only through the run's record reader (the supervisor run with `--record`), which decides on
// the system's own error codes, and compares what it says byte for byte, never through a pattern. L2i
// makes the lookup of a go record that is there fail with EIO, a fault at the lookup boundary (a
// library preloaded into the run's node, LAB_FAULT_*), which the shell's own reader took for absence;
// L1f is its control, a go record that never comes, absent through the same fault. With
// BASHOPTS=nocasematch in the run's environment, a release record in other capitals lets no keeper go
// (L4d), the script's exact release still does (L4e), and a go record in other capitals names no
// guardian (L2h). meh4: none of the run's bash startup state or node options reaches the keeper, its
// record reader or its gate, and no bash the script starts takes the bash startup state the script
// inherited (L5a-L5d); nocasematch in the run's environment (L2h, L4d, L4e, and through BASH_ENV
// L4f) and QUOTING_STYLE (L2f) therefore no longer reach the keeper, and the comparisons it makes are
// judged on their own by the unit cases (RC7). The script sets its own shell options before anything
// else (the review of f06d2a3 and c035d81): with SHELLOPTS=errexit in the run's environment, a script
// whose guardian leaves with 77 still waits for its own gate and releases the run (S16e, the keeper
// alive), or reports the keeper lost with 79 (K1e, the keeper killed), and one whose keeper dies as it
// starts still refuses the run through its gate (K0i). The unit cases RE1-RE3 judge its removal of the
// bash startup state, by name and whatever IFS was, and its refusal when it cannot prove that removal.
//
// The registration cases (R) make one record of the holders' fail to be written or renamed into
// place, the script's own start time unreadable, or the bash startup state it inherited impossible to
// remove (R9: refused before it takes a lock): the run is refused before anything of it starts, no go
// is ever written, and the locks go only as the gate allows.
//
// Run ids: random, or taken in order from LAB_PROOF_RUN_IDS (comma-separated, 12 hex digits each)
// when a containment wrapper must register each unit before it is launched.

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync,
  unlinkSync, writeFileSync, writeSync} from 'node:fs';
import {tmpdir, totalmem} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import * as suite from './lab-suite.mjs';
import {GUARDIAN_EXIT, READ_TIMEOUT_MS, SUPERVISOR_EXIT, cgroupPathOf, expectedMemoryMaxBytes, guardianUnitName, runUnitsWithGuardian, supervisorUnitName,
  telemetryUnitName, unitName} from './lab-supervisor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_PATH = process.env.LAB_PROOF_OWNER;
const MUTANT = process.env.LAB_PROOF_MUTANT ?? null;
const CGROUP_ROOT = '/sys/fs/cgroup';
const PAGE_SIZE = Number(spawnSync('getconf', ['PAGESIZE'], {encoding: 'utf8'}).stdout.trim());
const LIMITS = Object.freeze({cpuQuotaPercent: 50, memoryMax: '192M', tasksMax: 64});

function which(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], {encoding: 'utf8'}).stdout.trim();
  if (!found.startsWith('/')) throw new Error(`no ${name} on this host`);
  return found;
}
const REAL = Object.freeze({systemctl: which('systemctl'), systemdRun: which('systemd-run'), setsid: which('setsid'), perl: which('perl'), mv: which('mv'),
  cat: which('cat')});

// Run ids handed out in order, or random.
const RUN_IDS = (process.env.LAB_PROOF_RUN_IDS ?? '').split(',').filter(Boolean);
if (!RUN_IDS.every((id) => /^[a-f0-9]{12}$/.test(id))) throw new Error('LAB_PROOF_RUN_IDS must be 12-hex-digit run ids, comma-separated');
function nextRunId() {
  if (!process.env.LAB_PROOF_RUN_IDS) return randomBytes(6).toString('hex');
  const id = RUN_IDS.shift();
  if (!id) throw new Error('LAB_PROOF_RUN_IDS is used up');
  return id;
}

// The release gate, disabled: the script's and the keeper's leave their loops at once.
const NO_GATE = {
  script: [['    "$NODE" .lab/supervisor.mjs --settle', '    true || "$NODE" .lab/supervisor.mjs --settle']],
  guardian: [['    "$NODE" .lab/supervisor.mjs --settle --gate keeper', '    true || "$NODE" .lab/supervisor.mjs --settle --gate keeper']],
};

// meh4: the parts of the remote script's beginning that its mutants change, as the rendered script has
// them (`script`, which the lab cases judge) and as its template in lab-suite.mjs has them (`template`,
// which the unit cases judge, through the selftest's fixture). Each mutant changes both alike.
const SCRIPT_SHOPT_PATTERN = '*:dotglob:*|*:expand_aliases:*|*:extdebug:*|*:extglob:*|*:failglob:*|*:globstar:*|*:inherit_errexit:*|*:lastpipe:*|*:nocaseglob:*|*:nocasematch:*|*:nullglob:*|*:xpg_echo:*';
const PROLOGUE = {
  // The script's own options.
  options: {
    script: 'set +o allexport +o emacs +o errexit +o errtrace +o functrace +o histexpand +o history +o ignoreeof +o keyword +o monitor +o noclobber +o noglob +o nolog +o notify +o onecmd +o physical +o pipefail +o posix +o privileged +o verbose +o vi +o xtrace -o braceexpand -o hashall -o interactive-comments -o nounset\n' +
      'shopt -u dotglob expand_aliases extdebug extglob failglob globstar inherit_errexit lastpipe nocaseglob nocasematch nullglob xpg_echo\n',
    template: "set ${scriptOptions}\nshopt -u ${SCRIPT_SHOPT_OFF.join(' ')}\n",
  },
  // The removal of each function by its name, as a whole line, without globbing.
  removal: {
    script: "set -f\nIFS=$'\\n'\nfor _f in $(compgen -A function); do unset -f -- \"$_f\"; done\nset +f\nunset IFS _f\n",
    template: "set -f\nIFS=$'\\\\n'\nfor _f in $(compgen -A function); do unset -f -- \"$_f\"; done\nset +f\nunset IFS _f\n",
  },
  exports: 'export -n SHELLOPTS BASHOPTS\nunset BASH_ENV ENV\n',
  // The proof that no function, none of the startup state in the environment and no IFS is left.
  state: {
    script: '[ -z "$(declare -F)" ] && [ -z "${BASH_ENV+x}${ENV+x}${IFS+x}" ] && [ "${SHELLOPTS@a}${BASHOPTS@a}" = rr ] ',
    template: '[ -z "$(declare -F)" ] && [ -z "\\${BASH_ENV+x}\\${ENV+x}\\${IFS+x}" ] && [ "\\${SHELLOPTS@a}\\${BASHOPTS@a}" = rr ] ',
  },
  // Of it, the proof that no function and no IFS is left.
  names: {
    script: ['[ -z "$(declare -F)" ] && [ -z "${BASH_ENV+x}${ENV+x}${IFS+x}" ]', '[ -z "${BASH_ENV+x}${ENV+x}" ]'],
    template: ['[ -z "$(declare -F)" ] && [ -z "\\${BASH_ENV+x}\\${ENV+x}\\${IFS+x}" ]', '[ -z "\\${BASH_ENV+x}\\${ENV+x}" ]'],
  },
  // The proof of the script's own options.
  inForce: {
    script: `&&\n  [ "$SHELLOPTS" = braceexpand:hashall:interactive-comments:nounset ] && case :$BASHOPTS: in ${SCRIPT_SHOPT_PATTERN}) false ;; esac `,
    template: "&&\n  [ \"$SHELLOPTS\" = ${SCRIPT_OPTIONS_ON.join(':')} ] && case :$BASHOPTS: in ${scriptShoptPattern}) false ;; esac ",
  },
  // The refusal when it cannot prove them.
  refusal: {
    script: '||\n  { printf \'LAB %s\\n\' \'{"t":"error","reason":"cannot clear the bash startup state it inherited"}\'; exit 70; }\n',
    template: '||\n  { printf \'LAB %s\\\\n\' \'{"t":"error","reason":"cannot clear the bash startup state it inherited"}\'; exit 70; }\n',
  },
};

// Broken supervisors, each of which some case must catch. A mutant names exact text, which must
// occur once.
const MUTANTS = {
  // Stop by killing the driver alone, without the gate, which would kill the scope.
  'direct-child-kill': {
    supervisor: [['    kill() { return killCgroup(dir); },', "    kill() { try { process.kill(child.pid, 'SIGKILL'); return true; } catch { return false; } },"]],
    ...NO_GATE,
  },
  // Report every scope empty at once, and release without the gate.
  'release-before-empty': {
    supervisor: [['  const populatedAtStart = !SETTLED.has(state);', "  const populatedAtStart = !SETTLED.has(state);\n  if (populatedAtStart !== undefined) return {empty: true, state: 'empty', populatedAtStart, kills: 0, waitedMs: 0};"]],
    ...NO_GATE,
  },
  // Release without the gate.
  'no-release-gate': {supervisor: [], ...NO_GATE},
  // Ignore a lost expected source.
  'no-telemetry-stop': {
    supervisor: [['  if (lost.length) return {reason: STOP_REASON.TELEMETRY', '  if (false) return {reason: STOP_REASON.TELEMETRY'],
      ['  if (reading?.state !== READING_OK) return', '  if (false) return']],
    script: [],
  },
  // Read the owner on the supervisor's own thread during the run, as the reviewed version did.
  'read-on-loop': {
    supervisor: [['  const run = superviseRun({read: () => readThroughReader(channel), expected,',
      "  const direct = await import(pathToFileURL(join(here, 'thermal-owner.mjs')).href);\n" +
      '  const run = superviseRun({read: () => direct.readThermalHeadroom(options.sysRoot ? {sensors: () => null, sysRoot: options.sysRoot} : {}), expected,']],
    script: [],
  },
  // Wait for a reading as long as it takes.
  'no-read-deadline': {
    supervisor: [['    }, readTimeoutMs);\n    Promise.resolve().then(read)', '    }, readTimeoutMs * 1000);\n    Promise.resolve().then(read)']],
    script: [],
  },
  // Wait for admission as long as it takes.
  'no-admission-deadline': {
    supervisor: [["      timer = timers.setTimeout(() => finish({ok: false, outcome: 'telemetry-timeout'", "      timer = null && timers.setTimeout(() => finish({ok: false, outcome: 'telemetry-timeout'"]],
    script: [],
  },
  // Take a unit systemd did not answer for as settled.
  'lookup-failure-is-absence': {
    supervisor: [['  if (!answer?.ok) {\n    unknown = true;', '  if (!answer?.ok) {\n    unknown = false;']],
    script: [],
  },
  // Take a cgroup whose events cannot be read as empty.
  'unknown-is-empty': {
    supervisor: [["    if (error?.code !== 'ENOENT') return 'unknown';", "    if (error?.code !== 'ENOENT') return 'empty';"]],
    script: [],
  },
  // Settle the run's own scope alone, as the reviewed gate did.
  'gate-run-scope-only': {
    supervisor: [['  const order = gateUnits(runId, gate);', '  const order = gateUnits(runId, gate).slice(-1);']],
    script: [],
  },
  // Take any number in memory.max as the limit asked for, as the reviewed check did.
  'memory-digits-only': {
    supervisor: [["  if (memory !== null && String(observed.memoryMax ?? '').trim() !== String(memory)) {",
      "  if (memory !== null && !/^\\d+$/.test(String(observed.memoryMax ?? '').trim())) {"]],
    script: [],
  },
  // Admission: judge the final reading alone, as the reviewed version did.
  'final-reading-only': {
    supervisor: [["        if (kept(message.reading)) arm(readTimeoutMs, 'decision after a reading');", "        arm(readTimeoutMs, 'decision after a reading');"]],
    script: [],
  },
  // Admission: a part that still answers is enough, whatever its source.
  'presence-only': {
    supervisor: [['      if (next[part] !== undefined && next[part] !== source) return', '      if (false) return']],
    script: [],
  },
  // The keeper lets go of both locks as it takes the run over.
  'keeper-drops-custody': {
    supervisor: [], script: [],
    guardian: [['  # 3. The script is gone and never released the run: the keeper takes it over.\n',
      '  # 3. The script is gone and never released the run: the keeper takes it over.\n  exec 8>&- 9>&-\n']],
  },
  // The keeper runs its gate at once after a handoff, while a guardian told to go still runs the run.
  'keeper-skips-guardian-wait': {
    supervisor: [], script: [],
    guardian: [['    while :; do\n      case $(observe "$GPID" "$GSTART") in', '    while false; do\n      case $(observe "$GPID" "$GSTART") in']],
  },
  // The keeper stays in the script's session, and readiness does not ask for its own.
  'keeper-in-script-session': {
    supervisor: [],
    script: [[' setsid bash .lab/guardian.sh --keep', ' bash .lab/guardian.sh --keep']],
    guardian: [['  [ "$SID" = "$PID" ] || no', '  :'], ['  [ "$SID" != "$(proc_field "$SHELL_PID" 6)" ] || no', '  :']],
  },
  // The script takes the keeper's readiness, and its overlap at the release, on trust.
  'no-keeper-verify': {
    supervisor: [],
    script: [['keeper_ready() { KPROOF=$(bash .lab/guardian.sh --verify keeper', 'keeper_ready() { return 0; KPROOF=$(bash .lab/guardian.sh --verify keeper']],
  },
  // The script releases the run without proving the keeper still holds both locks.
  'no-overlap-check': {supervisor: [], script: [['  settle\n  if ! keeper_ready; then', '  settle\n  if false; then']]},
  // The script writes its release record, valid and whole, before its gate has settled the run.
  'released-before-settle': {
    supervisor: [],
    script: [['release() {\n  settle\n', 'release() {\n  put ".lab/runs/.$RUN.released.tmp" ".lab/runs/$RUN.released" "released=script"\n  settle\n']],
  },
  // The reviewed reading: a failed or cut read of /proc/<pid>/stat is parsed, and a prefix of the start
  // time is taken for one.
  'prefix-is-identity': {
    supervisor: [], script: [],
    guardian: [['  s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1\n', '  s=$(cat "/proc/$1/stat" 2>/dev/null)\n'],
      ['  [ "${#STAT[@]}" -ge 21 ] && [[ ${STAT[19]} =~ ^[0-9]+$ ]]', '  [ "${#STAT[@]}" -ge 20 ] && [[ ${STAT[19]} =~ ^[0-9]+$ ]]']],
  },
  // The guardian, and so the supervisor, inherits both locks, and readiness does not ask.
  'guardian-keeps-locks': {
    supervisor: [],
    script: [[' <&0 8>&- 9>&- &\n', ' <&0 &\n']],
    guardian: [['      [ "$target" != "$(readlink -f -- "$MLOCK")" ] && [ "$target" != "$(readlink -f -- "$CLOCK")" ] ||', '      : ||']],
  },
  // The script leaves without its gate, also when the guardian was lost.
  'no-shell-gate': {supervisor: [], script: NO_GATE.script},
  // The keeper leaves without its gate after a handoff.
  'keeper-skips-gate': {supervisor: [], script: [], guardian: NO_GATE.guardian},
  // The keeper never takes the run over.
  'no-handoff': {
    supervisor: [], script: [],
    guardian: [['    case $(observe "$SHELL_PID" "$SHELL_START") in\n      gone) break ;;', '    case $(observe "$SHELL_PID" "$SHELL_START") in\n      gone) ;;']],
  },
  // The gate leaves the guardian's scope out.
  'gate-excludes-guardian': {
    supervisor: [['  if (gate === SETTLE_GATE.SCRIPT || gate === SETTLE_GATE.KEEPER) return runUnitsWithGuardian(runId);',
      '  if (gate === SETTLE_GATE.SCRIPT || gate === SETTLE_GATE.KEEPER) return runUnits(runId);']],
    script: [],
  },
  // A guardian that is not ready, or whose registration failed, is left to run.
  'no-fence': {supervisor: [], script: [['  [ -z "$GPID" ] || kill -KILL "$GPID" 2>/dev/null\n', '']]},
  // A process that cannot be read is gone.
  'unknown-is-death': {supervisor: [], script: [], guardian: [['  echo unknown\n}', '  echo gone\n}']]},
  // Every gate's answer says it is the script's.
  'gate-misnamed': {supervisor: [['gate: options.gate, runId: options.runId', "gate: 'script', runId: options.runId"]], script: []},
  // The script goes on when a holder record could not be written, as the reviewed script did.
  'unchecked-holder-records': {
    supervisor: [],
    script: [[` || { emit '{"t":"error","reason":"cannot write the machine holder record"}'; exit 70; }`, ''],
      [` || { emit '{"t":"error","reason":"cannot write the run holder record"}'; exit 70; }`, '']],
  },
  // The script says go when the guardian's scope record, or the go itself, could not be written.
  'unchecked-guardian-records': {
    supervisor: [],
    script: [[" || refuse 'cannot write the guardian scope record'", ''], [" || refuse 'cannot write the go record'", '']],
  },
  // The guardian goes on when its readiness record could not be written, as the reviewed guardian did.
  'unchecked-readiness': {
    supervisor: [], script: [],
    guardian: [['if ! put "$RUNS/.$RUN.guardian.tmp" "$RUNS/$RUN.guardian" "$READINESS"; then', 'if ! put "$RUNS/.$RUN.guardian.tmp" "$RUNS/$RUN.guardian" "$READINESS" && false; then']],
  },
  // A record renamed onto a directory of its name moves into it.
  'rename-into-directory': {supervisor: [], script: [['mv -fT -- "$1" "$2"', 'mv -f -- "$1" "$2"']]},
  // A handoff is reported as recorded whether or not its record was renamed into place.
  'handoff-claimed': {
    supervisor: [], script: [],
    guardian: [['    if put "$LOCKDIR/.machine.holder.$ME.tmp" "$LOCKDIR/machine.holder.json" "$mine"; then',
      '    if put "$LOCKDIR/.machine.holder.$ME.tmp" "$LOCKDIR/machine.holder.json" "$mine" || :; then']],
  },
  // E3h. The reviewed E3g reader restored: the shell's own reading, and absence from its own lookups,
  // none of which tells ENOENT from another failure. meh4: the lookup fault now reaches the run's node
  // alone, and nocasematch no longer reaches the keeper, so this mutant, release-by-case and
  // go-by-pattern are judged by the unit cases (RC1, RC6, RC7), not in the lab.
  'record-by-shell': {supervisor: [], script: [], guardian: [["record() {\n  local LC_ALL=C answer= code=\n  REC=\n  { IFS= read -r -d '' -n 300 answer; IFS= read -r -d '' -n 8 code; } 2>/dev/null < <(\"$NODE\" .lab/supervisor.mjs --record \"$1\" </dev/null 2>/dev/null; printf '\\0%s\\0' \"$?\")\n  [ \"$code\" = 0 ] || return 2\n  [ \"$answer\" = $'absent\\n' ] && return 1\n  REC=${answer#whole }\n  REC=${REC%$'\\n'}\n  [ \"whole $REC\"$'\\n' = \"$answer\" ] && [[ $REC =~ ^[!-~]+$ ]] && return 0\n  REC=\n  return 2\n}\n",
    "record() {\n  local LC_ALL=C text= line opened= status=\n  REC=\n  { opened=1; IFS= read -r -d '' -n 256 text; status=$?; } 2>/dev/null < \"$1\"\n  if [ -n \"$opened\" ]; then\n    line=${text%$'\\n'}\n    [ \"$status\" = 1 ] && [ \"$line\"$'\\n' = \"$text\" ] && [[ $line =~ ^[!-~]+$ ]] && { REC=$line; return 0; }\n  elif [[ ! -e $1 && ! -L $1 && -d ${1%/*} && -x ${1%/*} ]]; then\n    return 1\n  fi\n  return 2\n}\n"]]},
  // E3h. The reader takes any open that failed for a lookup that found nothing.
  'lookup-error-is-absence': {supervisor: [["    if (error?.code !== 'ENOENT') return UNKNOWN_RECORD;\n", '']], script: [], guardian: []},
  // E3h. The live keeper's release through a pattern, as E3g's had it, which follows nocasematch.
  'release-by-case': {supervisor: [], script: [], guardian: [["    case $? in\n      0) [ \"$REC\" = released=script ] && leave_released ;;\n      1) MARKED=-1 ;;\n    esac\n", "    case $?:$REC in\n      0:released=script) leave_released ;;\n      1:*) MARKED=-1 ;;\n    esac\n"]]},
  // E3h. The go record through a pattern, as E3g's had it, which follows nocasematch.
  'go-by-pattern': {supervisor: [], script: [], guardian: [["[ \"${REC:0:3}\" = go= ] && [[ ${REC:3} =~ ^([0-9]+):([0-9]+)$ ]]", '[[ $REC =~ ^go=([0-9]+):([0-9]+)$ ]]']]},
  // E3h, the record reader's own mutants, which its unit cases RC1-RC6 judge: no bound; any byte; one
  // read and no more; a read that fails taken for the record's end; a link followed; a directory taken
  // for the same one without a look after the open; and the keeper's record taking an answer whatever
  // the reader's status, through a command substitution, or without its line's end.
  'reader-unbounded': {supervisor: [['      if (length >= RECORD_LIMIT) return UNKNOWN_RECORD;\n', '']], script: [], guardian: []},
  'reader-any-bytes': {supervisor: [['    for (let at = 0; at < length - 1; at += 1) if (bytes[at] < 0x21 || bytes[at] > 0x7e) return UNKNOWN_RECORD;\n', '']], script: [], guardian: []},
  'reader-one-read': {
    supervisor: [['      if (count === 0) break;\n      length += count;\n      if (length >= RECORD_LIMIT) return UNKNOWN_RECORD;\n    }\n',
      '      length += count;\n      if (length >= RECORD_LIMIT) return UNKNOWN_RECORD;\n      break;\n    }\n']],
    script: [], guardian: [],
  },
  'reader-read-error-is-end': {
    supervisor: [['      const count = fs.readSync(fd, bytes, length, RECORD_LIMIT - length, null);\n',
      '      let count;\n      try { count = fs.readSync(fd, bytes, length, RECORD_LIMIT - length, null); } catch { count = 0; }\n']],
    script: [], guardian: [],
  },
  'reader-follows-links': {supervisor: [['FS.O_RDONLY | FS.O_NOFOLLOW', 'FS.O_RDONLY']], script: [], guardian: []},
  'reader-directory-unconfirmed': {
    supervisor: [["    return after.isDirectory() && after.dev === before.dev && after.ino === before.ino ? {state: 'absent'} : UNKNOWN_RECORD;\n", "    return {state: 'absent'};\n"]],
    script: [], guardian: [],
  },
  'answer-status-unchecked': {supervisor: [], script: [], guardian: [['  [ "$code" = 0 ] || return 2\n', '']]},
  'answer-by-substitution': {supervisor: [], script: [], guardian: [["  { IFS= read -r -d '' -n 300 answer; IFS= read -r -d '' -n 8 code; } 2>/dev/null < <(\"$NODE\" .lab/supervisor.mjs --record \"$1\" </dev/null 2>/dev/null; printf '\\0%s\\0' \"$?\")\n", "  answer=$(\"$NODE\" .lab/supervisor.mjs --record \"$1\" </dev/null 2>/dev/null); code=$?; answer+=$'\\n'\n"]]},
  'answer-without-line-end': {supervisor: [], script: [], guardian: [["  [ \"whole $REC\"$'\\n' = \"$answer\" ] && [[ $REC =~ ^[!-~]+$ ]] && return 0\n", "  [ \"${answer:0:6}\" = \"whole \" ] && [[ $REC =~ ^[!-~]+$ ]] && return 0\n"]]},
  // E3f. The keeper leaves on any release record that is not empty while the script lives, as E3e's did.
  'release-marker-unchecked': {supervisor: [], script: [], guardian: [["    record \"$RELEASED\"\n    case $? in\n      0) [ \"$REC\" = released=script ] && leave_released ;;\n      1) MARKED=-1 ;;\n    esac\n", "    [ -s \"$RELEASED\" ] && leave_released\n    record \"$RELEASED\"\n    case $? in\n      0) [ \"$REC\" = released=script ] && leave_released ;;\n      1) MARKED=-1 ;;\n    esac\n"]]},
  // E3e. The keeper acts on what is absent at once, without waiting for the script's work in flight.
  'keeper-ignores-inflight': {supervisor: [], script: [], guardian: [['  until flock -n 6; do\n', '  until :; do\n']]},
  // The guardian's launcher does not hold the in-flight lock, and readiness does not ask.
  'launcher-without-fd7': {
    supervisor: [],
    script: [[' <&0 8>&- 9>&- &\n', ' <&0 7>&- 8>&- 9>&- &\n']],
    guardian: [['    holds_lock "$PID" 7 "$INFLIGHT" || no "fd 7 of the guardian does not hold the run\'s in-flight lock"\n', '']],
  },
  // The guardian keeps the in-flight lock past its go, so the supervisor and the run inherit it.
  'guardian-keeps-fd7': {supervisor: [], script: [], guardian: [['\nexec 7>&-\n', '\n']]},
  // The keeper reads the go record once, unchecked, as the reviewed keeper did.
  'go-read-unchecked': {
    supervisor: [], script: [],
    guardian: [['    record "$RUNS/$RUN.go"\n    case $? in\n', '    REC=$(cat "$RUNS/$RUN.go" 2>/dev/null)\n    [[ $REC =~ ^go=([0-9]+):([0-9]+)$ ]] || break\n    case 0 in\n']],
  },
  // A record that cannot be read is an absent one.
  'unknown-is-absent': {supervisor: [], script: [], guardian: [['  REC=\n  return 2\n}', '  REC=\n  return 1\n}']]},
  // The keeper is started with the script's in-flight lock, and readiness does not ask.
  'keeper-holds-inflight': {
    supervisor: [],
    script: [[' </dev/null 7>&- &\n', ' </dev/null &\n']],
    guardian: [['      ! holds_lock "$PID" "${fd##*/}" "$INFLIGHT" || no "the keeper holds the run\'s in-flight lock on fd ${fd##*/}"\n', '      :\n']],
  },
  // meh4. The keeper is started with the whole of the run's environment, not its allow-list alone.
  'keeper-inherits-environment': {supervisor: [], script: [[' -- env -i ', ' -- env ']], guardian: []},
  // meh4. What the script starts takes the bash startup state the script inherited: none of it is
  // removed, and its absence is not proven.
  'script-keeps-startup-state': {
    supervisor: [], guardian: [],
    script: [[PROLOGUE.removal.script + PROLOGUE.exports, ''], [`${PROLOGUE.state.script}&&\n  `, '']],
    template: [[PROLOGUE.removal.template + PROLOGUE.exports, ''], [`${PROLOGUE.state.template}&&\n  `, '']],
  },
  // meh4 (the review of f06d2a3 and c035d81, P1). The script's own shell keeps the options it inherited:
  // it sets nounset alone, as f06d2a3 did, and proves none of its options.
  'script-keeps-own-options': {
    supervisor: [], guardian: [],
    script: [[PROLOGUE.options.script, 'set -u\n'], [PROLOGUE.inForce.script, '']],
    template: [[PROLOGUE.options.template, 'set -u\n'], [PROLOGUE.inForce.template, '']],
  },
  // meh4 (the review, P2). Functions are removed by the words of compgen's answer, split on the IFS the
  // script took and globbed, as f06d2a3 did (IFS is unset after, as now), and no function left is
  // proven absent.
  'startup-removal-by-words': {
    supervisor: [], guardian: [],
    script: [[PROLOGUE.removal.script, 'for _f in $(compgen -A function); do unset -f "$_f"; done\nunset IFS _f\n'], PROLOGUE.names.script],
    template: [[PROLOGUE.removal.template, 'for _f in $(compgen -A function); do unset -f "$_f"; done\nunset IFS _f\n'], PROLOGUE.names.template],
  },
  // meh4 (the review, P2). Nothing is proven: the script goes on with whatever it could not remove.
  'startup-removal-unchecked': {
    supervisor: [], guardian: [],
    script: [[PROLOGUE.state.script + PROLOGUE.inForce.script + PROLOGUE.refusal.script, '']],
    template: [[PROLOGUE.state.template + PROLOGUE.inForce.template + PROLOGUE.refusal.template, '']],
  },
  // Readiness asks nothing of the in-flight lock.
  'no-inflight-verify': {
    supervisor: [], script: [],
    guardian: [['    holds_lock "$PID" 7 "$INFLIGHT" || no "fd 7 of the guardian does not hold the run\'s in-flight lock"\n', ''],
      ['    [ "$(readlink "/proc/$PID/fd/6" 2>/dev/null)" = "$(readlink -f -- "$INFLIGHT")" ] || no "fd 6 of the keeper is not the run\'s in-flight lock"\n', ''],
      ['      ! holds_lock "$PID" "${fd##*/}" "$INFLIGHT" || no "the keeper holds the run\'s in-flight lock on fd ${fd##*/}"\n', '      :\n']],
  },
};

function mutate(text, replacements) {
  let out = text;
  for (const [from, to] of replacements) {
    const count = out.split(from).length - 1;
    if (count !== 1) throw new Error(`mutant anchor occurs ${count} times: ${from}`);
    // Each replacement as it is written: a string replacement's $', $&, $` and $$ are patterns.
    out = out.replace(from, () => to);
  }
  return out;
}

const FAKE_DRIVER = `
import {spawn} from 'node:child_process';
import {closeSync, readFileSync, readdirSync, readlinkSync} from 'node:fs';
const emit = (fact) => process.stdout.write('LAB ' + JSON.stringify(fact) + '\\n');
// Close only what really is a lock file: the other descriptors are Node's own.
const inherited = [];
for (const fd of readdirSync('/proc/self/fd')) {
  let target = '';
  try { target = readlinkSync('/proc/self/fd/' + fd); } catch { continue; }
  if (/(machine\\.lock|\\.lab\\/lock)$/.test(target)) { closeSync(Number(fd)); inherited.push(target); }
}
const pidFile = process.cwd() + '/.lab/orphan.pid';
const tree = {
  direct: spawn('sleep', ['3001'], {stdio: 'ignore'}),
  session: spawn('setsid', ['sh', '-c', 'cd / && exec sleep 3002'], {stdio: 'ignore'}),
  orphanParent: spawn('sh', ['-c', 'sleep 3003 & echo $! > ' + pidFile + '; exit 0'], {stdio: 'ignore'}),
  respawner: spawn('sh', ['-c', 'trap "" TERM HUP INT; while :; do sleep 3004; done'], {stdio: 'ignore'}),
};
setTimeout(() => {
  const pids = {direct: tree.direct.pid, session: tree.session.pid, respawner: tree.respawner.pid,
    orphan: Number(readFileSync(pidFile, 'utf8').trim())};
  emit({t: 'tree', pids, inherited, driverPid: process.pid});
  emit({t: 'ready'});
}, 400);
let buffer = '';
let header = false;
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (!header) { const at = buffer.indexOf('\\n'); if (at === -1) return; header = true; buffer = buffer.slice(at + 1); }
  let at;
  while ((at = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    if (line.includes('"end":true')) process.exit(0);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

// A simulated sysfs tree the owner reads: a coretemp package sensor and an NVMe Sensor 2.
function writeSysfs(root, {cpu = '50000', nvme = '40000'} = {}) {
  const cpuDir = join(root, 'class/hwmon/hwmon0');
  const nvmeDir = join(root, 'class/hwmon/hwmon1');
  mkdirSync(cpuDir, {recursive: true});
  mkdirSync(nvmeDir, {recursive: true});
  writeFileSync(join(cpuDir, 'name'), 'coretemp\n');
  writeFileSync(join(cpuDir, 'temp1_label'), 'Package id 0\n');
  writeFileSync(join(nvmeDir, 'name'), 'nvme\n');
  writeFileSync(join(nvmeDir, 'temp2_label'), 'Sensor 2\n');
  setSensor(root, 'cpu', cpu);
  setSensor(root, 'nvme', nvme);
}

const sensorFile = (root, part) => (part === 'cpu' ? join(root, 'class/hwmon/hwmon0/temp1_input') : join(root, 'class/hwmon/hwmon1/temp2_input'));

// A CPU package thermal zone, which the owner asks before the hwmon coretemp sensor.
function setZone(root, value) {
  const zone = join(root, 'class/thermal/thermal_zone0');
  mkdirSync(zone, {recursive: true});
  writeFileSync(join(zone, 'type'), 'x86_pkg_temp\n');
  writeFileSync(join(zone, 'temp'), `${value}\n`);
}

// `null` removes the sensor; 'fifo' makes it a FIFO nobody writes, whose read never returns.
function setSensor(root, part, value) {
  const file = sensorFile(root, part);
  if (existsSync(file)) unlinkSync(file);
  if (value === 'fifo') assert.equal(spawnSync('mkfifo', [file]).status, 0, 'mkfifo');
  else if (value !== null) writeFileSync(file, `${value}\n`);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const alive = (pid) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(safeRead(`/proc/${pid}/status`));
function safeRead(path) { try { return readFileSync(path, 'utf8'); } catch { return ''; } }

// What `ps` says of these processes, for a failure message.
function described(pids) {
  return pids.length ? spawnSync('ps', ['-o', 'pid,ppid,pgid,sid,stat,lstart,args', '-p', pids.join(',')], {encoding: 'utf8'}).stdout : '';
}

// Every live process whose environment carries the token.
function tokenProcesses(token) {
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let environ;
    try { environ = readFileSync(`/proc/${entry}/environ`, 'latin1'); } catch { continue; }
    if (environ.split('\0').includes(`LAB_PROOF_TOKEN=${token}`) && alive(Number(entry))) found.push(Number(entry));
  }
  return found;
}

// The start time of a live process, the 22nd field of its stat, or null.
function startTimeOf(pid) {
  const fields = safeRead(`/proc/${pid}/stat`).replace(/^.*\) /s, '').split(' ');
  return fields.length > 19 ? fields[19] : null;
}
// The live processes the proof may signal for a case: only those whose membership of the case the
// proof established itself (bead lagrange-images-gm2a). Each that carries the case's token; each in the
// keeper's scope, by a cgroup that systemd or the keeper's record names, when that path can be the
// keeper unit's own (the gate's rule), the unit's name carrying the case's run id; and each whose launch
// one of the proof's own stand-ins recorded (<root>/launches: pid and start time), while it still has
// that start time. The keeper starts with nothing of the run's environment but its allow-list, the
// token not among it (meh4). A readiness record's pid alone makes no process a target: a record may
// name any process. (The selftest's proof mutant cleanup-by-record adds that pid back, as f06d2a3 had
// it: C1 must go red.)
function cleanupTargets(run) {
  const found = new Set(tokenProcesses(run.token));
  const unit = keeperUnitName(run.runId);
  for (const path of [unitState(unit).controlGroup, keeperOf(run)?.cgroup].filter((path) => path && cgroupPathOf(unit, path))) {
    for (const pid of safeRead(join(CGROUP_ROOT, path, 'cgroup.procs')).trim().split('\n').filter(Boolean).map(Number)) if (alive(pid)) found.add(pid);
  }
  for (const line of safeRead(join(run.root, 'launches')).split('\n')) {
    const [pid, start] = line.split(' ');
    if (/^\d+$/.test(pid ?? '') && start && alive(Number(pid)) && startTimeOf(Number(pid)) === start) found.add(Number(pid));
  }
  return [...found].sort((a, b) => a - b);
}
// Signals each of the case's targets, through `signal`: the cleanup's SIGKILL, or a case's spy.
function signalTargets(run, signal = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }) {
  for (const pid of cleanupTargets(run)) signal(pid);
}
// Every live process of the run that a case must find gone: each target, and also the process the
// keeper's readiness record names, while it has the start time recorded, so that a keeper that
// survives is seen wherever it runs. Seen, not signalled.
function runProcesses(run) {
  const found = new Set(cleanupTargets(run));
  const keeper = keeperOf(run);
  if (keeper && alive(keeper.pid) && startTimeOf(keeper.pid) === keeper.start) found.add(keeper.pid);
  return [...found].sort((a, b) => a - b);
}

// What the release keeper starts with, and nothing else: each of these names the remote script has, as
// it has it (meh4). The script's PATH begins with the node directory it was given.
const KEEPER_ENVIRONMENT = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']);
function environOf(pid) {
  return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').filter(Boolean)
    .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
}
function assertKeeperAllowList(run) {
  const expected = Object.fromEntries(KEEPER_ENVIRONMENT.filter((name) => Object.hasOwn(run.env, name))
    .map((name) => [name, name === 'PATH' ? `${run.nodeBinDir}:${run.env.PATH}` : run.env[name]]));
  const beyond = Object.keys(run.keeperEnviron).filter((name) => !KEEPER_ENVIRONMENT.includes(name));
  assert.deepEqual(beyond, [], 'the keeper started with something of the run\'s environment beyond its allow-list');
  assert.deepEqual(run.keeperEnviron, expected, 'the keeper did not start with its allow-list as the script has it');
}

// What systemd answers for a unit, through the real systemctl.
function unitState(unit) {
  const result = spawnSync(REAL.systemctl, ['--user', 'show', '--property=LoadState', '--property=ActiveState', '--property=ControlGroup', '--', unit],
    {encoding: 'utf8', timeout: 10_000});
  if (result.status !== 0) return {ok: false};
  const values = Object.fromEntries(result.stdout.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return {ok: true, loadState: values.LoadState, activeState: values.ActiveState, controlGroup: values.ControlGroup || null};
}

// The proof's own reading of a cgroup: empty only when it reads `populated 0`, or the directory is
// gone. Anything it cannot read counts as populated.
function cgroupEmpty(path) {
  const dir = join(CGROUP_ROOT, path);
  const text = safeRead(join(dir, 'cgroup.events'));
  if (/^populated 0$/m.test(text)) return true;
  if (text) return false;
  return !existsSync(dir);
}

// The supervisor's record of its scopes and the script's record of the guardian's verified scope.
function scopeRecord(run) {
  const recorded = {};
  for (const name of [`${run.runId}.scopes`, `${run.runId}.guardian-scope`]) {
    for (const line of safeRead(join(run.dir, '.lab', 'runs', name)).split('\n')) {
      const [unit, cgroup] = line.split(' ');
      if (unit && cgroup && cgroup !== '-') recorded[unit] = cgroup;
    }
  }
  return recorded;
}

// The guardian's readiness record: {pid, start, sid, cgroup}, or null.
function guardianOf(run) {
  const text = safeRead(join(run.dir, '.lab', 'runs', `${run.runId}.guardian`));
  if (!text) return null;
  const fields = Object.fromEntries(text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return {pid: Number(fields.pid), start: fields.start, sid: Number(fields.sid), cgroup: fields.cgroup};
}

// The machine's holder record, parsed, or null when there is none.
function holderRecord(run) {
  const text = safeRead(join(run.lockDir, 'machine.holder.json'));
  return text ? JSON.parse(text) : null;
}

// Every scope of the run, the guardian's and the keeper's included, as systemd and the records name
// them, is empty or gone. `keeper: false` leaves the keeper's out: at the script's exit the keeper may
// rightly still hold the locks until its next poll sees the release.
function runSettled(run, {keeper = true} = {}) {
  const recorded = scopeRecord(run);
  for (const unit of [...runUnitsWithGuardian(run.runId), sessionUnitName(run.runId), ...(keeper ? [keeperUnitName(run.runId)] : [])]) {
    const state = unitState(unit);
    if (!state.ok) return false;
    if (!state.controlGroup && state.loadState !== 'not-found' && !['inactive', 'failed'].includes(state.activeState)) return false;
    for (const path of [state.controlGroup, recorded[unit]].filter(Boolean)) if (!cgroupEmpty(path)) return false;
  }
  return true;
}

const lockFree = (file) => spawnSync('flock', ['-n', file, 'true']).status === 0;
// The disposable scope a case may start the remote script in, to kill it as a whole.
const sessionUnitName = (runId) => `lab-images-${runId}-session.scope`;

// A stand-in for systemd-run that does `body` for one unit and is the real one for every other.
function unitStandIn(unit, body) {
  return `#!/bin/bash\nunit=\nfor a in "$@"; do case $a in --unit=*) unit=\${a#--unit=} ;; esac; done\n` +
    `if [ "$unit" = '${unit}' ]; then\n${body}\nfi\nexec '${REAL.systemdRun}' "$@"\n`;
}
// A stand-in for setsid that does `body` for the guardian (`setsid bash .lab/guardian.sh <run id> ...`)
// alone, and one that does it for the keeper (`setsid bash .lab/guardian.sh --keep ...`) alone.
function guardianSetsid(body) {
  return `#!/bin/bash\nif [ "$2" = .lab/guardian.sh ] && [ "$3" != --keep ]; then\n${body}\nfi\nexec '${REAL.setsid}' "$@"\n`;
}
// The keeper's stand-in first records its launch, its pid and start time, which the keeper keeps
// through each exec: the proof's own evidence that the process is the case's (gm2a).
const recordLaunch = (root) => `printf '%s %s\\n' "$$" "$(cut -d' ' -f22 /proc/$$/stat)" >> '${root}/launches'`;
function keeperSetsid(body) {
  return (runId, root) => `#!/bin/bash\nif [ "$2" = .lab/guardian.sh ] && [ "$3" = --keep ]; then\n${recordLaunch(root)}\n${body}\nfi\nexec '${REAL.setsid}' "$@"\n`;
}
// A stand-in for cat that fails every read by lab-guardian.sh --start: the remote script cannot read
// its own start time. Every other cat is the real one.
const selfReadFails = () => `#!/bin/bash
mapfile -d '' -t caller < "/proc/$PPID/cmdline" 2>/dev/null
if [ "$#" = 1 ] && [ "\${caller[1]:-}" = .lab/guardian.sh ] && [ "\${caller[2]:-}" = --start ]; then
  echo "cat: $1: cannot be read (proof)" >&2
  exit 1
fi
exec '${REAL.cat}' "$@"
`;
// A stand-in for systemctl whose `show` of the guardian's unit fails while <root>/guardian-lookup-fails
// exists. Only the release gate asks for that unit, whoever runs it.
const guardianLookupFails = (runId, root) => `#!/bin/bash
for a in "$@"; do last=$a; done
if [ -e '${root}/guardian-lookup-fails' ] && [ "\${2:-}" = show ] && [ "\${last:-}" = '${guardianUnitName(runId)}' ]; then
  echo 'Failed to get properties: no answer for the guardian unit (proof)' >&2
  exit 1
fi
exec '${REAL.systemctl}' "$@"
`;
// One process that waits, then becomes the real systemd-run: a launcher that is slow to start its scope.
const slowLaunch = (seconds) => `exec '${REAL.perl}' -e 'select(undef, undef, undef, ${seconds}); exec { $ARGV[0] } @ARGV' '${REAL.systemdRun}' "$@"`;

// An independent contender for a lock: its own flock process, outside every scope of the run and
// sharing no descriptor with it, blocked from now until it gets the lock. It records the time it
// got it and, at that moment, each named cgroup's state. Answers {pid, got} with `got` resolving to
// {at (ms), states}, or null if it gave up.
function contend(lock, paths, waitSeconds = 600) {
  const record = 'n=$(date +%s%N); out=$n; for p in "$@"; do e=/sys/fs/cgroup$p/cgroup.events; ' +
    'if [ -d /sys/fs/cgroup$p ]; then s=$(grep "^populated" "$e" 2>/dev/null | tr " " "="); [ -n "$s" ] || s=unreadable; else s=gone; fi; ' +
    'out="$out $s"; done; echo "$out"';
  const child = spawn('flock', ['-w', String(waitSeconds), lock, 'sh', '-c', record, 'sh', ...paths],
    {env: {PATH: process.env.PATH}, stdio: ['ignore', 'pipe', 'ignore']});
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  // 'close', not 'exit': the child's output may still be unread when it has exited.
  const got = new Promise((done) => child.on('close', (code) => {
    const [stamp, ...states] = out.trim().split(' ');
    done(code === 0 && stamp ? {at: Math.floor(Number(stamp) / 1e6), states: Object.fromEntries(paths.map((path, index) => [path, states[index]]))} : null);
  }));
  return {pid: child.pid, got, kill: () => { try { child.kill('SIGKILL'); } catch { /* gone */ } }};
}

// The release keeper (lab-guardian.sh --keep, beads lagrange-images-1abv and -idhw). It holds both
// locks beside the remote script, in a scope of its own outside the four the gate proves, and launches
// nothing. Once the script is known to be gone it hands the run over to itself and drives the same
// four-scope gate.
const keeperUnitName = (runId) => `lab-images-${runId}-keeper.scope`;
// A record of the run's, as its key=value lines, or null.
function recordOf(run, name) {
  const text = safeRead(runRecord(run, name));
  if (!text) return null;
  return Object.fromEntries(text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}
// The keeper's readiness record: {pid, start, cgroup}, or null.
function keeperOf(run) {
  const fields = recordOf(run, 'keeper');
  return fields && {pid: Number(fields.pid), start: fields.start, cgroup: fields.cgroup};
}
// Every process one of whose open file descriptions holds the flock on `file`, by fdinfo.
function lockHolders(file) {
  let target;
  try { target = realpathSync(file); } catch { return []; }
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let fds;
    try { fds = readdirSync(`/proc/${entry}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link;
      try { link = readlinkSync(`/proc/${entry}/fd/${fd}`); } catch { continue; }
      if (link === target && /^lock:.*\bFLOCK\b/m.test(safeRead(`/proc/${entry}/fdinfo/${fd}`))) { found.push(Number(entry)); break; }
    }
  }
  return found;
}
const parentOf = (pid) => Number(safeRead(`/proc/${pid}/stat`).replace(/^.*\) /s, '').split(' ')[1]);
// Whether `pid` is `ancestor` or one of its descendants.
function descendsFrom(pid, ancestor) {
  for (let each = pid, hops = 0; each > 1 && hops < 32; each = parentOf(each), hops += 1) if (each === ancestor) return true;
  return false;
}
// The holders of `lock`, and those of them that do not descend from `ancestor`, from one complete
// reading: a holder that exits between the scan of the locks and the read of its parents (a gate pass
// or a `sleep 1` of a holder's, which inherit its descriptors and last a second at most) leaves that
// reading incomplete, and it is taken again, up to `tries` times. Null when none was complete.
function holdersOutside(lock, ancestor, tries = 20) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const holders = lockHolders(lock);
    const outside = holders.filter((pid) => !descendsFrom(pid, ancestor));
    if (outside.every((pid) => existsSync(`/proc/${pid}`))) return {holders, outside};
  }
  return null;
}
// A fact from the session or the evidence file, or null.
const factOf = (run, predicate) => run.facts.find(predicate) ?? evidenceOf(run).find(predicate) ?? null;
const isHandOver = (fact) => (fact.t === 'guardian' && fact.phase === 'takeover') || (fact.t === 'keeper' && fact.phase === 'handoff');
// The keeper's `waiting`: it took the script for gone (E3e). While the script lives, the in-flight lock
// the script holds keeps the keeper from acting on that, so a case about a live script checks it apart.
const tookForGone = (run) => factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'waiting');
// Waits until `pid` is gone.
async function gone(pid, what, timeoutMs = 30_000) {
  for (const end = Date.now() + timeoutMs; alive(pid);) {
    if (Date.now() > end) throw new Error(`${what} ${pid} is still alive`);
    await sleep(50);
  }
}
// A stand-in for cat that, while <root>/script-read-fails exists, answers one read of the remote
// script's /proc/<pid>/stat by lab-guardian.sh (in any mode but --verify and --start: the keeper's
// reads, never the script's of itself) wrongly, and records in
// <root>/script-read-failed that it did. `prefix-fail` prints the record cut inside field 22 (the start
// time) and fails; `cut-22` prints the same and succeeds; `cut-early` prints it cut before field 22 and
// succeeds; `fail-empty` prints nothing and fails. The script's pid is the one its run holder record
// names. Every other cat is the real one.
const scriptStatCut = (mode) => (runId, root) => `#!/bin/bash
if [ "$#" = 1 ] && [ -e '${root}/script-read-fails' ]; then
  sp=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\)}.*/\\1/p' '${root}/w/lagrange-images/.lab/runs/${runId}.holder' 2>/dev/null)
  mapfile -d '' -t caller < "/proc/$PPID/cmdline" 2>/dev/null
  if [ -n "$sp" ] && [ "$1" = "/proc/$sp/stat" ] && [ "\${caller[1]:-}" = .lab/guardian.sh ] && [ "\${caller[2]:-}" != --verify ] && [ "\${caller[2]:-}" != --start ] &&
    s=$('${REAL.cat}' "$1") && rm -- '${root}/script-read-fails' 2>/dev/null; then
    rest=\${s##*) }; head=\${s%"$rest"}; a=($rest); f=\${a[19]}
    case '${mode}' in
      cut-early) printf '%s%s' "$head" "\${a[*]:0:8}" ;;
      fail-empty) : ;;
      *) printf '%s%s %s' "$head" "\${a[*]:0:19}" "\${f:0:\${#f}-1}" ;;
    esac
    date +%s%N > '${root}/script-read-failed'
    case '${mode}' in prefix-fail|fail-empty) exit 1 ;; esac
    exit 0
  fi
fi
exec '${REAL.cat}' "$@"
`;

// Waits until the stand-in cat has failed its one read of the remote script's start time.
async function scriptReadFailed(run, timeoutMs = 10_000) {
  for (const end = Date.now() + timeoutMs; !existsSync(join(run.root, 'script-read-failed'));) {
    if (Date.now() > end) throw new Error('the keeper did not read the remote script\'s start time');
    await sleep(50);
  }
}
// The descriptors of `pid` that name `file`, or none when it is gone.
function lockFds(pid, file) {
  if (!pid) return [];
  let target;
  try { target = realpathSync(file); } catch { return []; }
  let fds;
  try { fds = readdirSync(`/proc/${pid}/fd`); } catch { return []; }
  return fds.filter((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === target; } catch { return false; } });
}

// One run of the remote script with the fake driver. Answers handles for the case to drive it.
// `standIns` maps a command to a stand-in's text, or to a function of the run id and the case's root
// directory answering it. `failingRename` ({target: run id => file name, from: 'start' | 'flag'})
// makes `mv` fail to rename onto that file from the start, or while `run.renameFails` exists.
// `prepare` gets {root, dir, lockDir, runId} before the script starts. `input: 'independent'` gives
// the script a FIFO as its input, whose writer is this process alone. `env` adds to the script's
// environment, which everything of the run inherits but the keeper (meh4). `nodeBinDir` is the node
// directory the script puts first on its PATH: this process's node, or a stand-in for it.
async function startRun({wallSeconds = 120, sys = {}, holdMachine = false, limits = LIMITS, failingSystemctl = false, memoryInForce = null,
  standIns = {}, launch = 'plain', failingRename = null, prepare = null, input = 'pipe', env: extraEnv = {}, nodeBinDir = dirname(process.execPath)} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lab-idhw-proof-'));
  const lockDir = join(root, 'lock');
  const sysRoot = join(root, 'sys');
  const dir = join(root, 'w', 'lagrange-images');
  const stand = join(root, 'bin');
  const systemctlFails = join(root, 'systemctl-fails');
  const renameFails = join(root, 'rename-fails');
  mkdirSync(lockDir, {recursive: true});
  mkdirSync(stand, {recursive: true});
  writeSysfs(sysRoot, sys);
  if (failingSystemctl === 'from-start') writeFileSync(systemctlFails, '');
  if (failingSystemctl) {
    writeFileSync(join(stand, 'systemctl'), `#!/bin/sh\n[ -e '${systemctlFails}' ] && { echo 'Failed to connect to bus (proof)' >&2; exit 1; }\nexec '${REAL.systemctl}' "$@"\n`);
    chmodSync(join(stand, 'systemctl'), 0o755);
  }
  if (memoryInForce) {
    writeFileSync(join(stand, 'systemd-run'), `#!/bin/bash\nargs=()\nfor a in "$@"; do [ "$a" = 'MemoryMax=${limits.memoryMax}' ] && a='MemoryMax=${memoryInForce}'; args+=("$a"); done\nexec '${REAL.systemdRun}' "\${args[@]}"\n`);
    chmodSync(join(stand, 'systemd-run'), 0o755);
  }
  const runId = nextRunId();
  for (const [name, text] of Object.entries(standIns)) {
    writeFileSync(join(stand, name), typeof text === 'function' ? text(runId, root) : text);
    chmodSync(join(stand, name), 0o755);
  }
  if (failingRename) {
    if (failingRename.from === 'start') writeFileSync(renameFails, '');
    writeFileSync(join(stand, 'mv'), `#!/bin/bash\nfor a in "$@"; do last=$a; done\nif [ -e '${renameFails}' ]; then\n` +
      `  case $last in */'${failingRename.target(runId)}') echo "mv: cannot move onto $last (proof)" >&2; exit 1 ;; esac\nfi\nexec '${REAL.mv}' "$@"\n`);
    chmodSync(join(stand, 'mv'), 0o755);
  }
  prepare?.({root, dir, lockDir, runId});
  const token = randomBytes(8).toString('hex');
  const mutant = MUTANT ? MUTANTS[MUTANT] : null;
  const supervisorSource = mutate(readFileSync(join(HERE, 'lab-supervisor.mjs'), 'utf8'), mutant?.supervisor ?? []);
  const guardianSource = mutate(readFileSync(join(HERE, 'lab-guardian.sh'), 'utf8'), mutant?.guardian ?? []);
  const script = mutate(suite.renderRemoteScript({
    dir, nodeBinDir, driverSource: FAKE_DRIVER,
    sessionSource: readFileSync(join(HERE, 'lab-session.mjs'), 'utf8'), supervisorSource, guardianSource,
    thermalOwnerSource: readFileSync(OWNER_PATH, 'utf8'), runId, limits, wallSeconds,
    holder: {agent: 'claude:idhw-proof', controller: 'proof', purpose: 'proof:supervisor', sha: 'proof', expectedMinutes: 1},
    lockWaitSeconds: 5, machineLockWaitSeconds: 2, thermalSimulation: {sysRoot},
  }), mutant?.script ?? []);
  let blocker = null;
  const machineLock = join(lockDir, 'machine.lock');
  if (holdMachine) {
    // In a process group of its own, killed as a whole: flock's sleep would outlive flock.
    blocker = spawn('flock', [machineLock, 'sleep', '60'], {stdio: 'ignore', detached: true});
    for (let tries = 0; tries < 100 && lockFree(machineLock); tries += 1) await sleep(20);
  }
  const env = {...process.env, ...extraEnv, LAB_LOCK_DIR: lockDir, LAB_PROOF_TOKEN: token, PATH: `${stand}:${process.env.PATH}`};
  // The script's input: this process's pipe, which Node closes when the script exits, or a FIFO whose
  // one writer is this process, which outlives the script: an input that stays open. The FIFO
  // is opened for reading and writing first, so that neither of the two ends blocks as it opens; the
  // script gets the reading end alone, and this process keeps the writing end alone.
  let stdin = 'pipe';
  let inputFd = null;
  if (input === 'independent') {
    const fifo = join(root, 'input');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0, 'mkfifo');
    const both = openSync(fifo, 'r+');
    stdin = openSync(fifo, 'r');
    inputFd = openSync(fifo, 'w');
    closeSync(both);
  }
  // The remote script as ssh starts it, in its own process group and session, or in a scope of its
  // own. Each way its pid is the script's.
  const bash = launch === 'session-scope'
    ? spawn(REAL.systemdRun, ['--user', '--scope', '--quiet', '--collect', `--unit=${sessionUnitName(runId)}`, '--', 'bash', '-c', script], {env, stdio: [stdin, 'pipe', 'pipe']})
    : spawn('bash', ['-c', script], {env, stdio: [stdin, 'pipe', 'pipe'], detached: launch === 'detached'});
  if (typeof stdin === 'number') closeSync(stdin);
  const facts = [];
  let buffer = '';
  let stderr = '';
  const waiters = new Set();
  bash.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.startsWith('LAB ')) continue;
      try { facts.push(JSON.parse(line.slice(4))); } catch { continue; }
      for (const waiter of waiters) waiter();
    }
  });
  bash.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  bash.stdin?.on('error', () => {});
  bash.stdout.on('error', () => {});
  const exited = new Promise((done) => bash.on('exit', (code, signal) => done({code, signal})));
  let exitedYet = null;
  exited.then((result) => { exitedYet = result; for (const waiter of waiters) waiter(); });
  const write = (text) => (inputFd === null ? bash.stdin.write(text) : writeSync(inputFd, text));
  const endInput = () => {
    if (inputFd === null) bash.stdin.end();
    else { closeSync(inputFd); inputFd = null; }
  };
  write('TAR 0\n');
  const brief = () => JSON.stringify(facts.map(({t, phase, reason}) => [t, phase, reason]));
  const fact = (predicate, timeoutMs = 15_000) => new Promise((done, fail) => {
    const check = () => {
      const found = facts.find(predicate);
      if (found) { waiters.delete(check); clearTimeout(timer); done(found); }
      else if (exitedYet) { waiters.delete(check); clearTimeout(timer); fail(new Error(`the run exited (${JSON.stringify(exitedYet)}) before the fact; stderr: ${stderr}; facts: ${brief()}`)); }
    };
    const timer = setTimeout(() => { waiters.delete(check); fail(new Error(`no such fact within ${timeoutMs} ms; facts: ${brief()}`)); }, timeoutMs);
    waiters.add(check);
    check();
  });
  const within = (promise, ms, what) => {
    let timer;
    return Promise.race([promise, new Promise((_, fail) => {
      timer = setTimeout(() => fail(new Error(`${what} did not happen within ${ms} ms; facts: ${brief()}`)), ms);
    })]).finally(() => clearTimeout(timer));
  };
  let stopWatching = null;
  const contenders = [];
  const run = {root, lockDir, sysRoot, dir, runId, unit: unitName(runId), token, bash, facts, fact, exited, within, systemctlFails, renameFails,
    contenders, machineLock, checkoutLock: join(dir, '.lab', 'lock'), write, env, nodeBinDir, keeperEnviron: null,
    get stderr() { return stderr; }, get exitedYet() { return exitedYet; },
    set stopWatching(stop) { stopWatching = stop; }};
  run.cleanup = async () => {
    await stopWatching?.();
    for (const contender of contenders) contender.kill();
    rmSync(systemctlFails, {force: true});
    rmSync(renameFails, {force: true});
    if (inputFd !== null) endInput();
    // Only the unit's own cgroup, by the gate's rule: a record written by broken code may name any
    // cgroup, the proof's own included (a readiness check that lets a guardian outside its scope pass
    // records the cgroup it runs in).
    for (const unit of [...runUnitsWithGuardian(runId), sessionUnitName(runId), keeperUnitName(runId)]) {
      for (const path of [unitState(unit).controlGroup, scopeRecord(run)[unit]].filter((path) => cgroupPathOf(unit, path))) {
        try { chmodSync(join(CGROUP_ROOT, path, 'cgroup.events'), 0o444); } catch { /* gone */ }
        try { writeFileSync(join(CGROUP_ROOT, path, 'cgroup.kill'), '1'); } catch { /* gone */ }
      }
    }
    signalTargets(run);
    if (!exitedYet) await within(exited, 10_000, 'the remote script\'s exit after cleanup').catch(() => bash.kill('SIGKILL'));
    // A scope that missed its empty event stays loaded: these are the case's own units.
    spawnSync(REAL.systemctl, ['--user', 'stop', '--', ...runUnitsWithGuardian(runId), sessionUnitName(runId), keeperUnitName(runId)], {timeout: 10_000});
    if (blocker) { try { process.kill(-blocker.pid, 'SIGKILL'); } catch { /* gone */ } }
    await sleep(100);
    rmSync(root, {recursive: true, force: true});
  };
  return run;
}

// Starts the run and waits for its tree. Asserts the scopes hold what they should, under the limits
// asked for, the record names them as systemd does, and both locks are held.
async function startedTree(options = {}) {
  const run = await startRun(options);
  try {
    const scope = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'scope');
    const tree = await run.fact((fact) => fact.t === 'tree');
    const recorded = scopeRecord(run);
    const guardian = guardianOf(run);
    assert.ok(guardian && alive(guardian.pid), `the guardian runs: ${JSON.stringify(guardian)}`);
    // The keeper: alive in its own scope and its own session, holding both locks beside the script.
    // No process of the run's four scopes, the guardian and the supervisor among them, has either lock
    // open, and the tree inherited none.
    const keeper = keeperOf(run);
    assert.ok(keeper && alive(keeper.pid), `the keeper runs: ${JSON.stringify(keeper)}`);
    assert.ok(keeper.cgroup.endsWith(`/${keeperUnitName(run.runId)}`), `the keeper is not in its own scope: ${keeper.cgroup}`);
    // Read now, while the keeper runs; every case that started the tree checks it as it ends.
    run.keeperEnviron = environOf(keeper.pid);
    const sidOf = (pid) => safeRead(`/proc/${pid}/stat`).replace(/^.*\) /s, '').split(' ')[3];
    assert.notEqual(sidOf(keeper.pid), sidOf(run.bash.pid), 'the keeper is in the script\'s session');
    const inScopes = runUnitsWithGuardian(run.runId).flatMap((unit) => safeRead(join(CGROUP_ROOT, recorded[unit] ?? '/none', 'cgroup.procs')).trim().split('\n').filter(Boolean).map(Number));
    assert.ok(inScopes.includes(guardian.pid), `the guardian ${guardian.pid} is not among the run's processes ${JSON.stringify(inScopes)}`);
    for (const lock of [run.machineLock, run.checkoutLock]) {
      const holders = lockHolders(lock);
      assert.ok(holders.includes(run.bash.pid) && holders.includes(keeper.pid), `${lock} is held by ${JSON.stringify(holders)}, not by the script and the keeper`);
      for (const pid of inScopes) assert.deepEqual(lockFds(pid, lock), [], `${described([pid])} of the run has ${lock} open`);
    }
    assert.deepEqual(tree.inherited, [], 'the tree inherited a lock descriptor');
    assert.equal(recorded[guardianUnitName(run.runId)], guardian.cgroup, 'the script recorded the guardian\'s verified scope');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record names the remote script');
    for (const unit of runUnitsWithGuardian(run.runId)) {
      const state = unitState(unit);
      assert.deepEqual([state.ok, state.loadState, state.activeState], [true, 'loaded', 'active'], `${unit} runs`);
      assert.equal(recorded[unit], state.controlGroup, `the record names ${unit}'s cgroup as systemd does`);
    }
    assert.deepEqual([scope.cgroup, scope.telemetryCgroup, scope.supervisorCgroup],
      [recorded[run.unit], recorded[telemetryUnitName(run.runId)], recorded[supervisorUnitName(run.runId)]]);
    const limits = options.limits ?? LIMITS;
    const memory = expectedMemoryMaxBytes(limits.memoryMax, {totalBytes: totalmem(), pageSize: PAGE_SIZE});
    assert.deepEqual(scope.observed, {cpuMax: `${limits.cpuQuotaPercent * 1000} 100000`, memoryMax: String(memory), pidsMax: String(limits.tasksMax)},
      'the limits are in force, memory to the byte');
    assert.deepEqual(Object.keys(scope.expected).sort(), ['cpu', 'nvme'], 'both simulated sensors are expected');
    for (const [name, pid] of Object.entries(tree.pids)) {
      assert.ok(alive(pid), `${name} is running`);
      assert.ok(safeRead(`/proc/${pid}/cgroup`).trim().endsWith(`/${run.unit}`), `${name} is in the run's scope`);
    }
    assert.equal(readlinkSync(`/proc/${tree.pids.session}/cwd`), '/', 'one process changed its working directory');
    const sessionOf = (pid) => safeRead(`/proc/${pid}/stat`).replace(/^.*\) /s, '').split(' ')[3];
    assert.notEqual(sessionOf(tree.pids.session), sessionOf(tree.driverPid), 'one process left the driver\'s session');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'both locks are held while the run runs');
    const sibling = spawn('sleep', ['3001'], {cwd: run.dir, env: {...process.env, LAB_PROOF_TOKEN: run.token}, stdio: 'ignore'});
    // The run itself, not a copy: a copy would drop its getters and its watcher setter.
    return Object.assign(run, {tree, scope, sibling, guardian, keeper});
  } catch (error) {
    await run.cleanup();
    throw error;
  }
}

// Watches both locks and the run's verified cgroups until the run exits and its keeper, the other holder,
// has left: neither lock may be free while a cgroup holds a process or cannot be read.
function watchRelease(run) {
  const paths = [run.guardian?.cgroup, run.scope.cgroup, run.scope.telemetryCgroup, run.scope.supervisorCgroup].filter(Boolean);
  const samples = [];
  let watching = true;
  const sample = () => ({machineFree: lockFree(run.machineLock), checkoutFree: lockFree(run.checkoutLock),
    held: paths.filter((path) => !cgroupEmpty(path)), at: Date.now()});
  const loop = (async () => {
    while (watching) {
      samples.push(sample());
      await sleep(10);
    }
  })();
  const stop = async () => {
    await keeperGone(run);
    watching = false;
    await loop;
    samples.push(sample());
    return samples;
  };
  // A case that fails before it reads the samples must not leave the loop running.
  run.stopWatching = stop;
  return stop;
}

const freeWhileHeld = (samples) => samples.filter((sample) => (sample.machineFree || sample.checkoutFree) && sample.held.length);

// The run's cgroups known now: the guardian's and the supervisor's record.
const knownCgroups = (run) => [...new Set(Object.values(scopeRecord(run)))];

// Waits until the remote script holds both locks: before that, a contender could win the lock.
async function bothHeld(run, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!existsSync(run.checkoutLock) || lockFree(run.machineLock) || lockFree(run.checkoutLock)) {
    if (Date.now() > end) throw new Error('the remote script did not hold both locks');
    await sleep(20);
  }
}

// One independent contender on each lock, started now, while both are held. Neither may have its
// lock yet; if both have, the failure says whether the script had exited by then (within 2 s), and how.
async function contendBoth(run, paths = knownCgroups(run)) {
  await bothHeld(run);
  const both = [contend(run.machineLock, paths), contend(run.checkoutLock, paths)];
  run.contenders.push(...both);
  const early = await Promise.race([Promise.all(both.map((each) => each.got)), sleep(300).then(() => null)]);
  if (early !== null) {
    const exit = await Promise.race([run.exited, sleep(2000).then(() => null)]);
    assert.fail(`a contender got its lock at once; the script ${exit ? `had exited (${JSON.stringify(exit)})` : 'had not exited'}; stderr: ${run.stderr}`);
  }
  return both;
}

// Whether a contender has its lock yet, without waiting.
const gotYet = async (contender) => Promise.race([contender.got, sleep(0).then(() => 'waiting')]);

// A fact that comes after the remote script is gone, from the session (the guardian and the
// supervisor still write to it) or from the evidence file. `run.fact` refuses once the script has
// exited, which is right while the script is meant to live and wrong after a case has killed it.
async function laterFact(run, predicate, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let recorded = [];
    try { recorded = evidenceOf(run); } catch { /* a line still being written */ }
    const found = run.facts.find(predicate) ?? recorded.find(predicate);
    if (found) return found;
    if (Date.now() > end) throw new Error(`no such fact within ${timeoutMs} ms; facts: ${JSON.stringify(run.facts.map(({t, phase, reason}) => [t, phase, reason]))}`);
    await sleep(100);
  }
}

// The time the named gate ('script' or 'guardian') said the run was settled, from the session or the
// evidence file, or null.
function settledAt(run, gate) {
  const named = (each) => each.t === 'settled' && each.gate === gate;
  const fact = run.facts.find(named) ?? evidenceOf(run).find(named);
  return fact ? Date.parse(fact.at) : null;
}

// Both contenders got their lock only after the gate whose answer counts for this run (`gate`) said
// the run was settled, and promptly after; at that moment every cgroup they looked at was empty or gone.
async function assertContendersAfterSettle(run, contenders, {gate, promptMs = 10_000, timeoutMs = 120_000}) {
  const got = await run.within(Promise.all(contenders.map((each) => each.got)), timeoutMs, 'both contenders\' locks');
  const settled = settledAt(run, gate);
  assert.ok(settled, `the ${gate}'s release gate said the run was settled`);
  for (const [index, each] of got.entries()) {
    const name = index === 0 ? 'machine' : 'checkout';
    assert.ok(each, `the ${name} contender gave up`);
    assert.ok(each.at >= settled, `the ${name} lock was free ${settled - each.at} ms before the gate said the run was settled`);
    assert.ok(each.at - settled <= promptMs, `the ${name} lock was free only ${each.at - settled} ms after the gate settled`);
    for (const [path, state] of Object.entries(each.states)) {
      assert.ok(['populated=0', 'gone'].includes(state), `when the ${name} contender got its lock, ${path} was ${state}`);
    }
  }
  return got;
}

// The controller's choice of the settlement that counts for this run (settlementOf in lab-suite.mjs),
// made from the facts the session delivered, is the `gate`'s answer, for the `lifecycle` the case made.
async function assertSettlement(run, {lifecycle, gate}) {
  const answer = await laterFact(run, (fact) => fact.t === 'settled' && fact.gate === gate);
  // The session delivers it too, a moment later than the evidence file may have it.
  for (const end = Date.now() + 5000; !run.facts.some((fact) => fact.t === 'settled' && fact.gate === gate) && Date.now() < end;) await sleep(50);
  assert.equal(typeof suite.settlementOf, 'function', 'the controller has no rule for which settlement counts');
  const chosen = suite.settlementOf(run.facts, {runId: run.runId});
  assert.deepEqual([chosen.lifecycle, chosen.gate, chosen.settled?.at], [lifecycle, gate, answer.at],
    `the controller took ${JSON.stringify([chosen.lifecycle, chosen.gate, chosen.settled?.at])} as the run's settlement`);
}

// Kills a unit's cgroup as systemd names it, only when that is the unit's own (the gate's rule).
function killUnitCgroup(unit) {
  const path = unitState(unit).controlGroup;
  assert.ok(cgroupPathOf(unit, path), `systemd names ${path} as ${unit}'s cgroup`);
  writeFileSync(join(CGROUP_ROOT, path, 'cgroup.kill'), '1');
}

// After one holder was lost, with the gate kept from settling: past every short-lived process that
// inherited the lost holder's descriptors, the survivor alone holds both locks, neither contender
// has its lock, and the holder record names the survivor.
async function assertSurvivorHolds(run, contenders, {holder, waitMs = 5000}) {
  await sleep(waitMs);
  for (const [index, each] of contenders.entries()) {
    assert.equal(await gotYet(each), 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock before the gate settled`);
  }
  assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free before the gate settled');
  assert.ok(alive(holder), `the surviving holder ${holder} is gone`);
  assert.equal(holderRecord(run)?.pid, holder, `the holder record names ${holderRecord(run)?.pid}, not the holder that is left`);
  assert.equal(run.facts.some((fact) => fact.t === 'settled'), false, 'the gate settled while it could not prove it');
}

// Waits until both holders of the locks, the remote script and the keeper, and the guardian, have gone.
async function holdersGone(run, guardian, timeoutMs = 60_000) {
  await run.within(run.exited, timeoutMs, 'the remote script\'s exit');
  const end = Date.now() + timeoutMs;
  while (guardian && alive(guardian.pid)) {
    if (Date.now() > end) throw new Error(`the guardian ${guardian.pid} is still alive`);
    await sleep(50);
  }
  await keeperGone(run, timeoutMs);
}

// Waits until the keeper, if the run started one that wrote its readiness record, has gone: once the
// run is released it leaves at its next poll, within a second or so.
async function keeperGone(run, timeoutMs = 15_000) {
  const keeper = keeperOf(run);
  if (keeper) await gone(keeper.pid, 'the keeper', timeoutMs);
}

// What every case ends with: nothing of the run left, every scope settled, both locks free.
async function assertNothingLeft(run, {except = []} = {}) {
  await keeperGone(run);
  await sleep(1000);
  const left = runProcesses(run).filter((pid) => !except.includes(pid));
  assert.deepEqual(left, [], `a process of the run survived or started again:\n${described(left)}`);
  assert.equal(runSettled(run), true, 'every scope of the run is empty or gone');
  assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true], 'both locks are free after the run');
  assert.equal(holderRecord(run), null, 'the last holder removed the holder record');
  if (run.keeperEnviron) assertKeeperAllowList(run);
}

// After a stop: the tree, the reader and anything they started are gone and stay gone, the sibling
// lives, every scope is settled, the gate said so, and both locks are free.
async function assertStoppedClean(run, {samples, exit, code}) {
  assert.equal(exit.code, code, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
  assert.deepEqual(freeWhileHeld(samples), [], 'a lock was free while a scope held a process or could not be read');
  for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived the stop`);
  await keeperGone(run);
  await sleep(2000);
  const left = runProcesses(run).filter((pid) => pid !== run.sibling.pid);
  assert.deepEqual(left, [], `a process of the run survived or started again:\n${described(left)}`);
  assert.equal(alive(run.sibling.pid), true, 'the unrelated sibling with the same command line and cwd was killed');
  assert.equal(runSettled(run), true, 'every scope of the run is empty or gone');
  assert.ok(run.facts.some((fact) => fact.t === 'settled'), 'the gate said it settled');
  assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true], 'both locks are free after the run');
  assert.equal(alive(run.guardian.pid), false, 'the guardian outlived the run');
  assert.equal(holderRecord(run), null, 'the holder record outlived the run');
  if (run.keeperEnviron) assertKeeperAllowList(run);
  run.sibling.kill('SIGKILL');
}

function evidenceOf(run) {
  return safeRead(join(run.dir, '.lab', 'runs', `${run.runId}.jsonl`)).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

if (!OWNER_PATH || !existsSync(OWNER_PATH)) throw new Error('set LAB_PROOF_OWNER to the thermal owner (wait-for-thermal-headroom.js copied as .mjs)');
if (MUTANT && !MUTANTS[MUTANT]) throw new Error(`unknown mutant ${MUTANT}; known: ${Object.keys(MUTANTS).join(', ')}`);
if (!(Number.isInteger(PAGE_SIZE) && PAGE_SIZE > 0)) throw new Error('cannot read the page size');

const CASE = {timeout: 90_000};

for (const [label, part, value, reason, detail] of [
  ['[S1] the CPU package at 80 C (the owner holds at 75)', 'cpu', '80000', 'thermal-hold', null],
  ['[S2] the NVMe Sensor 2 at 79 C (the owner holds at 78)', 'nvme', '79000', 'thermal-hold', null],
  ['[S3] the CPU sensor removed mid-run', 'cpu', null, 'telemetry-lost', null],
  ['[S4] garbage in the NVMe sensor mid-run', 'nvme', 'garbage', 'telemetry-lost', null],
  ['[S5] a CPU reading that never returns mid-run', 'cpu', 'fifo', 'telemetry-lost', `no reading within ${READ_TIMEOUT_MS} ms`],
]) {
  test(`${label}: the supervisor stops the whole tree, keeps both locks until every scope is settled, and keeps the readings`, CASE, async (t) => {
    const run = await startedTree();
    try {
      t.diagnostic(`lock descriptors the tree inherited: ${JSON.stringify(run.tree.inherited)}`);
      const done = watchRelease(run);
      const changedAt = Date.now();
      setSensor(run.sysRoot, part, value);
      const stopped = await run.fact((fact) => fact.t === 'stopped');
      assert.equal(stopped.reason, reason, JSON.stringify(stopped));
      if (detail) assert.equal(stopped.detail, detail);
      assert.ok(Date.now() - changedAt < READ_TIMEOUT_MS + 3_000, `the stop came ${Date.now() - changedAt} ms after the change`);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      const samples = await done();
      await assertStoppedClean(run, {samples, exit, code: SUPERVISOR_EXIT.STOPPED});
      const evidence = evidenceOf(run);
      assert.equal(evidence.filter((fact) => fact.t === 'stopped').length, 1, 'one first stop');
      assert.deepEqual(evidence.find((fact) => fact.t === 'stopped'), {...stopped}, 'the evidence file keeps the stop the controller saw');
      assert.ok(evidence.filter((fact) => fact.t === 'thermal').length >= 1);
      const finished = evidence.find((fact) => fact.t === 'supervision' && fact.phase === 'finished');
      assert.equal(finished.empty, true);
      assert.ok(Object.values(finished.scopes).every(({state}) => ['empty', 'gone'].includes(state)), JSON.stringify(finished.scopes));
      // The gate's last answer is its settlement; after it the worker's evidence holds only the keeper
      // leaving on the release (the script's own facts go to the session alone).
      const lastAnswer = evidence.findLastIndex((fact) => fact.t === 'settled' || fact.t === 'unsettled');
      assert.equal(evidence[lastAnswer]?.t, 'settled', 'the gate\'s answer is the last word of the gate');
      assert.deepEqual(evidence.slice(lastAnswer + 1).map(({t, phase, reason}) => [t, phase, reason]), [['keeper', 'left', 'the run was released']],
        'after the gate\'s answer, only the keeper leaving on the release');
    } finally {
      await run.cleanup();
    }
  });
}

test('[S6] the wall limit stops the tree', CASE, async () => {
  const run = await startedTree({wallSeconds: 4});
  try {
    const done = watchRelease(run);
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'wall-limit');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('[S7] the controller lost: input closed before the end command stops the tree', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run);
    run.bash.stdin.end();
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'controller-lost');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('[S8] the controller lost: its output gone stops the tree', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run);
    run.bash.stdout.destroy();
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    const samples = await done();
    const evidence = evidenceOf(run);
    assert.equal(evidence.find((fact) => fact.t === 'stopped')?.reason, 'controller-lost');
    // The controller hears nothing more: the gate's answer is in the evidence file alone.
    run.facts.push(...evidence.filter((fact) => fact.t === 'settled'));
    await assertStoppedClean(run, {samples, exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('[S9] [G6] a run that ends on its own leaves nothing behind, the guardian settles before the script does, and a percentage memory limit is in force to the byte', CASE, async () => {
  const run = await startedTree({limits: {...LIMITS, memoryMax: '25%'}});
  try {
    const done = watchRelease(run);
    run.bash.stdin.write('{"end":true}\n');
    run.bash.stdin.end();
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    const samples = await done();
    assert.equal(run.facts.some((fact) => fact.t === 'stopped'), false, 'an ordinary end is not a stop');
    const finished = run.facts.find((fact) => fact.t === 'supervision' && fact.phase === 'finished');
    assert.deepEqual([finished.driverCode, finished.driverSignal], [0, null],
      `the driver did not exit 0 by itself: ${JSON.stringify({finished, treeDriverPid: run.tree.driverPid, scopeDriverPid: run.scope.driverPid})}`);
    const emptied = run.facts.find((fact) => fact.t === 'emptied');
    assert.equal(emptied.populatedAtStart, true, 'the tree outlived its driver');
    assert.ok(emptied.kills >= 1);
    // The keeper and the guardian, each started and proven ready by the script, then the go; the
    // guardian's done record with the supervisor's code; then the one gate, the script's, over all four
    // scopes, the guardian's first; then the script's release, on which the keeper leaves.
    const at = (predicate) => run.facts.findIndex(predicate);
    const order = [at((fact) => fact.t === 'keeper' && fact.phase === 'started'), at((fact) => fact.t === 'keeper' && fact.phase === 'ready'),
      at((fact) => fact.t === 'guardian' && fact.phase === 'started'), at((fact) => fact.t === 'guardian' && fact.phase === 'ready'),
      at((fact) => fact.t === 'guardian' && fact.phase === 'go'), at((fact) => fact.t === 'supervision' && fact.phase === 'admission'),
      at((fact) => fact.t === 'guardian' && fact.phase === 'done'), run.facts.findLastIndex((fact) => fact.t === 'settled'), at((fact) => fact.t === 'released')];
    assert.ok(order.every((index, position) => index >= 0 && (position === 0 || index > order[position - 1])), `the holders' order: ${JSON.stringify(order)}`);
    assert.equal(run.facts.find((fact) => fact.t === 'guardian' && fact.phase === 'done').code, 0);
    const gates = run.facts.filter((fact) => fact.t === 'settled');
    assert.deepEqual(gates.map(({gate}) => gate), ['script'], 'one gate, the script\'s, named');
    assert.deepEqual(gates[0].units.map(({unit}) => unit), runUnitsWithGuardian(run.runId));
    assert.deepEqual(run.facts.find((fact) => fact.t === 'released'), {t: 'released', runId: run.runId, gate: 'script', pid: run.bash.pid});
    assert.equal(run.facts.some((fact) => ['guardian-lost', 'keeper-lost', 'unreleased'].includes(fact.t) || isHandOver(fact)), false);
    assert.equal((await laterFact(run, (fact) => fact.t === 'keeper' && fact.phase === 'left')).reason, 'the run was released');
    // The script's answer, over all four scopes, is the run's settlement, and the locks go after it.
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    const free = samples.find((sample) => sample.machineFree && sample.checkoutFree);
    assert.ok(free && free.at >= settledAt(run, 'script'), `both locks were free at ${free?.at}, before the script's gate settled at ${settledAt(run, 'script')}`);
    await assertStoppedClean(run, {samples, exit, code: 0});
  } finally {
    await run.cleanup();
  }
});

test('[S10] a killed supervisor: the gate empties every scope before either lock is free', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run);
    const admission = run.facts.find((fact) => fact.t === 'supervision' && fact.phase === 'admission');
    process.kill(admission.pid, 'SIGKILL');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    await assertStoppedClean(run, {samples: await done(), exit, code: 137});
    assert.equal(alive(admission.readerPid), false, 'the thermal reader survived its supervisor');
  } finally {
    await run.cleanup();
  }
});

test('[S11] a supervisor killed while the owner waits out a hold: the gate kills the waiting reader before the locks go', CASE, async () => {
  const run = await startRun({sys: {cpu: '80000'}});
  try {
    await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'admission-wait');
    const record = scopeRecord(run);
    const supervisorCgroup = record[supervisorUnitName(run.runId)];
    const readerCgroup = record[telemetryUnitName(run.runId)];
    assert.ok(supervisorCgroup && readerCgroup, `the record names the supervisor's and the reader's scopes: ${JSON.stringify(record)}`);
    const readerPids = safeRead(join(CGROUP_ROOT, readerCgroup, 'cgroup.procs')).trim().split('\n').filter(Boolean).map(Number);
    assert.ok(readerPids.length >= 1, 'the reader is waiting in its scope');
    for (const pid of safeRead(join(CGROUP_ROOT, supervisorCgroup, 'cgroup.procs')).trim().split('\n').filter(Boolean).map(Number)) process.kill(pid, 'SIGKILL');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, 137, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    // The keeper leaves at its next poll once the run is released.
    await keeperGone(run);
    await sleep(2000);
    const left = runProcesses(run);
    assert.deepEqual(left, [], `the waiting reader or another process survived:\n${described(left)}`);
    assert.equal(runSettled(run), true);
    assert.ok(run.facts.some((fact) => fact.t === 'settled'));
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true]);
  } finally {
    await run.cleanup();
  }
});

for (const [label, sys, outcome] of [
  ['[S12] no expected telemetry at admission', {cpu: null, nvme: null}, /headroom-unmeasurable/],
  ['[S13] an admission read that never returns', {cpu: 'fifo'}, new RegExp(`telemetry-timeout \\(no reading within ${READ_TIMEOUT_MS} ms\\)`)],
]) {
  test(`${label}: the run is refused before its tree exists, and the reader is gone before the locks are`, CASE, async () => {
    const run = await startRun({sys});
    try {
      const refused = await run.fact((fact) => fact.t === 'refused' && /thermal admission refused/.test(fact.reason), READ_TIMEOUT_MS + 15_000);
      assert.match(refused.reason, outcome);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, SUPERVISOR_EXIT.ADMISSION_REFUSED);
      assert.deepEqual(unitState(run.unit), {ok: true, loadState: 'not-found', activeState: 'inactive', controlGroup: null}, 'no run scope was started');
      assert.equal(run.facts.some((fact) => fact.t === 'tree'), false);
      // The keeper leaves at its next poll once the run is released.
      await keeperGone(run);
      await sleep(1000);
      const left = runProcesses(run);
      assert.deepEqual(left, [], `processes of the refused run are still alive:\n${described(left)}`);
      assert.equal(runSettled(run), true);
      assert.ok(run.facts.some((fact) => fact.t === 'settled'));
      assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true]);
    } finally {
      await run.cleanup();
    }
  });
}

test('[S14] a busy machine: the run is refused without touching it', CASE, async () => {
  const run = await startRun({holdMachine: true});
  try {
    const refused = await run.fact((fact) => fact.t === 'refused');
    assert.match(refused.reason, /machine busy/);
    const exit = await run.exited;
    assert.equal(exit.code, 98);
    assert.equal(existsSync(join(run.dir, '.lab')), false, 'the checkout was touched');
    for (const unit of runUnitsWithGuardian(run.runId)) assert.equal(unitState(unit).loadState, 'not-found', unit);
  } finally {
    await run.cleanup();
  }
});

test('[S15] a release gate that cannot ask systemd keeps both locks held, and releases once it can', CASE, async () => {
  const run = await startedTree({failingSystemctl: true});
  try {
    const done = watchRelease(run);
    writeFileSync(run.systemctlFails, '');
    run.bash.stdin.write('{"end":true}\n');
    run.bash.stdin.end();
    const unsettled = await run.fact((fact) => fact.t === 'unsettled', 20_000);
    assert.ok(unsettled.units.every((unit) => unit.state === 'unknown' && /systemd did not answer/.test(unit.notes.join(' '))), JSON.stringify(unsettled));
    // The scopes really are empty by now: what holds the locks is that the gate cannot prove it.
    await sleep(3000);
    assert.equal(run.exitedYet, null, 'the remote script ended while its gate could not ask systemd');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock was released on a failed lookup');
    unlinkSync(run.systemctlFails);
    const exit = await run.within(run.exited, 15_000, 'the release once systemd answers');
    await assertStoppedClean(run, {samples: await done(), exit, code: 0});
  } finally {
    await run.cleanup();
  }
});

test('[S16] a run scope whose events cannot be read keeps both locks held, and releases once they can', CASE, async () => {
  const run = await startedTree();
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const done = watchRelease(run);
    chmodSync(events, 0o000);
    assert.equal(safeRead(events), '', 'the events file is unreadable');
    run.bash.stdin.end();
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'controller-lost');
    const finished = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
    assert.deepEqual([finished.empty, finished.scopes[run.unit].state], [false, 'unknown'], 'the supervisor took an unreadable scope as emptied');
    const unsettled = await run.fact((fact) => fact.t === 'unsettled', 20_000);
    assert.deepEqual(unsettled.units.filter((unit) => unit.state !== 'settled').map(({unit, state}) => [unit, state]), [[run.unit, 'unknown']]);
    await sleep(3000);
    assert.equal(run.exitedYet, null, 'the remote script ended while the run scope could not be read');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock was released on an unreadable scope');
    chmodSync(events, 0o444);
    const exit = await run.within(run.exited, 15_000, 'the release once the scope can be read');
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.NOT_EMPTY});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    await run.cleanup();
  }
});

// meh4 (the review of f06d2a3 and c035d81, P1): S16 with errexit in the run's environment, the keeper
// alive, and two contenders. The guardian leaves with the supervisor's 77; a script that kept errexit
// would end at its wait for the guardian, before its gate and its release, and leave the run to the
// keeper. The script must stay, the holder its record names, with both contenders waiting, until its
// own gate settles, and then release the run itself and exit 77. K1e is this case with the keeper gone.
test('[S16e] a run scope whose events cannot be read, with SHELLOPTS=errexit in the run\'s environment and the keeper alive: the script stays, holding both locks and the holder record, until its own gate settles, then releases the run and exits 77', CASE, async () => {
  const run = await startedTree({env: {SHELLOPTS: 'errexit'}});
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const contenders = await contendBoth(run);
    chmodSync(events, 0o000);
    run.bash.stdin.end();
    const finished = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
    assert.deepEqual([finished.empty, finished.scopes[run.unit].state], [false, 'unknown'], 'the supervisor took an unreadable scope as emptied');
    const done = await run.fact((fact) => fact.t === 'guardian' && fact.phase === 'done', 15_000);
    assert.equal(done.code, SUPERVISOR_EXIT.NOT_EMPTY, JSON.stringify(done));
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 20_000);
    await assertSurvivorHolds(run, contenders, {holder: run.bash.pid, waitMs: 3000});
    assert.equal(run.exitedYet, null, 'the remote script ended before its gate settled');
    assert.ok(alive(run.keeper.pid), 'the keeper is gone');
    assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over from a live script');
    chmodSync(events, 0o444);
    const exit = await run.within(run.exited, 15_000, 'the release once the scope can be read');
    assert.equal(exit.code, SUPERVISOR_EXIT.NOT_EMPTY, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    assert.equal(safeRead(runRecord(run, 'released')), 'released=script\n', 'the script did not release the run');
    assert.equal((await laterFact(run, (fact) => fact.t === 'keeper' && fact.phase === 'left', 15_000)).reason, 'the run was released');
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived the stop`);
    assert.equal(alive(run.sibling.pid), true, 'the unrelated sibling with the same command line and cwd was killed');
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[S17] a memory limit in force that is not the one asked for refuses the run before it gets any input', CASE, async () => {
  const run = await startRun({memoryInForce: '1G'});
  try {
    const refused = await run.fact((fact) => fact.t === 'refused' && /run scope refused/.test(fact.reason));
    const asked = expectedMemoryMaxBytes(LIMITS.memoryMax, {totalBytes: totalmem(), pageSize: PAGE_SIZE});
    assert.match(refused.reason, new RegExp(`memory\\.max 1073741824 is not ${LIMITS.memoryMax} \\(${asked} bytes\\)`));
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, SUPERVISOR_EXIT.SCOPE_REFUSED);
    assert.equal(run.facts.some((fact) => fact.t === 'ready'), false, 'the driver was given input');
    // The keeper leaves at its next poll once the run is released.
    await keeperGone(run);
    await sleep(1000);
    const left = runProcesses(run);
    assert.deepEqual(left, [], `processes of the refused run are still alive:\n${described(left)}`);
    assert.equal(runSettled(run), true);
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true]);
  } finally {
    await run.cleanup();
  }
});

// ---- Admission: every source the owner reports must keep answering from that source (A1-A6) ----
// The owner names a source by its driver and label; it asks a CPU package thermal zone before the
// hwmon coretemp sensor. A hold makes the owner read again after its poll interval (30 s).
const CORETEMP = 'coretemp/Package id 0';
const NVME_SOURCE = 'nvme/Sensor 2';
const ZONE_SOURCE = 'thermal_zone/x86_pkg_temp';
const ADMISSION_CASE = {timeout: 180_000};
const heldPoll = (run, poll) => run.fact((fact) => fact.t === 'supervision' && fact.phase === 'admission-wait' && fact.line.includes(`(poll ${poll}/`), 45_000);

for (const [label, sys, steps, change] of [
  ['[A1] the CPU sensor lost while the owner waits out a CPU hold: the owner would admit on the NVMe alone', {cpu: '80000'},
    [(run) => setSensor(run.sysRoot, 'cpu', null)], `cpu: no reading from ${CORETEMP}`],
  ['[A2] the NVMe sensor lost while the owner waits out an NVMe hold', {cpu: '40000', nvme: '79000'},
    [(run) => setSensor(run.sysRoot, 'nvme', null)], `nvme: no reading from ${NVME_SOURCE}`],
  ['[A3] a cooler CPU source the owner prefers appears while the package sensor stays hot', {cpu: '80000'},
    [(run) => setZone(run.sysRoot, '40000')], `cpu: ${ZONE_SOURCE} answered instead of ${CORETEMP}`],
  ['[A6] an NVMe sensor appears during the hold and is gone by the owner\'s final reading', {cpu: '80000', nvme: null},
    [(run) => setSensor(run.sysRoot, 'nvme', '40000'), (run) => { setSensor(run.sysRoot, 'cpu', '50000'); setSensor(run.sysRoot, 'nvme', null); }],
    `nvme: no reading from ${NVME_SOURCE}`],
]) {
  test(`${label}: admission is refused as a telemetry change before anything of the run starts`, ADMISSION_CASE, async () => {
    const run = await startRun({sys});
    try {
      for (const [index, step] of steps.entries()) {
        await heldPoll(run, index + 1);
        step(run);
      }
      const refused = await run.fact((fact) => fact.t === 'refused' && /thermal admission refused/.test(fact.reason), 45_000);
      assert.equal(refused.reason, `thermal admission refused: telemetry-changed (${change})`);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, SUPERVISOR_EXIT.ADMISSION_REFUSED);
      assert.equal(unitState(run.unit).loadState, 'not-found', 'no run scope was started');
      assert.equal(run.facts.some((fact) => fact.t === 'tree'), false);
      assert.ok(run.facts.some((fact) => fact.t === 'settled'));
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

for (const [label, sys, cool, expected] of [
  ['[A4] a cooldown on the same sources is admitted, and the run expects both', {cpu: '80000'}, true, {cpu: CORETEMP, nvme: NVME_SOURCE}],
  ['[A5] a host whose owner reports the CPU alone is admitted, and the run expects the CPU alone', {nvme: null}, false, {cpu: CORETEMP}],
]) {
  test(label, ADMISSION_CASE, async () => {
    const run = await startRun({sys});
    try {
      if (cool) {
        await heldPoll(run, 1);
        setSensor(run.sysRoot, 'cpu', '50000');
      }
      const scope = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'scope', 45_000);
      assert.deepEqual(scope.expected, expected);
      await run.fact((fact) => fact.t === 'tree');
      run.bash.stdin.write('{"end":true}\n');
      run.bash.stdin.end();
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

// ---- The lock guardian (G0-G7) ----
const GCASE = {timeout: 150_000};

// A checkout that is already there, with a read-only file where the run's `<name>` record is first
// written (`.lab/runs/.<run id>.<name>.tmp`): writing that record fails.
const unwritableRecord = (name) => ({dir, runId}) => {
  mkdirSync(join(dir, '.lab', 'runs'), {recursive: true});
  writeFileSync(join(dir, '.lab', 'owner'), 'lagrange-images lab checkout (proof)\n');
  const file = join(dir, '.lab', 'runs', `.${runId}.${name}.tmp`);
  writeFileSync(file, '');
  chmodSync(file, 0o444);
};
const runRecord = (run, name) => join(run.dir, '.lab', 'runs', `${run.runId}.${name}`);

// A guardian that does not prove itself ready, or one that is ready but whose registration fails
// (R4-R6). The gate cannot ask systemd from the start, so the refusal's gate is held until the case
// lets it settle: the contenders are blocked meanwhile.
for (const [id, label, options, reason, check = async () => {}] of [
  ['G0a', 'a guardian that dies as it starts', {standIns: {setsid: guardianSetsid('kill -KILL $$')}}, /^the lock guardian was not ready: no readiness record yet$/],
  ['G0b', 'a guardian launcher too slow to start its scope', {standIns: {'systemd-run': (runId) => unitStandIn(guardianUnitName(runId), slowLaunch(25))}},
    /^the lock guardian was not ready: no readiness record yet$/],
  ['G0c', 'a guardian scope that cannot be started',
    {standIns: {'systemd-run': (runId) => unitStandIn(guardianUnitName(runId), "echo 'Failed to start transient scope unit (proof)' >&2; exit 1")}},
    /^the lock guardian was not ready: no readiness record yet$/],
  ['G0d', 'a guardian that keeps a lock descriptor', {standIns: {setsid: guardianSetsid('exec 8<"$LAB_LOCK_DIR/machine.lock"')}},
    /^the lock guardian was not ready: the guardian has a lock open on fd 8$/],
  ['G0g', 'a guardian without the run\'s in-flight lock', {standIns: {setsid: guardianSetsid('exec 7>&-')}},
    /^the lock guardian was not ready: fd 7 of the guardian does not hold the run's in-flight lock$/],
  ['G0e', 'a guardian left in the script\'s session', {standIns: {setsid: guardianSetsid('exec "$@"')}},
    /^the lock guardian was not ready: the guardian does not lead a session of its own/],
  ['G0f', 'a guardian outside its own scope',
    {standIns: {'systemd-run': (runId) => unitStandIn(guardianUnitName(runId), 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"')}},
    /^the lock guardian was not ready: the guardian is not in lab-images-[a-f0-9]{12}-guardian\.scope/],
  ['R4', 'a ready guardian whose scope record the script cannot rename into place',
    {failingRename: {target: (runId) => `${runId}.guardian-scope`, from: 'start'}}, /^cannot write the guardian scope record$/,
    async (run) => assert.equal(existsSync(runRecord(run, 'guardian-scope')), false, 'the guardian scope record is in place')],
  ['R5', 'a ready guardian whose go record the script cannot rename into place',
    {failingRename: {target: (runId) => `${runId}.go`, from: 'start'}}, /^cannot write the go record$/,
    async (run) => assert.ok(existsSync(runRecord(run, 'guardian-scope')), 'the guardian scope record was not in place before the go')],
  ['R6', 'a guardian that cannot write its readiness record', {prepare: unwritableRecord('guardian')},
    /^the lock guardian was not ready: no readiness record yet$/,
    async (run, refusedAfterMs) => {
      const left = await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'left');
      assert.equal(left.reason, 'cannot write its readiness record');
      assert.ok(refusedAfterMs < 5000, `the refusal came ${refusedAfterMs} ms after the start, not as soon as the guardian left`);
    }],
]) {
  test(`[${id}] ${label}: the run is refused before anything of it starts, the launcher is fenced, and both locks stay held until the gate settles`, GCASE, async () => {
    const begun = Date.now();
    const run = await startRun({...options, failingSystemctl: 'from-start'});
    try {
      const contenders = await contendBoth(run, []);
      const refused = await run.fact((fact) => fact.t === 'refused', 20_000);
      const refusedAfterMs = Date.now() - begun;
      assert.match(refused.reason, reason);
      await check(run, refusedAfterMs);
      await run.fact((fact) => fact.t === 'unsettled', 15_000);
      await sleep(2000);
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock before the gate settled');
      assert.equal(run.exitedYet, null, 'the script left before its gate settled');
      unlinkSync(run.systemctlFails);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, GUARDIAN_EXIT.NOT_READY, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      await assertContendersAfterSettle(run, contenders, {gate: 'script'});
      await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
      for (const unit of [supervisorUnitName(run.runId), telemetryUnitName(run.runId), run.unit]) {
        assert.equal(unitState(unit).loadState, 'not-found', `${unit} was started`);
      }
      assert.equal(existsSync(runRecord(run, 'go')), false, 'a guardian that was not proven ready and registered was told to go');
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

// A keeper that does not prove itself ready, in each clause of its readiness (K0a-K0h): it is fenced, the
// gate settles, and the run is refused (72) before the guardian or anything else of it starts, with no
// release record, since there is no keeper to release. The gate cannot ask systemd from the start, so
// the refusal's gate is held until the case lets it settle: the contenders are blocked meanwhile.
for (const [id, label, options, reason, check = async () => {}] of [
  ['K0a', 'a keeper that dies as it starts', {standIns: {setsid: keeperSetsid('kill -KILL $$')}}, /^the release keeper was not ready: no readiness record yet$/],
  // meh4 (the review of f06d2a3 and c035d81, P1): K0a with errexit in the run's environment. A script
  // that kept errexit would end at its fence of a keeper already gone, with no refusal and no gate.
  ['K0i', 'a keeper that dies as it starts, with SHELLOPTS=errexit in the run\'s environment',
    {standIns: {setsid: keeperSetsid('kill -KILL $$')}, env: {SHELLOPTS: 'errexit'}}, /^the release keeper was not ready: no readiness record yet$/],
  ['K0b', 'a keeper launcher too slow to start its scope', {standIns: {'systemd-run': (runId) => unitStandIn(keeperUnitName(runId), slowLaunch(25))}},
    /^the release keeper was not ready: no readiness record yet$/],
  ['K0c', 'a keeper scope that cannot be started',
    {standIns: {'systemd-run': (runId) => unitStandIn(keeperUnitName(runId), "echo 'Failed to start transient scope unit (proof)' >&2; exit 1")}},
    /^the release keeper was not ready: no readiness record yet$/],
  ['K0d', 'a keeper without the lock descriptors', {standIns: {setsid: keeperSetsid('exec 8>&- 9>&-')}},
    /^the release keeper was not ready: fd 8 of the keeper does not hold the machine lock$/],
  ['K0e', 'a keeper left in the script\'s session', {standIns: {setsid: keeperSetsid('exec "$@"')}},
    /^the release keeper was not ready: the keeper does not lead a session of its own/],
  ['K0f', 'a keeper outside its own scope',
    {standIns: {'systemd-run': (runId, root) => unitStandIn(keeperUnitName(runId), `${recordLaunch(root)}\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"`)}},
    /^the release keeper was not ready: the keeper is not in lab-images-[a-f0-9]{12}-keeper\.scope/],
  // It watches itself, alive, as the process it was told is the script.
  ['K0g', 'a keeper that watches a process other than the script',
    {standIns: {setsid: keeperSetsid(`st=$(cut -d' ' -f22 /proc/$$/stat); set -- "$1" "$2" "$3" "$4" $$ "$st" "$7"`)}},
    /^the release keeper was not ready: the keeper watches \d+:\d+, not the script \d+:\d+$/],
  // It cannot open the run's in-flight lock (E3e): it leaves before its readiness record.
  ['K0h', 'a keeper that cannot open the run\'s in-flight lock', {standIns: {setsid: keeperSetsid('chmod 000 ".lab/runs/$4.inflight"')}},
    /^the release keeper was not ready: no readiness record yet$/,
    async (run) => {
      const left = await laterFact(run, (fact) => fact.t === 'keeper' && fact.phase === 'left');
      assert.equal(left.reason, 'cannot open the in-flight lock');
      assert.equal(existsSync(runRecord(run, 'keeper')), false, 'the keeper wrote its readiness record');
    }],
]) {
  test(`[${id}] ${label}: it is fenced, the run is refused before the guardian or anything else of it starts, and both locks stay held until the gate settles`, GCASE, async () => {
    const run = await startRun({...options, failingSystemctl: 'from-start'});
    try {
      const contenders = await contendBoth(run, []);
      const refused = await run.fact((fact) => fact.t === 'refused', 20_000);
      assert.match(refused.reason, reason);
      await check(run);
      await run.fact((fact) => fact.t === 'unsettled', 15_000);
      await sleep(2000);
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock before the gate settled');
      assert.equal(run.exitedYet, null, 'the script left before its gate settled');
      unlinkSync(run.systemctlFails);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, GUARDIAN_EXIT.NOT_READY, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      await assertContendersAfterSettle(run, contenders, {gate: 'script'});
      await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
      assert.equal(run.facts.some((fact) => fact.t === 'guardian'), false, 'the guardian started');
      for (const unit of runUnitsWithGuardian(run.runId)) assert.equal(unitState(unit).loadState, 'not-found', `${unit} was started`);
      for (const name of ['go', 'released']) assert.equal(existsSync(runRecord(run, name)), false, `the ${name} record was written`);
      const judged = suite.aggregate([{name: 'w', facts: run.facts, dispatched: [], sshCode: exit.code}], {runId: run.runId}).supervision.workers.w;
      assert.equal(judged.state, 'clean', JSON.stringify(judged));
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

// The script's own registration fails before the keeper or the guardian exists: the run is refused
// (exit 70) with nothing of it started, and the holder record is left as it was before.
// R9's startup file, made once: it makes the function `kept` read-only, so that no shell that took
// the function can remove it.
let readonlyFunctionStartupFile = null;
function readonlyFunctionStartup() {
  if (!readonlyFunctionStartupFile) {
    const dir = mkdtempSync(join(tmpdir(), 'lab-readonly-'));
    process.on('exit', () => rmSync(dir, {recursive: true, force: true}));
    readonlyFunctionStartupFile = join(dir, 'startup.sh');
    writeFileSync(readonlyFunctionStartupFile, 'readonly -f kept\n');
  }
  return readonlyFunctionStartupFile;
}
const MACHINE_RECORD_DIR_ENTRY = 'left by someone else';
for (const [id, label, options, reason, check] of [
  ['R1', 'the machine\'s holder record cannot be renamed into place', {failingRename: {target: () => 'machine.holder.json', from: 'start'}},
    'cannot write the machine holder record', (run) => {
      assert.equal(existsSync(join(run.lockDir, 'machine.holder.json')), false, 'a holder record is in place');
      assert.equal(existsSync(run.dir), false, 'the checkout was touched');
    }],
  ['R2', 'the place of the machine\'s holder record is a directory', {prepare: ({lockDir}) => {
    mkdirSync(join(lockDir, 'machine.holder.json'));
    writeFileSync(join(lockDir, 'machine.holder.json', 'note'), `${MACHINE_RECORD_DIR_ENTRY}\n`);
  }}, 'cannot write the machine holder record', (run) => {
    assert.deepEqual(readdirSync(join(run.lockDir, 'machine.holder.json')), ['note'], 'the record was moved into the directory');
    assert.equal(existsSync(run.dir), false, 'the checkout was touched');
  }],
  ['R3', 'the run\'s holder record cannot be written', {prepare: unwritableRecord('holder')}, 'cannot write the run holder record', (run) => {
    assert.equal(existsSync(runRecord(run, 'holder')), false, 'the run holder record is in place');
    assert.equal(existsSync(join(run.dir, '.lab', 'runs', `.${run.runId}.holder.tmp`)), false, 'the unwritable temporary record was left behind');
    assert.equal(lockFree(run.checkoutLock), true, 'the checkout lock is held after the run');
  }],
  ['R8', 'the script cannot read its own start time', {standIns: {cat: selfReadFails}}, 'cannot read its own start time', (run) => {
    assert.equal(existsSync(runRecord(run, 'keeper')), false, 'a keeper was started for a script it could not know');
    assert.equal(lockFree(run.checkoutLock), true, 'the checkout lock is held after the run');
  }],
  // meh4 (the review of f06d2a3 and c035d81, P2): bash startup state the script cannot remove, a
  // function its startup file made read-only. The run is refused before the script takes a lock.
  ['R9', 'the script cannot remove a function it inherited (made read-only by its startup file)',
    () => ({env: {BASH_ENV: readonlyFunctionStartup(), 'BASH_FUNC_kept%%': '() { :; }'}}), 'cannot clear the bash startup state it inherited', (run, {lockOpened}) => {
      assert.equal(lockOpened, false, 'the script opened the machine lock');
      assert.equal(existsSync(join(run.lockDir, 'machine.holder.json')), false, 'a holder record is in place');
      assert.equal(existsSync(run.dir), false, 'the checkout was touched');
    }],
]) {
  test(`[${id}] ${label}: the run is refused before the keeper, the guardian or anything else of it starts`, GCASE, async () => {
    const run = await startRun(typeof options === 'function' ? options() : options);
    try {
      const error = await run.fact((fact) => fact.t === 'error', 15_000);
      assert.equal(error.reason, reason);
      const exit = await run.within(run.exited, 15_000, 'the remote script\'s exit');
      // Before the proof's own readings of the lock below, which open it.
      const lockOpened = existsSync(run.machineLock);
      assert.equal(exit.code, 70, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      for (const unit of [...runUnitsWithGuardian(run.runId), keeperUnitName(run.runId)]) assert.equal(unitState(unit).loadState, 'not-found', `${unit} was started`);
      assert.equal(existsSync(runRecord(run, 'go')), false, 'the run was told to go');
      assert.equal(run.facts.some((fact) => typeof fact.runId === 'string'), false, 'something of the run reported');
      await sleep(1000);
      assert.deepEqual(runProcesses(run), [], 'a process of the refused run is alive');
      assert.equal(lockFree(run.machineLock), true, 'the machine lock is held after the run');
      assert.deepEqual(readdirSync(run.lockDir).filter((name) => name.endsWith('.tmp')), [], 'a temporary holder record was left behind');
      check(run, {lockOpened});
    } finally {
      await run.cleanup();
    }
  });
}

test('[G1] the remote script killed while the owner waits out a hold: the keeper keeps both locks and the holder record, and lets go only after its gate settles', GCASE, async () => {
  const run = await startRun({sys: {cpu: '80000'}});
  try {
    await heldPoll(run, 1);
    const guardian = guardianOf(run);
    const keeper = keeperOf(run);
    const contenders = await contendBoth(run);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    await assertSurvivorHolds(run, contenders, {holder: keeper.pid});
    // The owner's next read admits the run. The controller's input closed with the script, so the
    // run then stops as the controller's loss.
    setSensor(run.sysRoot, 'cpu', '50000');
    const admission = await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'admission', 45_000);
    assert.equal(admission.outcome, 'headroom-ok');
    await holdersGone(run, guardian);
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
    assert.ok(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'handoff'), 'the keeper did not say it took the run over');
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

// The remote script lost while the tree runs: by a kill of the script, of its process group, or of
// its whole scope. The gate cannot ask systemd meanwhile, so nothing settles until the case allows it.
for (const [id, label, launch, kill] of [
  ['G2', 'the remote script killed while the tree runs', 'plain', (run) => process.kill(run.bash.pid, 'SIGKILL')],
  ['G5a', 'the remote script\'s whole process group killed while the tree runs', 'detached', (run) => process.kill(-run.bash.pid, 'SIGKILL')],
  ['G5b', 'the remote script\'s whole scope killed while the tree runs', 'session-scope',
    (run) => killUnitCgroup(sessionUnitName(run.runId))],
]) {
  test(`[${id}] ${label}: the keeper, in its own session and scope, keeps both locks and the holder record until its gate settles`, GCASE, async (t) => {
    const run = await startedTree({failingSystemctl: true, launch});
    try {
      const contenders = await contendBoth(run);
      writeFileSync(run.systemctlFails, '');
      kill(run);
      await run.within(run.exited, 10_000, 'the remote script\'s death');
      await assertSurvivorHolds(run, contenders, {holder: run.keeper.pid});
      t.diagnostic(`stop: ${JSON.stringify(run.facts.find((fact) => fact.t === 'stopped') ?? null)}`);
      unlinkSync(run.systemctlFails);
      await holdersGone(run, run.guardian);
      await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
      await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
      for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived`);
      await assertNothingLeft(run, {except: [run.sibling.pid]});
    } finally {
      run.sibling?.kill('SIGKILL');
      await run.cleanup();
    }
  });
}

test('[G3] the remote script killed while the gate cannot settle: the keeper keeps both locks, past every short-lived inheritor, until its own gate does', GCASE, async () => {
  const run = await startedTree();
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const contenders = await contendBoth(run);
    chmodSync(events, 0o000);
    run.bash.stdin.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'unsettled', 30_000);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    await assertSurvivorHolds(run, contenders, {holder: run.keeper.pid});
    chmodSync(events, 0o444);
    await holdersGone(run, run.guardian);
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G4] the guardian killed while the tree runs: the remote script\'s gate stops and settles the run before either lock is free', GCASE, async () => {
  const run = await startedTree();
  try {
    const contenders = await contendBoth(run);
    process.kill(run.guardian.pid, 'SIGKILL');
    const lost = await run.fact((fact) => fact.t === 'guardian-lost', 15_000);
    assert.equal(lost.pid, run.guardian.pid);
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record names the remote script');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    assert.ok(settledAt(run, 'script'), 'the script left without its gate\'s answer');
    assert.equal(runSettled(run, {keeper: false}), true, 'the script left before every scope of the run was settled');
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived`);
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G4b] the guardian killed while the supervisor cannot empty the run\'s scope: the remote script\'s gate keeps both locks until it can settle it', GCASE, async () => {
  const run = await startedTree();
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const contenders = await contendBoth(run);
    chmodSync(events, 0o000);
    run.bash.stdin.write('{"end":true}\n');
    // Inside the supervisor's attempt to empty a scope it cannot read (10 s): the guardian still waits
    // for it, and nothing of the run has finished.
    await sleep(2000);
    assert.ok(alive(run.guardian.pid), 'the guardian left before the supervisor finished');
    assert.equal(factOf(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished'), null, 'the supervisor finished before the guardian was lost');
    process.kill(run.guardian.pid, 'SIGKILL');
    const lost = await run.fact((fact) => fact.t === 'guardian-lost', 15_000);
    assert.deepEqual([lost.pid, lost.by], [run.guardian.pid, 'script']);
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 30_000);
    await assertSurvivorHolds(run, contenders, {holder: run.bash.pid});
    assert.equal(run.exitedYet, null, 'the script left while the run was unsettled');
    chmodSync(events, 0o444);
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G7] a supervisor start left in flight by a lost guardian: the script\'s gate kills it in the guardian\'s scope, and it never starts', GCASE, async () => {
  const run = await startRun({standIns: {'systemd-run': (runId) => unitStandIn(supervisorUnitName(runId), slowLaunch(20))}});
  try {
    await run.fact((fact) => fact.t === 'guardian' && fact.phase === 'go');
    const guardian = guardianOf(run);
    const contenders = await contendBoth(run, [guardian.cgroup]);
    await sleep(500);
    process.kill(guardian.pid, 'SIGKILL');
    await run.fact((fact) => fact.t === 'guardian-lost', 15_000);
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    // Past the launcher's delay: the supervisor's scope never appears.
    const until = Date.now() + 22_000;
    while (Date.now() < until) {
      assert.equal(unitState(supervisorUnitName(run.runId)).loadState, 'not-found', 'the supervisor started after the run was settled');
      await sleep(500);
    }
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

test('[R7] the keeper cannot rename its holder record into place as it takes the run over: it says so, keeps both locks until its gate settles, and removes the script\'s record as the last holder', GCASE, async () => {
  const run = await startedTree({failingSystemctl: true, failingRename: {target: () => 'machine.holder.json', from: 'flag'}});
  try {
    const contenders = await contendBoth(run);
    writeFileSync(run.systemctlFails, '');
    writeFileSync(run.renameFails, '');
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    const handoff = await laterFact(run, (fact) => fact.t === 'keeper' && fact.phase === 'handoff');
    assert.equal(handoff.record, 'not rewritten: the write failed', `the keeper reported a handoff it could not record: ${JSON.stringify(handoff)}`);
    await sleep(5000);
    for (const [index, each] of contenders.entries()) {
      assert.equal(await gotYet(each), 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock before the gate settled`);
    }
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free before the gate settled');
    assert.ok(alive(run.keeper.pid), 'the keeper is gone');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the record names someone other than the script whose record it still is');
    unlinkSync(run.systemctlFails);
    await holdersGone(run, run.guardian);
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G8] the remote script killed while its input\'s writer lives on (an input that stays open): the run goes on, takes the controller\'s end command, and the keeper\'s gate settles it once the guardian is done, before either lock is free', GCASE, async (t) => {
  const run = await startedTree({input: 'independent'});
  try {
    const contenders = await contendBoth(run);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    // Past the keeper's handoff and several of the supervisor's readings.
    await sleep(5000);
    const stop = run.facts.find((fact) => fact.t === 'stopped') ?? evidenceOf(run).find((fact) => fact.t === 'stopped') ?? null;
    const tree = Object.fromEntries(Object.entries(run.tree.pids).map(([name, pid]) => [name, alive(pid)]));
    t.diagnostic(`5 s after the script's death: stop ${JSON.stringify(stop)}; tree alive ${JSON.stringify(tree)}; holder ${holderRecord(run)?.pid}`);
    assert.equal(stop, null, 'the run stopped although its input is still open');
    assert.ok(Object.values(tree).every(Boolean), 'the tree did not outlive the script');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the run goes on');
    assert.equal(holderRecord(run)?.pid, run.keeper.pid, 'the holder record does not name the keeper');
    assert.ok(alive(run.guardian.pid), 'the guardian is gone while the run goes on');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the run goes on');
    // The controller ends the run through the input that outlived the script.
    run.write('{"end":true}\n');
    const finished = await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
    assert.deepEqual([finished.driverCode, finished.stop, finished.empty], [0, null, true], JSON.stringify(finished));
    await holdersGone(run, run.guardian);
    assert.equal((await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'done')).code, 0);
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G9] the remote script gone before it said go, its guardian still starting: the keeper waits until that launch has ended without a go, then takes the run over, its gate settles the guardian\'s scope, nothing of the run starts, and both locks go only after it settles', GCASE, async () => {
  // The guardian's launcher, in the guardian's scope, waits until the script is gone.
  const run = await startRun({standIns: {setsid: (runId, root) => guardianSetsid(
    `parent=$PPID\n: > '${join(root, 'launcher-waits')}'\nwhile kill -0 "$parent" 2>/dev/null; do sleep 0.05; done`)}});
  try {
    for (const end = Date.now() + 10_000; !existsSync(join(run.root, 'launcher-waits'));) {
      if (Date.now() > end) throw new Error('the guardian\'s launcher did not start');
      await sleep(20);
    }
    const unit = guardianUnitName(run.runId);
    const launcher = unitState(unit).controlGroup;
    assert.ok(cgroupPathOf(unit, launcher), `systemd names ${launcher} as the guardian's scope`);
    const keeper = keeperOf(run);
    assert.ok(keeper && alive(keeper.pid), 'no keeper');
    const contenders = await contendBoth(run, [launcher]);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    // The launcher holds the run's in-flight lock: the guardian it starts waits 30 s for a go that
    // never comes, and leaves. Only then may the keeper act on the absent go.
    const isLeft = (fact) => fact.t === 'guardian' && fact.phase === 'left';
    const isHandoff = (fact) => fact.t === 'keeper' && fact.phase === 'handoff';
    const left = await laterFact(run, isLeft, 50_000);
    assert.match(left.reason, /did not confirm the guardian/);
    const handoff = await laterFact(run, isHandoff, 15_000);
    assert.equal(handoff.record, undefined, `the keeper did not take the record over: ${JSON.stringify(handoff)}`);
    const evidence = evidenceOf(run);
    assert.ok(evidence.findIndex(isLeft) !== -1 && evidence.findIndex(isLeft) < evidence.findIndex(isHandoff), 'the keeper took the run over before the launch had ended');
    assert.ok(evidence.some((fact) => fact.t === 'keeper' && fact.phase === 'waiting'), 'the keeper did not say it waited for the launch');
    const got = await run.within(Promise.all(contenders.map((each) => each.got)), 30_000, 'both contenders\' locks');
    for (const [index, each] of got.entries()) {
      const name = index === 0 ? 'machine' : 'checkout';
      assert.ok(each, `the ${name} contender gave up`);
      assert.ok(['populated=0', 'gone'].includes(each.states[launcher]), `when the ${name} contender got its lock, the guardian's scope was ${each.states[launcher]}`);
    }
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
    for (const each of [supervisorUnitName(run.runId), telemetryUnitName(run.runId), run.unit]) {
      assert.equal(unitState(each).loadState, 'not-found', `${each} was started`);
    }
    assert.equal(existsSync(runRecord(run, 'go')), false, 'the late guardian was told to go');
    assert.equal(run.facts.some((fact) => fact.t === 'guardian' && fact.phase === 'go'), false, 'the late guardian went');
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

test('[G10] one failed read of the live remote script\'s start time after go: the keeper does not take the run over, the record stays the script\'s, and a session cut while only the script\'s gate is unresolved is not clean', GCASE, async (t) => {
  const run = await startedTree({standIns: {cat: scriptStatCut('fail-empty'), systemctl: guardianLookupFails}});
  try {
    const contenders = await contendBoth(run);
    writeFileSync(join(run.root, 'script-read-fails'), '');
    await scriptReadFailed(run);
    // Past two more of the keeper's polls.
    await sleep(2500);
    const handOver = factOf(run, isHandOver);
    assert.equal(handOver, null, `the run was taken over while the script lives: ${JSON.stringify(handOver)}`);
    assert.equal(tookForGone(run), null, `the keeper took the live script for gone: ${JSON.stringify(tookForGone(run))}`);
    assert.equal(run.exitedYet, null, 'the remote script is gone');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the live script');
    t.diagnostic(`after the failed read: ${JSON.stringify(run.facts.filter((fact) => fact.t === 'keeper'))}`);
    // The run ends and the guardian leaves with its done record; the script's gate cannot ask systemd
    // for the guardian's unit, so it stays unresolved.
    writeFileSync(join(run.root, 'guardian-lookup-fails'), '');
    run.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'guardian' && fact.phase === 'done', 30_000);
    await gone(run.guardian.pid, 'the guardian', 15_000);
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 15_000);
    // The session cut here, as a transport lost now would leave it.
    const cut = [...run.facts];
    const judged = suite.aggregate([{name: 'w', facts: cut, dispatched: [], sshCode: 255}], {runId: run.runId}).supervision.workers.w;
    t.diagnostic(`the session cut while the script's gate is unresolved: ${JSON.stringify(judged)}`);
    assert.equal(cut.some(isHandOver), false, 'the cut session holds a handoff');
    assert.notEqual(judged.state, 'clean', 'a session cut while the script\'s gate is unresolved was judged clean');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the script');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the script\'s gate is unresolved');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the script\'s gate is unresolved');
    assert.equal(run.exitedYet, null, 'the script left before its gate settled');
    // The lookup answers again: the script's gate settles all four scopes, the script releases the
    // run, then the locks go.
    unlinkSync(join(run.root, 'guardian-lookup-fails'));
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G10s] one failed read of the remote script\'s start time as the keeper starts: the keeper neither takes the run over nor touches the record, and the run goes on', GCASE, async () => {
  const run = await startRun({standIns: {cat: scriptStatCut('fail-empty')}, prepare: ({root}) => writeFileSync(join(root, 'script-read-fails'), '')});
  try {
    await scriptReadFailed(run, 20_000);
    await run.fact((fact) => fact.t === 'guardian' && fact.phase === 'go', 20_000);
    // Past anything the keeper does next.
    await sleep(1500);
    const handOver = factOf(run, isHandOver);
    assert.equal(handOver, null, `the run was taken over as the keeper started, while the script lives: ${JSON.stringify(handOver)}`);
    assert.equal(tookForGone(run), null, `the keeper took the live script for gone as it started: ${JSON.stringify(tookForGone(run))}`);
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the live script');
    await run.fact((fact) => fact.t === 'tree', 15_000);
    run.write('{"end":true}\n');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

test('[K1] the keeper killed while the run runs: the script alone keeps both locks until its gate settles, then reports the keeper lost (79) and writes no release record', GCASE, async () => {
  const run = await startedTree({failingSystemctl: true});
  try {
    const contenders = await contendBoth(run);
    process.kill(run.keeper.pid, 'SIGKILL');
    await gone(run.keeper.pid, 'the keeper');
    writeFileSync(run.systemctlFails, '');
    run.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 30_000);
    await assertSurvivorHolds(run, contenders, {holder: run.bash.pid});
    for (const lock of [run.machineLock, run.checkoutLock]) {
      const reading = holdersOutside(lock, run.bash.pid);
      assert.ok(reading, `no complete reading of ${lock}'s holders`);
      assert.deepEqual(reading.outside, [], `${lock} is held by a process other than the script or its children:\n${described(reading.outside)}`);
    }
    unlinkSync(run.systemctlFails);
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.KEEPER_LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    const lost = run.facts.find((fact) => fact.t === 'keeper-lost');
    assert.equal(lost?.pid, run.keeper.pid, JSON.stringify(lost));
    assert.equal(existsSync(runRecord(run, 'released')), false, 'a release record with no keeper proven to hold the locks');
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    const judged = suite.aggregate([{name: 'w', facts: run.facts, dispatched: [], sshCode: exit.code}], {runId: run.runId}).supervision.workers.w;
    assert.equal(judged.state, 'failed', JSON.stringify(judged));
    assert.ok(judged.reasons.some((reason) => /^the keeper could not be proven to hold both locks/.test(reason)), JSON.stringify(judged.reasons));
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// meh4 (the review of f06d2a3 and c035d81, P1): K1's keeper loss and S16's unreadable run scope, with
// errexit in the run's environment. With the keeper gone the script is the one holder left: one that
// kept errexit would end at its wait for the guardian (77) and free both locks with no gate's answer,
// no keeper-lost and no 79. S16e is the control with the keeper alive.
test('[K1e] the keeper killed and the run scope unreadable, with SHELLOPTS=errexit in the run\'s environment: the script alone keeps both locks and the holder record until its gate settles, then reports the keeper lost (79) and writes no release record', GCASE, async () => {
  const run = await startedTree({env: {SHELLOPTS: 'errexit'}});
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const contenders = await contendBoth(run);
    process.kill(run.keeper.pid, 'SIGKILL');
    await gone(run.keeper.pid, 'the keeper');
    chmodSync(events, 0o000);
    run.bash.stdin.end();
    const done = await run.fact((fact) => fact.t === 'guardian' && fact.phase === 'done', 30_000);
    assert.equal(done.code, SUPERVISOR_EXIT.NOT_EMPTY, JSON.stringify(done));
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 20_000);
    await assertSurvivorHolds(run, contenders, {holder: run.bash.pid});
    assert.equal(run.exitedYet, null, 'the remote script ended before its gate settled');
    for (const lock of [run.machineLock, run.checkoutLock]) {
      const reading = holdersOutside(lock, run.bash.pid);
      assert.ok(reading, `no complete reading of ${lock}'s holders`);
      assert.deepEqual(reading.outside, [], `${lock} is held by a process other than the script or its children:\n${described(reading.outside)}`);
    }
    chmodSync(events, 0o444);
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.KEEPER_LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    const lost = run.facts.find((fact) => fact.t === 'keeper-lost');
    assert.equal(lost?.pid, run.keeper.pid, JSON.stringify(lost));
    assert.equal(existsSync(runRecord(run, 'released')), false, 'a release record with no keeper proven to hold the locks');
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    const judged = suite.aggregate([{name: 'w', facts: run.facts, dispatched: [], sshCode: exit.code}], {runId: run.runId}).supervision.workers.w;
    assert.equal(judged.state, 'failed', JSON.stringify(judged));
    assert.ok(judged.reasons.some((reason) => /^the keeper could not be proven to hold both locks/.test(reason)), JSON.stringify(judged.reasons));
    for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived the stop`);
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// Source finding 2 in the other lifecycle: the done record the guardian cannot write while the script
// lives. The script reports the guardian lost and stops and settles the run; the worker fails.
test('[D2] the guardian cannot write its done record while the script lives: the script reports it lost, settles the run, and the worker fails at any exit of the transport', GCASE, async () => {
  const run = await startedTree({failingRename: {target: (runId) => `${runId}.guardian-done`, from: 'flag'}});
  try {
    const contenders = await contendBoth(run);
    writeFileSync(run.renameFails, '');
    run.write('{"end":true}\n');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    assert.ok(run.facts.some((fact) => fact.t === 'guardian' && fact.phase === 'unrecorded'), 'the guardian did not say it could not write its done record');
    assert.equal(run.facts.find((fact) => fact.t === 'guardian-lost')?.by, 'script');
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    for (const sshCode of [exit.code, 255]) {
      const judged = suite.aggregate([{name: 'w', facts: run.facts, dispatched: [], sshCode}], {runId: run.runId}).supervision.workers.w;
      assert.equal(judged.state, 'failed', `ssh exit ${sshCode}: ${JSON.stringify(judged)}`);
      assert.ok(judged.reasons.some((reason) => /could not write its done record/.test(reason)), JSON.stringify(judged.reasons));
    }
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// E3d: the last holder's window (H1), and the two source findings (O1-O4, D1).
test('[H1] the remote script killed as the last holder of the run, after the guardian left in the ordinary way and while the script\'s gate cannot settle: both locks stay held, past every short-lived inheritor, until the same four-scope gate settles the run', GCASE, async (t) => {
  const run = await startedTree({standIns: {systemctl: guardianLookupFails}});
  try {
    const contenders = await contendBoth(run);
    // The run ends; the guardian finishes and leaves; the script's gate cannot ask systemd for the
    // guardian's unit, so it cannot settle.
    writeFileSync(join(run.root, 'guardian-lookup-fails'), '');
    run.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 30_000);
    await gone(run.guardian.pid, 'the guardian');
    const cutAt = run.facts.length;
    const killedAt = Date.now();
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    // Until 5 s after the kill: well past the script's own short-lived children (its last `sleep 1`,
    // a gate pass in flight), neither contender has its lock.
    while (Date.now() < killedAt + 5000) {
      for (const [index, each] of contenders.entries()) {
        const got = await gotYet(each);
        assert.equal(got, 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock ${got?.at - killedAt} ms after the script's death, before the gate that counts settled`);
        assert.ok(alive(each.pid), 'a contender is no longer waiting');
      }
      await sleep(100);
    }
    const keeper = keeperOf(run);
    const holders = {machine: lockHolders(run.machineLock), checkout: lockHolders(run.checkoutLock)};
    t.diagnostic(`5 s after the kill: keeper ${JSON.stringify(keeper)}; holders ${JSON.stringify(holders)}; record ${JSON.stringify(holderRecord(run))}; ` +
      `facts ${JSON.stringify(run.facts.slice(cutAt).map(({t: kind, phase, gate}) => [kind, phase, gate]))}`);
    assert.ok(keeper && alive(keeper.pid), `no live keeper: ${JSON.stringify(keeper)}`);
    for (const [name, lock] of [['machine', run.machineLock], ['checkout', run.checkoutLock]]) {
      const reading = holdersOutside(lock, keeper.pid);
      assert.ok(reading, `no complete reading of the ${name} lock's holders`);
      assert.ok(reading.holders.length > 0, `nothing holds the ${name} lock`);
      assert.deepEqual(reading.outside, [], `the ${name} lock is held by ${reading.outside.join(', ')}, not by the keeper or its own children:\n${described(reading.outside)}`);
    }
    assert.equal(holderRecord(run)?.pid, keeper.pid, 'the holder record does not name the keeper, the holder that is left');
    assert.ok(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'handoff'), 'the keeper did not say it took the run over');
    assert.equal(factOf(run, (fact) => fact.t === 'settled'), null, 'a gate said settled while it could not prove the guardian\'s scope');
    // The lookup answers again: the keeper's gate proves all four scopes of this run, in order.
    unlinkSync(join(run.root, 'guardian-lookup-fails'));
    const settled = await laterFact(run, (fact) => fact.t === 'settled' && fact.gate === 'keeper', 30_000);
    assert.deepEqual([settled.runId, settled.units.map(({unit, state}) => [unit, state])], [run.runId, runUnitsWithGuardian(run.runId).map((unit) => [unit, 'settled'])]);
    await laterFact(run, (fact) => fact.t === 'released' && fact.gate === 'keeper', 15_000);
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await gone(keeper.pid, 'the keeper');
    // systemd stops an emptied scope once it sees the cgroup empty: a moment after its last process.
    for (const end = Date.now() + 5000; unitState(keeperUnitName(run.runId)).activeState === 'active' && Date.now() < end;) await sleep(100);
    assert.equal(unitState(keeperUnitName(run.runId)).activeState === 'active', false, 'the keeper\'s scope outlived it by 5 s');
    // The controller: on the whole session, and on the session cut at the kill.
    const judge = (facts) => suite.aggregate([{name: 'w', facts, dispatched: [], sshCode: 255}], {runId: run.runId}).supervision.workers.w;
    const whole = judge(run.facts);
    const cut = judge(run.facts.slice(0, cutAt));
    t.diagnostic(`controller: whole session ${JSON.stringify(whole)}; cut at the kill ${JSON.stringify(cut)}`);
    assert.deepEqual([whole.state, whole.lifecycle], ['clean', 'handoff'], JSON.stringify(whole));
    assert.equal(cut.state, 'failed', JSON.stringify(cut));
    await assertNothingLeft(run, {except: [run.sibling.pid]});
    assert.ok(alive(run.sibling.pid), 'the unrelated sibling was killed');
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// Source finding 1: a read of the script's start time that failed, or came back cut short, is not a
// reading. Each case cuts one read of the live script's /proc/<pid>/stat, after go (O1, O2, O4) or as
// the run starts (O3). Nothing may take the run over from the live script, and the record stays its.
// Nor may the keeper take the live script for gone (its `waiting`, as in G10 and G10s): since E3e the
// in-flight lock the live script holds would stop it from acting on that, so the reading is checked by
// itself.
for (const [id, mode, when, label] of [
  ['O1', 'prefix-fail', 'after go', 'cut inside the start time, and failed'],
  ['O2', 'cut-22', 'after go', 'cut inside the start time, and succeeded'],
  ['O3', 'cut-22', 'at start', 'cut inside the start time, and succeeded'],
  ['O4', 'cut-early', 'after go', 'cut before the start time, and succeeded'],
]) {
  test(`[${id}] one read of the live remote script's /proc stat ${when}, ${label}: nothing takes the run over, the record stays the script's, and the run ends normally`, GCASE, async (t) => {
    const atStart = when === 'at start';
    const run = await startRun({standIns: {cat: scriptStatCut(mode)}, prepare: atStart ? ({root}) => writeFileSync(join(root, 'script-read-fails'), '') : null});
    try {
      await run.fact((fact) => fact.t === 'tree', 30_000);
      if (!atStart) writeFileSync(join(run.root, 'script-read-fails'), '');
      await scriptReadFailed(run, 20_000);
      // Past two more polls of whoever watches the script.
      await sleep(2500);
      const handOver = factOf(run, isHandOver);
      t.diagnostic(`after the cut read: ${JSON.stringify(run.facts.filter((fact) => ['guardian', 'keeper'].includes(fact.t)))}`);
      assert.equal(handOver, null, `the run was taken over from the live script: ${JSON.stringify(handOver)}`);
      assert.equal(tookForGone(run), null, `the keeper took the live script for gone: ${JSON.stringify(tookForGone(run))}`);
      assert.equal(run.exitedYet, null, 'the remote script is gone');
      assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the live script');
      run.write('{"end":true}\n');
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

// Source finding 2: a done record the guardian could not write after the script was gone. No live
// script is left to report the guardian lost; the observed failure still fails the worker at the
// transport's exit 255, and the settlement that counts is kept as the cleanup's evidence.
test('[D1] the remote script killed, then the guardian cannot write its done record: the worker fails at exit 255, and the four-scope settlement that counts is kept', GCASE, async (t) => {
  const run = await startedTree({failingRename: {target: (runId) => `${runId}.guardian-done`, from: 'flag'}});
  try {
    const contenders = await contendBoth(run);
    writeFileSync(run.renameFails, '');
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'unrecorded', 60_000);
    await gone(run.guardian.pid, 'the guardian', 60_000);
    const keeper = keeperOf(run);
    if (keeper) await gone(keeper.pid, 'the keeper', 60_000);
    // The session as the controller got it, ended by the transport (ssh exits 255 when its command is killed).
    const judged = suite.aggregate([{name: 'w', facts: run.facts, dispatched: [], sshCode: 255}], {runId: run.runId}).supervision.workers.w;
    t.diagnostic(`controller: ${JSON.stringify(judged)}`);
    assert.equal(judged.state, 'failed', `a done record the guardian could not write was judged ${judged.state}: ${JSON.stringify(judged.reasons)}`);
    assert.ok(judged.reasons.some((reason) => /could not write its done record/.test(reason)), JSON.stringify(judged.reasons));
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    assert.equal(suite.summarizeSupervision(run.facts, {runId: run.runId}).settled?.gate, 'keeper', 'the receipt lost the settlement that counts');
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// E3e (beads lagrange-images-1abv, lagrange-images-idhw): work the remote script started that can still
// act after it has died: a guardian launcher that has not yet started the guardian's scope (L1), and the
// rename of one of its records (L3go, L3rel). The keeper may take no step on the absence of a launch or
// of a record while such work is in flight. And a reading of the go record by the keeper that failed or
// came back cut short is no reading (L2e-L2g, as E3g reads it): it never decides that no guardian went.

// E3h: a fault at the lookup boundary (L1f, L2i). A library preloaded into every node of the run makes
// every open, stat and access of a path that is there and whose name ends with LAB_FAULT_SUFFIX fail
// with EIO, while the file LAB_FAULT_FLAG exists. A path that is not there goes on to the system, which
// answers ENOENT. It is built once per proof, with the host's C compiler. meh4: the keeper starts with
// nothing of the run's environment, so the fault reaches its record reader through the node the script
// gives it: a stand-in for node, first on the script's PATH, that sets the fault and becomes the real
// node.
const LOOKUP_FAULT_SOURCE = String.raw`#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static int faulted(const char *path) {
  const char *suffix = getenv("LAB_FAULT_SUFFIX"), *flag = getenv("LAB_FAULT_FLAG");
  struct stat st;
  size_t n, m;
  if (!path || !suffix || !flag || !*suffix || !*flag) return 0;
  n = strlen(path); m = strlen(suffix);
  if (n < m || strcmp(path + n - m, suffix) != 0) return 0;
  if (syscall(SYS_faccessat, AT_FDCWD, flag, F_OK) != 0) return 0;
  if (syscall(SYS_newfstatat, AT_FDCWD, path, &st, AT_SYMLINK_NOFOLLOW) != 0) return 0;
  errno = EIO;
  return 1;
}
#define NEXT(name) static __typeof__(&name) next; if (!next) next = (__typeof__(&name))dlsym(RTLD_NEXT, #name)
static mode_t mode_of(int flags, va_list ap) { return (flags & (O_CREAT | O_TMPFILE)) ? va_arg(ap, mode_t) : 0; }
int open(const char *p, int f, ...) { va_list ap; va_start(ap, f); mode_t m = mode_of(f, ap); va_end(ap); if (faulted(p)) return -1; NEXT(open); return next(p, f, m); }
int open64(const char *p, int f, ...) { va_list ap; va_start(ap, f); mode_t m = mode_of(f, ap); va_end(ap); if (faulted(p)) return -1; NEXT(open64); return next(p, f, m); }
int openat(int d, const char *p, int f, ...) { va_list ap; va_start(ap, f); mode_t m = mode_of(f, ap); va_end(ap); if (faulted(p)) return -1; NEXT(openat); return next(d, p, f, m); }
int openat64(int d, const char *p, int f, ...) { va_list ap; va_start(ap, f); mode_t m = mode_of(f, ap); va_end(ap); if (faulted(p)) return -1; NEXT(openat64); return next(d, p, f, m); }
int __open_2(const char *p, int f) { if (faulted(p)) return -1; NEXT(__open_2); return next(p, f); }
int __open64_2(const char *p, int f) { if (faulted(p)) return -1; NEXT(__open64_2); return next(p, f); }
int __openat_2(int d, const char *p, int f) { if (faulted(p)) return -1; NEXT(__openat_2); return next(d, p, f); }
int __openat64_2(int d, const char *p, int f) { if (faulted(p)) return -1; NEXT(__openat64_2); return next(d, p, f); }
int stat(const char *p, struct stat *s) { if (faulted(p)) return -1; NEXT(stat); return next(p, s); }
int lstat(const char *p, struct stat *s) { if (faulted(p)) return -1; NEXT(lstat); return next(p, s); }
int stat64(const char *p, struct stat64 *s) { if (faulted(p)) return -1; NEXT(stat64); return next(p, s); }
int lstat64(const char *p, struct stat64 *s) { if (faulted(p)) return -1; NEXT(lstat64); return next(p, s); }
int fstatat(int d, const char *p, struct stat *s, int f) { if (faulted(p)) return -1; NEXT(fstatat); return next(d, p, s, f); }
int fstatat64(int d, const char *p, struct stat64 *s, int f) { if (faulted(p)) return -1; NEXT(fstatat64); return next(d, p, s, f); }
int statx(int d, const char *p, int f, unsigned int m, struct statx *s) { if (faulted(p)) return -1; NEXT(statx); return next(d, p, f, m, s); }
int access(const char *p, int m) { if (faulted(p)) return -1; NEXT(access); return next(p, m); }
int eaccess(const char *p, int m) { if (faulted(p)) return -1; NEXT(eaccess); return next(p, m); }
int faccessat(int d, const char *p, int m, int f) { if (faulted(p)) return -1; NEXT(faccessat); return next(d, p, m, f); }
`;
let lookupFaultDir = null;
// The fault for one case: its flag (absent until the case creates it) and the node directory for the run.
function lookupFault(name) {
  if (!lookupFaultDir) {
    const dir = mkdtempSync(join(tmpdir(), 'lab-lookup-fault-'));
    process.on('exit', () => rmSync(dir, {recursive: true, force: true}));
    writeFileSync(join(dir, 'fault.c'), LOOKUP_FAULT_SOURCE);
    const built = spawnSync('cc', ['-shared', '-fPIC', '-O2', '-Wall', '-o', join(dir, 'fault.so'), join(dir, 'fault.c'), '-ldl'], {encoding: 'utf8'});
    if (built.status !== 0) throw new Error(`cannot build the lookup fault: ${built.error?.message ?? built.stderr}`);
    lookupFaultDir = dir;
  }
  const library = join(lookupFaultDir, 'fault.so');
  const tag = `${name}-${randomBytes(4).toString('hex')}`;
  const flag = join(lookupFaultDir, `${tag}.flag`);
  const nodeDir = join(lookupFaultDir, `${tag}-node`);
  const node = join(nodeDir, 'node');
  mkdirSync(nodeDir);
  writeFileSync(node, `#!/bin/sh\nLD_PRELOAD='${library}' LAB_FAULT_SUFFIX=.go LAB_FAULT_FLAG='${flag}'\nexport LD_PRELOAD LAB_FAULT_SUFFIX LAB_FAULT_FLAG\nexec '${process.execPath}' "$@"\n`);
  chmodSync(node, 0o755);
  return {library, flag, nodeDir, node};
}
// That the fault is in force where the keeper reads records: the keeper was given the fault's node, and
// that node, while the flag exists, reads a go record that is there as unknown and one that is not
// there as absent, where this process's own node reads the same record whole.
function assertFaultInForce(keeperPid, fault) {
  const argv = readFileSync(`/proc/${keeperPid}/cmdline`, 'utf8').split('\0');
  const at = argv.indexOf('--keep');
  assert.equal(at === -1 ? null : argv[at + 4], fault.node, `the keeper was not given the fault's node: ${JSON.stringify(argv)}`);
  assert.ok(existsSync(fault.flag), 'the fault is not in force');
  const probe = join(dirname(fault.flag), `probe-${randomBytes(4).toString('hex')}.go`);
  writeFileSync(probe, 'go=1:2\n');
  try {
    const read = (node, path) => spawnSync(node, [join(HERE, 'lab-supervisor.mjs'), '--record', path], {encoding: 'latin1', env: {PATH: process.env.PATH}}).stdout;
    assert.deepEqual([read(fault.node, probe), read(fault.node, `${probe}.not-there.go`), read(process.execPath, probe)], ['unknown\n', 'absent\n', 'whole go=1:2\n'],
      'the fault does not act through the fault\'s node as it should');
  } finally {
    rmSync(probe, {force: true});
  }
}

// A stand-in's body that pauses the process running it until <root>/<name>-continue exists, after it
// has written its pid to <root>/<name>-paused. The stand-in then goes on as itself.
const pauseThen = (root, name) => `printf '%s\\n' $$ > '${root}/${name}-paused'\nwhile [ ! -e '${root}/${name}-continue' ]; do sleep 0.05; done`;
// The pid of the process a stand-in paused at `name`, once it is paused.
async function pausedAt(run, name, timeoutMs = 20_000) {
  for (const end = Date.now() + timeoutMs; ;) {
    const text = safeRead(join(run.root, `${name}-paused`));
    if (/^\d+\n$/.test(text)) return Number(text);
    if (Date.now() > end) throw new Error(`nothing of the run paused at ${name} within ${timeoutMs} ms; facts: ${JSON.stringify(run.facts.map(({t, phase, reason}) => [t, phase, reason]))}`);
    await sleep(20);
  }
}
const goOn = (run, name) => writeFileSync(join(run.root, `${name}-continue`), '');
// Ends a process a stand-in still holds paused, if it is one of the case's targets (gm2a), so that the
// teardown never waits on a keeper that waits on it (bead lagrange-images-6q4t).
function endPaused(run, name) {
  const pid = Number(safeRead(join(run.root, `${name}-paused`)));
  if (pid > 0 && cleanupTargets(run).includes(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}
// A stand-in for mv that pauses the remote script's own rename onto the run's `<name>` record (never
// one of the holders' renames), once, while <root>/rename-pauses exists: at `rename`.
const pausedRename = (name) => (runId, root) => `#!/bin/bash
for a in "$@"; do last=$a; done
mapfile -d '' -t caller < "/proc/$PPID/cmdline" 2>/dev/null
if [ "\${caller[1]:-}" != .lab/guardian.sh ] && [[ \${last:-} == */'${runId}.${name}' ]] && rm -- '${root}/rename-pauses' 2>/dev/null; then
${pauseThen(root, 'rename')}
fi
exec '${REAL.mv}' "$@"
`;
// The order of the first facts in the run's evidence file that match each predicate: their indices.
const evidenceOrder = (run, ...predicates) => { const evidence = evidenceOf(run); return predicates.map((predicate) => evidence.findIndex(predicate)); };
const keeperSays = (t) => (fact) => fact.t === t && fact.gate === 'keeper';

for (const [id, faulted] of [['L1', false], ['L1f', true]]) {
  test(`[${id}] the remote script killed while its guardian's launcher has not yet started the guardian's scope${faulted ? ', with every lookup of a go record that is there failing (E3h: the control of L2i, a go record that never comes and is absent through the same fault)' : ''}: the keeper takes no step until that launch has ended, nothing of the run outlives the release, and both locks go only after the four-scope gate settles`, GCASE, async (t) => {
    const fault = faulted ? lookupFault(id) : null;
    if (fault) writeFileSync(fault.flag, '');
    const run = await startRun({standIns: {'systemd-run': (runId, root) => unitStandIn(guardianUnitName(runId), pauseThen(root, 'launcher'))},
      ...(fault ? {nodeBinDir: fault.nodeDir} : {})});
    try {
      const launcher = await pausedAt(run, 'launcher');
      const keeper = keeperOf(run);
      assert.ok(keeper && alive(keeper.pid), `no keeper: ${JSON.stringify(keeper)}`);
      run.keeperEnviron = environOf(keeper.pid);
      if (fault) assertFaultInForce(keeper.pid, fault);
      assert.equal(unitState(guardianUnitName(run.runId)).loadState, 'not-found', 'the guardian\'s scope was started before its launcher went on');
      const contenders = await contendBoth(run, []);
      const killedAt = Date.now();
      process.kill(run.bash.pid, 'SIGKILL');
      await run.within(run.exited, 10_000, 'the remote script\'s death');
      // Until 5 s after the kill: past the script's own short-lived children and several of the keeper's
      // polls, with the launch still in flight.
      while (Date.now() < killedAt + 5000) {
        for (const [index, each] of contenders.entries()) {
          const got = await gotYet(each);
          assert.equal(got, 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock ${got?.at - killedAt} ms after the script's death, while the guardian's launcher had not yet started its scope`);
        }
        assert.ok(alive(launcher), 'the paused launcher is gone');
        await sleep(100);
      }
      t.diagnostic(`5 s after the kill: keeper ${JSON.stringify(run.facts.filter((fact) => fact.t === 'keeper'))}; evidence ${JSON.stringify(evidenceOf(run).map(({t: kind, phase, gate}) => [kind, phase, gate]))}`);
      assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over while the guardian\'s launch was in flight');
      assert.equal(factOf(run, (fact) => fact.t === 'settled' || fact.t === 'released'), null, 'a gate settled or released the run while the guardian\'s launch was in flight');
      assert.ok(alive(keeper.pid), 'the keeper left while the guardian\'s launch was in flight');
      assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the guardian\'s launch is in flight');
      // The launch goes on: the guardian starts in its scope, is never told to go, and leaves. Only then
      // does the keeper take the run over and settle it.
      goOn(run, 'launcher');
      const left = await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'left', 60_000);
      assert.match(left.reason, /did not confirm the guardian/);
      await laterFact(run, keeperSays('released'), 30_000);
      assert.equal(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'unknown' && /go record/.test(fact.reason)), null,
        'the keeper did not take the go record that never came for absent');
      await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
      await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
      const order = evidenceOrder(run, (fact) => fact.t === 'guardian' && fact.phase === 'left', isHandOver, keeperSays('settled'), keeperSays('released'));
      assert.ok(order.every((index, at) => index !== -1 && (at === 0 || index > order[at - 1])), `the guardian's leaving, the handoff, the keeper's settlement and its release, in that order: ${JSON.stringify(order)}`);
      // Nothing of the run speaks or starts after its release.
      await sleep(5000);
      const late = evidenceOf(run).slice(order[3] + 1).filter((fact) => !(fact.t === 'keeper' && fact.phase === 'left'));
      assert.deepEqual(late, [], 'a fact of the run after its release');
      for (const unit of runUnitsWithGuardian(run.runId)) assert.notEqual(unitState(unit).activeState, 'active', `${unit} is active after the release`);
      assert.equal(existsSync(runRecord(run, 'go')), false, 'the late guardian was told to go');
      assert.equal(factOf(run, (fact) => fact.t === 'guardian' && fact.phase === 'go'), null, 'the late guardian went');
      await assertNothingLeft(run);
    } finally {
      endPaused(run, 'launcher');
      if (fault) rmSync(fault.flag, {force: true});
      await run.cleanup();
    }
  });
}

// E3g: once the script is gone, the go record the keeper reads cannot be read (L2e: its mode is 000;
// L2f: the same, with QUOTING_STYLE=shell-always in the run's environment, which makes GNU ls quote
// every name it lists) or is cut short (L2g: its line without its end). E3h: it is whole but begins
// with GO= and names the script, gone by then, with BASHOPTS=nocasematch in the run's environment
// (L2h); or it is there and whole, and every lookup of it fails with EIO (L2i, the lookup fault).
// Until the keeper can read a go record whole, the run goes on with both locks held; then it waits for
// the guardian the record names. meh4: neither QUOTING_STYLE nor BASHOPTS reaches the keeper (its
// allow-list, checked as every such case ends), and the fault reaches it through the run's node.
const goUnreadable = {spoil: ({go}) => chmodSync(go, 0o000)};
const goCut = {spoil: ({go, text}) => { writeFileSync(`${go}.cut`, text.slice(0, -1)); renameSync(`${go}.cut`, go); }};
const goOtherCase = {
  env: {BASHOPTS: 'nocasematch'},
  spoil: ({go, run}) => { writeFileSync(`${go}.case`, `GO=${recordOf(run, 'keeper').script}\n`); renameSync(`${go}.case`, go); },
};
const goLookupFails = (id) => {
  const fault = lookupFault(id);
  return {fault, there: true, spoil: () => writeFileSync(fault.flag, ''), mend: () => rmSync(fault.flag, {force: true})};
};
for (const [id, label, make] of [
  ['L2e', 'cannot be read (its mode is 000)', () => goUnreadable],
  ['L2f', 'cannot be read (its mode is 000), with QUOTING_STYLE=shell-always in the run\'s environment', () => ({...goUnreadable, env: {QUOTING_STYLE: 'shell-always'}})],
  ['L2g', 'is cut short (its line without its end)', () => goCut],
  ['L2h', 'is whole but begins with GO= and names the script, with BASHOPTS=nocasematch in the run\'s environment', () => goOtherCase],
  ['L2i', 'is there and whole, and every lookup of it fails with EIO', goLookupFails],
]) {
  test(`[${id}] the remote script killed while its input's writer lives on, and the go record ${label}: the run goes on with both locks held, and once the record is whole again it takes the controller's end command and the keeper's gate settles it once the guardian is done`, GCASE, async (t) => {
    const {env = {}, spoil, mend = null, fault = null, there = false} = make(id);
    const run = await startedTree({input: 'independent', env, ...(fault ? {nodeBinDir: fault.nodeDir} : {})});
    const go = runRecord(run, 'go');
    try {
      assert.notEqual(process.getuid(), 0, 'a mode of 000 keeps nothing from root');
      const text = readFileSync(go, 'utf8');
      assert.match(text, /^go=\d+:\d+\n$/, 'the go record was not whole before the case spoiled it');
      const contenders = await contendBoth(run);
      spoil({go, text, run});
      if (fault) assertFaultInForce(run.keeper.pid, fault);
      process.kill(run.bash.pid, 'SIGKILL');
      await run.within(run.exited, 10_000, 'the remote script\'s death');
      // The handoff comes before the keeper's reading of the go record; then past several of its polls.
      await laterFact(run, isHandOver, 15_000);
      await sleep(5000);
      const stop = factOf(run, (fact) => fact.t === 'stopped');
      const tree = Object.fromEntries(Object.entries(run.tree.pids).map(([name, pid]) => [name, alive(pid)]));
      t.diagnostic(`5 s after the handoff: stop ${JSON.stringify(stop)}; tree alive ${JSON.stringify(tree)}; keeper ${JSON.stringify(evidenceOf(run).filter((fact) => fact.t === 'keeper' || fact.t === 'guardian-lost'))}`);
      assert.ok(Object.values(tree).every(Boolean), 'the tree did not outlive the keeper\'s reading of a go record it could not read whole');
      assert.equal(stop, null, 'the run stopped although its input is still open');
      assert.equal(factOf(run, (fact) => fact.t === 'guardian-lost'), null, 'a live guardian was reported lost');
      assert.equal(factOf(run, (fact) => fact.t === 'settled' || fact.t === 'released'), null, 'a gate settled or released the run while the go record could not be read');
      assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the run goes on');
      assert.equal(holderRecord(run)?.pid, run.keeper.pid, 'the holder record does not name the keeper');
      assert.ok(alive(run.guardian.pid), 'the guardian is gone while the run goes on');
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the run goes on');
      assert.ok(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'unknown' && /go record/.test(fact.reason)), 'the keeper did not say it could not read the go record');
      // Only the lookup failed: the record is there and whole, as this process, without the fault, reads it.
      if (there) assert.equal(readFileSync(go, 'utf8'), text, 'the go record is not there and whole');
      // The record whole again: the keeper reads the guardian it names and waits for it.
      if (mend) {
        mend();
      } else {
        writeFileSync(`${go}.whole`, text);
        renameSync(`${go}.whole`, go);
      }
      await sleep(3000);
      assert.ok(Object.values(run.tree.pids).every((pid) => alive(pid)), 'the tree did not outlive the keeper\'s reading of the whole go record');
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the run goes on');
      run.write('{"end":true}\n');
      const finished = await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
      assert.deepEqual([finished.driverCode, finished.stop, finished.empty], [0, null, true], JSON.stringify(finished));
      await holdersGone(run, run.guardian);
      assert.equal((await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'done')).code, 0);
      await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
      await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
      await assertNothingLeft(run, {except: [run.sibling.pid]});
    } finally {
      try { chmodSync(go, 0o644); } catch {}
      mend?.();
      run.sibling?.kill('SIGKILL');
      await run.cleanup();
    }
  });
}

test('[L3go] the remote script killed while the rename of its go record is in flight: the keeper takes no step until that rename has ended; then the one launch decision is the go, and the keeper takes the run over after it and settles it once the guardian is done', GCASE, async (t) => {
  const run = await startRun({input: 'independent', standIns: {mv: pausedRename('go')}, prepare: ({root}) => writeFileSync(join(root, 'rename-pauses'), '')});
  try {
    const rename = await pausedAt(run, 'rename');
    const guardian = guardianOf(run);
    assert.ok(guardian && alive(guardian.pid), `the guardian runs: ${JSON.stringify(guardian)}`);
    const contenders = await contendBoth(run, knownCgroups(run));
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    // Past the script's own short-lived children and several of the keeper's polls.
    await sleep(3000);
    t.diagnostic(`3 s after the kill: evidence ${JSON.stringify(evidenceOf(run).map(({t: kind, phase, gate}) => [kind, phase, gate]))}`);
    assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over while the rename of the go record was in flight');
    assert.equal(factOf(run, (fact) => fact.t === 'settled' || fact.t === 'released'), null, 'a gate settled or released the run while the rename of the go record was in flight');
    assert.ok(alive(rename), 'the paused rename is gone');
    assert.ok(alive(guardian.pid), 'the guardian, waiting for its go, is gone');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the rename is in flight');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the rename is in flight');
    // The rename goes on: the go record lands, the guardian goes and starts the run, and only then does
    // the keeper take the run over. The run goes on under it.
    goOn(run, 'rename');
    const tree = await laterFact(run, (fact) => fact.t === 'tree', 30_000);
    await laterFact(run, isHandOver, 15_000);
    const order = evidenceOrder(run, (fact) => fact.t === 'guardian' && fact.phase === 'go', isHandOver);
    assert.ok(order[0] !== -1 && order[0] < order[1], `the guardian's go before the keeper's handoff: ${JSON.stringify(order)}`);
    assert.equal(safeRead(runRecord(run, 'go')), `go=${guardian.pid}:${guardian.start}\n`, 'the go record');
    await sleep(2000);
    assert.ok(Object.values(tree.pids).every(alive), 'the tree did not outlive the handoff');
    assert.equal(holderRecord(run)?.pid, keeperOf(run)?.pid, 'the holder record does not name the keeper');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the run goes on');
    run.write('{"end":true}\n');
    await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
    await holdersGone(run, guardian);
    assert.equal((await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'done')).code, 0);
    await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
    await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
    await assertNothingLeft(run);
  } finally {
    endPaused(run, 'rename');
    await run.cleanup();
  }
});

test('[L3rel] the remote script killed while the rename of its release record is in flight, after its gate settled the run: the keeper takes no step until that rename has ended, then leaves on the script\'s release: one release, with no handoff and no gate of the keeper\'s', GCASE, async (t) => {
  const run = await startedTree({standIns: {mv: pausedRename('released')}, prepare: ({root}) => writeFileSync(join(root, 'rename-pauses'), '')});
  try {
    const contenders = await contendBoth(run);
    run.write('{"end":true}\n');
    const rename = await pausedAt(run, 'rename', 60_000);
    await run.fact((fact) => fact.t === 'settled' && fact.gate === 'script', 10_000);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    await sleep(3000);
    t.diagnostic(`3 s after the kill: evidence ${JSON.stringify(evidenceOf(run).map(({t: kind, phase, gate}) => [kind, phase, gate]))}`);
    assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over while the rename of the script\'s release record was in flight');
    assert.equal(factOf(run, (fact) => keeperSays('settled')(fact) || keeperSays('unsettled')(fact) || keeperSays('released')(fact)), null,
      'the keeper ran its gate or released the run while the script\'s release was in flight');
    assert.ok(alive(rename), 'the paused rename is gone');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the rename is in flight');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the rename is in flight');
    goOn(run, 'rename');
    const left = await laterFact(run, (fact) => fact.t === 'keeper' && fact.phase === 'left', 15_000);
    assert.equal(left.reason, 'the run was released');
    await keeperGone(run);
    assert.equal(safeRead(runRecord(run, 'released')), 'released=script\n', 'the release record is not the script\'s');
    assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over');
    assert.equal(factOf(run, (fact) => keeperSays('settled')(fact) || keeperSays('released')(fact)), null, 'the keeper ran its gate or released the run');
    await assertContendersAfterSettle(run, contenders, {gate: 'script', promptMs: 20_000});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    // The script's word that it released the run never came: the controller does not infer it.
    const judged = suite.aggregate([{name: 'w', facts: run.facts, dispatched: [], sshCode: 255}], {runId: run.runId}).supervision.workers.w;
    t.diagnostic(`controller: ${JSON.stringify(judged)}`);
    assert.equal(judged.state, 'unconfirmed', JSON.stringify(judged));
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    endPaused(run, 'rename');
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// E3f: a release record that is not the script's own (a whole one with other content, or one without its
// line's end) appears while the script lives. It lets the keeper go neither then nor once the script is
// gone: both locks stay held while the run's tree runs and after it has ended, until the record is
// absent; then the keeper takes the run over and its four-scope gate settles it.
// A startup file that turns nocasematch on, made once per proof (L4f).
let caselessStartupFile = null;
function caselessStartup() {
  if (!caselessStartupFile) {
    const dir = mkdtempSync(join(tmpdir(), 'lab-caseless-'));
    process.on('exit', () => rmSync(dir, {recursive: true, force: true}));
    caselessStartupFile = join(dir, 'startup.sh');
    writeFileSync(caselessStartupFile, 'shopt -s nocasematch\n');
  }
  return caselessStartupFile;
}
for (const [id, marker, label, env = {}] of [
  ['L4a', 'released=early\n', 'a whole release record that is not the script\'s'],
  ['L4b', 'released=script', 'a release record without its line\'s end'],
  // E3g: the script's own text with a NUL byte inside, which a reading through a command substitution
  // drops.
  ['L4c', 'released=scr\0ipt\n', 'a release record of the script\'s own text with a NUL byte inside'],
  // E3h: the script's own text in other capitals, which a pattern takes for it once nocasematch, in
  // the run's environment, reaches the keeper's shell. meh4: it no longer does (the allow-list).
  ['L4d', 'released=SCRIPT\n', 'a whole release record of the script\'s text in other capitals, with BASHOPTS=nocasematch in the run\'s environment,', {BASHOPTS: 'nocasematch'}],
  // meh4: the same, with BASH_ENV turning nocasematch on in the run's environment instead (the bead's
  // falsification). The startup file runs in the script's own shell alone.
  ['L4f', 'released=SCRIPT\n', 'a whole release record of the script\'s text in other capitals, with BASH_ENV turning nocasematch on in the run\'s environment,', () => ({BASH_ENV: caselessStartup()})],
]) {
  test(`[${id}] ${label} appears while the remote script lives: the keeper keeps custody, also once the script is killed and the run has ended, and settles the run only once that record is gone`, GCASE, async (t) => {
    const run = await startedTree({input: 'independent', env: typeof env === 'function' ? env() : env});
    try {
      const contenders = await contendBoth(run);
      writeFileSync(runRecord(run, 'released'), marker);
      // Past two of the keeper's polls, then the script killed while the run's tree goes on.
      await sleep(2500);
      process.kill(run.bash.pid, 'SIGKILL');
      await run.within(run.exited, 10_000, 'the remote script\'s death');
      await sleep(5000);
      const tree = Object.fromEntries(Object.entries(run.tree.pids).map(([name, pid]) => [name, alive(pid)]));
      t.diagnostic(`5 s after the kill: tree alive ${JSON.stringify(tree)}; keeper ${JSON.stringify(evidenceOf(run).filter((fact) => fact.t === 'keeper'))}`);
      for (const [index, each] of contenders.entries()) {
        const got = await gotYet(each);
        assert.equal(got, 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock while the run's tree runs, on a release record that is not the script's`);
      }
      assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the run goes on');
      assert.equal(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'left'), null, 'the keeper left on a release record that is not the script\'s');
      assert.ok(alive(run.keeper.pid), 'the keeper is gone');
      assert.ok(Object.values(tree).every(Boolean), 'the tree did not outlive the script');
      assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over while the release record stands');
      assert.ok(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'unknown' && /release record/.test(fact.reason)),
        'the keeper did not say that the release record is not the script\'s');
      // The run ends through the input that outlived the script; the record still stands.
      run.write('{"end":true}\n');
      await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
      assert.equal((await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'done')).code, 0);
      await gone(run.guardian.pid, 'the guardian', 30_000);
      await sleep(3000);
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the release record stands');
      assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over while the release record stands');
      assert.ok(alive(run.keeper.pid), 'the keeper left while the release record stands');
      // The record is taken away: absent now, the keeper takes the run over and its gate settles the run.
      rmSync(runRecord(run, 'released'));
      await laterFact(run, isHandOver, 15_000);
      await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
      await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
      assert.equal(safeRead(runRecord(run, 'released')), 'released=keeper\n', 'the release record is not the keeper\'s');
      await assertNothingLeft(run, {except: [run.sibling.pid]});
    } finally {
      run.sibling?.kill('SIGKILL');
      await run.cleanup();
    }
  });
}

// E3h: the control of L4d. With BASHOPTS=nocasematch in the run's environment, a run that ends on its
// own: the script's own release, exact, lets the keeper go, and the script's gate settles the run. The
// script's own shell takes nocasematch; meh4: the keeper does not.
test('[L4e] a run that ends on its own with BASHOPTS=nocasematch in the run\'s environment: the script\'s exact release lets the keeper go, with no handoff and no word of the keeper\'s that it could not read the release, and the locks go after the script\'s gate settles the run', GCASE, async (t) => {
  const env = {BASHOPTS: 'nocasematch'};
  const run = await startedTree({env});
  try {
    const contenders = await contendBoth(run);
    run.bash.stdin.write('{"end":true}\n');
    run.bash.stdin.end();
    await run.within(run.exited, 60_000, 'the remote script\'s exit');
    const left = await laterFact(run, (fact) => fact.t === 'keeper' && fact.phase === 'left', 15_000);
    assert.equal(left.reason, 'the run was released');
    await keeperGone(run);
    assert.equal(safeRead(runRecord(run, 'released')), 'released=script\n', 'the release record is not the script\'s');
    t.diagnostic(`keeper ${JSON.stringify(evidenceOf(run).filter((fact) => fact.t === 'keeper'))}`);
    assert.equal(factOf(run, isHandOver), null, 'the keeper took the run over');
    assert.equal(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'unknown'), null, 'the keeper said it could not read the release');
    assert.equal(factOf(run, (fact) => keeperSays('settled')(fact) || keeperSays('released')(fact)), null, 'the keeper ran its gate or released the run');
    await assertContendersAfterSettle(run, contenders, {gate: 'script', promptMs: 20_000});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

// meh4: the run's environment carries bash startup state or a node option. L5a: SHELLOPTS=errexit,
// which would end the keeper at its first command that answers non-zero. L5b: BASH_ENV, a file that
// turns nocasematch on and logs each bash that runs it. L5c: exported functions `read` and `cat` that
// log each call and go on as the builtin and the program: `read` takes the keeper's reader's answer,
// and every holder reads with `cat`. L5d: NODE_OPTIONS requiring a hook that answers `absent` to any
// reading of a go record and logs every reading. Each is first shown to work on a plain child. Then the
// script is killed while its input's writer lives on: the keeper hands off with both locks held and
// reads the go record whole, the tree runs on, and once the controller's end command has ended the
// run the keeper's gate settles it. No bash but the script's own shell, which took the startup file
// and the functions before its first line, runs them, and no reading of a record takes the hook. The
// keeper's environment is its allow-list (as every such case ends).
const logLine = (log) => `printf '%s %s\\n' "$$" "$(tr '\\0\\n' '  ' < /proc/$$/cmdline | cut -c1-160)" >> '${log}'`;
const HOSTILE = [
  ['L5a', 'SHELLOPTS=errexit', () => ({
    env: {SHELLOPTS: 'errexit'},
    control: (env) => {
      const plain = spawnSync('bash', ['-c', 'false; echo went-on'], {encoding: 'utf8', env: {...process.env, ...env}});
      assert.deepEqual([plain.status, plain.stdout], [1, ''], 'errexit from the environment did not end a plain bash at its first failing command');
    },
  })],
  ['L5b', 'BASH_ENV, a startup file that turns nocasematch on', (dir, log) => {
    const startup = join(dir, 'startup.sh');
    writeFileSync(startup, `shopt -s nocasematch\n${logLine(log)}\n`);
    return {
      env: {BASH_ENV: startup},
      what: 'the run\'s startup file',
      control: (env) => {
        const plain = spawnSync('bash', ['-c', 'shopt -q nocasematch && echo caseless'], {encoding: 'utf8', env: {...process.env, ...env}});
        assert.equal(plain.stdout, 'caseless\n', 'a plain bash did not run the startup file');
        return 1;
      },
    };
  }],
  ['L5c', 'exported functions read and cat', (dir, log) => ({
    env: {'BASH_FUNC_read%%': `() { ${logLine(log)}; builtin read "$@"; }`, 'BASH_FUNC_cat%%': `() { ${logLine(log)}; command cat "$@"; }`},
    what: 'the run\'s exported functions',
    control: (env) => {
      const plain = spawnSync('bash', ['-c', 'IFS= read -r x <<< hi; cat /dev/null; echo "$x"'], {encoding: 'utf8', env: {...process.env, ...env}});
      assert.equal(plain.stdout, 'hi\n', 'the exported read did not go on as the builtin');
      return 2;
    },
  })],
  ['L5d', 'NODE_OPTIONS requiring a hook that answers absent for a go record', (dir, log) => {
    const hook = join(dir, 'hook.cjs');
    writeFileSync(hook, `const at = process.argv.indexOf('--record');
if (at !== -1) {
  require('node:fs').appendFileSync(${JSON.stringify(log)}, process.pid + ' ' + process.argv.slice(1).join(' ') + '\\n');
  if (String(process.argv[at + 1]).endsWith('.go')) { process.stdout.write('absent\\n'); process.exit(0); }
}
`);
    return {
      env: {NODE_OPTIONS: `--require=${hook}`},
      what: 'the run\'s node option',
      control: (env) => {
        const go = join(dir, 'there.go');
        writeFileSync(go, 'go=1:2\n');
        const hooked = spawnSync(process.execPath, [join(HERE, 'lab-supervisor.mjs'), '--record', go], {encoding: 'utf8', env: {...process.env, ...env}});
        assert.equal(hooked.stdout, 'absent\n', 'the hook did not answer for a go record that is there');
        return 1;
      },
    };
  }],
];
for (const [id, label, make] of HOSTILE) {
  test(`[${id}] the remote script killed while its input's writer lives on, with ${label} in the run's environment: none of it reaches the keeper, its record reader or its gate, and no bash the script starts runs it; the keeper keeps custody and its gate settles the run once the guardian is done`, GCASE, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `lab-${id}-`));
    const log = join(dir, 'log');
    writeFileSync(log, '');
    const lines = () => safeRead(log).split('\n').filter(Boolean);
    const {env, what = null, control} = make(dir, log);
    const logged = control(env) ?? 0;
    assert.equal(lines().length, logged, `the fixture's plain child logged ${JSON.stringify(lines())}`);
    writeFileSync(log, '');
    let run = null;
    try {
      run = await startedTree({input: 'independent', env});
      const contenders = await contendBoth(run);
      process.kill(run.bash.pid, 'SIGKILL');
      await run.within(run.exited, 10_000, 'the remote script\'s death');
      await laterFact(run, isHandOver, 15_000);
      await sleep(3000);
      const tree = Object.fromEntries(Object.entries(run.tree.pids).map(([name, pid]) => [name, alive(pid)]));
      t.diagnostic(`3 s after the handoff: tree alive ${JSON.stringify(tree)}; keeper ${JSON.stringify(evidenceOf(run).filter((fact) => fact.t === 'keeper' || fact.t === 'guardian-lost' || fact.t === 'stopped'))}; log ${JSON.stringify(lines())}`);
      assert.ok(Object.values(tree).every(Boolean), 'the tree did not outlive the handoff');
      assert.equal(factOf(run, (fact) => fact.t === 'stopped'), null, 'the run stopped although its input is still open');
      assert.equal(factOf(run, (fact) => fact.t === 'guardian-lost'), null, 'a live guardian was reported lost');
      assert.equal(factOf(run, (fact) => fact.t === 'settled' || fact.t === 'released'), null, 'a gate settled or released the run while it goes on');
      assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the run goes on');
      assert.equal(holderRecord(run)?.pid, run.keeper.pid, 'the holder record does not name the keeper');
      assert.ok(alive(run.guardian.pid), 'the guardian is gone while the run goes on');
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the run goes on');
      assert.equal(factOf(run, (fact) => fact.t === 'keeper' && fact.phase === 'unknown'), null, 'the keeper could not read a record of the run, or tell whether the script lives');
      run.write('{"end":true}\n');
      const finished = await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
      assert.deepEqual([finished.driverCode, finished.stop, finished.empty], [0, null, true], JSON.stringify(finished));
      await holdersGone(run, run.guardian);
      assert.equal((await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'done')).code, 0);
      await assertContendersAfterSettle(run, contenders, {gate: 'keeper'});
      await assertSettlement(run, {lifecycle: 'handoff', gate: 'keeper'});
      if (what) {
        const others = lines().filter((line) => Number(line.slice(0, line.indexOf(' '))) !== run.bash.pid);
        assert.deepEqual(others, [], `a bash other than the script's own shell ran ${what}, or a reading of a record took it`);
      }
      await assertNothingLeft(run, {except: [run.sibling.pid]});
    } finally {
      run?.sibling?.kill('SIGKILL');
      await run?.cleanup();
      rmSync(dir, {recursive: true, force: true});
    }
  });
}

// ---- Cleanup (bead lagrange-images-gm2a): what the proof may signal (C1, C2) ----
// The keeper starts with nothing of the run's environment, the case's token not among it (meh4), so the
// proof finds it by its scope, or by a launch one of its own stand-ins recorded. A readiness record may
// name any process. C1 writes one that names a live process outside every scope of the case, with that
// process's own start time, and runs the cleanup's selection with a spy in place of the signal: a case
// still sees the process as left, and nothing is signalled for it. It runs no remote script. C2 is the
// control: a case left running, cleaned up as any case is, its keeper without the token in its own scope.
test('[C1] a keeper readiness record that names a live process outside every scope of the case makes it no target of the proof\'s cleanup, though a case still sees it as left', CASE, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-gm2a-'));
  const token = randomBytes(8).toString('hex');
  const started = [];
  const sleeper = (env) => {
    const child = spawn('sleep', ['300'], {stdio: 'ignore', env: {PATH: process.env.PATH, ...env}});
    started.push(child);
    return child;
  };
  try {
    const unrelated = sleeper({});
    const tokened = sleeper({LAB_PROOF_TOKEN: token});
    const launched = sleeper({});
    for (const child of started) for (let tries = 0; tries < 100 && !startTimeOf(child.pid); tries += 1) await sleep(10);
    // A run id of the case's own that no unit has: C1 starts nothing that a containment wrapper registers.
    const run = {runId: randomBytes(6).toString('hex'), token, root, dir: join(root, 'w', 'lagrange-images')};
    mkdirSync(join(run.dir, '.lab', 'runs'), {recursive: true});
    const keeperUnit = keeperUnitName(run.runId);
    assert.equal(unitState(keeperUnit).loadState, 'not-found', `${keeperUnit} exists`);
    const ownCgroup = safeRead(`/proc/${unrelated.pid}/cgroup`).split('\n').find((line) => line.startsWith('0::'))?.slice(3);
    assert.ok(ownCgroup, `the cgroup of ${unrelated.pid}`);
    // As the keeper's cgroup, the record names the unrelated process's own, which is no path of the
    // keeper's unit, and then a path that can be the keeper unit's own, of a unit that does not exist.
    for (const cgroup of [ownCgroup, `${dirname(ownCgroup)}/${keeperUnit}`]) {
      writeFileSync(runRecord(run, 'keeper'), `pid=${unrelated.pid}\nstart=${startTimeOf(unrelated.pid)}\ncgroup=${cgroup}\n`);
      assert.ok(runProcesses(run).includes(unrelated.pid), `a case no longer sees the process the keeper's record names (cgroup ${cgroup})`);
      const signalled = [];
      signalTargets(run, (pid) => signalled.push(pid));
      assert.ok(!signalled.includes(unrelated.pid), `the keeper's record alone made ${unrelated.pid} a target (cgroup ${cgroup}): ${JSON.stringify(signalled)}`);
      assert.deepEqual(signalled, [tokened.pid], `signalled ${JSON.stringify(signalled)}, not the process with the case's token alone`);
    }
    // A launch one of the proof's stand-ins recorded, as it recorded it: a target. With another start
    // time, as a pid used again would have: none.
    writeFileSync(join(root, 'launches'), `${launched.pid} ${startTimeOf(launched.pid)}\n`);
    assert.ok(cleanupTargets(run).includes(launched.pid), 'a launch the proof recorded is no target');
    writeFileSync(join(root, 'launches'), `${launched.pid} 1\n`);
    assert.equal(cleanupTargets(run).includes(launched.pid), false, 'a recorded launch with another start time is a target');
    assert.ok(alive(unrelated.pid), 'the unrelated process is gone');
  } finally {
    for (const child of started) child.kill('SIGKILL');
    rmSync(root, {recursive: true, force: true});
  }
});

test('[C2] a case left running, cleaned up as any case is: its keeper, which carries no token, goes with its scope, and so does every other process of the run', GCASE, async () => {
  const run = await startedTree();
  let cleaned = false;
  try {
    const {keeper, guardian, tree, sibling} = run;
    assert.equal(environOf(keeper.pid).LAB_PROOF_TOKEN, undefined, 'the keeper carries the case\'s token');
    assert.ok(cleanupTargets(run).includes(keeper.pid), 'the keeper in its own scope is no target');
    const pids = [run.bash.pid, keeper.pid, guardian.pid, sibling.pid, ...Object.values(tree.pids)];
    cleaned = true;
    await run.cleanup();
    await sleep(500);
    const left = pids.filter(alive);
    assert.deepEqual(left, [], `the cleanup left processes of the case:\n${described(left)}`);
    for (const unit of [...runUnitsWithGuardian(run.runId), keeperUnitName(run.runId)]) {
      assert.notEqual(unitState(unit).activeState, 'active', `${unit} is still active after the cleanup`);
    }
  } finally {
    if (!cleaned) await run.cleanup();
  }
});
