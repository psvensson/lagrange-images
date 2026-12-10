// The headless bootstrap client of the native development tool (bead lagrange-images-wsjb,
// ADR 0101 section 2, slice S2b).
//
// Native Symmetric Smalltalk has no reflection or authority surface. This client therefore calls
// the existing authorized host seams for ONE principal and hands each observation to the
// installed tool with ordinary message sends. It decides and computes nothing: what is selected,
// every count, every summary and every displayed Text is the answer of an installed native
// method, and each operation returns only those answers. No caching, no retries, no fallback.
//
// Order. Each operation finishes its authorized read before it sends anything to the tool, so a
// denied read reaches the tool not at all. showMethod is the one exception, by design: the tool
// decides the selection first, and the host then observes only a selection the tool accepted.
// A denied observation leaves the tool with that selection and no source.
//
// Test outcomes. The runner's report has no outcome kind: a target that raised is reported as a
// failed result with no actual answer, and its `error` holds what was raised. By default the
// client hands every result over as the Boolean that DevTestSummary>>record:passed: takes, which
// is all the first release (R1) understands. With `handOverErrors`, a raised result is handed
// over as its error Text instead; the successor release (R2, test/native-dev-tool-self-edit.test.js)
// understands that. Which hand-over to use is the host's choice, made from the release it
// selected; the client passes the report's fact through and decides nothing about it.
// The fact is structural: `status` failed and `actual` null. The error text is never parsed, only
// handed over for display. That fact is implicit in report v1, not a declared discriminator, and it
// also holds when no target ran (a refused test declaration). A declared outcome kind is the
// report owner's open decision (bead lagrange-images-uafi).
//
// Evidence label: host-mediated observation over local backends. Not self-hosting, and not a
// managed service.
import {isDeepStrictEqual} from 'node:util';
import {
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedReadProject,
  authorizedRunProjectTests,
  booleanValue,
  textValue,
} from '../../src/runtime.js';
import {senderFor} from './life-m5-witness.js';

// The runner's report statuses, as the Boolean that DevTestSummary>>record:passed: takes.
const PASSED = new Map([['passed', true], ['failed', false]]);

// `runtime` is the composed runtime; `toolImageId` holds the installed tool; `tool` names its
// installed classes {DevProjectView, DevClassView, DevTestSummary}; `require` is the authority
// check of ONE principal; `handOverErrors` is the host's hand-over choice (above);
// `testExecutionAuthority` is the issued authority context the host chose for the test code that
// runTests executes (ADR 0104). The client passes it through and decides nothing about it: if it is
// absent, the runner refuses the run.
function createDevToolClient({runtime, toolImageId, tool, require, handOverErrors = false, testExecutionAuthority}) {
  if (typeof require !== 'function') throw new TypeError('the development tool client requires require(demand)');
  if (typeof handOverErrors !== 'boolean') throw new TypeError('handOverErrors must be a boolean');
  const {images} = runtime;
  const send = senderFor(runtime, toolImageId);

  // One report result as the outcome Value handed to DevTestSummary>>record:passed:.
  function outcomeOf({status, actual, error}) {
    if (!PASSED.has(status)) throw new TypeError('a Project test result status must be passed or failed');
    if (handOverErrors && status === 'failed' && actual === null) {
      if (typeof error !== 'string' || error.length === 0) throw new TypeError('a raised Project test result must carry its error');
      return textValue(error);
    }
    return booleanValue(PASSED.get(status));
  }

  // authorizedReadProject -> a new DevProjectView, fed the name and every member.
  async function inspectProject({imageId, projectId}) {
    const {descriptor} = await authorizedReadProject({images, imageId, projectId, require});
    const view = await send(tool.DevProjectView, 'new');
    await send(view, 'projectName:', [textValue(descriptor.name)]);
    for (const {key, role} of descriptor.members) {
      await send(view, 'addMemberKey:role:', [textValue(key), textValue(role)]);
    }
    return {view, overview: await send(view, 'overview')};
  }

  // authorizedDescribeSmalltalkClass -> a new DevClassView, fed the name and the class's own selectors.
  async function browseClass({imageId, classRef}) {
    const description = await authorizedDescribeSmalltalkClass({images, imageId, classRef, require});
    const view = await send(tool.DevClassView, 'new');
    await send(view, 'className:', [textValue(description.name)]);
    for (const selector of description.selectors) await send(view, 'addSelector:', [textValue(selector)]);
    return {view, selectorCount: await send(view, 'selectorCount')};
  }

  // DevClassView>>select: decides; only an accepted selection is observed through
  // authorizedDescribeSmalltalkMethod and handed back as retained source or its absence.
  async function showMethod({view, imageId, classRef, selector}) {
    const selected = await send(view, 'select:', [textValue(selector)]);
    if (isDeepStrictEqual(selected, booleanValue(true))) {
      const {source} = await authorizedDescribeSmalltalkMethod({images, imageId, classRef, selector, require});
      if (source === null) await send(view, 'noRetainedSource');
      else await send(view, 'retainedSource:', [textValue(source)]);
    } else if (!isDeepStrictEqual(selected, booleanValue(false))) {
      throw new TypeError('DevClassView>>select: must answer a Boolean');
    }
    return {selected, display: await send(view, 'display')};
  }

  // authorizedRunProjectTests -> a new DevTestSummary, fed one record per result. Every outcome is
  // checked before the tool hears anything. The principal must hold the discover, inspect and
  // execute grants of ADR 0104; the test code runs under `testExecutionAuthority`, never under the
  // principal's own authority.
  async function runTests({imageId, projectId}) {
    const report = await authorizedRunProjectTests({runtime, imageId, projectId, require,
      executionAuthority: testExecutionAuthority});
    const records = report.results.map((result) => [textValue(result.name), outcomeOf(result)]);
    const summary = await send(tool.DevTestSummary, 'new');
    for (const record of records) await send(summary, 'record:passed:', record);
    return {summary, text: await send(summary, 'summary'), allPassed: await send(summary, 'allPassed')};
  }

  return Object.freeze({inspectProject, browseClass, showMethod, runTests});
}

export {createDevToolClient};
