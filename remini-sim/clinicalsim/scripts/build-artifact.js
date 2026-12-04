'use strict';
/* Builds dist/artifact.html: the same app as a single self-contained file that talks to Claude
   through the claude.ai artifact bridge (window.claude) instead of this project's server.
   Usage: node scripts/build-artifact.js */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pub = f => fs.readFileSync(path.join(root, 'public', f), 'utf8');

let html = pub('index.html');
const css = pub('styles.css');
const js = ['shared.js', 'ai.js', 'app.js'].map(pub).join('\n');

const linkTag = '<link rel="stylesheet" href="/styles.css">';
const scriptTags = '<script src="/shared.js"></script>\n<script src="/ai.js"></script>\n<script src="/app.js"></script>';
if (!html.includes(linkTag)) throw new Error('index.html is missing the stylesheet link the build expects');
if (!html.includes(scriptTags)) throw new Error('index.html is missing the three script tags the build expects');
if (js.includes('</script>')) throw new Error('A script contains the string "</script>", which would break inlining');

// function replacers: avoid "$&"-style patterns in the replacement text being interpreted
html = html.replace(linkTag, () => '<style>\n' + css + '</style>');
html = html.replace(scriptTags, () => '<script>\nwindow.__AI_MODE = \'bridge\';\n' + js + '\n</script>');
html = html.replace('<link rel="icon" href="data:,">\n', '');

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist', 'artifact.html');
fs.writeFileSync(out, html);
console.log('Wrote ' + path.relative(root, out) + ' (' + Math.round(html.length / 1024) + ' KB)');
