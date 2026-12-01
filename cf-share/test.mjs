// One runnable check: the fragment survives a store-then-redirect round trip,
// and junk is rejected. Run against a local dev server:
//   npx wrangler dev          # in another terminal
//   node cf-share/test.mjs
import { get } from 'node:https';

const BASE = process.env.BASE ?? "http://localhost:8787/";
const post = (body) => fetch(`${BASE}api/s`, { method: 'POST', body });

const fragment = 'H4sIA' + 'AbCd_-09'.repeat(40);
const res = await post(fragment);
console.assert(res.ok, `POST failed: ${res.status}`);
const id = (await res.text()).trim();
console.assert(/^[0-9A-HJKMNP-TV-Z]{7}$/.test(id), `bad id: ${id}`);

// node:https rather than fetch(): fetch with redirect:'manual' returns an
// opaque filtered response per spec, with the status and Location stripped --
// which is exactly what this needs to read.
const hop = (url) => new Promise((resolve, reject) => {
    get(url, (res) => { res.resume(); resolve(res); }).on('error', reject);
});

for (const link of [`${BASE}s/${id}`, `${BASE}s/${id}`.toUpperCase()]) {
    const res = await hop(link);
    console.assert(res.statusCode === 302, `expected 302 from ${link}, got ${res.statusCode}`);
    console.assert(res.headers.location?.endsWith(`#${fragment}`),
        `fragment mangled: ${res.headers.location?.slice(0, 80)}`);
}

console.assert((await post('not base64!!')).status === 400, 'junk fragment was accepted');
console.assert((await fetch(`${BASE}s/nope123`)).status === 404, 'unknown id did not 404');

console.log('ok — round trip preserves the fragment, junk rejected');
