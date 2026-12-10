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
// check of ONE principal; `testExecutionAuthority` is the issued authority context the host chose
// for the test code that runTests executes (ADR 0104). The client passes it through and decides
// nothing about it: if it is absent, the runner refuses the run.
function createDevToolClient({runtime, toolImageId, tool, require, testExecutionAuthority}) {
  if (typeof require !== 'function') throw new TypeError('the development tool client requires require(demand)');
  const {images} = runtime;
  const send = senderFor(runtime, toolImageId);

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

  // authorizedRunProjectTests -> a new DevTestSummary, fed one record per result. The principal
  // must hold the discover, inspect and execute grants of ADR 0104; the test code runs under
  // `testExecutionAuthority`, never under the principal's own authority.
  async function runTests({imageId, projectId}) {
    const report = await authorizedRunProjectTests({runtime, imageId, projectId, require,
      executionAuthority: testExecutionAuthority});
    const summary = await send(tool.DevTestSummary, 'new');
    for (const {name, status} of report.results) {
      if (!PASSED.has(status)) throw new TypeError('a Project test result status must be passed or failed');
      await send(summary, 'record:passed:', [textValue(name), booleanValue(PASSED.get(status))]);
    }
    return {summary, text: await send(summary, 'summary'), allPassed: await send(summary, 'allPassed')};
  }

  return Object.freeze({inspectProject, browseClass, showMethod, runTests});
}

export {createDevToolClient};
