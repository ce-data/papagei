// Renders the ce-data branding for the setup wizard into installer/images/ (the PNGs are committed; run again
// after a logo change):  npx electron installer/make-images.cjs
// - wizard-<light|dark>-<pct>.png: the large image of the welcome and finish pages (164x314 at 100 % DPI):
//   transparent, a purple-to-teal stripe on the left, the parrot and the ce-data logo.
// - small-<pct>.png: the parrot for the header of the other pages (58x58 at 100 % DPI).
// Inno Setup picks the size that fits the screen's DPI.
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(__dirname, 'images');
const uri = (file, type) => `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
const ICON = uri(path.join(root, 'assets', 'icon.png'), 'image/png');
const LOGOS = {
  light: uri(path.join(__dirname, 'brand', 'logo-vert.svg'), 'image/svg+xml'),
  dark: uri(path.join(root, 'assets', 'logo-nav-dark.svg'), 'image/svg+xml'),
};
const SCALES = [100, 125, 150, 175, 200, 250, 300];
const page = (body) => `<!doctype html><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}
body{display:flex}img{display:block}</style>${body}`;
const wizard = (mode) => page(`<div style="width:3.5%;background:linear-gradient(#440e64,#018387)"></div>
<div style="flex:1;position:relative">
<img src="${ICON}" style="position:absolute;left:19%;width:62%;top:13%">
<img src="${LOGOS[mode]}" style="position:absolute;bottom:11%;${mode === 'light' ? 'left:15%;width:70%' : 'left:10%;width:80%'}"></div>`);
const small = () => page(`<img src="${ICON}" style="width:100%;height:100%">`);

async function render(html, width, height, file) {
  const win = new BrowserWindow({ show: false, width, height, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  // through a file: the page with its inlined images is too long for a data: address
  const tmp = path.join(app.getPath('temp'), `papagei-setup-image-${process.pid}.html`);
  fs.writeFileSync(tmp, html);
  await win.loadFile(tmp);
  fs.rmSync(tmp, { force: true });
  await new Promise((r) => setTimeout(r, 300));
  let image = await win.webContents.capturePage();
  const size = image.getSize();
  if (size.width !== width || size.height !== height) image = image.resize({ width, height, quality: 'best' });
  fs.writeFileSync(path.join(out, file), image.toPNG());
  win.destroy();
}

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {}); // stay alive between two images
app.whenReady().then(async () => {
  try {
  fs.mkdirSync(out, { recursive: true });
  for (const pct of SCALES) {
    const px = (n) => Math.round((n * pct) / 100);
    for (const mode of ['light', 'dark']) await render(wizard(mode), px(164), px(314), `wizard-${mode}-${pct}.png`);
    await render(small(), px(58), px(58), `small-${pct}.png`);
  }
  console.log(`images in ${out}`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
  app.quit();
});
