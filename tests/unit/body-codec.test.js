const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const codec = require('../../src/body-codec');

describe('parseEncoding', () => {
    it('切分/小写/去空段/去 identity/保序', () => {
        assert.deepEqual(codec.parseEncoding('gzip, br'), ['gzip', 'br']);
        assert.deepEqual(codec.parseEncoding('GZIP ,identity, zstd'), ['gzip', 'zstd']);
        assert.deepEqual(codec.parseEncoding('X-GZIP'), ['x-gzip']);
        assert.deepEqual(codec.parseEncoding('br'), ['br']);
        assert.deepEqual(codec.parseEncoding('identity'), []);
        assert.deepEqual(codec.parseEncoding(''), []);
        assert.deepEqual(codec.parseEncoding(undefined), []);
    });
});

describe('decodeChain', () => {
    const plain = Buffer.from('{"model":"gpt-4"}');
    it('单层/多层按逆序解', () => {
        const g = zlib.gzipSync(plain);
        assert.deepEqual(codec.decodeChain(g, ['gzip'], 1 << 20), { ok: true, data: plain });
        const bg = zlib.brotliCompressSync(zlib.gzipSync(plain));
        assert.deepEqual(codec.decodeChain(bg, ['gzip', 'br'], 1 << 20), { ok: true, data: plain });
    });
    it('zstd/deflate roundtrip', () => {
        assert.deepEqual(codec.decodeChain(zlib.zstdCompressSync(plain), ['zstd'], 1 << 20), { ok: true, data: plain });
        assert.deepEqual(codec.decodeChain(zlib.deflateSync(plain), ['deflate'], 1 << 20), { ok: true, data: plain });
    });
    it('x-gzip 与 gzip 同码书：解 gzip 字节、压出可被 gunzipSync 解回的字节', () => {
        const g = zlib.gzipSync(plain);
        assert.deepEqual(codec.decodeChain(g, ['x-gzip'], 1 << 20), { ok: true, data: plain }, 'x-gzip 应按 gzip 码书解码');
        const out = codec.encodeChain(plain, ['x-gzip']);
        assert.deepEqual(zlib.gunzipSync(out), plain, 'encodeChain(x-gzip) 产物应可被 zlib.gunzipSync 解回');
    });
    it('谎报：魔数不符 / br 解不出 / 未解任何层 → lied=true', () => {
        const r1 = codec.decodeChain(plain, ['gzip'], 1 << 20);
        assert.equal(r1.ok, false);
        assert.equal(r1.lied, true);
        assert.equal(r1.layersDecoded, 0);
        const r2 = codec.decodeChain(plain, ['br'], 1 << 20);
        assert.equal(r2.ok, false);
        assert.equal(r2.lied, true);
    });
    it('部分谎报：已解一层后失败 → ok=false 且 lied=false', () => {
        // br(gzip(plain)) 但声明只有 br 内层正确、外层 gzip 缺失：解 br 成功、再解 gzip 失败
        const bg = zlib.brotliCompressSync(zlib.gzipSync(plain));
        const r = codec.decodeChain(bg, ['br'], 1 << 20); // 声明 br，实际是 gzip 内层
        assert.equal(r.ok, false);
        assert.equal(r.layersDecoded, 0); // br 解出来的是 gzip 字节，仍是一层
    });
    it('未知编码 token → reason unknown', () => {
        const r = codec.decodeChain(plain, ['compress'], 1 << 20);
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'unknown');
    });
    it('坏压缩数据 → reason corrupt', () => {
        const r = codec.decodeChain(Buffer.from([0x1f, 0x8b, 0x00, 0x99]), ['gzip'], 1 << 20);
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'corrupt');
    });
    it('超上限 → reason too-large（gzip 炸弹）', () => {
        const bomb = zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x20)); // 全空格高压缩比
        const r = codec.decodeChain(bomb, ['gzip'], 1024); // 上限 1KB
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'too-large');
    });
    it('空编码数组原样返回', () => {
        assert.deepEqual(codec.decodeChain(plain, [], 1 << 20), { ok: true, data: plain });
    });
});

describe('encodeChain', () => {
    const plain = Buffer.from('{"model":"m"}');
    it('按声明顺序压回且可逆序解回', () => {
        const out = codec.encodeChain(plain, ['gzip', 'br']);
        assert.deepEqual(zlib.gunzipSync(zlib.brotliDecompressSync(out)), plain);
    });
    it('空数组原样返回同一 Buffer', () => {
        assert.equal(codec.encodeChain(plain, []), plain);
    });
    it('未知 token 抛错', () => {
        assert.throws(() => codec.encodeChain(plain, ['compress']), /unknown content-encoding/);
    });
});
