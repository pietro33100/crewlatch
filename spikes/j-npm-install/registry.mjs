// The smallest npm registry that npm accepts, on 127.0.0.1, with one package in it.
// Everything else is a 404 and is noted, so we see what else gets asked for.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

export async function startRegistry(name) {
  const versions = new Map(); // version → { manifest, tgz }
  const asked = [];
  let url = '';
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    asked.push(`${req.method} ${path}`);
    const json = (code, v) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.method !== 'GET') return json(404, { error: 'not found' });
    if (path === `/${name}`) {
      const all = [...versions.keys()];
      return json(200, {
        name,
        'dist-tags': { latest: all.at(-1) },
        versions: Object.fromEntries([...versions].map(([v, { manifest, tgz }]) => [v, {
          ...manifest,
          dist: {
            tarball: `${url}/${name}/-/${name}-${v}.tgz`,
            shasum: createHash('sha1').update(tgz).digest('hex'),
            integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
          },
        }])),
      });
    }
    const m = new RegExp(`^/${name}/-/${name}-(.+)\\.tgz$`).exec(path);
    const found = m && versions.get(m[1]);
    if (!found) return json(404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(found.tgz);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, asked,
    add: (manifest, file) => versions.set(manifest.version, { manifest, tgz: readFileSync(file) }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
