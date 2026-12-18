import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const iconsDir = path.join(root, 'src-tauri', 'icons');
mkdirSync(iconsDir, { recursive: true });

// Clean vector icon for Nyoru Studio (soft pink/violet layered card motif)
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1e1b2e"/>
      <stop offset="55%" stop-color="#2c2240"/>
      <stop offset="100%" stop-color="#3b2248"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ff8ec6"/>
      <stop offset="100%" stop-color="#c084fc"/>
    </linearGradient>
    <linearGradient id="accentSoft" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#fbcfe8" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#e9d5ff" stop-opacity="0.95"/>
    </linearGradient>
  </defs>
  <rect x="24" y="24" width="464" height="464" rx="112" fill="url(#bg)"/>
  <rect x="24" y="24" width="464" height="464" rx="112" fill="none" stroke="url(#accent)" stroke-width="14" stroke-opacity="0.75"/>
  <!-- Cat ears silhouette badge -->
  <path d="M138 205 L162 112 L222 162 Q256 150 290 162 L350 112 L374 205 Z" fill="url(#accent)" fill-opacity="0.28"/>
  <!-- Layered studio diamond cards (Layers2 motif) -->
  <path d="M256 144 L388 214 L256 284 L124 214 Z" fill="url(#accent)"/>
  <path d="M124 268 L256 338 L388 268" fill="none" stroke="url(#accentSoft)" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M124 322 L256 392 L388 322" fill="none" stroke="url(#accent)" stroke-width="26" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="0.85"/>
  <!-- Sparkle -->
  <path d="M382 116 L390 138 L412 146 L390 154 L382 176 L374 154 L352 146 L374 138 Z" fill="#ffd6ec"/>
</svg>`;

const svgBuf = Buffer.from(svg, 'utf8');

async function renderPng(size) {
  return sharp(svgBuf).resize(size, size).png({ compressionLevel: 9 }).toBuffer();
}

function buildIco(entries) {
  // Standard Windows ICO with embedded PNG images (supported since Vista and by Rust/Tauri rc.exe)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, data } of entries) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // color count
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bit count
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    dirEntries.push(entry);
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map(e => e.data)]);
}

const [p16, p32, p48, p64, p128, p256] = await Promise.all([16, 32, 48, 64, 128, 256].map(renderPng));

writeFileSync(path.join(iconsDir, '32x32.png'), p32);
writeFileSync(path.join(iconsDir, '128x128.png'), p128);
writeFileSync(path.join(iconsDir, '128x128@2x.png'), p256);
writeFileSync(path.join(iconsDir, 'icon.png'), p256);
writeFileSync(
  path.join(iconsDir, 'icon.ico'),
  buildIco([
    { size: 16, data: p16 },
    { size: 32, data: p32 },
    { size: 48, data: p48 },
    { size: 64, data: p64 },
    { size: 128, data: p128 },
    { size: 256, data: p256 },
  ]),
);

console.log('Generated Tauri icons in', iconsDir);
