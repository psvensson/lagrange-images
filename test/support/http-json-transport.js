// The HTTP transport shared by the suites that drive src/server.js over a real socket
// (test/runtime-entrypoints.test.js, test/server-contract.test.js): bind an ephemeral loopback
// port, and send one JSON request. It owns no runtime and no server lifetime and asserts nothing;
// each suite creates and closes its own runtime and server and keeps its assertions.
import {request as httpRequest} from 'node:http';

export function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address());
    });
  });
}

export function sendJson({port, method, path, body = null}) {
  return new Promise((resolve, reject) => {
    const bytes = body === null ? null : Buffer.from(JSON.stringify(body));
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: bytes === null ? {} : {
        'content-type': 'application/json',
        'content-length': bytes.length,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: response.statusCode,
          body: text.length === 0 ? null : JSON.parse(text),
        });
      });
    });
    request.once('error', reject);
    if (bytes !== null) request.write(bytes);
    request.end();
  });
}
