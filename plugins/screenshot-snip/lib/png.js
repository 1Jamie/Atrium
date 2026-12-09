'use strict';

const zlib = require('zlib');
const decodeJpeg = require('./jpeg_decoder');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Encode tightly-packed top-down RGBA8 buffer to PNG bytes.
 */
function rgbaToPng(rgba, width, height) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const rowBytes = w * 4;
  if (!Buffer.isBuffer(rgba) || rgba.length < rowBytes * h) {
    throw new Error(`rgbaToPng: buffer too small (${rgba?.length || 0} < ${rowBytes * h})`);
  }

  const raw = Buffer.allocUnsafe((rowBytes + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const dstOff = y * (rowBytes + 1);
    raw[dstOff] = 0; // filter type 0 (None)
    rgba.copy(raw, dstOff + 1, y * rowBytes, (y + 1) * rowBytes);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Crop a sub-rectangle from a tightly-packed RGBA8 buffer.
 */
function cropRgba(rgba, srcWidth, srcHeight, rect) {
  const sw = Math.max(1, Math.floor(srcWidth));
  const sh = Math.max(1, Math.floor(srcHeight));
  const x = Math.max(0, Math.min(sw - 1, Math.floor(rect.x || 0)));
  const y = Math.max(0, Math.min(sh - 1, Math.floor(rect.y || 0)));
  const w = Math.max(1, Math.min(sw - x, Math.floor(rect.width || sw)));
  const h = Math.max(1, Math.min(sh - y, Math.floor(rect.height || sh)));

  const out = Buffer.allocUnsafe(w * h * 4);
  const srcStride = sw * 4;
  const dstStride = w * 4;
  for (let row = 0; row < h; row += 1) {
    const srcStart = (y + row) * srcStride + x * 4;
    rgba.copy(out, row * dstStride, srcStart, srcStart + dstStride);
  }
  return { data: out, width: w, height: h };
}

function jpegToRgba(jpegBuffer) {
  const decoded = decodeJpeg(jpegBuffer, { useTArray: true, formatAsRGBA: true });
  return {
    data: Buffer.from(decoded.data),
    width: decoded.width,
    height: decoded.height,
  };
}

/**
 * Decode JPEG bytes into PNG bytes for Wayland image/png clipboard paste.
 */
function jpegToPng(jpegBuffer) {
  const decoded = jpegToRgba(jpegBuffer);
  return {
    png: rgbaToPng(decoded.data, decoded.width, decoded.height),
    width: decoded.width,
    height: decoded.height,
  };
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode an 8-bit RGB/RGBA non-interlaced PNG buffer back into RGBA8.
 */
function pngToRgba(pngBuffer) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 33) {
    throw new Error('pngToRgba: invalid PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts = [];
  while (off + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(off);
    const type = pngBuffer.subarray(off + 4, off + 8).toString('ascii');
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuffer.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      colorType = pngBuffer[dataStart + 9];
    } else if (type === 'IDAT') {
      idatParts.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  const bpp = colorType === 2 ? 3 : 4;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const recon = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[srcRow + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[dstRow - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[dstRow - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      recon[dstRow + x] = out;
    }
  }
  if (bpp === 4) return { data: recon, width, height };
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { data: rgba, width, height };
}

function downscaleRgba(rgba, srcWidth, srcHeight, maxWidth = 320) {
  const sw = Math.max(1, Math.floor(srcWidth));
  const sh = Math.max(1, Math.floor(srcHeight));
  if (sw <= maxWidth) {
    return { data: rgba, width: sw, height: sh };
  }
  const dw = Math.max(1, Math.floor(maxWidth));
  const dh = Math.max(1, Math.round((sh * dw) / sw));
  const out = Buffer.allocUnsafe(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / dh));
    const srcRow = sy * sw * 4;
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x += 1) {
      const sx = Math.min(sw - 1, Math.floor((x * sw) / dw));
      const si = srcRow + sx * 4;
      const di = dstRow + x * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = rgba[si + 3];
    }
  }
  return { data: out, width: dw, height: dh };
}

function rgbaToDataUrl(rgba, width, height) {
  const png = rgbaToPng(rgba, width, height);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function makeThumbnailDataUrl(rgba, width, height, maxWidth = 320) {
  const small = downscaleRgba(rgba, width, height, maxWidth);
  return rgbaToDataUrl(small.data, small.width, small.height);
}

module.exports = {
  rgbaToPng,
  cropRgba,
  jpegToRgba,
  jpegToPng,
  pngToRgba,
  downscaleRgba,
  rgbaToDataUrl,
  makeThumbnailDataUrl,
};
