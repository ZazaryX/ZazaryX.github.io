#!/usr/bin/env node
/*
 * build.mjs - keeps the shipped bundles in sync with the sources.
 *
 *   node tools/build.mjs           rebuild js/main.min.js, js/i18n.bundle.min.js
 *                                  and the baked content in index.html
 *   node tools/build.mjs --check   verify only (exit 1 when something is stale)
 *
 * Sources of truth:
 *   js/main.js              -> js/main.min.js        (terser)
 *   data/i18n.<lang>.json   -> js/i18n.bundle.min.js (globalThis.ZAZARY_I18N)
 *   js/main.js + data/i18n.en.json -> index.html     (inside the section containers)
 *
 * The baked sections are the page's own markup for its default state; while a
 * visitor is in that state js/main.js keeps them instead of rendering again.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { renderStatic, CONTAINERS } from './prerender.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');
const rp = (p) => path.join(root, p);
const log = (...a) => console.log(...a);

const LANGS = ['en', 'ru', 'ja', 'zh'];

async function minifyJs(src, out) {
    let terser;
    try {
        terser = await import('terser');
    } catch {
        throw new Error('terser is not installed - run: npm install');
    }
    const code = await readFile(src, 'utf8');
    const res = await terser.minify(code, {
        compress: { passes: 2 },
        mangle: true,
        format: { comments: /^!/ }
    });
    if (res.error) throw res.error;
    const prev = existsSync(out) ? await readFile(out, 'utf8') : '';
    const changed = prev !== res.code;
    if (!checkOnly && changed) await writeFile(out, res.code);
    return { changed, bytes: Buffer.byteLength(res.code), prevBytes: Buffer.byteLength(prev) };
}

async function bundleI18n() {
    // keep the language order used by the shipped bundle
    const bundlePath = rp('js/i18n.bundle.min.js');
    const order = existsSync(bundlePath)
        ? Object.keys(JSON.parse((await readFile(bundlePath, 'utf8'))
              .replace(/^globalThis\.ZAZARY_I18N=/, '').replace(/;\s*$/, '')))
        : LANGS;
    const data = {};
    for (const lang of order) {
        data[lang] = JSON.parse(await readFile(rp(`data/i18n.${lang}.json`), 'utf8'));
    }
    const code = 'globalThis.ZAZARY_I18N=' + JSON.stringify(data) + ';';
    const prev = existsSync(bundlePath) ? await readFile(bundlePath, 'utf8') : '';
    const changed = prev !== code;
    if (!checkOnly && changed) await writeFile(bundlePath, code);
    return { changed, bytes: Buffer.byteLength(code), prevBytes: Buffer.byteLength(prev) };
}

// Replace everything inside <tag id="id">...</tag>. The closing tag is found by
// counting nested tags of the same name, so the document needs no marker
// comments.
function replaceInner(html, id, body) {
    const open = new RegExp(`<([a-z][\\w-]*)\\b[^>]*\\sid="${id}"[^>]*>`, 'i').exec(html);
    if (!open) throw new Error(`index.html has no #${id}`);
    const tag = open[1];
    const tagRe = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'gi');
    tagRe.lastIndex = open.index + open[0].length;
    let depth = 1;
    for (let m; (m = tagRe.exec(html)); ) {
        if (m[0][1] === '/') depth--;
        else if (!m[0].endsWith('/>')) depth++;
        if (depth === 0) return html.slice(0, open.index + open[0].length) + body + html.slice(m.index);
    }
    throw new Error(`#${id}: closing </${tag}> not found`);
}

async function bakeIndex(mainSource, en) {
    const prev = await readFile(rp('index.html'), 'utf8');
    const eol = prev.includes('\r\n') ? '\r\n' : '\n';
    let html = prev;
    for (const [id, nodes] of Object.entries(renderStatic(mainSource, en))) {
        const at = html.indexOf(` id="${id}"`);
        if (at < 0) throw new Error(`index.html has no #${id}`);
        const tagStart = html.lastIndexOf('<', at);
        const indent = html.slice(html.lastIndexOf('\n', tagStart) + 1, tagStart);
        const body = nodes.length
            ? nodes.map((node) => `${eol}${indent}    ${node}`).join('') + `${eol}${indent}`
            : '';
        html = replaceInner(html, id, body);
    }
    return { html: syncStatic(withPhotoFallback(html), en).replace(/\sdata-baked="[^"]*"/g, ''), prev };
}
// Elements marked data-i18n keep their English string in the page itself. Copy
// it from data/i18n.en.json so a no-JS visitor reads the same text as the
// runtime shows, and so the markup never drifts from the translation source.
const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
function syncStatic(html, en) {
    const value = (p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), en);
    const ATR = { aria: 'aria-label', title: 'title', placeholder: 'placeholder' };
    html = html.replace(/<([a-z][\w-]*)\b([^>]*)>/gi, (tag, name, attrs) => {
        const m = /\sdata-i18n(-aria|-title|-placeholder)="([^"]+)"/i.exec(attrs);
        if (!m) return tag;
        const text = value(m[2]);
        const attr = ATR[m[1].slice(1)];
        if (typeof text !== 'string' || !text) return tag;
        const re = new RegExp(`\\s${attr}="[^"]*"`);
        if (!re.test(attrs)) return tag;
        return `<${name}${attrs.replace(re, ` ${attr}="${escAttr(text)}"`)}>`;
    });
    return html.replace(/<([a-z][\w-]*)\b([^>]*\sdata-i18n="([^"]+)"[^>]*)>([^<]*)<\/\1\s*>/gi, (tag, name, attrs, key, inner) => {
        const text = value(key);
        if (typeof text !== 'string' || text.includes('<') || inner.trim() === text.trim()) return tag;
        return `<${name}${attrs}>${escText(text)}</${name}>`;
    });
}
// A lazy portfolio photo ships a 1x1 placeholder as src and keeps the real URL
// in data-src, which only the runtime used to read. Copy data-src/data-srcset/
// data-sizes into plain src/srcset/sizes so the picture loads without JS too.
function withPhotoFallback(html) {
    return html.replace(/<img\b[^>]*>/g, (tag) => {
        const attrs = [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]);
        const get = (name) => attrs.find(([k]) => k === name)?.[1];
        if (get('class') !== 'folio-photo' || !get('data-src')) return tag;
        const values = new Map(attrs); // first occurrence wins, so a re-run converges
        for (const name of ['src', 'srcset', 'sizes']) {
            if (!values.has(name) && get('data-' + name)) values.set(name, get('data-' + name));
        }
        const order = [...new Set(['class', 'src', 'srcset', 'sizes', 'data-src', 'data-srcset', 'data-sizes', ...attrs.map(([k]) => k)])]
            .filter((k) => values.has(k));
        return `<img ${order.map((k) => `${k}="${values.get(k)}"`).join(' ')}>`;
    });
}

function sha256(text) {
    return 'sha256-' + createHash('sha256').update(text, 'utf8').digest('base64');
}

async function checkCsp() {
    // git serves index.html with LF; a CRLF checkout would hash to something else
    const html = (await readFile(rp('index.html'), 'utf8')).replace(/\r\n/g, '\n');
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] || '';
    const quoted = new Set((csp.match(/'sha256-[^']+'/g) || []).map((s) => s.slice(1, -1)));
    const problems = [];

    for (const [, attrs, body] of html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)) {
        if (attrs.includes('ld+json') || !body.trim()) continue;
        const h = sha256(body);
        if (!quoted.has(h)) problems.push(`inline <script> at line ${html.slice(0, html.indexOf(body)).split('\n').length} -> ${h} not in CSP`);
    }
    for (const [, value] of html.matchAll(/\son[a-z]+\s*=\s*"([^"]*)"/g)) {
        const h = sha256(value);
        if (!quoted.has(h)) problems.push(`inline handler "${value}" -> ${h} not in CSP`);
    }
    for (const [, body] of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
        const h = sha256(body);
        if (!quoted.has(h) && !csp.includes("style-src 'self' 'unsafe-inline'")) {
            problems.push(`inline <style> -> ${h} not in CSP (style-src)`);
        }
    }
    return problems;
}

const report = [];
const js = await minifyJs(rp('js/main.js'), rp('js/main.min.js'));
report.push(`js/main.min.js        ${js.changed ? 'rebuilt' : 'up to date'}  ${(js.bytes / 1024).toFixed(1)} kB`);

const i18n = await bundleI18n();
report.push(`js/i18n.bundle.min.js ${i18n.changed ? 'rebuilt' : 'up to date'}  ${(i18n.bytes / 1024).toFixed(1)} kB`);

// baked from the unminified sources: the minified bundle only exists after a build
const baked = await bakeIndex(await readFile(rp('js/main.js'), 'utf8'), JSON.parse(await readFile(rp('data/i18n.en.json'), 'utf8')));
const page = { changed: baked.prev !== baked.html, bytes: Buffer.byteLength(baked.html) };
if (!checkOnly && page.changed) await writeFile(rp('index.html'), baked.html);
report.push(`index.html           ${page.changed ? 'rebaked' : 'up to date'}  ${Object.keys(CONTAINERS).length} sections, ${(page.bytes / 1024).toFixed(1)} kB`);

const cspProblems = await checkCsp();
report.push(cspProblems.length ? `csp: ${cspProblems.length} problem(s)` : 'csp: inline script/style hashes match');

log(report.join('\n'));
if (cspProblems.length) {
    log('\nCSP problems:');
    cspProblems.forEach((p) => log(' - ' + p));
}

const stale = js.changed || i18n.changed || page.changed;
if (checkOnly) {
    if (stale) log('\nstale: run `npm run build` and commit the result');
    process.exit(stale || cspProblems.length ? 1 : 0);
}
if (cspProblems.length) process.exit(1);
log('\ndone. bump ?v= in index.html when shipping assets that changed.');
