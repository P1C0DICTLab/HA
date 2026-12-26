// 云存档压缩/解压：上传前尝试多种编码器，选择最终存储字节数最小的一种。
// 所有编码结果都是可存进 text 列的字符串；旧存档仍使用 encoding='json' 兼容。
export const CODEC_LABELS = {
  'json': '原始 JSON',
  'ha-col+json': '紧凑结构',
  'deflate+base64': 'Deflate',
  'ha-col+deflate+base64': '紧凑结构 + Deflate'
};

const PACK_MARK = '__ha_cols_v1';
const ARR_MARK = '__ha_arr_v1';
const MAX_DECOMPRESSED_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(String(text || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deflateRawBytes(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function inflateRawBytes(bytes, maxBytes = MAX_DECOMPRESSED_BYTES) {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压云存档');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new Error('云端存档解压后过大，已中止');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 对相同结构的对象数组做列式重排，并递归处理嵌套结构；可逆。 */
function encodeNode(value) {
  if (Array.isArray(value)) {
    const collides = value.length === 4 && value[0] === PACK_MARK && Array.isArray(value[1]) && isPlainObject(value[2]) && Number.isInteger(value[3]);
    if (collides) return [ARR_MARK, value.map(encodeNode)];
    if (value.length >= 2 && value.every(isPlainObject)) {
      const keys = Object.keys(value[0]);
      const same = keys.length > 0 && value.every((item) => {
        const itemKeys = Object.keys(item);
        return itemKeys.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(item, k));
      });
      if (same) {
        const cols = {};
        for (const key of keys) cols[key] = encodeNode(value.map((item) => item[key]));
        return [PACK_MARK, keys, cols, value.length];
      }
    }
    return value.map(encodeNode);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeNode(v);
    return out;
  }
  return value;
}

function decodeNode(value) {
  if (Array.isArray(value)) {
    if (value.length === 2 && value[0] === ARR_MARK && Array.isArray(value[1])) {
      return decodeNode(value[1]);
    }
    if (value.length === 4 && value[0] === PACK_MARK && Array.isArray(value[1]) && isPlainObject(value[2]) && Number.isInteger(value[3])) {
      const keys = value[1];
      const cols = {};
      for (const key of keys) cols[key] = decodeNode(value[2][key]);
      const n = value[3];
      const arr = [];
      for (let i = 0; i < n; i++) {
        const item = {};
        for (const key of keys) item[key] = Array.isArray(cols[key]) ? cols[key][i] : undefined;
        arr.push(item);
      }
      return arr;
    }
    return value.map(decodeNode);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeNode(v);
    return out;
  }
  return value;
}

export function packPayload(payload) {
  return JSON.stringify({ __ha_pack_v1: 1, d: encodeNode(payload) });
}

export function unpackPayload(text) {
  const parsed = JSON.parse(text);
  if (isPlainObject(parsed) && parsed.__ha_pack_v1 === 1 && Object.prototype.hasOwnProperty.call(parsed, 'd')) {
    return decodeNode(parsed.d);
  }
  return parsed;
}

export async function encodeSavePayload(payload) {
  const raw = JSON.stringify(payload);
  const rawBytes = encoder.encode(raw).length;
  const candidates = [];
  const add = (encoding, text) => {
    candidates.push({ encoding, text, bytes: encoder.encode(text).length });
  };

  add('json', raw);
  let packed = null;
  try {
    packed = packPayload(payload);
    add('ha-col+json', packed);
  } catch {}
  if (typeof CompressionStream !== 'undefined') {
    try {
      const rawDef = await deflateRawBytes(encoder.encode(raw));
      if (rawDef) add('deflate+base64', bytesToBase64(rawDef));
    } catch {}
    if (packed) {
      try {
        const packedDef = await deflateRawBytes(encoder.encode(packed));
        if (packedDef) add('ha-col+deflate+base64', bytesToBase64(packedDef));
      } catch {}
    }
  }

  candidates.sort((a, b) => a.bytes - b.bytes);
  const best = candidates[0];
  return {
    encoding: best.encoding,
    payload: best.text,
    bytes: best.bytes,
    originalBytes: rawBytes,
    candidates: candidates.map((c) => ({
      encoding: c.encoding,
      label: CODEC_LABELS[c.encoding] || c.encoding,
      bytes: c.bytes
    }))
  };
}

export async function decodeSavePayload(encoding, text) {
  const enc = String(encoding || 'json');
  if (enc === 'json') return JSON.parse(text);
  if (enc === 'ha-col+json') return unpackPayload(text);
  if (enc === 'deflate+base64') {
    const inflated = await inflateRawBytes(base64ToBytes(text));
    return JSON.parse(decoder.decode(inflated));
  }
  if (enc === 'ha-col+deflate+base64') {
    const inflated = await inflateRawBytes(base64ToBytes(text));
    return unpackPayload(decoder.decode(inflated));
  }
  throw new Error(`不支持的云存档编码：${enc}`);
}