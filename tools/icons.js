'use strict';

/**
 * Logonun tek kaynağı. Bütün simge dosyalarını yeniden üretir:
 *   npx electron tools/icons.js
 * Şekil her boy için ayrı hesaplanır; küçük boylarda yarık tam piksele oturur.
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const ASSETS = path.join(__dirname, '..', 'assets');
const COLOR = { left: '#1F7480', right: '#3C97A0', light: '#F6E7BB', off: '#7F9297' };
/** Küçük boylarda yarığın piksel olarak genişliği; ötekilerde 256'da 54. */
const SLOT = { 16: 4, 20: 4, 24: 6, 32: 6, 40: 8, 48: 10 };

/**
 * Kapı: iki yarım ve aralarından geçen ışık. Kapalıyken çeyrek tur dönmüş,
 * yani girilmez işareti olmuş hâlidir.
 */
function logo(size, off = false) {
  const small = size in SLOT;
  const c = size / 2;
  const r = small ? c : c - size / 64;
  const half = (SLOT[size] || size * 54 / 256) / 2;
  const corner = size < 24 ? 0 : size * 10 / 256;
  const y = Math.sqrt((r - corner) ** 2 - (half + corner) ** 2);
  const out = r / (r - corner);
  const x = (half + corner) * out;
  const n = (value) => Number(value.toFixed(2));
  const arc = (radius, sweep, toX, toY) => `A${n(radius)} ${n(radius)} 0 0 ${sweep} ${n(toX)} ${n(toY)}`;
  const leaf = (side, sweep) => `M${n(c + side * half)} ${n(c - y)}${arc(corner, sweep, c + side * x, c - y * out)}${arc(r, sweep, c + side * x, c + y * out)}${arc(corner, sweep, c + side * half, c + y)}Z`;
  const light = `M${n(c - x)} ${n(c - y * out)}${arc(r, 1, c + x, c - y * out)}V${n(c + y * out)}${arc(r, 1, c - x, c + y * out)}Z`;
  const wide = small ? Math.round(size * 0.31) : size * 0.3;
  const body = off
    ? `<path fill="${COLOR.off}" fill-rule="evenodd" d="M${n(c - r)} ${n(c)}${arc(r, 1, c + r, c)}${arc(r, 1, c - r, c)}ZM${n(c - wide)} ${n(c - half)}H${n(c + wide)}V${n(c + half)}H${n(c - wide)}Z"/>`
    : `<path fill="${COLOR.light}" d="${light}"/><path fill="${COLOR.left}" d="${leaf(-1, 0)}"/><path fill="${COLOR.right}" d="${leaf(1, 1)}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${body}</svg>\n`;
}

/** Kurulum penceresinin yan resmi: programın üst şeridindeki kapı ve yol (bkz. renderer/js/gate.js). */
const SIDE = { width: 164, height: 314 };
function sidebar() {
  const shore = 'M-33 -40V47.74A9 9 0 0 1 -37.33 55.44A72 72 0 0 0 -37.33 178.56A9 9 0 0 1 -33 186.26V190A22 22 0 0 1 -55 212H-200';
  const leaf = 'M-13 -51.97A5 5 0 0 0 -19.64 -56.7A60 60 0 0 0 -19.64 56.7A5 5 0 0 0 -13 51.97Z';
  const stop = (offset, color, opacity) => `<stop offset="${offset}" stop-color="${color}" stop-opacity="${opacity}"/>`;
  const coast = [['#E7F1F2', 38], ['#DBECEF', 22], ['#D1E6EC', 10], ['#9AB0AE', 2]].map(([color, width]) => `<path fill="none" stroke="${color}" stroke-width="${width}" d="${shore}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIDE.width}" height="${SIDE.height}">
    <linearGradient id="mouth" x2="0" y2="1">${stop(0, '#FDF6DE', 1)}${stop(0.35, '#FDF6DE', 0.72)}${stop(0.7, '#FDF6DE', 0.26)}${stop(1, '#FDF6DE', 0)}</linearGradient>
    <rect width="100%" height="100%" fill="#F1F6F4"/>
    <g transform="translate(82 30)"><path fill="#FDF6DE" d="M-90 -40H90V178H-90Z"/><path fill="url(#mouth)" d="M-110 178H110V262H-110Z"/>
      ${[1, -1].map((side) => `<g transform="scale(${side} 1)">${coast}<path fill="#DAE6E1" d="${shore}V-40Z"/></g>`).join('')}
      <g transform="translate(0 117)"><path fill="${COLOR.left}" d="${leaf}"/><path fill="${COLOR.right}" transform="scale(-1 1)" d="${leaf}"/></g></g></svg>`;
}

/** Kurulum programı 24 bitlik, alttan yukarı yazılmış BMP ister. */
function bmp({ width, height }, rgba) {
  const row = Math.ceil(width * 3 / 4) * 4;
  const out = Buffer.alloc(54 + row * height);
  out.write('BM');
  out.writeUInt32LE(out.length, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = (y * width + x) * 4;
      const to = 54 + (height - 1 - y) * row + x * 3;
      out[to] = rgba[from + 2]; out[to + 1] = rgba[from + 1]; out[to + 2] = rgba[from];
    }
  }
  return out;
}

/** 256'lık görüntü PNG, küçükler 32 bit bitmap olur; Windows'un beklediği düzen budur. */
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  const bodies = images.map(({ size, png, rgba }) => (size >= 256 ? png : bitmap(size, rgba)));
  let offset = head.length;
  bodies.forEach((body, index) => {
    const at = 6 + 16 * index;
    const { size } = images[index];
    head.writeUInt8(size % 256, at);
    head.writeUInt8(size % 256, at + 1);
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(body.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += body.length;
  });
  return Buffer.concat([head, ...bodies]);
}

function bitmap(size, rgba) {
  const maskRow = Math.ceil(size / 32) * 4;
  const out = Buffer.alloc(40 + size * size * 4 + maskRow * size);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(size, 4);
  out.writeInt32LE(size * 2, 8);
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  out.writeUInt32LE(size * size * 4, 20);
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      const from = (row * size + column) * 4;
      const to = 40 + ((size - 1 - row) * size + column) * 4;
      const alpha = rgba[from + 3];
      out[to] = rgba[from + 2]; out[to + 1] = rgba[from + 1]; out[to + 2] = rgba[from]; out[to + 3] = alpha;
      if (!alpha) out[40 + size * size * 4 + (size - 1 - row) * maskRow + (column >> 3)] |= 0x80 >> (column & 7);
    }
  }
  return out;
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<canvas></canvas>');
  const draw = (svg, width, height) => win.webContents.executeJavaScript(`(async () => {
    const image = new Image(); image.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}'; await image.decode();
    const canvas = document.querySelector('canvas'); canvas.width = ${width}; canvas.height = ${height};
    const context = canvas.getContext('2d', { willReadFrequently: true }); context.drawImage(image, 0, 0);
    return { png: canvas.toDataURL('image/png').split(',')[1], rgba: [...context.getImageData(0, 0, ${width}, ${height}).data] };
  })()`);
  const paint = async (size, off) => {
    const { png, rgba } = await draw(logo(size, off), size, size);
    return { size, png: Buffer.from(png, 'base64'), rgba };
  };
  const all = async (sizes, off) => { const out = []; for (const size of sizes) out.push(await paint(size, off)); return out; };

  fs.mkdirSync(ASSETS, { recursive: true });
  fs.writeFileSync(path.join(ASSETS, 'logo.svg'), logo(256));
  fs.writeFileSync(path.join(ASSETS, '..', 'docs', 'logo.svg'), logo(256));   // tanıtım sayfası
  fs.writeFileSync(path.join(ASSETS, 'icon.ico'), ico(await all([16, 20, 24, 32, 40, 48, 64, 128, 256])));
  fs.writeFileSync(path.join(ASSETS, 'tray-on.ico'), ico(await all([16, 20, 24, 32, 40, 48])));
  fs.writeFileSync(path.join(ASSETS, 'tray-off.ico'), ico(await all([16, 20, 24, 32, 40, 48], true)));
  const { rgba } = await draw(sidebar(), SIDE.width, SIDE.height);
  fs.writeFileSync(path.join(ASSETS, '..', 'build', 'installerSidebar.bmp'), bmp(SIDE, rgba));
  console.log(fs.readdirSync(ASSETS).join(', '));
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
