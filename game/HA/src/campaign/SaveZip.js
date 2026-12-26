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

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const MAX_FILES = 64;
const MAX_ZIP_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function finiteNonNeg(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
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
  if (method !== 8) throw new Error(`不支持的 ZIP 压缩方式 (${method})`);
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持 ZIP 解压');
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (e) {
    throw new Error(`ZIP 解压失败：${e?.message || e}`);
  }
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
      u32(SIG_LOCAL), u16(20), u16(0x0800), u16(packed.method), u16(0), u16(0),
      u32(crc), u32(packed.data.length), u32(raw.length), u16(name.length), u16(0),
      name, packed.data
    ]);
    locals.push(local);
    centrals.push(concat([
      u32(SIG_CENTRAL), u16(20), u16(20), u16(0x0800), u16(packed.method), u16(0), u16(0),
      u32(crc), u32(packed.data.length), u32(raw.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), name
    ]));
    offset += local.length;
  }
  const central = concat(centrals);
  const end = concat([
    u32(SIG_EOCD), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(central.length), u32(offset), u16(0)
  ]);
  return new Blob([concat([...locals, central, end])], { type: 'application/zip' });
}

/**
 * 读取并校验 ZIP。通过中央目录定位条目，检查边界、压缩方式、长度与 CRC，
 * 避免截断/畸形文件造成越界读取或压缩炸弹。
 */
export async function readZip(buffer) {
  let bytes;
  if (buffer instanceof Uint8Array) bytes = buffer;
  else if (buffer instanceof ArrayBuffer) bytes = new Uint8Array(buffer);
  else if (ArrayBuffer.isView(buffer)) bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  else throw new Error('ZIP 数据格式无效');
  if (bytes.length < 22) throw new Error('ZIP 数据过短或已损坏');
  if (bytes.length > MAX_ZIP_BYTES) throw new Error('ZIP 文件过大');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let eocd = -1;
  const minPos = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) !== SIG_EOCD) continue;
    const commentLen = view.getUint16(i + 20, true);
    if (i + 22 + commentLen === bytes.length) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP 目录损坏：找不到结束记录');

  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entriesOnDisk = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) throw new Error('不支持分卷或多磁盘 ZIP');
  if (totalEntries > MAX_FILES) throw new Error('ZIP 文件数量超出限制');
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset + cdSize > eocd) throw new Error('ZIP 中央目录越界');

  const files = {};
  const seen = new Set();
  let p = cdOffset;
  let totalBytes = 0;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (p + 46 > cdOffset + cdSize) throw new Error('ZIP 中央目录条目不完整');
    if (view.getUint32(p, true) !== SIG_CENTRAL) throw new Error('ZIP 中央目录签名无效');
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const uncompSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOff = view.getUint32(p + 42, true);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cdOffset + cdSize) throw new Error('ZIP 中央目录越界');
    if (flags & 0x01) throw new Error('不支持加密 ZIP');
    if (flags & 0x08) throw new Error('不支持带数据描述符的 ZIP');
    if (method !== 0 && method !== 8) throw new Error(`不支持的 ZIP 压缩方式 (${method})`);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (!name || name.includes('\0') || name.startsWith('/') || name.includes('\\') || /(^|\/)\.\.(\/|$)/.test(name)) {
      throw new Error('ZIP 文件名无效');
    }
    if (seen.has(name)) throw new Error('ZIP 包含重复文件');
    seen.add(name);
    if (compSize > MAX_ZIP_BYTES || uncompSize > MAX_FILE_BYTES) throw new Error('ZIP 条目过大');
    if (localOff + 30 > bytes.length) throw new Error('ZIP 本地文件头越界');
    if (view.getUint32(localOff, true) !== SIG_LOCAL) throw new Error('ZIP 本地文件头签名无效');
    const lFlags = view.getUint16(localOff + 6, true);
    const lMethod = view.getUint16(localOff + 8, true);
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    if (lFlags & 0x08) throw new Error('不支持带数据描述符的 ZIP');
    if (lMethod !== method) throw new Error('ZIP 压缩方式不一致');
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart > bytes.length || compSize > bytes.length - dataStart) throw new Error('ZIP 数据越界');
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    const data = await inflateRaw(comp, method);
    if (data.length > MAX_FILE_BYTES) throw new Error('ZIP 解压后文件过大');
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('ZIP 解压总大小超出限制');
    if (uncompSize !== 0xffffffff && data.length !== uncompSize) throw new Error('ZIP 解压长度不匹配');
    if (crc32(data) !== crc) throw new Error('ZIP 校验失败（CRC 不一致）');
    files[name] = data;
    p = next;
  }
  if (p !== cdOffset + cdSize) throw new Error('ZIP 中央目录长度不匹配');
  return files;
}

export async function exportSaveZip(state, keybinds) {
  const payload = {
    format: 'ha-irikuria-save',
    version: 2,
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

/** 校验当前 v2 存档根结构与关键字段类型；旧版 v1 校验由可抽调 legacy 层在导入时负责。 */
export function validateSavePayload(payload) {
  if (!isPlainObject(payload)) throw new Error('存档根结构无效');
  if (payload.format !== undefined && payload.format !== 'ha-irikuria-save') throw new Error('存档格式标识无效');
  if (payload.version !== undefined && payload.version !== 2) throw new Error('存档版本无效');
  const state = payload.state;
  if (!isPlainObject(state)) throw new Error('存档缺少有效的战役状态');
  if (state.version !== 2) throw new Error('战役状态版本无效');
  if (state.roster !== undefined && !Array.isArray(state.roster)) throw new Error('兵营数据格式无效');
  if (state.settings !== undefined) {
    if (!isPlainObject(state.settings)) throw new Error('设置数据格式无效');
    const kb = state.settings.keybinds;
    if (kb !== undefined) {
      if (!isPlainObject(kb)) throw new Error('按键设置格式无效');
      for (const [k, v] of Object.entries(kb)) {
        if (!k || k.startsWith('_') || typeof v !== 'string' || !v.trim()) throw new Error(`按键绑定无效：${k}`);
      }
    }
  }
  if (payload.keybinds !== undefined) {
    if (!isPlainObject(payload.keybinds)) throw new Error('按键设置格式无效');
    for (const [k, v] of Object.entries(payload.keybinds)) {
      if (!k || k.startsWith('_') || typeof v !== 'string' || !v.trim()) throw new Error(`按键绑定无效：${k}`);
    }
  }
  if (state.warehouse !== undefined) {
    if (!isPlainObject(state.warehouse)) throw new Error('仓库数据格式无效');
    for (const kind of ['currency', 'weapons', 'armor', 'ammo', 'items']) {
      const part = state.warehouse[kind];
      if (part === undefined) continue;
      if (!isPlainObject(part)) throw new Error(`仓库 ${kind} 数据格式无效`);
      for (const [name, n] of Object.entries(part)) {
        if (!name || name.startsWith('_')) continue;
        if (!finiteNonNeg(n)) throw new Error(`仓库数量无效：${name}`);
      }
    }
  }
  for (const key of ['completed', 'mainDone', 'unlocked', 'contracts']) {
    if (state[key] !== undefined && !Array.isArray(state[key])) throw new Error(`${key} 数据格式无效`);
  }
  return payload;
}

export async function importSaveZip(file) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('没有可读取的存档文件');
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let text;
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const files = await readZip(buffer);
    if (!files['save.json']) throw new Error('ZIP 中没有 save.json');
    text = decoder.decode(files['save.json']);
  } else {
    if (bytes.length > MAX_FILE_BYTES) throw new Error('存档文件过大');
    text = decoder.decode(bytes);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('存档 JSON 无效');
  }
  // 当前 v2 直接校验；旧版 payload（如 version 1）交给 Campaign.importState 注入的 legacy 兼容层迁移。
  if (!isPlainObject(payload) || !isPlainObject(payload.state)) throw new Error('存档缺少有效的战役状态');
  if (payload.state.version === 2) validateSavePayload(payload);
  if (payload.keybinds !== undefined) {
    if (!isPlainObject(payload.keybinds)) throw new Error('按键设置格式无效');
    payload.state.settings = isPlainObject(payload.state.settings) ? payload.state.settings : {};
    payload.state.settings.keybinds = { ...payload.keybinds };
  }
  return payload;
}
