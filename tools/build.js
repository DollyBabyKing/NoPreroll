#!/usr/bin/env node
/**
 * Script de build NoPreroll :
 * 1. Génère les icônes PNG (16x16, 48x48, 128x128) de l'extension Chrome
 * 2. Génère le Userscript autonome (userscript/nopreroll.user.js) à partir de src/worker_patch.js + src/page.js
 * 3. Crée l'archive prête à charger dist/NoPreroll-chrome-v1.0.0.zip
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const VERSION = pkg.version || '1.0.0';

// --- 1. Génération d'icônes PNG (bouclier violet Twitch + triangle Play blanc) ---
function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
    const v0x = cx - ax, v0y = cy - ay;
    const v1x = bx - ax, v1y = by - ay;
    const v2x = px - ax, v2y = py - ay;
    const dot00 = v0x * v0x + v0y * v0y;
    const dot01 = v0x * v1x + v0y * v1y;
    const dot02 = v0x * v2x + v0y * v2y;
    const dot11 = v1x * v1x + v1y * v1y;
    const dot12 = v1x * v2x + v1y * v2y;
    const invDenom = 1 / (dot00 * dot11 - dot01 * dot01);
    const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
    const v = (dot00 * dot12 - dot01 * dot02) * invDenom;
    return u >= 0 && v >= 0 && u + v <= 1;
}

function renderIconPng(size) {
    const raw = Buffer.alloc(size * (1 + size * 4));
    const samples = [
        [0.25, 0.25],
        [0.75, 0.25],
        [0.25, 0.75],
        [0.75, 0.75]
    ];

    for (let y = 0; y < size; y++) {
        const rowOffset = y * (1 + size * 4);
        raw[rowOffset] = 0; // Filtre PNG None

        for (let x = 0; x < size; x++) {
            let rAcc = 0, gAcc = 0, bAcc = 0, aAcc = 0;

            for (const [sx, sy] of samples) {
                const nx = (x + sx) / size; // [0..1]
                const ny = (y + sy) / size; // [0..1]

                // Fond arrondi (squircle)
                const pad = 0.06;
                const radius = 0.22;
                const qx = Math.max(Math.abs(nx - 0.5) - (0.5 - pad - radius), 0);
                const qy = Math.max(Math.abs(ny - 0.5) - (0.5 - pad - radius), 0);
                const distBox = Math.hypot(qx, qy) - radius;

                if (distBox <= 0) {
                    // Dégradé violet Twitch (#9147FF -> #5C16C5)
                    const t = (nx * 0.4 + ny * 0.6);
                    let r = Math.round(158 * (1 - t) + 84 * t);
                    let g = Math.round(82 * (1 - t) + 22 * t);
                    let b = Math.round(255 * (1 - t) + 197 * t);

                    // Bordure subtile claire
                    if (distBox > -0.035) {
                        r = Math.min(255, r + 35);
                        g = Math.min(255, g + 35);
                        b = Math.min(255, b + 35);
                    }

                    // Symbole Play + barre Skip ("Fast-forward / Skip pre-roll") en blanc
                    const inPlay = pointInTriangle(nx, ny, 0.30, 0.29, 0.30, 0.71, 0.63, 0.50);
                    const inSkipBar = nx >= 0.66 && nx <= 0.74 && ny >= 0.30 && ny <= 0.70;

                    if (inPlay || inSkipBar) {
                        r = 247;
                        g = 247;
                        b = 250;
                    }

                    rAcc += r;
                    gAcc += g;
                    bAcc += b;
                    aAcc += 255;
                }
            }

            const pxOffset = rowOffset + 1 + x * 4;
            const count = samples.length;
            const alpha = Math.round(aAcc / count);
            if (alpha > 0) {
                const visibleSamples = aAcc / 255;
                raw[pxOffset] = Math.round(rAcc / visibleSamples);
                raw[pxOffset + 1] = Math.round(gAcc / visibleSamples);
                raw[pxOffset + 2] = Math.round(bAcc / visibleSamples);
                raw[pxOffset + 3] = alpha;
            }
        }
    }

    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // 8-bit
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const idat = zlib.deflateSync(raw, { level: 9 });
    return Buffer.concat([
        signature,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

const iconsDir = path.join(ROOT, 'assets', 'icons');
fs.mkdirSync(iconsDir, { recursive: true });
for (const sz of [16, 48, 128]) {
    const out = path.join(iconsDir, `icon${sz}.png`);
    fs.writeFileSync(out, renderIconPng(sz));
    console.log(`[build] Icône générée : assets/icons/icon${sz}.png`);
}

// --- 2. Génération du Userscript autonome (Tampermonkey / Violentmonkey) ---
const workerPatchSrc = fs.readFileSync(path.join(ROOT, 'src', 'worker_patch.js'), 'utf8');
const pageSrc = fs.readFileSync(path.join(ROOT, 'src', 'page.js'), 'utf8');

const userscriptHeader = `// ==UserScript==
// @name         NoPreroll - Twitch Pre-Roll Ad Blocker
// @namespace    https://github.com/DollyBabyKing/NoPreroll
// @version      ${VERSION}
// @description  Supprime les publicités pré-roll à l'ouverture d'un live Twitch tout en préservant par défaut les pubs mid-roll qui soutiennent les streamers. Compatible avec TwitchNoSub.
// @author       DollyBabyKing
// @match        https://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// @homepageURL  https://github.com/DollyBabyKing/NoPreroll
// @downloadURL  https://raw.githubusercontent.com/DollyBabyKing/NoPreroll/main/userscript/nopreroll.user.js
// @updateURL    https://raw.githubusercontent.com/DollyBabyKing/NoPreroll/main/userscript/nopreroll.user.js
// ==/UserScript==

/*
 * Astuce de configuration rapide dans la console sur twitch.tv :
 *   window.NoPrerollSetConfig({ blockMidroll: true })   // Bloquer aussi les mid-rolls
 *   window.NoPrerollSetConfig({ blockMidroll: false })  // Défaut : bloquer uniquement les pré-rolls
 *   window.NoPrerollSetConfig({ enabled: false })       // Désactiver temporairement
 */
`;

const userscriptHelper = `
(function () {
    'use strict';
    window.NoPrerollSetConfig = function (partial) {
        try {
            const current = JSON.parse(localStorage.getItem('nopreroll_config') || '{}');
            const updated = Object.assign(
                { enabled: true, blockMidroll: false, forcePopoutToken: true, showBanner: true },
                current,
                partial || {}
            );
            window.dispatchEvent(new CustomEvent('nopreroll:config', { detail: updated }));
            console.log('[NoPreroll] Configuration mise à jour :', updated);
            return updated;
        } catch (err) {
            console.error('[NoPreroll] Erreur de configuration :', err);
        }
    };
})();
`;

const userscriptOutDir = path.join(ROOT, 'userscript');
fs.mkdirSync(userscriptOutDir, { recursive: true });
const userscriptPath = path.join(userscriptOutDir, 'nopreroll.user.js');
fs.writeFileSync(
    userscriptPath,
    userscriptHeader + '\n' + workerPatchSrc + '\n' + pageSrc + '\n' + userscriptHelper,
    'utf8'
);
console.log(`[build] Userscript généré : userscript/nopreroll.user.js`);

// --- 3. Empaquetage ZIP de l'extension Chrome ---
const distDir = path.join(ROOT, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const zipName = `NoPreroll-chrome-v${VERSION}.zip`;
const zipPath = path.join(distDir, zipName);
if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
}

const extensionFiles = [
    'manifest.json',
    'assets/icons/icon16.png',
    'assets/icons/icon48.png',
    'assets/icons/icon128.png',
    'src/bridge.js',
    'src/worker_patch.js',
    'src/page.js',
    'popup/popup.html',
    'popup/popup.css',
    'popup/popup.js'
];

try {
    execFileSync('zip', ['-r', zipPath, ...extensionFiles], { cwd: ROOT, stdio: 'inherit' });
    console.log(`[build] Extension Chrome packagée : dist/${zipName}`);
} catch (err) {
    // Fallback Python zipfile si la commande zip n'est pas installée
    execFileSync(
        'python3',
        [
            '-c',
            `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as zf:
    for f in sys.argv[2:]:
        zf.write(f, f)`,
            zipPath,
            ...extensionFiles
        ],
        { cwd: ROOT, stdio: 'inherit' }
    );
    console.log(`[build] Extension Chrome packagée (via python3) : dist/${zipName}`);
}
