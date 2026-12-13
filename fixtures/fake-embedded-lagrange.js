export const VERSION = '0.4.4-test';

export class ApplicationDatabaseError extends Error {
  constructor(message = 'Application database query failed') {
    super(message);
    this.name = 'ApplicationDatabaseError';
    this.provenance = null;
    this.transactionOutcome = 'unknown';
    this.transactionSettlement = 'unresolved';
    this.storageRetrySafe = false;
    Object.freeze(this);
  }
}

export function recoverApplicationCallbackError() {
  return Object.freeze(Object.assign(Object.create(null), {
    recovered: false,
    reason: 'not_core_error',
  }));
}

export function createEmbeddedLagrange() {
  let started = false;
  const database = Object.freeze({
    async query() { return {success: true, rows: [], rowCount: 0}; },
    async transaction(work) {
      return await work(this);
    },
  });
  return Object.freeze({
    async start() { started = true; },
    openApplicationDatabase() {
      if (!started) throw new TypeError('runtime is not started');
      return database;
    },
    async stop() { started = false; },
  });
}
