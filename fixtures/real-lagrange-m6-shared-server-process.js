import {tryImportLagrange} from '../src/backend/index.js';
import {composeCoreFormation} from './real-lagrange-core-peer.js';
import {loadSharedLifeFixture, proveSharedLife} from './real-lagrange-m6-scenario.js';

const [dataDir] = process.argv.slice(2);
if (!dataDir) {
  throw new TypeError('usage: real-lagrange-m6-shared-server-process.js <data-dir>');
}

// The application server joins last, as the third process of the one-host Core formation that
// real-lagrange-core-peer.js composes and observes ready; that module owns the composition.
const [loaded, fixture] = await Promise.all([tryImportLagrange(), loadSharedLifeFixture()]);
if (!loaded.available) throw loaded.error;
const formation = await composeCoreFormation({dataDir, applicationNodeId: '550e8400-e29b-41d4-a716-446655440063'});

const server = loaded.module.createEmbeddedLagrange({configuration: formation.applicationConfiguration});

await server.start();
try {
  await proveSharedLife(server, fixture, {
    ApplicationDatabaseError: loaded.module.ApplicationDatabaseError,
    recoverApplicationCallbackError: loaded.module.recoverApplicationCallbackError,
  });
} finally {
  try {
    await server.stop();
  } finally {
    await formation.stop();
  }
}
