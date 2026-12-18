// Build the logo, favicon and home-screen icons from one drawing: a train
// seen from the front inside a magnifying glass, in the page accent colour.
//
//   node scripts/build-icons.mjs
//
// Writes public/logo.svg, public/favicon.svg, the PNG favicons and the PNG
// app icons in public/icons/. The PNGs are rendered with the Playwright Chromium the
// end-to-end tests use. The same drawing is inline in public/index.html
// (class brand-logo); update it there too if the drawing changes.
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const BLUE='#2866a9';

// The drawing in a 64×64 box. Window and headlights are holes, so whatever is
// behind the logo shows through. `id` keeps mask ids unique per document.
export function logoGroup(colour, id='logo') {
  return `<defs><mask id="${id}-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">`+
    `<rect width="64" height="64" fill="#fff"/><rect x="22.4" y="19.4" width="12" height="6.5" rx="1.6" fill="#000"/>`+
    `<circle cx="24" cy="31" r="1.7" fill="#000"/><circle cx="32.8" cy="31" r="1.7" fill="#000"/></mask></defs>`+
    `<g fill="none" stroke="${colour}" stroke-linecap="round">`+
    `<circle cx="28.4" cy="28.4" r="19" stroke-width="5.5"/>`+
    `<path d="M42.9 42.9 53.4 53.4" stroke-width="8"/>`+
    `<path d="M24.4 14.9h8a5 5 0 0 1 5 5v11.5a4 4 0 0 1-4 4h-10a4 4 0 0 1-4-4V19.9a5 5 0 0 1 5-5Z" fill="${colour}" stroke="none" mask="url(#${id}-cut)"/>`+
    `<path d="m22.9 35.4-3 5.5M33.9 35.4l3 5.5" stroke-width="3"/></g>`;
}

// White logo on a blue square. `share` is how much of the square the 64-unit
// drawing fills; maskable icons need room for the platform's crop.
function iconSvg(size, share, radius=0) {
  const scale=size*share/64, offset=(size-64*scale)/2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`+
    `<rect width="${size}" height="${size}" rx="${radius}" fill="${BLUE}"/>`+
    `<g transform="translate(${offset} ${offset}) scale(${scale})">${logoGroup('#fff','icon')}</g></svg>`;
}

const logo=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Togoversikt"><title>Togoversikt</title>${logoGroup(BLUE)}</svg>\n`;
const favicon=`${iconSvg(64,0.86,14).replace('<svg ','<svg role="img" aria-label="Togoversikt" ')}\n`;

await mkdir('public/icons',{recursive:true});
await writeFile('public/logo.svg',logo);
await writeFile('public/favicon.svg',favicon);

const pngs=[
  // PNG copies of favicon.svg. Search engines such as Google want a square
  // favicon whose size is a multiple of 48 px; the corners stay transparent.
  {file:'public/icons/favicon-48.png',size:48,share:0.86,radius:48*14/64,transparent:true},
  {file:'public/icons/favicon-96.png',size:96,share:0.86,radius:96*14/64,transparent:true},
  // iOS crops to rounded corners itself and wants a square, opaque image.
  {file:'public/icons/apple-touch-icon.png',size:180,share:0.72},
  {file:'public/icons/icon-192.png',size:192,share:0.72},
  {file:'public/icons/icon-512.png',size:512,share:0.72},
  // Android may crop to a circle: keep the drawing inside the 80 % safe zone.
  {file:'public/icons/icon-maskable-512.png',size:512,share:0.58},
];
const browser=await chromium.launch();
try {
  for(const {file,size,share,radius=0,transparent=false} of pngs) {
    const page=await browser.newPage({viewport:{width:size,height:size},deviceScaleFactor:1});
    await page.setContent(`<html><body style="margin:0;background:transparent">${iconSvg(size,share,radius)}</body></html>`);
    await page.screenshot({path:file,omitBackground:transparent,clip:{x:0,y:0,width:size,height:size}});
    await page.close();
  }
} finally {
  await browser.close();
}
console.log('Lagret logo.svg, favicon.svg, PNG-favikonene og appikonene i public/icons/.');
