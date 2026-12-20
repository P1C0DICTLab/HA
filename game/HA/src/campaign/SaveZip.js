const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') return { method: 0, data: bytes };
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return { method: 8, data: new Uint8Array(await new Response(stream).arrayBuffer()) };
  } catch {
    return { method: 0, data: bytes };
  }
}

async function inflateRaw(bytes, method) {
  if (method === 0) return bytes;
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持 ZIP 解压');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function u16(v) { return new Uint8Array([v & 255, (v >>> 8) & 255]); }
function u32(v) { return new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]); }
function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export async function createZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const raw = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
    const packed = await deflateRaw(raw);
    const crc = crc32(raw);
    const local = concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(packed.method), u16(0), u16(0),
      u32(crc), u32(packed.data.length), u32(raw.length), u16(name.length), u16(0),
      name, packed.data
    ]);
    locals.push(local);
    centrals.push(concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(packed.method), u16(0), u16(0),
      u32(crc), u32(packed.data.length), u32(raw.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), name
    ]));
    offset += local.length;
  }
  const central = concat(centrals);
  const end = concat([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(central.length), u32(offset), u16(0)
  ]);
  return new Blob([concat([...locals, central, end])], { type: 'application/zip' });
}

export async function readZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const files = {};
  let off = 0;
  while (off + 30 <= bytes.length) {
    const sig = view.getUint32(off, true);
    if (sig !== 0x04034b50) break;
    const flags = view.getUint16(off + 6, true);
    const method = view.getUint16(off + 8, true);
    const compSize = view.getUint32(off + 18, true);
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const name = decoder.decode(bytes.subarray(off + 30, off + 30 + nameLen));
    const dataStart = off + 30 + nameLen + extraLen;
    const data = bytes.subarray(dataStart, dataStart + compSize);
    files[name] = await inflateRaw(data, method);
    off = dataStart + compSize;
    if (flags & 0x08) throw new Error('不支持带数据描述符的 ZIP');
  }
  return files;
}

export async function exportSaveZip(state, keybinds) {
  const payload = {
    format: 'ha-irikuria-save',
    version: 1,
    exportedAt: new Date().toISOString(),
    keybinds: keybinds || state?.settings?.keybinds || {},
    state
  };
  return createZip([
    { name: 'save.json', data: JSON.stringify(payload, null, 2) },
    { name: 'keybinds.json', data: JSON.stringify(payload.keybinds, null, 2) },
    { name: 'README.txt', data: 'HA / 伊利卡拉 战役存档。解压后 save.json 为完整战役与按键设置。' }
  ]);
}

export async function importSaveZip(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let text;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const files = await readZip(buffer);
    if (!files['save.json']) throw new Error('ZIP 中没有 save.json');
    text = decoder.decode(files['save.json']);
  } else {
    text = decoder.decode(bytes);
  }
  const payload = JSON.parse(text);
  if (!payload.state || payload.state.version !== 1) throw new Error('存档格式无效');
  if (payload.keybinds) {
    payload.state.settings = payload.state.settings || {};
    payload.state.settings.keybinds = payload.keybinds;
  }
  return payload;
}
