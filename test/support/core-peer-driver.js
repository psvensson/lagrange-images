// The parent process of one stubbed Core composition, run by test/real-lagrange-core-peer.test.js.
// It plays the application process's part around the composition owner and reports what it saw as
// JSON lines on stdout; the composition's own records go to stderr exactly as in the real lane.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {PEER_NODE_IDS, composeCoreFormation} from '../../fixtures/real-lagrange-core-peer.js';
import {runRealLagrangeSuite} from '../../fixtures/real-lagrange-suite.js';

const [dataDir, scenario] = process.argv.slice(2);
process.env.CORE_PEER_STUB_NODE_IDS = JSON.stringify(Object.values(PEER_NODE_IDS));
const lagrangeSpecifier = new URL('./core-peer-stub.js', import.meta.url).href;
const compose = () => composeCoreFormation({dataDir, applicationNodeId: 'stub-application', lagrangeSpecifier});
const say = (record) => console.log(JSON.stringify(record));
const peerPids = (formation) => formation.topology.nodes.filter(({role}) => role !== 'application').map(({pid}) => pid);

if (scenario === 'stop' || scenario === 'cleanup-fails') {
  const formation = await compose();
  say({pids: peerPids(formation), topology: formation.topology, seedNodeAddress: process.env.SEED_NODE_ADDRESS});
  try {
    await formation.stop();
    say({stopped: true});
  } catch (error) {
    say({stopError: error.message});
  }
} else if (scenario === 'orphan') {
  const formation = await compose();
  say({pids: peerPids(formation)});
  process.kill(process.pid, 'SIGKILL');
} else if (scenario === 'watchdog') {
  await runRealLagrangeSuite({
    start: compose,
    stop: (formation) => formation.stop(),
    scenarios: [{name: 'unreached', timeoutMs: 1_000, run: () => {}}],
    setupTimeoutMs: 8_000,
  });
} else if (scenario === 'observed' || scenario === 'unobserved') {
  // The diagnostic Core observation's composition input, or none (the lane's own composition).
  const observation = scenario === 'observed' ? {
    logLevel: 'info',
    environmentFor: (role) => ({LAGRANGE_LOG_FILE: `/observed/core-${role}.log`, LAGRANGE_DEBUG_LOGS: 'true'}),
  } : undefined;
  const formation = await composeCoreFormation({dataDir, applicationNodeId: 'stub-application', lagrangeSpecifier,
    ...(observation ? {observation} : {})});
  const recorded = (role) => JSON.parse(readFileSync(join(dataDir, `core-${role}`, 'stub-observed.json'), 'utf8'));
  say({seed: recorded('seed'), joiner: recorded('joiner'), application: {
    level: formation.applicationConfiguration.logging.level, logFile: process.env.LAGRANGE_LOG_FILE ?? null,
    debugLogs: process.env.LAGRANGE_DEBUG_LOGS ?? null}});
  await formation.stop();
} else if (scenario === 'formation-fails') {
  try {
    await compose();
    say({composed: true});
  } catch (error) {
    say({composeError: error.message});
  }
} else if (scenario !== undefined) {
  // Without arguments this file is only one of node's default test files, and does nothing.
  throw new TypeError(`unknown scenario ${scenario}`);
}
