// The lab session's framing (scripts/lab-suite.mjs): a `TAR <bytes>` header, exactly that many bytes
// of tar, then one command per line. The worker driver (scripts/lab-suite-worker.mjs) reads its
// session through it. The run supervisor (scripts/lab-supervisor.mjs) watches the same stream
// through it, for the end command. Both are shipped beside it as `.lab/driver.mjs` and
// `.lab/supervisor.mjs`.

// Splits the session stream into the tar payload and the command lines that follow it, whatever
// the chunk boundaries.
export function createFrameReader({onTarChunk, onTarEnd, onLine}) {
  let state = 'header';
  let pending = Buffer.alloc(0);
  let remaining = 0;
  let text = '';
  const takeLines = () => {
    let at;
    while ((at = text.indexOf('\n')) !== -1) {
      const line = text.slice(0, at);
      text = text.slice(at + 1);
      if (line.trim()) onLine(line);
    }
  };
  return {
    push(chunk) {
      let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (state === 'header') {
        pending = Buffer.concat([pending, data]);
        const at = pending.indexOf(0x0a);
        if (at === -1) {
          if (pending.length > 64) throw new Error('lab session must start with a TAR header');
          return;
        }
        const match = /^TAR (\d+)$/.exec(pending.subarray(0, at).toString('utf8'));
        if (!match) throw new Error('lab session must start with a TAR header');
        remaining = Number(match[1]);
        data = pending.subarray(at + 1);
        pending = Buffer.alloc(0);
        state = 'tar';
        if (remaining === 0) { state = 'lines'; onTarEnd(); }
      }
      if (state === 'tar' && data.length) {
        const part = data.subarray(0, remaining);
        remaining -= part.length;
        onTarChunk(part);
        data = data.subarray(part.length);
        if (remaining === 0) { state = 'lines'; onTarEnd(); }
      }
      if (state === 'lines' && data.length) {
        text += data.toString('utf8');
        takeLines();
      }
    },
    end() {
      if (state !== 'lines') throw new Error('lab session ended before the snapshot was complete');
      if (text.trim()) onLine(text);
      text = '';
    },
  };
}
