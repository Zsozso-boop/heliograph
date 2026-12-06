// @ts-check
/**
 * Minimal PNG decoder (8-bit, non-interlaced; grey, RGB, palette, grey+alpha, RGBA).
 *
 * Why: elevation tiles encode heights in RGB values. Reading them back through a
 * <canvas> is unreliable because browsers with anti-fingerprinting protection
 * (Safari 17+ / iOS, Brave, Firefox resistFingerprinting) add random noise to
 * getImageData(). One unit of noise in the red channel = 256 m of terrain error.
 * Decoding the PNG bytes directly gives exact values on every browser.
 */

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export const canDecodePNG = () => typeof DecompressionStream !== 'undefined';

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * @param {ArrayBuffer} buffer
 * @returns {Promise<{width:number,height:number,colorType:number,channels:number,palette:Uint8Array|null,data:Uint8Array}>}
 */
export async function decodePNG(buffer) {
  const u8 = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  for (let i = 0; i < 8; i++) if (u8[i] !== SIG[i]) throw new Error('Not a PNG');
  let pos = 8, width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  /** @type {Uint8Array|null} */ let palette = null;
  const idat = [];
  let idatLen = 0;
  while (pos + 8 <= u8.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    const start = pos + 8;
    if (type === 'IHDR') {
      width = dv.getUint32(start); height = dv.getUint32(start + 4);
      depth = u8[start + 8]; colorType = u8[start + 9]; interlace = u8[start + 12];
    } else if (type === 'PLTE') palette = u8.slice(start, start + len);
    else if (type === 'IDAT') { idat.push(u8.subarray(start, start + len)); idatLen += len; }
    else if (type === 'IEND') break;
    pos = start + len + 4; // data + CRC
  }
  if (depth !== 8) throw new Error(`Unsupported PNG bit depth ${depth}`);
  if (interlace) throw new Error('Interlaced PNG not supported');
  const ch = CHANNELS[colorType];
  if (!ch) throw new Error(`Unsupported PNG colour type ${colorType}`);
  const comp = new Uint8Array(idatLen);
  let o = 0;
  for (const part of idat) { comp.set(part, o); o += part.length; }
  const raw = await inflate(comp);

  const stride = width * ch;
  const out = new Uint8Array(height * stride);
  let ri = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[ri++];
    const row = y * stride, prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[ri++];
      const a = x >= ch ? out[row + x - ch] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= ch && y > 0 ? out[prev + x - ch] : 0;
      let r;
      switch (filter) {
        case 0: r = v; break;
        case 1: r = v + a; break;
        case 2: r = v + b; break;
        case 3: r = v + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error(`Bad PNG filter ${filter}`);
      }
      out[row + x] = r & 255;
    }
  }
  return { width, height, colorType, channels: ch, palette, data: out };
}

/** Decode a Terrarium-encoded PNG to metres: (R·256 + G + B/256) − 32768. */
export async function decodeTerrarium(buffer) {
  const img = await decodePNG(buffer);
  const n = img.width * img.height;
  const h = new Float32Array(n);
  const d = img.data, ch = img.channels;
  if (img.colorType === 3) {
    const pal = /** @type {Uint8Array} */ (img.palette);
    for (let i = 0; i < n; i++) { const k = d[i] * 3; h[i] = pal[k] * 256 + pal[k + 1] + pal[k + 2] / 256 - 32768; }
  } else if (ch >= 3) {
    for (let i = 0, j = 0; i < n; i++, j += ch) h[i] = d[j] * 256 + d[j + 1] + d[j + 2] / 256 - 32768;
  } else {
    throw new Error('Unexpected grey PNG for Terrarium tile');
  }
  return { width: img.width, height: img.height, heights: h };
}
