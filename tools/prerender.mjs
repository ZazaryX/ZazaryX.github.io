#!/usr/bin/env node
/*
 * prerender.mjs - renders the default (English) sections of index.html in Node.
 *
 * The page builds about, skills, experience, FAQ and prices in the browser, so
 * a crawler or a visitor without JavaScript saw empty containers. This runs the
 * same renderers from js/main.js against a minimal DOM; build.mjs writes the
 * result into the containers. While a visitor is on the default state the
 * runtime keeps that markup (keepBaked() in js/main.js).
 *
 *   node tools/prerender.mjs            print the rendered markup
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Containers in index.html that js/main.js fills, and the renderers that fill
// them (same order as applyI18n; the dialog and band renderers are left out).
export const CONTAINERS = {
    aboutText: 'div',
    valueGrid: 'div',
    skillGroups: 'div',
    timeline: 'div',
    useGrid: 'div',
    hwGrid: 'div',
    faqList: 'div',
    priceGrid: 'div',
    priceTerms: 'div'
};
const RENDERERS = [
    'renderAbout', 'renderValueGrid', 'renderSkills', 'renderTimeline',
    'renderUses', 'renderHw', 'renderFaq', 'renderPrice'
];
// boot() pins the currency to the language before anything renders, so the
// prices below are the ones a first-time visitor sees (English -> USD).
const PRE_BOOT = ['bindPriceCurrency'];

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const escapeText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const toDash = (k) => 'data-' + String(k).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

class MiniText {
    constructor(text) { this.textContent = String(text); }
    get outerHTML() { return escapeText(this.textContent); }
}

class MiniRaw {
    constructor(html) { this.html = String(html); }
    get outerHTML() { return this.html; }
    get textContent() { return this.html; }
}

// Only what el() and the renderers touch. Never attached to a real document.
class MiniElement {
    constructor(tag) {
        this.tagName = tag.toLowerCase();
        this.attrs = new Map();
        this.children = [];
        this.dataset = new Proxy({}, {
            set: (_t, key, value) => (this.setAttribute(toDash(key), value), true),
            get: (_t, key) => this.getAttribute(toDash(key)) ?? undefined
        });
    }
    set className(v) { this.setAttribute('class', v); }
    get className() { return this.getAttribute('class') ?? ''; }
    set textContent(v) { this.children = v === '' ? [] : [new MiniText(v)]; }
    get textContent() { return this.children.map((c) => c.textContent).join(''); }
    set innerHTML(v) { this.children = v ? [new MiniRaw(v)] : []; }
    get innerHTML() { return this.children.map((c) => c.outerHTML).join(''); }
    get outerHTML() {
        const attrs = [...this.attrs].map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('');
        return VOID.has(this.tagName) ? `<${this.tagName}${attrs}>` : `<${this.tagName}${attrs}>${this.innerHTML}</${this.tagName}>`;
    }
    appendChild(node) { this.children.push(typeof node === 'string' ? new MiniText(node) : node); }
    replaceChildren(...nodes) {
        this.children = nodes.flat(Infinity).filter((n) => n != null).map((n) => (typeof n === 'string' ? new MiniText(n) : n));
    }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    removeAttribute(name) { this.attrs.delete(name); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    addEventListener() {}
    removeEventListener() {}
    get classList() { return { add() {}, remove() {}, toggle() {}, replace() {} }; }
}

function createContext() {
    const noop = () => {};
    const store = new Map();
    // An empty store is a first visit: English, oldest first.
    const els = new Map(Object.keys(CONTAINERS).map((id) => ['#' + id, new MiniElement(CONTAINERS[id])]));
    els.set('#priceCurrency', new MiniElement('div'));
    const document = {
        readyState: 'loading',
        createElement: (tag) => new MiniElement(tag),
        createTextNode: (text) => new MiniText(text),
        querySelector: (sel) => els.get(sel) ?? null,
        querySelectorAll: (_sel, _root) => [],
        getElementById: (id) => els.get('#' + id) ?? null,
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: () => true,
        documentElement: new MiniElement('html'),
        body: new MiniElement('body')
    };
    const sandbox = {
        document,
        console: { ...console, error: noop, warn: noop },
        setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
        requestAnimationFrame: (cb) => setTimeout(cb, 0),
        cancelAnimationFrame: (id) => clearTimeout(id),
        requestIdleCallback: (cb) => setTimeout(() => cb({ timeRemaining: () => 50 }), 0),
        screen: { width: 1600, height: 900 },
        navigator: { language: 'en-US', userAgent: 'prerender' },
        location: { protocol: 'https:', href: 'https://zazaryx.github.io/', pathname: '/', search: '', hash: '' },
        localStorage: {
            getItem: (k) => store.get(k) ?? null,
            setItem: (k, v) => void store.set(k, String(v)),
            removeItem: (k) => void store.delete(k)
        },
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop }),
        addEventListener: noop,
        removeEventListener: noop,
        getComputedStyle: () => ({}),
        CustomEvent: class { constructor(type, init) { Object.assign(this, { type }, init); } }
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    const context = vm.createContext(sandbox);
    return { context, els };
}

// Returns { <container id>: [top-level node markup, ...] } for the runtime
// source and i18n data it was given.
export function renderStatic(mainSource, i18n) {
    const { context, els } = createContext();
    vm.runInContext(mainSource, context, { filename: 'js/main.js' });
    for (const name of [...PRE_BOOT, ...RENDERERS]) {
        if (typeof context[name] !== 'function') throw new Error(`js/main.js no longer defines ${name}()`);
        context[name](i18n);
    }
    return Object.fromEntries(
        Object.keys(CONTAINERS).map((id) => [id, els.get('#' + id).children.map((c) => c.outerHTML)])
    );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [mainSource, i18n] = await Promise.all([
        readFile(path.join(root, 'js/main.js'), 'utf8'),
        readFile(path.join(root, 'data/i18n.en.json'), 'utf8').then(JSON.parse)
    ]);
    for (const [id, nodes] of Object.entries(renderStatic(mainSource, i18n))) {
        console.log(`\n### ${id}\n${nodes.join('\n')}`);
    }
}
