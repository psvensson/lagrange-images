// ADR 0012: the built-in WASM compilers cache on semantic content, not
// the identities or provenance of the CodeArtifact records that carry it.
// Share this projection with the typed-method owner validating the selected
// original compilation input of a reused module. This is not a general
// compiler cache-key contract (group ordering, options, identity and caller
// metadata remain with the compilation owner).
function wasmSemanticInput(artifact) {
  return Object.freeze({
    languageId: artifact.languageId,
    representation: artifact.representation,
    content: artifact.content,
  });
}

export {wasmSemanticInput};
