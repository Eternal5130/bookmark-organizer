// 生成扩展图标。Chrome/Edge 的 manifest 只认 PNG，不支持 SVG，所以这里直接
// 手写一个最小的 PNG 编码器——Node 自带 zlib，不需要任何依赖。
//
// 跑 `npm run icons` 重新生成 icons/ 下的四个尺寸。改颜色或形状就改下面的
// PALETTE 和 drawSample()，不用去找图形工具。
//
// 图案：圆角方块底 + 白色书签缎带，缎带底部有个 V 形缺口。

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PALETTE = {
  // 和界面主色 --primary 一致。
  background: [23, 107, 91],
  ribbon: [255, 255, 255]
};

const SIZES = [16, 32, 48, 128];
// 每个像素取 4x4 个样本再平均，等价于一次超采样抗锯齿。16px 下差别很明显。
const SUPERSAMPLE = 4;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

function encodePng(size, rgba) {
  const stride = size * 4;
  // 每行前面加一个 filter 字节，这里一律用 0（不过滤）——图形很简单，
  // 压出来已经只有几百字节，没必要为了再省几十字节去实现其他 filter。
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 每通道 8 位
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

// 坐标一律用 0..1 的归一化单位，这样同一份形状描述适用于所有尺寸。
const CORNER_RADIUS = 0.22;
const RIBBON = { left: 0.31, right: 0.69, top: 0.2, bottom: 0.82, notch: 0.19 };

function insideRoundedSquare(x, y) {
  // 把点朝内圈的矩形夹一下，再看离夹完的位置有多远——四个角自然就是圆的。
  const cx = Math.min(Math.max(x, CORNER_RADIUS), 1 - CORNER_RADIUS);
  const cy = Math.min(Math.max(y, CORNER_RADIUS), 1 - CORNER_RADIUS);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= CORNER_RADIUS * CORNER_RADIUS;
}

function insideRibbon(x, y) {
  const { left, right, top, bottom, notch } = RIBBON;
  if (x < left || x > right || y < top || y > bottom) {
    return false;
  }
  // 底部的 V 形缺口：中间挖得最深，越靠两侧越浅，到边缘正好归零。
  const half = (right - left) / 2;
  const center = (left + right) / 2;
  const notchTop = bottom - notch * (1 - Math.abs(x - center) / half);
  return y <= notchTop;
}

function drawSample(x, y) {
  if (insideRibbon(x, y)) {
    return PALETTE.ribbon;
  }
  if (insideRoundedSquare(x, y)) {
    return PALETTE.background;
  }
  return null;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const step = 1 / (size * SUPERSAMPLE);

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      // 用预乘 alpha 累加，免得半透明边缘把背景色往黑里拉。
      let r = 0;
      let g = 0;
      let b = 0;
      let hits = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const x = (px * SUPERSAMPLE + sx + 0.5) * step;
          const y = (py * SUPERSAMPLE + sy + 0.5) * step;
          const color = drawSample(x, y);
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            hits += 1;
          }
        }
      }

      const total = SUPERSAMPLE * SUPERSAMPLE;
      const offset = (py * size + px) * 4;
      if (hits === 0) {
        continue; // 全透明，Buffer 已经是 0
      }
      rgba[offset] = Math.round(r / hits);
      rgba[offset + 1] = Math.round(g / hits);
      rgba[offset + 2] = Math.round(b / hits);
      rgba[offset + 3] = Math.round((hits / total) * 255);
    }
  }
  return encodePng(size, rgba);
}

const outputDir = join(dirname(fileURLToPath(import.meta.url)), "..", "icons");
mkdirSync(outputDir, { recursive: true });

for (const size of SIZES) {
  const file = join(outputDir, `icon${size}.png`);
  const png = renderIcon(size);
  writeFileSync(file, png);
  console.log(`icons/icon${size}.png  ${png.length} bytes`);
}
