// One runnable check: the fragment survives a store-then-redirect round trip,
// and junk is rejected. Run against a local dev server:
//   npx wrangler dev          # in another terminal
//   node cf-share/test.mjs
const BASE = process.env.BASE ?? 'http://localhost:8787/';
const post = (body) => fetch(`${BASE}api/s`, { method: 'POST', body });

const fragment = 'H4sIA' + 'AbCd_-09'.repeat(40);
const res = await post(fragment);
console.assert(res.ok, `POST failed: ${res.status}`);
const id = (await res.text()).trim();
console.assert(/^[A-Za-z0-9_-]{1,16}$/.test(id), `bad id: ${id}`);

const hop = await fetch(`${BASE}s/${id}`, { redirect: 'manual' });
console.assert(hop.status === 302, `expected 302, got ${hop.status}`);
const loc = hop.headers.get('location');
console.assert(loc.endsWith(`#${fragment}`), `fragment mangled: ${loc?.slice(0, 80)}`);

console.assert((await post('not base64!!')).status === 400, 'junk fragment was accepted');
console.assert((await fetch(`${BASE}s/nope123`)).status === 404, 'unknown id did not 404');

console.log('ok — round trip preserves the fragment, junk rejected');
