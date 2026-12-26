// DIAGNOSTIC, never to merge (bead lagrange-images-h457). Preloaded with `node --import` so that an
// existing test file runs with a diagnostic switch on. C1_EXPERIMENT names it:
//   appends     (default) the experimental appends of src/backend/lagrange-backend.js;
//   head-first, head-first-held
//               the single-record write path of src/image/graph-image-service.js takes the stream's
//               next revision first and makes its checks again inside that one backend operation.
// It counts how often each was used and, when C1_USAGE_FILE is set, writes one line for this
// process at its exit, so that a green run can be told from a run in which nothing was exercised.
import {appendFileSync} from 'node:fs';

const headFirst = (process.env.C1_EXPERIMENT ?? '').startsWith('head-first');
const uses = {increment: 0, oneStatement: 0, headFirst: 0, headFirstUnavailable: 0, appendAfter: 0, getHeld: 0};
globalThis.__lagrangeImagesDiagnostic = {
  headAppend: headFirst ? 'read' : 'increment', conditionalAppend: headFirst ? 'read' : 'one-statement',
  writeGuard: headFirst ? process.env.C1_EXPERIMENT : 'off',
  trace: false, traces: [], inStatement: null, beforeBegin: null, beforeCommit: null,
  guardAttempts: 0, guardIncompleteReads: 0, guardRefusals: [], uses};
process.on('exit', () => {
  if (!process.env.C1_USAGE_FILE || Object.values(uses).every((count) => count === 0)) return;
  try { appendFileSync(process.env.C1_USAGE_FILE, `${JSON.stringify(uses)}\n`); } catch { /* evidence only */ }
});
