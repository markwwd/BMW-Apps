'use strict';
/**
 * mt_steps.js - long work a piece at a time, so that M Track's own frames go on meanwhile. Pure but for the timer. Node 8.
 *
 * The head unit's interface list is megabytes. Read and searched in one go it held the app up, and held up for longer than
 * the watchdog waits (TIMING.watchdogHoldMs) the theme fades. Such work is a generator here that yields after every small
 * piece, whatever it yields:
 *
 *   atOnce(steps)            runs it to its end and returns what it returns
 *   slowly(steps, ms, gap)   the same in slices of `ms` with `gap` ms between them; a promise of what it returns
 *   parse(text)              steps: JSON.parse(text) for a big object of objects, each entry of those parsed by itself
 */
const { mono } = require('./mt_clock');

const SLICE_MS = 12, GAP_MS = 8;

function atOnce(steps) {
    let x = steps.next();
    while (!x.done) x = steps.next();
    return x.value;
}
function slowly(steps, ms, gap) {
    return new Promise((done, failed) => {
        const go = () => {
            const from = mono();
            try {
                do {
                    const x = steps.next();
                    if (x.done) { done(x.value); return; }
                } while (mono() - from < (ms === undefined ? SLICE_MS : ms));
            } catch (e) { failed(e); return; }
            setTimeout(go, gap === undefined ? GAP_MS : gap);
        };
        go();
    });
}

const QUOTE = 34, COMMA = 44, COLON = 58, OPEN = 123, CLOSE = 125, LIST = 91, LIST_END = 93, BACKSLASH = 92;
const broken = (i) => new SyntaxError('no JSON at ' + i);
/** The next place from i that is no white space. */
function skip(s, i) {
    for (;;) { const c = s.charCodeAt(i); if (c !== 32 && c !== 10 && c !== 13 && c !== 9) return i; i++; }
}
/** The closing quote of the string that opens at i. */
function quote(s, i) {
    for (;;) {
        i = s.indexOf('"', i + 1);
        if (i < 0) throw broken(s.length);
        let b = i;
        while (s.charCodeAt(b - 1) === BACKSLASH) b--;
        if ((i - b) % 2 === 0) return i;
    }
}
/** Where the value that starts at i ends (JSON.parse then says whether it is one). */
function end(s, i) {
    for (let depth = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === QUOTE) i = quote(s, i);
        else if (c === OPEN || c === LIST) depth++;
        else if (c === COMMA && !depth) return i;
        else if (c === CLOSE || c === LIST_END) { if (!depth) return i; if (!--depth) return i + 1; }
    }
    throw broken(s.length);
}
/** The object that opens at i, with the objects in it entry by entry too down to `deep`: { v, end }. */
function* object(s, i, deep) {
    const v = {};
    i = skip(s, i + 1);
    if (s.charCodeAt(i) === CLOSE) return { v, end: i + 1 };
    for (;;) {
        if (s.charCodeAt(i) !== QUOTE) throw broken(i);
        const q = quote(s, i), name = JSON.parse(s.slice(i, q + 1));
        i = skip(s, q + 1);
        if (s.charCodeAt(i) !== COLON) throw broken(i);
        i = skip(s, i + 1);
        if (deep && s.charCodeAt(i) === OPEN) { const o = yield* object(s, i, deep - 1); v[name] = o.v; i = o.end; }
        else { const e = end(s, i); v[name] = JSON.parse(s.slice(i, e)); i = e; yield; }
        i = skip(s, i);
        const c = s.charCodeAt(i);
        if (c === CLOSE) return { v, end: i + 1 };
        if (c !== COMMA) throw broken(i);
        i = skip(s, i + 1);
    }
}
function* parse(text) {
    const s = String(text), i = skip(s, 0);
    if (s.charCodeAt(i) !== OPEN) return JSON.parse(s);
    const o = yield* object(s, i, 1);
    if (skip(s, o.end) < s.length) throw broken(o.end);
    return o.v;
}

module.exports = { atOnce, slowly, parse };
