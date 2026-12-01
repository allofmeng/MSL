import { logger } from './logger.js';
import { loadQrCodeGen } from './vendor-loader.js';

// Share a profile as a QR code + link.
//
// The profile travels gzipped and base64url'd in the URL fragment
// (`https://…/#H4sIA…`, 700-2000+ characters — fine for a camera, ugly pasted
// into a chat). The decoder (docs/share.html) reads it with no server involved
// at all, which is what lets the receiver page sit on GitHub Pages.
//
// Short links (`.../s/<id>`) are a shortening layer on top: POST the fragment
// once, QR-code the id that comes back. They need a writable store, so they
// are off while the receiver is on static hosting — see SHORT_LINK_BASE below.
// `notes` is dropped only on the long path, and only if the profile still
// doesn't fit the QR budget.
//
// Profiles compress hard — every profile bundled with this skin lands between
// 448 and 1992 bytes against a 2953-byte QR budget — so the fallback link
// fits with room to spare in the common case.
//
// `qrcodegen` is a vendored global (src/vendor/qrcodegen.js, classic <script>,
// not a module) — see that file's header for provenance. Not imported: a
// plain <script> global is visible to modules the same way ReconnectingWebSocket
// and EasyMDE are used elsewhere in this codebase.

// Receiver page: docs/share.html, served by GitHub Pages straight out of this
// repo (repo Settings → Pages → main /docs). The CapRover deploy it used to
// live on (caprover-share/, kept for reference) is gone; Pages needs no server,
// no container and no renewal, because the whole decode happens client-side
// from the URL fragment.
//
// Any copy of the page decodes any link — the profile is in the fragment — so
// a host change never invalidates a code that is already out there.
export const SHARE_BASE_URL = 'https://allofmeng.github.io/MSL/share.html';

// Short-link store base (must end in '/'), or null to turn short links off.
// GitHub Pages serves the receiver page but is static — it cannot accept the
// POST — so the store is the Cloudflare Worker in cf-share/, deployed here.
// Setting this to null is a safe fallback at any time: every link becomes the
// self-contained long one again, which still works with no server at all,
// just at 700-2000 characters and a QR code twice as dense.
const SHORT_LINK_BASE = 'https://s.decent-lungo.workers.dev/';

// QR byte mode at LOW ecc tops out at 2953 bytes. qrcodegen raises the error
// correction for free when the data leaves room, so LOW is a floor on quality,
// not a ceiling.
const QR_BYTE_CAPACITY = 2953;

const QR_QUIET_ZONE = 4;  // modules of white border — the QR spec's minimum
// Backing-store pixels per module. The canvas is scaled to a fixed CSS size, so
// this controls crispness, not how large the code appears on screen.
const QR_MODULE_PX = 8;

// On-screen pixels per module. A phone camera needs roughly 3 to reliably
// resolve one, and a full profile runs to 149 modules plus the quiet zone — at
// the old fixed 320px that was 2.0 per module, which is where scans fail.
const QR_DISPLAY_PX_PER_MODULE = 4;
// Floor raised with the arrival of short links: a 33-module code (25 plus the
// quiet zone) would otherwise draw at the old 320px, which scans fine but looks
// like a stamp on a 1920x1200 canvas. 420 puts it at ~12.7px per module.
const QR_DISPLAY_MIN = 420;
// The tablet's design canvas is 800px tall and the modal has to fit inside it
// with its title and buttons, so this ceiling is set by the screen, not by what
// a camera would prefer. At the densest profile (157 modules including the quiet
// zone) it still leaves 3.3px per module.
const QR_DISPLAY_MAX = 520;

// ---- rounded rendering ------------------------------------------------
// Cosmetics, with one functional constraint: a scanner samples the *centre* of
// each module, so a shape centred in its cell reads the same as a square one.
// Rounding is kept at a radius the dots still touch at, and the three finder
// patterns are drawn as whole rounded rings rather than 49 separate dots --
// drawn as dots they lose the solid 3:1:1:1:3 run a decoder locates them by.
const QR_DOT_RADIUS = 0.42;   // fraction of a module
const QR_FINDER_SIZE = 7;     // modules per side, fixed by the QR spec
const QR_FG = '#000';
const QR_BG = '#fff';

// roundRect is Chrome 99+/Safari 16+. The tablet's WebView is well past that,
// but a square fallback is two lines and beats an exception on an old one.
function fillRounded(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect !== 'function') {
        ctx.fillRect(x, y, w, h);
        return;
    }
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
}

const finderOrigins = (size) => [[0, 0], [size - QR_FINDER_SIZE, 0], [0, size - QR_FINDER_SIZE]];

const inFinder = (size, x, y) => finderOrigins(size).some(
    ([fx, fy]) => x >= fx && x < fx + QR_FINDER_SIZE && y >= fy && y < fy + QR_FINDER_SIZE);

function renderQrToCanvas(qr, canvas) {
    const modules = qr.size + QR_QUIET_ZONE * 2;
    canvas.width = modules * QR_MODULE_PX;
    canvas.height = modules * QR_MODULE_PX;
    // Sized by module count, not fixed: a small profile stays compact and a
    // dense one grows instead of becoming unscannable.
    const display = Math.min(QR_DISPLAY_MAX, Math.max(QR_DISPLAY_MIN, modules * QR_DISPLAY_PX_PER_MODULE));
    canvas.style.width = `${display}px`;
    canvas.style.height = `${display}px`;
    const ctx = canvas.getContext('2d');
    const px = QR_MODULE_PX;
    const off = QR_QUIET_ZONE * px;
    // White under the whole code including the quiet zone: a code without its
    // border does not scan, and the card behind it is dark in dark mode.
    ctx.fillStyle = QR_BG;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = QR_FG;
    const r = px * QR_DOT_RADIUS;
    for (let y = 0; y < qr.size; y++) {
        for (let x = 0; x < qr.size; x++) {
            if (!qr.getModule(x, y) || inFinder(qr.size, x, y)) continue;
            fillRounded(ctx, off + x * px, off + y * px, px, px, r);
        }
    }
    // Ring, hole, pupil -- three concentric rounded squares per finder.
    for (const [fx, fy] of finderOrigins(qr.size)) {
        const X = off + fx * px;
        const Y = off + fy * px;
        // Radii are capped by geometry, not taste: a corner module's centre sits
        // 0.5 modules in from the corner, so a radius over ~1.7 modules rounds
        // past it and turns a module the decoder samples as dark into a white
        // one. 1.4 keeps every one of the 49 module centres per finder correct
        // and still reads as a rounded eye. Verified by sampling every module
        // centre back off the canvas -- 1.8 cost 9 modules across the three.
        ctx.fillStyle = QR_FG;
        fillRounded(ctx, X, Y, 7 * px, 7 * px, px * 1.4);
        ctx.fillStyle = QR_BG;
        fillRounded(ctx, X + px, Y + px, 5 * px, 5 * px, px * 1.0);
        ctx.fillStyle = QR_FG;
        fillRounded(ctx, X + 2 * px, Y + 2 * px, 3 * px, 3 * px, px * 0.8);
    }
}

function toBase64Url(bytes) {
    let binary = '';
    // Chunked so a large profile cannot reach the argument-count limit of
    // String.fromCharCode.apply.
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// gzip where the platform has it, plain UTF-8 otherwise. The receiver sniffs the
// gzip magic bytes and handles both, so a WebView without CompressionStream
// still produces a working link — just a longer one.
async function encodeBody(text) {
    const raw = new TextEncoder().encode(text);
    if (typeof CompressionStream !== 'function') {
        logger.warn('CompressionStream unavailable — sharing an uncompressed profile.');
        return raw;
    }
    try {
        const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) {
        logger.warn('gzip failed, sharing uncompressed:', e);
        return raw;
    }
}

// POSTs the fragment to the short-link store and returns `.../s/<id>`, or
// null on any failure — offline, CORS, store down. A nicety the feature
// should degrade past, never break on.
async function shorten(fragment) {
    if (!SHORT_LINK_BASE) return null;
    try {
        const res = await fetch(`${SHORT_LINK_BASE}api/s`, { method: 'POST', body: fragment });
        if (!res.ok) return null;
        const id = (await res.text()).trim();
        return id ? `${SHORT_LINK_BASE}s/${id}` : null;
    } catch (e) {
        logger.warn('Short link store unreachable, using the long link:', e);
        return null;
    }
}

/**
 * Build the share URL for a profile.
 * @returns {Promise<{url: string, qrText: string, notesDropped: boolean}|null>}
 *          null when even the trimmed profile will not fit in a QR code (only
 *          reachable when the short-link store is also unreachable). `url` is
 *          what gets shown and copied; `qrText` is what gets QR-coded, and for
 *          a short link that is the same URL uppercased -- the host is
 *          case-insensitive and the Worker routes its path that way too, but
 *          an all-caps link encodes in QR's alphanumeric mode at 5.5 bits per
 *          character instead of 8, which is a whole version smaller (25x25
 *          rather than 29x29). The long fallback cannot have this: its
 *          fragment is case-sensitive base64url.
 */
export async function buildShareUrl(profile) {
    const attempt = async (body) => {
        const fragment = toBase64Url(await encodeBody(JSON.stringify(body)));
        const short = await shorten(fragment);
        if (short) return { url: short, qrText: short.toUpperCase(), notesDropped: false };

        const long = `${SHARE_BASE_URL}#${fragment}`;
        return long.length <= QR_BYTE_CAPACITY ? { url: long, qrText: long, notesDropped: false } : null;
    };

    const full = await attempt(profile);
    if (full) return full;

    // Notes are the one field that is usually large and never needed to pull the
    // shot, so they are the only thing dropped before giving up.
    if (!profile.notes) return null;
    const { notes, ...trimmed } = profile;
    const short = await attempt(trimmed);
    return short ? { ...short, notesDropped: true } : null;
}

// The link currently on screen, for the Copy button.
let currentShareUrl = null;

export async function showProfileQrModal(profile) {
    const modal = document.getElementById('qr-share-modal');
    const canvas = document.getElementById('qr-share-canvas');
    const warningEl = document.getElementById('qr-share-warning');
    const tooBigEl = document.getElementById('qr-share-too-big');
    const hostEl = document.getElementById('qr-share-host');
    const copyBtn = document.getElementById('qr-share-copy');
    if (!modal || !canvas) {
        logger.error('QR share modal markup not found.');
        return;
    }

    const show = (el, on) => { if (el) el.style.display = on ? '' : 'none'; };

    let result = null;
    try {
        result = await buildShareUrl(profile);
    } catch (e) {
        logger.error('Could not build the share link:', e);
    }

    currentShareUrl = result?.url ?? null;

    if (!result) {
        show(canvas, false);
        show(warningEl, false);
        show(hostEl, false);
        show(copyBtn, false);
        show(tooBigEl, true);
        modal.showModal();
        return;
    }

    show(canvas, true);
    show(tooBigEl, false);
    show(warningEl, result.notesDropped);
    // A shortened link is short enough to print in full; the long fallback
    // (700-2000 characters) is not — nobody reads that out, and it pushed the
    // modal off the screen — so that case still shows just the host. Either
    // way the link is also on the clipboard for sending through a chat app on
    // this tablet instead of by camera.
    if (hostEl) {
        const shareUrl = new URL(result.url);
        hostEl.textContent = shareUrl.pathname.startsWith('/s/') ? result.url : shareUrl.host;
        show(hostEl, true);
    }
    show(copyBtn, true);
    try {
        // Fetched on the first share rather than at boot (vendor-loader.js).
        // Throws if it cannot be loaded, rather than leaving an empty white
        // square with no explanation.
        const qrcodegen = await loadQrCodeGen();
        renderQrToCanvas(qrcodegen.QrCode.encodeText(result.qrText, qrcodegen.QrCode.Ecc.LOW), canvas);
    } catch (e) {
        logger.error('Could not draw the QR code:', e);
        show(canvas, false);
    }
    modal.showModal();
}

// navigator.clipboard is gated on a secure context, and the skin is served over
// plain http from Decaid on :3000 -- so on the tablet it is simply absent. The
// execCommand path is the one that actually runs there.
function copyToClipboard(text) {
    if (navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text);
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.append(ta);
    ta.select();
    try {
        if (!document.execCommand('copy')) throw new Error('copy rejected');
        return Promise.resolve();
    } catch (e) {
        return Promise.reject(e);
    } finally {
        ta.remove();
    }
}

export function initQrShareModal() {
    const closeBtn = document.getElementById('qr-share-modal-close');
    const modal = document.getElementById('qr-share-modal');
    if (closeBtn && modal) {
        closeBtn.addEventListener('click', () => modal.close());
    }

    const copyBtn = document.getElementById('qr-share-copy');
    if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
            if (!currentShareUrl) return;
            const original = copyBtn.textContent;
            try {
                await copyToClipboard(currentShareUrl);
                copyBtn.textContent = 'Copied';
            } catch (e) {
                logger.warn('Clipboard copy failed:', e);
                copyBtn.textContent = 'Copy failed';
            }
            setTimeout(() => { copyBtn.textContent = original; }, 2000);
        });
    }
}
