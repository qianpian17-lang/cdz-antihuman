const fs = require('node:fs');
const path = require('node:path');
const ResEdit = require('resedit');

async function afterPack(context) {
  if (!context || context.electronPlatformName !== 'win32') {
    return;
  }

  const productFilename = context?.packager?.appInfo?.productFilename || 'CDZ antihuman';
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const icoPath = path.resolve(__dirname, '..', 'assets', 'icon.ico');

  if (!fs.existsSync(exePath)) {
    throw new Error(`[afterPack] Executable not found: ${exePath}`);
  }
  if (!fs.existsSync(icoPath)) {
    throw new Error(`[afterPack] Icon file not found: ${icoPath}`);
  }

  const exeBuf = fs.readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(exeBuf, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const targetGroup = iconGroups[0] || { id: 1, lang: 1033 };
  const targetId = targetGroup.id ?? 1;
  const targetLang = targetGroup.lang ?? 1033;

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    targetId,
    targetLang,
    iconFile.icons.map((item) => item.data)
  );

  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  fs.writeFileSync(exePath, outBuf);

  console.log(
    `[afterPack] Embedded ${iconFile.icons.length} icons into ${path.basename(exePath)} (group=${targetId}, lang=${targetLang})`
  );

  const runtimePcIde = path.join(context.appOutDir, 'resources', 'runtime', 'pc-ide');
  const wsPkg = path.join(runtimePcIde, 'node_modules', 'ws', 'package.json');
  if (!fs.existsSync(wsPkg)) {
    throw new Error(`[afterPack] Missing required dependency in packaged runtime: ${wsPkg}`);
  }
  for (const forbidden of ['data', 'scripts']) {
    const forbiddenPath = path.join(runtimePcIde, forbidden);
    if (fs.existsSync(forbiddenPath)) {
      throw new Error(`[afterPack] Forbidden directory leaked into packaged runtime: ${forbiddenPath}`);
    }
  }
  console.log('[afterPack] Verified runtime/pc-ide/node_modules/ws present and data/scripts excluded');
}

module.exports = afterPack;
