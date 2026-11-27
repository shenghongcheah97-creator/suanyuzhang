// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// zip.js —— 不压缩的 ZIP 打包/解包（照片本来就是 JPEG，压缩没用）
// 打包时每张照片各自成为一个小 Blob 块，不拼成大字符串，手机不会爆内存

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: (Math.max(d.getFullYear() - 1980, 0) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export class ZipWriter {
  constructor() {
    this.parts = [];
    this.central = [];
    this.offset = 0;
    this.count = 0;
  }

  // name：文件名（支持中文）；u8：Uint8Array 内容
  add(name, u8, when = new Date()) {
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(u8);
    const { time, date } = dosTime(when);

    const lh = new DataView(new ArrayBuffer(30)); // 本地文件头
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // 文件名是 UTF-8
    lh.setUint16(8, 0, true); // 0 = 不压缩
    lh.setUint16(10, time, true);
    lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, u8.length, true);
    lh.setUint32(22, u8.length, true);
    lh.setUint16(26, nameBytes.length, true);
    lh.setUint16(28, 0, true);
    this.parts.push(lh.buffer, nameBytes, new Blob([u8]));

    const ch = new DataView(new ArrayBuffer(46)); // 中央目录
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, time, true);
    ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, u8.length, true);
    ch.setUint32(24, u8.length, true);
    ch.setUint16(28, nameBytes.length, true);
    // 30~41：额外字段、注释、磁盘号、属性，全部为 0
    ch.setUint32(42, this.offset, true);
    this.central.push(ch.buffer, nameBytes);

    this.offset += 30 + nameBytes.length + u8.length;
    this.count++;
  }

  finish() {
    const cdSize = this.central.reduce((s, p) => s + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.count, true);
    end.setUint16(10, this.count, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, this.offset, true);
    return new Blob([...this.parts, ...this.central, end.buffer], { type: 'application/zip' });
  }
}

// 解包：返回 [{ name, data: Uint8Array }]；只认不压缩的文件，校验 CRC
export function readZip(buf) {
  const u8 = new Uint8Array(buf);
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 ZIP 文件');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let k = 0; k < count; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP 目录损坏');
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const size = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true);
    const elen = v.getUint16(p + 30, true);
    const clen = v.getUint16(p + 32, true);
    const off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    if (method !== 0) continue; // 不是我们打的包，跳过压缩过的文件
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const data = u8.subarray(start, start + size);
    if (crc32(data) !== crc) throw new Error('ZIP 内容损坏');
    out.push({ name, data });
  }
  return out;
}
