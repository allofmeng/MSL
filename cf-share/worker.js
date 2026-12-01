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
// then put the printed https://s.<you>.workers.dev/ URL (keep the trailing
// slash) into SHORT_LINK_BASE in src/modules/qrShare.js and docs/share.html.
//
// The Worker is named "s" to keep the link short enough for a 25x25 QR code --
// see ID_ALPHABET below. Renaming it changes the host and strands every short
// link already in the wild, so don't.

const MAX_BODY_BYTES = 200 * 1024;      // profiles compress to ~2KB; generous headroom
const FRAGMENT_RE = /^[A-Za-z0-9_-]+$/;  // exactly the alphabet toBase64Url() emits
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{7}$/; // must stay in sync with ID_ALPHABET

// Ids are uppercase on purpose, and so is the Worker's own name ("s"), which
// makes the whole short link spellable in QR's *alphanumeric* mode:
// [A-Z0-9 $%*+-./:] packs 5.5 bits per character where byte mode spends 8.
// HTTPS://S.DECENT-LUNGO.WORKERS.DEV/S/XXXXXXX is 44 characters, which fits a
// version-2 QR code -- 25x25 modules against the 29x29 the same link needed as
// mixed-case bytes. Lowercase anywhere in the URL silently costs a version, so
// if this ever gets a vanity domain, keep it uppercase-legal.
//
// Crockford's alphabet (no I, L, O, U): 32^7 == 3.4e10 ids, and nothing that
// misreads when a human copies one out of a chat window by eye.
const ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ID_LENGTH = 7;

// Where /s/<id> sends the browser. The fragment is appended here, so this must
// be the receiver page itself, not a directory.
const RECEIVER = 'https://allofmeng.github.io/MSL/share.html';

const CORS = { 'Access-Control-Allow-Origin': '*' };

const text = (body, status = 200, headers = {}) =>
    new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });

// Not checked against the store first: KV reads are eventually consistent, so
// the check would be unreliable anyway, and 3.4e10 ids means a collision needs
// hundreds of thousands of links before it is worth thinking about.
//
// % 32 over a 256-value byte would bias the first 8 symbols slightly. Masking
// to 5 bits instead is exact and the alphabet is exactly 32 long, so nothing
// is rejected or retried.
function newId() {
    const bytes = crypto.getRandomValues(new Uint8Array(ID_LENGTH));
    return Array.from(bytes, (b) => ID_ALPHABET[b & 31]).join('');
}

export default {
    async fetch(req, env) {
        const { pathname } = new URL(req.url);
        // Routed case-insensitively because the QR code carries the link
        // uppercased (see ID_ALPHABET) while the copy button hands out the
        // lowercase form -- the same link either way, and both have to work.
        const route = pathname.toLowerCase();

        if (req.method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: { ...CORS, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' },
            });
        }

        if (req.method === 'POST' && route === '/api/s') {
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

        if (req.method === 'GET' && route.startsWith('/s/')) {
            const id = pathname.slice(3).toUpperCase();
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
