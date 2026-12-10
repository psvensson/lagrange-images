// The guarded first install of a native release, as ONE shared path (ADR 0101, bead
// lagrange-images-wsjb). The native Life witnesses and the native development tool witnesses
// select infrastructure roots and build the trusted local approval through these helpers; no
// witness re-spells them. They compose existing owners only: the managed installation owner
// decides, these helpers only name what the host approves.
import assert from 'node:assert/strict';
import {
  ensureInstallationShapes,
  findSmalltalkGlobalNamespace,
  installManagedProjectReleaseAtFrontier,
  installSymmetricSmalltalkStandardImage,
} from '../../src/runtime.js';

// Infrastructure roots of a native release: the kernel, the slot primitives and every global
// except the application's own. Selected by role, never by object contents or ids.
async function nativeInfrastructureRoots({images, imageId, standard, applicationGlobals}) {
  const namespace = await findSmalltalkGlobalNamespace({images, imageId});
  assert.ok(namespace, `${imageId} has a global namespace`);
  const application = new Set(applicationGlobals);
  const roots = new Map([
    ['infra/kernel', standard.kernel.ref],
    ...Object.entries(standard.protocols.instanceVariables).map(([name, ref]) => [`infra/primitive/${name}`, ref]),
  ]);
  for (const [name, ref] of namespace.entries) {
    if (!application.has(name)) roots.set(`infra/global/${name}`, ref);
  }
  return roots;
}

// The trusted local approval for a guarded first install: the exact release, the target's
// current frontier and its standard infrastructure roots.
async function nativeGuardedApproval({images, imageId, standard, release, applicationGlobals}) {
  const roots = await nativeInfrastructureRoots({images, imageId, standard, applicationGlobals});
  return {projectId: release.projectId, releaseId: release.releaseId, targetImageId: imageId,
    expectedFrontier: await images.frontier(imageId),
    requiredRootKeys: [...roots.keys()], infrastructureRoots: Object.fromEntries(roots)};
}

// A fresh Image with the standard WASM image and the installation Shapes. Answers the standard
// image, whose kernel and primitives the approval names.
async function prepareGuardedTarget({images, compilation, imageId}) {
  await images.createImage({id: imageId});
  const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId, lane: 'wasm'});
  await ensureInstallationShapes({images, targetImageId: imageId});
  return standard;
}

// Make every compilation entry point of `compilation` fail, so an install or a recovered tool
// provably runs what the release carried. Answers a function that restores both entry points.
function forbidRecompilation(compilation) {
  const {compileArtifact, compileGroup} = compilation;
  compilation.compileArtifact = async () => { throw new Error('the installed release must not recompile'); };
  compilation.compileGroup = async () => { throw new Error('the installed release must not recompile a group'); };
  return () => Object.assign(compilation, {compileArtifact, compileGroup});
}

// One guarded first install of a release into a prepared Image, approved at the Image's
// current frontier. Answers the installation.
async function installGuardedNativeRelease({images, imageId, standard, release, material, applicationGlobals}) {
  return await installManagedProjectReleaseAtFrontier({
    images, targetImageId: imageId, release, material,
    approval: await nativeGuardedApproval({images, imageId, standard, release, applicationGlobals}),
  });
}

export {
  forbidRecompilation,
  installGuardedNativeRelease,
  nativeGuardedApproval,
  nativeInfrastructureRoots,
  prepareGuardedTarget,
};
