// Directory I/O for a Project file projection (bead lagrange-images-miug): the host filesystem
// effects of laying a projection's files out under a directory and reading them back. This module
// decides where the bytes go and where they come from — the resolved root, the lexical check that a
// write's path stays inside it, that a `.git` entry at any depth is neither read nor removed, that
// stale files are removed only on request, that the read walk and stale-file cleaning neither
// follow, read nor remove a symbolic link, the walk order, and UTF-8 text — and nothing else.
// A write does follow a symbolic link that is already inside the root; that, and a refusal that
// comes after earlier files were written, are the separate repair `lagrange-images-njcz`.
//
// The projection format stays with `file-projection.js`, which calls this module: path validity,
// the manifest, content identity and the receipts. It hands over one frozen snapshot of the
// caller's file map, taken and validated before its first await, so every path written here was
// validated as written, and the containment check below is this module's own guard on where a
// write lands, not a second path rule. Host failures (a missing directory, a permission error)
// reach the caller as the filesystem raised them.
//
// This module reads and writes no Image and demands no authority. Writing the files is a host effect
// with its own caller-side authority (ADR 0106); files read back become Image records only through
// the import, which runs the same planner for the trusted and the authorized caller (ADR 0110).
//
// `node:fs/promises` and `node:path` are imported when called, not at module load.

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Write `files` (relative path -> UTF-8 text) under `directory`, creating directories as needed.
// `files` is read after this call's first await, so it must not change during the call: the
// projection side passes a frozen snapshot. A path that would resolve outside the root is refused
// through `refuse(message)`, which must throw, before that file is written; files earlier in the
// map are already written by then. With `cleanStaleFiles`, every other regular file under the root
// is removed afterwards. Answers the resolved root and the written paths in code-unit order.
async function writeProjectionFilesToDirectory({directory, files, cleanStaleFiles = false, refuse}) {
  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const rootDir = pathMod.resolve(directory);
  await fs.mkdir(rootDir, {recursive: true});

  const writtenPaths = [];
  for (const [relPath, content] of Object.entries(files)) {
    const targetFullPath = pathMod.resolve(rootDir, relPath);
    const relativeCheck = pathMod.relative(rootDir, targetFullPath);
    if (relativeCheck.startsWith('..') || pathMod.isAbsolute(relativeCheck)) {
      const message = `projection path escapes target directory: ${relPath}`;
      refuse(message);
      // `refuse` must throw; if it does not, nothing is written outside the root either.
      throw new Error(message);
    }
    // eslint-disable-next-line no-await-in-loop
    await fs.mkdir(pathMod.dirname(targetFullPath), {recursive: true});
    // eslint-disable-next-line no-await-in-loop
    await fs.writeFile(targetFullPath, content, 'utf8');
    writtenPaths.push(relPath);
  }

  if (cleanStaleFiles) {
    const expectedSet = new Set(writtenPaths);
    async function cleanDir(currentDir, prefix = '') {
      const entries = await fs.readdir(currentDir, {withFileTypes: true});
      for (const entry of entries) {
        if (entry.name === '.git') continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = pathMod.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          // eslint-disable-next-line no-await-in-loop
          await cleanDir(full, rel);
        } else if (entry.isFile() && !expectedSet.has(rel)) {
          // eslint-disable-next-line no-await-in-loop
          await fs.unlink(full);
        }
      }
    }
    await cleanDir(rootDir, '');
  }

  return {
    directory: rootDir,
    writtenFiles: writtenPaths.sort(compareText),
  };
}

// Read every regular file under `directory` as UTF-8 text into a map keyed by its `/`-separated
// path relative to the root. The walk is depth-first with each directory's entries in code-unit
// order of their names, so the map's key order is deterministic.
async function readProjectionFilesFromDirectory({directory}) {
  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const rootDir = pathMod.resolve(directory);

  const files = {};
  async function walk(currentDir, prefix = '') {
    const entries = await fs.readdir(currentDir, {withFileTypes: true});
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = pathMod.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop
        await walk(full, rel);
      } else if (entry.isFile()) {
        // eslint-disable-next-line no-await-in-loop
        files[rel] = await fs.readFile(full, 'utf8');
      }
    }
  }
  await walk(rootDir, '');
  return files;
}

export {
  readProjectionFilesFromDirectory,
  writeProjectionFilesToDirectory,
};
