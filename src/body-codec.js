// body-codec.js
// Content-Encoding 链纯函数：声明解析 / 逆序解码 / 原序重编码 / 谎报检测。
// 供代理三档请求体处理与抓包解码消费；零依赖（仅 node:zlib），无 IO 无状态。

const zlib = require('node:zlib');

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

// 请求体全量缓冲与解压输出上限：100MB（原 impersonator.js 同值，定义移此为唯一出处；
// 全量缓冲 + JSON.parse 内存峰值同步升高属有意取舍）
const MAX_BODY_SIZE = 100 * 1024 * 1024;

// 支持的 content-encoding token 集合（导出供错误信息与测试用）
const ENCODINGS = ['gzip', 'x-gzip', 'deflate', 'br', 'zstd'];

// 各 token 的解压器：每层都带 maxOutputLength（防压缩炸弹，超限抛 ERR_BUFFER_TOO_LARGE）
const DECOMPRESS = {
    gzip: (d, max) => zlib.gunzipSync(d, { maxOutputLength: max }),
    'x-gzip': (d, max) => zlib.gunzipSync(d, { maxOutputLength: max }),
    deflate: (d, max) => zlib.inflateSync(d, { maxOutputLength: max }),
    br: (d, max) => zlib.brotliDecompressSync(d, { maxOutputLength: max }),
    zstd: (d, max) => zlib.zstdDecompressSync(d, { maxOutputLength: max }),
};

// 各 token 的压缩器（重编码出站用，默认参数）
const COMPRESS = {
    gzip: (d) => zlib.gzipSync(d),
    'x-gzip': (d) => zlib.gzipSync(d),
    deflate: (d) => zlib.deflateSync(d),
    br: (d) => zlib.brotliCompressSync(d),
    zstd: (d) => zlib.zstdCompressSync(d),
};

// 各 token 的魔数（解压前校验，不符该层按失败）：br 与 deflate 无可靠魔数不查
const MAGIC = {
    gzip: Buffer.from([0x1f, 0x8b]),
    'x-gzip': Buffer.from([0x1f, 0x8b]),
    zstd: Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
};

// 数据是否以任一已知压缩魔数开头（链解完后的残余压缩检测用）
function hasKnownMagic(data) {
    return Object.values(MAGIC).some((m) => data.length >= m.length && data.subarray(0, m.length).equals(m));
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * 解析 Content-Encoding 头：逗号切分、trim、小写、去空段、去 identity；
 * 空/未定义 → []。不认识的 token 原样保留（调用方按层处理时判失败）。
 */
function parseEncoding(raw) {
    if (!raw) return [];
    return String(raw)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s && s !== 'identity');
}

// ---------------------------------------------------------------------------
// 解码 / 重编码
// ---------------------------------------------------------------------------

/**
 * 按声明链解码压缩体：Content-Encoding 'a, b' = 先压 a 后压 b → 逆序逐层解。
 * 返回 { ok:true, data } 或 { ok:false, reason, layersDecoded, lied }：
 * - 未知 token → reason 'unknown'；
 * - 魔数不符（gzip 1f8b / zstd 28b52ffd，解压前查）/ 解压失败 → 'corrupt'；
 * - 超过 maxOutputLength（ERR_BUFFER_TOO_LARGE）→ 'too-large'；
 * - lied = layersDecoded === 0 && encodings.length > 0：一层都没解成即「整条链是
 *   谎报」，真伪由调用方结合严格 JSON 校验裁决；部分谎报（解了若干层后失败）lied=false。
 * - 声明链解完输出仍是已知压缩格式 → 声明链不完整（部分谎报），未解出声明的
 *   明文故整链按失败处理且 layersDecoded 归零（否则压缩字节会被调用方当明文消费）。
 */
function decodeChain(buf, encodings, maxOutput) {
    let data = buf;
    let layersDecoded = 0;
    const fail = (reason) => ({
        ok: false,
        reason,
        layersDecoded,
        lied: layersDecoded === 0 && encodings.length > 0,
    });
    // 逆序逐层解
    for (let i = encodings.length - 1; i >= 0; i -= 1) {
        const token = encodings[i];
        const decomp = DECOMPRESS[token];
        if (!decomp) return fail('unknown');
        const magic = MAGIC[token];
        // 魔数在解压前校验：不符该层直接按失败，省一次必然失败的解压
        if (magic && !data.subarray(0, magic.length).equals(magic)) return fail('corrupt');
        try {
            data = decomp(data, maxOutput);
        } catch (e) {
            return fail(e && e.code === 'ERR_BUFFER_TOO_LARGE' ? 'too-large' : 'corrupt');
        }
        layersDecoded += 1;
    }
    // 链解完仍见已知压缩魔数 → 声明链不完整：按失败处理（此态 layersDecoded 记 0，
    // lied 由公式照算；与「整条链谎报」的区分交由调用方的严格 JSON 校验）
    if (hasKnownMagic(data)) {
        return { ok: false, reason: 'corrupt', layersDecoded: 0, lied: encodings.length > 0 };
    }
    return { ok: true, data };
}

/**
 * 按声明链原顺序依次压缩（decodeChain ok 且未谎报的链才可调用）；
 * 未知 token 直接抛错；空数组原样返回同一 Buffer（identity 在 parse 时已去）。
 */
function encodeChain(buf, encodings) {
    let out = buf;
    for (const token of encodings) {
        const comp = COMPRESS[token];
        if (!comp) throw new Error('unknown content-encoding: ' + token);
        out = comp(out);
    }
    return out;
}

module.exports = {
    parseEncoding, decodeChain, encodeChain,
    MAX_BODY_SIZE, ENCODINGS,
};
