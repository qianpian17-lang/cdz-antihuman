const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ResEdit = require('resedit');

const USER_BRAND_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect width="512" height="512" rx="115" fill="#18191B" />
  <g transform="translate(139, 74) scale(0.78)" fill="#566E30">
    <path d="M 0 7
             Q 0 0, 7 0
             L 172 0
             C 245 0, 300 48, 300 112
             C 300 132, 292 150, 276 162
             L 65.33 320
             L 28 320
             C 11 320, 0 306, 0 286
             C 0 268, 5 256.5, 16 246
             L 174 96
             L 7 96
             Q 0 96, 0 89
             Z" />
    <path d="M 123.33 320
             L 293 320
             Q 300 320, 300 313
             L 300 187.5
             Z" />
  </g>
  <text x="256" y="404" dx="3" font-family="-apple-system, BlinkMacSystemFont, &#39;Segoe UI&#39;, Roboto, Helvetica, Arial, sans-serif" font-size="48" font-weight="900" fill="#FFFFFF" text-anchor="middle" letter-spacing="6">CDZ</text>
  <text x="256" y="440" dx="5" font-family="-apple-system, BlinkMacSystemFont, &#39;Segoe UI&#39;, Roboto, Helvetica, Arial, sans-serif" font-size="14" font-weight="800" fill="#566E30" text-anchor="middle" letter-spacing="10">ANTIHUMAN</text>
</svg>
`;

function buildQianXiangSvg() {
  return USER_BRAND_SVG;
}

function packPngsToIco(entries) {
  const count = entries.length;
  const headerSize = 6;
  const dirSize = 16 * count;
  let offset = headerSize + dirSize;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(count, 4);

  const dirBuffers = [];
  const dataBuffers = [];

  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir.writeUInt8(size >= 256 ? 0 : size, 0);
    dir.writeUInt8(size >= 256 ? 0 : size, 1);
    dir.writeUInt8(0, 2); // ColorCount
    dir.writeUInt8(0, 3); // Reserved
    dir.writeUInt16LE(1, 4); // Planes
    dir.writeUInt16LE(32, 6); // BitCount
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirBuffers.push(dir);
    dataBuffers.push(png);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...dataBuffers]);
}

async function renderSvgToPng(win, svgText, size) {
  const renderSize = size < 64 ? size * 4 : size;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}svg{display:block;width:${renderSize}px;height:${renderSize}px;}</style></head><body>${svgText}</body></html>`;
  win.setContentSize(renderSize, renderSize);
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  await win.loadURL(dataUrl);
  let nativeImg = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise((r) => setTimeout(r, 140 + attempt * 80));
    const candidate = await win.webContents.capturePage({ x: 0, y: 0, width: renderSize, height: renderSize });
    if (candidate && !candidate.isEmpty() && candidate.toBitmap().length === renderSize * renderSize * 4) {
      nativeImg = candidate;
      break;
    }
  }
  if (!nativeImg) {
    throw new Error(`Failed to capture transparent PNG for size=${size}`);
  }
  const finalImg = renderSize !== size
    ? nativeImg.resize({ width: size, height: size, quality: 'best' })
    : nativeImg;
  const bitmap = finalImg.toBitmap();
  const cornerAlpha = bitmap.length >= 4 ? bitmap[3] : -1;
  const png = finalImg.toPNG();
  if (png.length < 100 || cornerAlpha < 0 || cornerAlpha > 20) {
    throw new Error(`Invalid PNG output for size=${size}: bytes=${png.length}, cornerAlpha=${cornerAlpha}`);
  }
  return { png, cornerAlpha };
}

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  try {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const desktopAssets = path.join(repoRoot, 'desktop-electron', 'assets');
    const webIcons = path.join(repoRoot, 'pc-ide', 'web', 'assets', 'icons');
    fs.mkdirSync(desktopAssets, { recursive: true });
    fs.mkdirSync(webIcons, { recursive: true });

    const fullSvg = buildQianXiangSvg();
    const smallSvg = buildQianXiangSvg();

    fs.writeFileSync(path.join(desktopAssets, 'icon.svg'), fullSvg, 'utf8');
    fs.writeFileSync(path.join(webIcons, 'qianxiang.svg'), smallSvg, 'utf8');

    const win = new BrowserWindow({
      width: 512,
      height: 512,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      useContentSize: true,
      webPreferences: {
        offscreen: true
      }
    });

    const icoSizes = [16, 24, 32, 48, 64, 128, 256];
    const icoEntries = [];
    const alphas = {};
    let png256 = null;

    for (const size of icoSizes) {
      const svg = size <= 32 ? smallSvg : fullSvg;
      const { png, cornerAlpha } = await renderSvgToPng(win, svg, size);
      alphas[size] = cornerAlpha;
      icoEntries.push({ size, png });
      if (size === 256) png256 = png;
    }

    const { png: png512, cornerAlpha: alpha512 } = await renderSvgToPng(win, fullSvg, 512);
    alphas[512] = alpha512;

    const icoBuffer = packPngsToIco(icoEntries);
    const icoPath = path.join(desktopAssets, 'icon.ico');
    const iconPngPath = path.join(desktopAssets, 'icon.png');
    const assistantPngPath = path.join(webIcons, 'assistant.png');

    fs.writeFileSync(iconPngPath, png512);
    fs.writeFileSync(assistantPngPath, png256);
    fs.writeFileSync(icoPath, icoBuffer);

    const parsedIco = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
    console.log(JSON.stringify({
      ok: true,
      icoCount: parsedIco.icons.length,
      icoSizes: parsedIco.icons.map((i) => `${i.width}x${i.height}`),
      cornerAlphas: alphas,
      files: {
        iconSvg: path.join(desktopAssets, 'icon.svg'),
        iconPng: iconPngPath,
        iconIco: icoPath,
        qianxiangSvg: path.join(webIcons, 'qianxiang.svg'),
        assistantPng: assistantPngPath
      }
    }, null, 2));

    win.destroy();
    app.quit();
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
});
