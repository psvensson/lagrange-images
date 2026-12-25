import {isObjectRef} from '../value/index.js';

// How graph merge combines an object record's indexed part (bead lagrange-images-z0jr). The merge
// owner (`src/graph/merge.js`) owns merge execution. It asks this module only which rule applies
// to a record, and the contract test `test/graph-merge-policy.test.js` lists the rules.
//
// One rule today. A Project object, whose Shape is `lagrange-project/project/v1` (defined by the
// Project working-state owner, `src/project/working-state.js`), keeps its member links in its
// indexed part. When both sides changed those links differently, merge combines them as a set
// keyed by object id instead of position by position: a link added on either side is kept, and a
// base link survives only if neither side removed it. The rule is decided from the BASE record's
// Shape alone, and the Shape ref's Image is not checked. Every other object merges its indexed part
// position by position. This module imports nothing from the Project owner, because dependencies
// point from Projects to the image graph, never back.
const PROJECT_SHAPE_OBJECT_ID = 'lagrange-project/project/v1';

function mergesIndexedAsObjectRefSet(baseRecord) {
  return isObjectRef(baseRecord?.shape) && baseRecord.shape.objectId === PROJECT_SHAPE_OBJECT_ID;
}

export {mergesIndexedAsObjectRefSet};
