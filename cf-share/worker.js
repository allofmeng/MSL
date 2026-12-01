// Short-link store for QR-shared profiles, on Cloudflare Workers + KV.
//
// Replaces caprover-share/server.js. Same wire contract, so nothing else had
// to change: POST /api/s with the base64url fragment, get back a short id;
// GET /s/<id> 302s to the receiver page with that fragment restored.
//
// Why this exists at all: docs/share.html decodes a profile from the URL
// FRAGMENT, which browsers never send to a server — that is what lets the
// receiver page live on GitHub Pages with no backend. But the fragment IS the
// whole gzipped profile, so a self-contained link runs 700-2000+ characters:
// a 149x149-module QR code, right at the edge of what a phone camera resolves.
// Shortening is the only lever that meaningfully improves the scan, and
// shortening needs somewhere to write — the one thing static hosting cannot do.
//
// The receiver page stays on Pages; this Worker only stores and redirects.
//
// No auth, no rate limit, no expiry: anyone who can reach it can store a blob
// and it stays forever. Acceptable because the store only ever holds a de1
// profile (not sensitive) and MAX_BODY_BYTES caps any one write. KV's free
// tier allows 1000 writes/day, which is also a de facto abuse ceiling.
//
// ponytail: KV, not D1. KV is eventually consistent — a write is immediate in
// the colo that took it but takes up to 60s to reach the others, so a scanner
// routed through a different colo in the first seconds can see a 404 that a
// reload fixes. Same-room sharing (the whole use case) hits the same colo.
// Move to D1 if that ever bites: one table, strongly consistent, same free tier.
//
// ---- setup ------------------------------------------------------------
//   npx wrangler login
//   npx wrangler kv namespace create SHARE     # paste the id into wrangler.toml
//   npx wrangler deploy
// then put the printed https://msl-share.<you>.workers.dev/ URL (keep the
// trailing slash) into SHORT_LINK_BASE in src/modules/qrShare.js.

const MAX_BODY_BYTES = 200 * 1024;      // profiles compress to ~2KB; generous headroom
const ID_BYTES = 5;                      // base64url of 5 bytes == 7 chars
const FRAGMENT_RE = /^[A-Za-z0-9_-]+$/;  // exactly the alphabet toBase64Url() emits
const ID_RE = /^[A-Za-z0-9_-]{1,16}$/;

// Where /s/<id> sends the browser. The fragment is appended here, so this must
// be the receiver page itself, not a directory.
const RECEIVER = 'https://allofmeng.github.io/MSL/share.html';

const CORS = { 'Access-Control-Allow-Origin': '*' };

const text = (body, status = 200, headers = {}) =>
    new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });

// 2^40 keyspace, so a collision needs ~1M links before it is worth thinking
// about. Not checked for existence first: KV reads are eventually consistent,
// so the check would be unreliable anyway.
function newId() {
    const bytes = crypto.getRandomValues(new Uint8Array(ID_BYTES));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export default {
    async fetch(req, env) {
        const { pathname } = new URL(req.url);

        if (req.method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: { ...CORS, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' },
            });
        }

        if (req.method === 'POST' && pathname === '/api/s') {
            const fragment = (await req.text()).trim();
            // Validated before it is stored: the only thing this accepts is a
            // base64url payload of a plausible size. Keeps it from being used
            // as an open redirect or a general-purpose pastebin.
            if (fragment.length > MAX_BODY_BYTES || !FRAGMENT_RE.test(fragment)) {
                return text('bad fragment', 400, CORS);
            }
            const id = newId();
            await env.SHARE.put(id, fragment);
            return text(id, 200, CORS);
        }

        if (req.method === 'GET' && pathname.startsWith('/s/')) {
            const id = pathname.slice(3);
            if (!ID_RE.test(id)) return text('not found', 404);
            const fragment = await env.SHARE.get(id);
            if (!fragment) return text('not found', 404);
            // Hand-built rather than Response.redirect(): that normalises the
            // URL and the fragment is the entire payload here.
            return new Response(null, { status: 302, headers: { Location: `${RECEIVER}#${fragment}` } });
        }

        return text('not found', 404);
    },
};
