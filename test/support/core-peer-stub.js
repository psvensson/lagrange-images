// A stand-in for the public `lagrange-server` entry, entered by the Core composition's peers only in
// test/real-lagrange-core-peer.test.js. It lets that test drive the composition's real processes, IPC,
// readiness, failure records and cleanup without starting Core. It decides nothing about Core: it
// answers the two readiness reads with the rows its mode names.
const mode = process.env.CORE_PEER_STUB_MODE ?? 'ready';
const nodeIds = JSON.parse(process.env.CORE_PEER_STUB_NODE_IDS ?? '[]');

export function createEmbeddedLagrange({configuration}) {
  const role = configuration.formation ? 'seed' : 'joiner';
  // A started Core runtime holds live listeners, so nothing ends its process by itself; this handle
  // stands in for them (bounded, so a peer that wrongly survives its parent still leaves eventually).
  let live = null;
  return {
    async start() {
      if (mode === 'joiner-start-fails' && role === 'joiner') throw new Error('stub joiner start refused');
      live = setTimeout(() => {}, 20_000);
    },
    openApplicationDatabase() {
      return {
        async query(sql) {
          if (mode === 'seed-exits-on-read' && role === 'seed') process.exit(3);
          if (sql.includes('FROM nodes')) {
            return {rows: nodeIds.map((node_id) => ({node_id, status: mode === 'never-active' ? 'joining' : 'active'}))};
          }
          if (sql.includes('FROM control_plane_publications')) {
            return {rows: [{status: 'PUBLISHED', published_active_node_ids: JSON.stringify(nodeIds)}]};
          }
          throw new Error(`stub: unexpected query ${sql}`);
        },
      };
    },
    async stop() {
      clearTimeout(live);
      if (mode === 'stop-fails' && role === 'joiner') throw new Error('stub joiner stop refused');
    },
  };
}
