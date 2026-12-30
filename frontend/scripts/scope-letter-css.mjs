/**
 * Ports the standalone Adeeb Letters stylesheets (Exemple/public/css/*.css)
 * into frontend/public/letters/css/*.css with every selector prefixed by
 * `.letter-scope`.
 *
 * Why: the source files ship global rules (`* { box-sizing }`, `body { ... }`)
 * and very generic class names (`.title`, `.brand`, `.contact`, `.tag`, ...)
 * that would collide with Tailwind + the rest of the LMS app if loaded raw.
 * Scoping keeps the letter markup pixel-identical while touching nothing else.
 *
 * Usage:  node scripts/scope-letter-css.mjs
 * Input:  ../Exemple/public/css/<name>.css
 * Output: public/letters/css/<name>.css
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const IN_DIR = resolve(ROOT, '..', 'Exemple', 'public', 'css');
const OUT_DIR = resolve(ROOT, 'public', 'letters', 'css');

const FILES = [
    'letter-head.css',
    'internship-offer-letter.css',
    'job-offer-letter.css',
    'techer-experience-letter.css',
    'notification.css',
];

const SCOPE = '.letter-scope';

/** Strip /* ... *\/ comments so braces inside them cannot confuse the parser. */
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Split a selector list on top-level commas (ignores parens/brackets/quotes). */
function splitSelectors(selector) {
    const parts = [];
    let cur = '';
    let depth = 0;
    let quote = null;
    for (const ch of selector) {
        if (quote) {
            cur += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth -= 1;
        if (ch === ',' && depth === 0) {
            parts.push(cur);
            cur = '';
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    return parts.map((s) => s.trim()).filter(Boolean);
}

const scopeSelector = (selector) =>
    splitSelectors(selector)
        .map((s) => `${SCOPE} ${s}`)
        .join(', ');

/** Walk top-level `header { body }` blocks (at-rules recurse, rules get scoped). */
function process(css) {
    let out = '';
    let i = 0;
    const src = css.trim();

    while (i < src.length) {
        const open = src.indexOf('{', i);
        if (open === -1) {
            const tail = src.slice(i).trim();
            if (tail) out += `${tail}\n`;
            break;
        }

        const header = src.slice(i, open).trim();
        let depth = 1;
        let j = open + 1;
        while (j < src.length && depth > 0) {
            if (src[j] === '{') depth += 1;
            else if (src[j] === '}') depth -= 1;
            j += 1;
        }
        const body = src.slice(open + 1, j - 1);

        const isAtRule = header.startsWith('@');
        // @font-face / @keyframes carry no selectors to scope.
        const passthrough = /^@(font-face|keyframes|-webkit-keyframes|-moz-keyframes)\b/i.test(header);

        if (passthrough) {
            out += `${header} {${body}}\n`;
        } else if (isAtRule) {
            out += `${header} {\n${process(body)}}\n`;
        } else {
            out += `${scopeSelector(header)} {${body}}\n`;
        }

        i = j;
    }

    return out;
}

/**
 * The source files take their font from `body { font-family: Arial }` and rely
 * on raw UA defaults for `p / h1-h6 / ul / li / img` — both of which Tailwind
 * preflight (and scoping away `body`) would otherwise strip. Re-declare them
 * inside the scope at (0,1,0)–(0,1,1) so every scoped component rule (0,2,0+)
 * still wins, keeping the letters pixel-identical to the original app.
 */
const BASE = `${SCOPE} { font-family: Arial, Helvetica, sans-serif; color: #16222e; }
${SCOPE} * { font-family: Arial, Helvetica, sans-serif; }
${SCOPE} p { margin: 1em 0; }
${SCOPE} h1, ${SCOPE} h2, ${SCOPE} h3, ${SCOPE} h4, ${SCOPE} h5, ${SCOPE} h6 { font-size: 1.2em; font-weight: bold; margin: .83em 0; }
${SCOPE} b, ${SCOPE} strong { font-weight: bolder; }
${SCOPE} i, ${SCOPE} em { font-style: italic; }
${SCOPE} u, ${SCOPE} ins { text-decoration: underline; }
${SCOPE} ul, ${SCOPE} ol { margin: 1em 0; padding-inline-start: 40px; }
${SCOPE} li { display: list-item; }
${SCOPE} a { color: #0000ee; text-decoration: underline; }
${SCOPE} img { display: inline; vertical-align: baseline; max-width: none; }
${SCOPE} table { border-collapse: collapse; }
`;

mkdirSync(OUT_DIR, { recursive: true });

if (!existsSync(IN_DIR)) {
    console.error(`Source folder not found: ${IN_DIR}`);
    console.error('Run this from the repository root after the Exemple folder has been ported.');
    process.exit(1);
}

for (const file of FILES) {
    const raw = readFileSync(resolve(IN_DIR, file), 'utf8');
    const scoped = process(stripComments(raw));
    const banner = `/* AUTO-GENERATED by frontend/scripts/scope-letter-css.mjs - do not edit.
   Source: Exemple/public/css/${file} */\n`;
    writeFileSync(resolve(OUT_DIR, file), `${banner}${BASE}${scoped}`, 'utf8');
    console.log(`scoped ${file}`);
}

console.log(`\nWrote ${FILES.length} files to ${OUT_DIR}`);
