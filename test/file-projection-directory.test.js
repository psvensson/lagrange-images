// The directory I/O of a Project file projection (bead lagrange-images-miug):
// src/project/file-projection-directory.js owns the host filesystem effects — where a write lands,
// `.git` preservation, stale-file removal on request, symbolic links, the walk order and UTF-8 text
// — beneath the file-projection owner, which keeps the format (paths, manifest, content identity,
// receipts). These tests call the module directly; the public round trip through
// writeProjectFileProjectionToDirectory / readProjectFileProjectionFromDirectory stays proven by
// test/project-file-projection.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readProjectionFilesFromDirectory, writeProjectionFilesToDirectory} from '../src/project/file-projection-directory.js';
import {readProjectFileProjectionFromDirectory} from '../src/runtime.js';
import {collectStaticModuleClosure, scanModuleSpecifiers} from '../src/portable-artifact/module-closure.js';
import {createNodeSourceReader} from '../src/portable-artifact/node-source-reader.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

class RefusedForTest extends Error {}
const refuse = (message) => {
  throw new RefusedForTest(message);
};

async function withScratch(body) {
  const base = await mkdtemp(join(tmpdir(), 'lagrange-file-projection-directory-'));
  try {
    return await body(base);
  } finally {
    await rm(base, {recursive: true, force: true});
  }
}

const onDisk = (root, relPath) => join(root, ...relPath.split('/'));

test('writes every file under the root as UTF-8 text and reads the same map back in walk order', async () => {
  await withScratch(async (base) => {
    const root = join(base, 'projection');
    const files = {
      'b.txt': 'second\n',
      'a/z.txt': 'Grüße ✓ — 𝄞\n',
      'a.txt': '',
      'a/b/c.txt': 'nested\n',
    };

    const written = await writeProjectionFilesToDirectory({directory: root, files, refuse});
    assert.equal(written.directory, resolve(root));
    // The receipt lists the written paths in code-unit order of the whole path.
    assert.deepEqual(written.writtenFiles, ['a.txt', 'a/b/c.txt', 'a/z.txt', 'b.txt']);
    for (const [relPath, content] of Object.entries(files)) {
      assert.deepEqual(await readFile(onDisk(root, relPath)), Buffer.from(content, 'utf8'), relPath);
    }

    const read = await readProjectionFilesFromDirectory({directory: root});
    assert.deepEqual(read, files);
    // Depth-first, each directory's entries in code-unit order of their names: `a/...` comes
    // before `a.txt` here although `a.txt` sorts first as a whole path.
    assert.deepEqual(Object.keys(read), ['a/b/c.txt', 'a/z.txt', 'a.txt', 'b.txt']);
  });
});

test('a .git entry at any depth is neither read nor removed, and stale files go only when asked', async () => {
  await withScratch(async (base) => {
    const root = join(base, 'checkout');
    const kept = {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'nested/.git/config': '[core]\n',
      // A worktree or submodule spells `.git` as a regular file.
      'sub/.git': 'gitdir: ../.git/modules/sub\n',
    };
    const stale = {'stale.txt': 'remove me\n', 'nested/stale.txt': 'remove me too\n'};
    for (const [relPath, content] of Object.entries({...kept, ...stale})) {
      await mkdir(dirname(onDisk(root, relPath)), {recursive: true});
      await writeFile(onDisk(root, relPath), content, 'utf8');
    }
    const files = {'nested/kept.txt': 'kept\n', 'top.txt': 'top\n'};

    await writeProjectionFilesToDirectory({directory: root, files, refuse});
    assert.deepEqual(
      await readProjectionFilesFromDirectory({directory: root}),
      {...files, ...stale},
      'without cleanStaleFiles every other file stays, and no .git entry is read',
    );

    await writeProjectionFilesToDirectory({directory: root, files, cleanStaleFiles: true, refuse});
    for (const relPath of Object.keys(stale)) {
      assert.equal(existsSync(onDisk(root, relPath)), false, `${relPath} is removed`);
    }
    for (const [relPath, content] of Object.entries(kept)) {
      assert.equal(await readFile(onDisk(root, relPath), 'utf8'), content, `${relPath} is untouched`);
    }
    assert.deepEqual(await readProjectionFilesFromDirectory({directory: root}), files);
  });
});

test('symbolic links are neither followed, read nor removed', async () => {
  await withScratch(async (base) => {
    const root = join(base, 'checkout');
    await mkdir(join(base, 'outside-dir'), {recursive: true});
    await writeFile(join(base, 'outside.txt'), 'outside\n', 'utf8');
    await writeFile(join(base, 'outside-dir', 'inner.txt'), 'inner\n', 'utf8');
    await mkdir(root, {recursive: true});
    await symlink(join(base, 'outside.txt'), join(root, 'link.txt'));
    await symlink(join(base, 'outside-dir'), join(root, 'linkdir'));
    const files = {'kept.txt': 'kept\n'};

    await writeProjectionFilesToDirectory({directory: root, files, cleanStaleFiles: true, refuse});

    assert.equal((await lstat(join(root, 'link.txt'))).isSymbolicLink(), true);
    assert.equal((await lstat(join(root, 'linkdir'))).isSymbolicLink(), true);
    assert.equal(await readFile(join(base, 'outside.txt'), 'utf8'), 'outside\n');
    assert.equal(await readFile(join(base, 'outside-dir', 'inner.txt'), 'utf8'), 'inner\n');
    assert.deepEqual(await readProjectionFilesFromDirectory({directory: root}), files);
  });
});

test('a write that would land outside the root is refused through the caller before it is written', async () => {
  await withScratch(async (base) => {
    const root = join(base, 'checkout');
    const escapes = ['../escape.txt', join(base, 'absolute-escape.txt')];
    for (const relPath of escapes) {
      await assert.rejects(
        writeProjectionFilesToDirectory({directory: root, files: {[relPath]: 'bad\n'}, refuse}),
        (error) => error instanceof RefusedForTest
          && error.message === `projection path escapes target directory: ${relPath}`,
      );
    }
    // A `refuse` that does not throw still writes nothing outside the root.
    await assert.rejects(
      writeProjectionFilesToDirectory({directory: root, files: {'../escape.txt': 'bad\n'}, refuse: () => {}}),
      /projection path escapes target directory: \.\.\/escape\.txt/,
    );
    assert.equal(existsSync(join(base, 'escape.txt')), false);
    assert.equal(existsSync(join(base, 'absolute-escape.txt')), false);
  });
});

test('a host failure reaches the caller as the filesystem raised it', async () => {
  await withScratch(async (base) => {
    const missing = join(base, 'missing');
    await assert.rejects(readProjectionFilesFromDirectory({directory: missing}), {code: 'ENOENT'});
    // The projection side does not translate it either.
    await assert.rejects(readProjectFileProjectionFromDirectory({directory: missing}), {code: 'ENOENT'});
  });
});

test('the directory module is a host adapter: it reaches no Image and no authority, and the projection module touches no filesystem', () => {
  const readSource = createNodeSourceReader(REPO);
  const entry = 'src/project/file-projection-directory.js';
  const closure = collectStaticModuleClosure({entry, readSource});
  // Nothing but itself: no Image service, graph, authority or format module is reachable from it,
  // so reading or writing a directory decides nothing about what a trusted or an authorized import
  // of those files may do.
  assert.deepEqual(closure.modules.map(({path}) => path), [entry]);
  assert.deepEqual(closure.violations, []);
  assert.deepEqual(
    [...new Set(closure.dynamic.map(({specifier}) => specifier))].sort(),
    ['node:fs/promises', 'node:path'],
  );

  const projection = scanModuleSpecifiers(readSource('src/project/file-projection.js'));
  assert.deepEqual(projection.dynamicSpecifiers, []);
  assert.equal(projection.staticSpecifiers.some((specifier) => specifier.startsWith('node:')), false);
  assert.ok(projection.staticSpecifiers.includes('./file-projection-directory.js'));
});
