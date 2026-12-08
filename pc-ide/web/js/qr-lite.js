/**
 * Zero-dependency ISO/IEC 18004 QR Code (ECC Level L, Byte mode, Versions 1-8) SVG generator.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function computeRsEcc(data, ecLen) {
  const gen = buildRsGenerator(ecLen);
  const work = new Uint8Array(data.length + ecLen);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = work[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j += 1) {
        work[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return work.slice(data.length);
}

// Level L specs up to Version 8 (up to 192 UTF-8 bytes)
const QR_SPECS_L = [
  null,
  { ver: 1, dataBytes: 19, ecPerBlock: 7, blocks: 1, align: [] },
  { ver: 2, dataBytes: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { ver: 3, dataBytes: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { ver: 4, dataBytes: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { ver: 5, dataBytes: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { ver: 6, dataBytes: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
  { ver: 7, dataBytes: 156, ecPerBlock: 20, blocks: 2, align: [6, 22, 38] },
  { ver: 8, dataBytes: 194, ecPerBlock: 24, blocks: 2, align: [6, 24, 42] }
];

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

function computeFormatBits(maskIdx) {
  // ECC Level L = 01 (bits 01 << 3 | mask)
  const data = (0b01 << 3) | (maskIdx & 7);
  let d = data << 10;
  for (let i = 4; i >= 0; i -= 1) {
    if (d & (1 << (i + 10))) d ^= 0x537 << i;
  }
  return ((data << 10) | d) ^ 0x5412;
}

function computeVersionBits(ver) {
  let d = ver << 12;
  for (let i = 5; i >= 0; i -= 1) {
    if (d & (1 << (i + 12))) d ^= 0x1f25 << i;
  }
  return (ver << 12) | d;
}

function encodeCodewords(bytes) {
  const spec = QR_SPECS_L.find((s) => s && bytes.length + 2 <= s.dataBytes) || QR_SPECS_L[QR_SPECS_L.length - 1];
  const payload = bytes.slice(0, Math.max(1, spec.dataBytes - 2));

  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(payload.length, 8); // Versions 1-8 always use 8-bit count
  for (const b of payload) pushBits(b, 8);

  const maxBits = spec.dataBytes * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(spec.dataBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length && byteIdx < spec.dataBytes; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j];
    dataWords[byteIdx++] = v;
  }
  const padBytes = [0xec, 0x11];
  for (let p = 0; byteIdx < spec.dataBytes; p += 1) {
    dataWords[byteIdx++] = padBytes[p % 2];
  }

  const blockDataLen = Math.floor(spec.dataBytes / spec.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b += 1) {
    const slice = dataWords.slice(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(computeRsEcc(slice, spec.ecPerBlock));
  }

  const out = [];
  for (let i = 0; i < blockDataLen; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) out.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) out.push(ecBlocks[b][i]);
  }
  return { spec, codewords: out };
}

function createMatrixSkeleton(spec) {
  const size = 21 + 4 * (spec.ver - 1);
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inBorder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isDark =
          inBorder &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setModule(r, c, isDark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (!reserved[6][i]) setModule(6, i, i % 2 === 0);
    if (!reserved[i][6]) setModule(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.align;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue;
      }
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const isDark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setModule(cr + dr, cc + dc, isDark);
        }
      }
    }
  }

  // Dark module & reserve format info strips
  setModule(4 * spec.ver + 9, 8, true);
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    reserved[8][i] = 1;
    reserved[i][8] = 1;
  }

  // Version info (V7-V8)
  if (spec.ver >= 7) {
    const vbits = computeVersionBits(spec.ver);
    for (let i = 0; i < 18; i += 1) {
      const dark = Boolean((vbits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setModule(a, b, dark);
      setModule(b, a, dark);
    }
  }

  return { size, modules, reserved };
}

function writeDataBits(size, modules, reserved, codewords) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let dirUp = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const r = dirUp ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
    dirUp = !dirUp;
  }
}

function applyMaskAndFormat(size, baseModules, reserved, maskIdx) {
  const mat = baseModules.map((row) => Uint8Array.from(row));
  const maskFn = MASK_FNS[maskIdx];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!reserved[r][c] && maskFn(r, c)) {
        mat[r][c] ^= 1;
      }
    }
  }

  const fmt = computeFormatBits(maskIdx);
  for (let i = 0; i < 15; i += 1) {
    const bit = (fmt >>> i) & 1;
    if (i < 6) mat[8][i] = bit;
    else if (i === 6) mat[8][7] = bit;
    else if (i === 7) mat[8][8] = bit;
    else if (i === 8) mat[7][8] = bit;
    else mat[14 - i][8] = bit;

    if (i < 8) mat[size - 1 - i][8] = bit;
    else mat[8][size - 15 + i] = bit;
  }
  return mat;
}

function scoreMatrix(size, mat) {
  let score = 0;
  for (let r = 0; r < size; r += 1) {
    let runColor = mat[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (mat[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = mat[r][c];
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = mat[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (mat[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = mat[r][c];
        runLen = 1;
      }
    }
  }
  return score;
}

export function buildQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const { spec, codewords } = encodeCodewords(bytes);
  const { size, modules, reserved } = createMatrixSkeleton(spec);
  writeDataBits(size, modules, reserved, codewords);

  let bestMat = null;
  let bestScore = Infinity;
  for (let m = 0; m < MASK_FNS.length; m += 1) {
    const candidate = applyMaskAndFormat(size, modules, reserved, m);
    const s = scoreMatrix(size, candidate);
    if (s < bestScore) {
      bestScore = s;
      bestMat = candidate;
    }
  }
  return { version: spec.ver, size, modules: bestMat };
}

export function renderQrSvg(text, { size = 168, margin = 2, darkColor = '#111827', lightColor = '#ffffff' } = {}) {
  const { size: dim, modules } = buildQrMatrix(text);
  const total = dim + margin * 2;
  const rects = [];
  for (let r = 0; r < dim; r += 1) {
    let c = 0;
    while (c < dim) {
      if (!modules[r][c]) {
        c += 1;
        continue;
      }
      let span = 1;
      while (c + span < dim && modules[r][c + span]) span += 1;
      rects.push(`M${c + margin},${r + margin}h${span}v1h-${span}z`);
      c += span;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${total}" height="${total}" fill="${lightColor}" rx="2"/><path d="${rects.join('')}" fill="${darkColor}"/></svg>`;
}
