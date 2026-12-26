// DIAGNOSTIC, never to merge (bead lagrange-images-h457). Preloaded with `node --import` so that an
// existing test file runs with the experimental appends of src/backend/lagrange-backend.js switched
// on. It counts how often each was used and, when C1_USAGE_FILE is set, writes one line for this
// process at its exit, so that a green run can be told from a run in which nothing was exercised.
import {appendFileSync} from 'node:fs';

const uses = {increment: 0, oneStatement: 0};
globalThis.__lagrangeImagesDiagnostic = {headAppend: 'increment', conditionalAppend: 'one-statement', writeGuard: 'off',
  trace: false, traces: [], inStatement: null, beforeBegin: null, beforeCommit: null,
  guardAttempts: 0, guardIncompleteReads: 0, guardRefusals: [], uses};
process.on('exit', () => {
  if (!process.env.C1_USAGE_FILE || uses.increment + uses.oneStatement === 0) return;
  try { appendFileSync(process.env.C1_USAGE_FILE, `${JSON.stringify(uses)}\n`); } catch { /* evidence only */ }
});
