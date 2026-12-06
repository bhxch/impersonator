// json-scan.js —— 增量 JSON 扫描器（浏览器/node 双端共享模块）
//
// 本文件在 node 侧被 require、在浏览器侧经 /_admin/viewer/json-scan.js 加载，
// 两侧共用同一份实现（避免"两份解析逻辑漂移"）。
//
// 职责：把 JSON 文本逐字符扫成 SAX 事件流（begin/end/key/string/number/bool/null），
// 边扫边吐；不构造对象树、不做全量 JSON.parse —— 大 body（可达 100MB）若先全文
// parse 再渲染局部，首屏要付全文代价且内存翻倍。消费方拿到足够事件即可停止扫描。
//
// 消费方：JSON tab（缩进逻辑行 + token 片段）与族专用结构化视图，共用这一份扫描器，
// 不会出现"两套解析逻辑给出不同结果"的漂移。
//
// 约束：不依赖任何 node 内建模块、不触碰 DOM。

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ViewerJsonScan = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const API_VERSION = 1;

    const CH_TAB = 9, CH_LF = 10, CH_CR = 13, CH_SPACE = 32;
    const CH_QUOTE = 34, CH_SLASH = 47, CH_PLUS = 43, CH_COMMA = 44;
    const CH_MINUS = 45, CH_DOT = 46, CH_ZERO = 48, CH_NINE = 57, CH_COLON = 58;
    const CH_UPPER_E = 69, CH_LBRACKET = 91, CH_BACKSLASH = 92, CH_RBRACKET = 93;
    const CH_LOWER_E = 101, CH_LOWER_U = 117, CH_LBRACE = 123, CH_RBRACE = 125;
    const CH_B = 98, CH_F = 102, CH_N = 110, CH_R = 114, CH_T = 116;

    // JSON 空白：空格、制表、换行、回车
    function isWhitespace(c) {
        return c === CH_SPACE || c === CH_TAB || c === CH_LF || c === CH_CR;
    }

    // 数字 token 的字符集：吃到非数字字符为止（宽松，不做语法校验）
    function isNumberChar(c) {
        return (c >= CH_ZERO && c <= CH_NINE) || c === CH_LOWER_E || c === CH_UPPER_E
            || c === CH_PLUS || c === CH_MINUS || c === CH_DOT;
    }

    // 字面量后允许出现的分隔符：空白、逗号、对象/数组闭合符
    function isDelimiter(c) {
        return isWhitespace(c) || c === CH_COMMA || c === CH_RBRACE || c === CH_RBRACKET;
    }

    // 从 i 起找第一个非空白字符的码位；没有则返回 -1
    function nextNonWhitespace(text, i) {
        const len = text.length;
        while (i < len && isWhitespace(text.charCodeAt(i))) i++;
        return i < len ? text.charCodeAt(i) : -1;
    }

    /**
     * 扫一个字符串字面量（text[i] 必须是双引号）。
     * 合法转义：\\ \" \/ \b \f \n \r \t \uXXXX（代理对按两个 \u 依次解码，天然合成一对）。
     * 非法转义：反斜杠被丢弃，后随字符按原样保留。
     * 返回 { value(解码后), start, end(闭引号之后), closed(是否闭合) }。
     */
    function scanString(text, i) {
        const len = text.length;
        const start = i;
        i++;
        let out = '';       // 已解码内容
        let chunkStart = i; // 尚未解码的片段起点（无转义时整段直切，省一次拷贝）
        for (;;) {
            if (i >= len) {
                out += text.slice(chunkStart, len);
                return { value: out, start, end: len, closed: false };
            }
            const c = text.charCodeAt(i);
            if (c === CH_QUOTE) {
                out += text.slice(chunkStart, i);
                return { value: out, start, end: i + 1, closed: true };
            }
            if (c !== CH_BACKSLASH) { i++; continue; }
            out += text.slice(chunkStart, i);
            const e = i + 1 < len ? text.charCodeAt(i + 1) : -1;
            switch (e) {
                case CH_QUOTE: out += '"'; i += 2; break;
                case CH_BACKSLASH: out += '\\'; i += 2; break;
                case CH_SLASH: out += '/'; i += 2; break;
                case CH_B: out += '\b'; i += 2; break;
                case CH_F: out += '\f'; i += 2; break;
                case CH_N: out += '\n'; i += 2; break;
                case CH_R: out += '\r'; i += 2; break;
                case CH_T: out += '\t'; i += 2; break;
                case CH_LOWER_U: { // \uXXXX
                    const hex = text.substr(i + 2, 4);
                    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                        out += String.fromCharCode(parseInt(hex, 16));
                        i += 6;
                    } else {
                        out += 'u'; // 非法转义：字符按原样保留
                        i += 2;
                    }
                    break;
                }
                default:
                    if (e < 0) { out += '\\'; i += 1; } // 文本末尾的孤立反斜杠
                    else { out += String.fromCharCode(e); i += 2; } // 非法转义：字符按原样保留
            }
            chunkStart = i;
        }
    }

    /**
     * 匹配 true/false/null 字面量（精确匹配：其后须是分隔符或文本结束）。
     * 匹配不上返回 null（视为非法 → 停止扫描，已产出事件保留）。
     */
    function matchLiteral(text, i) {
        const c = text.charCodeAt(i);
        let word, type, value;
        if (c === CH_T) { word = 'true'; type = 'bool'; value = true; }
        else if (c === CH_F) { word = 'false'; type = 'bool'; value = false; }
        else if (c === CH_N) { word = 'null'; type = 'null'; value = null; }
        else return null;
        if (!text.startsWith(word, i)) return null;
        const end = i + word.length;
        if (end < text.length && !isDelimiter(text.charCodeAt(end))) return null;
        return { type, value, end };
    }

    /**
     * 增量扫描：逐字符扫出 SAX 事件流。
     * 事件：{ type, value?, start, end }，start/end 是该 token 在原文中的字符偏移（end 为开区间）。
     *   key    —— 解码后的键名
     *   string —— 解码后的字符串内容
     *   number —— 原始文本（未归一化）
     *   bool/null —— true/false/null
     * startOffset：从 text 的该偏移开始扫（续扫用）；事件偏移仍是相对整段 text 的绝对偏移。
     * 结构未闭合/输入非法时正常结束（不抛）；生成器结束时的返回值为 { truncated }。
     */
    function* scan(text, startOffset = 0) {
        const src = typeof text === 'string' ? text : '';
        const len = src.length;
        let i = (typeof startOffset === 'number' && startOffset > 0) ? Math.floor(startOffset) : 0;
        if (i > len) i = len;

        const stack = [];   // 容器类型栈：'object' | 'array'
        let prevSig = 0;    // 上一个结构性字符（'{'/','/':'…），用于判断"键位"
        let broken = false; // 是否因非法内容中止
        let topDone = false; // 顶层值是否已完整解析

        while (i < len) {
            const c = src.charCodeAt(i);

            if (isWhitespace(c)) { i++; continue; }
            if (topDone) { broken = true; break; } // 顶层值之后还有内容（非法 JSON）
            if (c === CH_COMMA || c === CH_COLON) { prevSig = c; i++; continue; }

            if (c === CH_LBRACE) {
                stack.push('object');
                prevSig = c;
                yield { type: 'beginObject', start: i, end: i + 1 };
                i++;
                continue;
            }
            if (c === CH_LBRACKET) {
                stack.push('array');
                prevSig = c;
                yield { type: 'beginArray', start: i, end: i + 1 };
                i++;
                continue;
            }
            if (c === CH_RBRACE || c === CH_RBRACKET) {
                const want = c === CH_RBRACE ? 'object' : 'array';
                if (stack[stack.length - 1] !== want) { broken = true; break; } // 闭合符不匹配
                stack.pop();
                prevSig = c;
                yield { type: c === CH_RBRACE ? 'endObject' : 'endArray', start: i, end: i + 1 };
                i++;
                if (stack.length === 0) topDone = true;
                continue;
            }
            if (c === CH_QUOTE) {
                const s = scanString(src, i);
                // 键位判定：处在对象内，且其后紧跟 ':'；若文本到此为止（':' 已被截断），
                // 则按前一个结构性字符（'{' 或 ','）判断是否处在键位
                const after = nextNonWhitespace(src, s.end);
                const isKey = stack[stack.length - 1] === 'object'
                    && (after === CH_COLON
                        || (after === -1 && (prevSig === CH_LBRACE || prevSig === CH_COMMA)));
                yield {
                    type: isKey ? 'key' : 'string',
                    value: s.value,
                    start: s.start,
                    end: s.end,
                };
                i = s.end;
                if (!s.closed) { broken = true; break; } // 字符串未闭合
                if (stack.length === 0) topDone = true;
                continue;
            }
            if (c === CH_MINUS || (c >= CH_ZERO && c <= CH_NINE)) {
                const start = i;
                while (i < len && isNumberChar(src.charCodeAt(i))) i++;
                yield { type: 'number', value: src.slice(start, i), start, end: i };
                if (stack.length === 0) topDone = true;
                continue;
            }
            if (c === CH_T || c === CH_F || c === CH_N) {
                const lit = matchLiteral(src, i);
                if (!lit) { broken = true; break; } // 非法字面量
                yield { type: lit.type, value: lit.value, start: i, end: lit.end };
                i = lit.end;
                if (stack.length === 0) topDone = true;
                continue;
            }
            broken = true; // 未知字符
            break;
        }

        // 未闭合的结构（栈未清空）或非法输入中止 → 内容被截断
        return { truncated: broken || stack.length > 0 };
    }

    /**
     * 便捷封装：跑完整个事件流。
     * truncated —— 未取得完整内容（结构未闭合、字符串未闭合或输入非法）。
     */
    function scanAll(text) {
        const events = [];
        const it = scan(text);
        let step = it.next();
        while (!step.done) {
            events.push(step.value);
            step = it.next();
        }
        const status = step.value; // 生成器正常结束时的返回值
        return { events, truncated: !!(status && status.truncated) };
    }

    return { apiVersion: API_VERSION, scan, scanAll };
});
