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
    const CH_QUOTE = 34, CH_PLUS = 43, CH_COMMA = 44, CH_MINUS = 45, CH_DOT = 46;
    const CH_ZERO = 48, CH_NINE = 57, CH_COLON = 58, CH_SLASH = 47;
    const CH_UPPER_E = 69, CH_LBRACKET = 91, CH_BACKSLASH = 92, CH_RBRACKET = 93;
    const CH_LOWER_E = 101, CH_LOWER_U = 117, CH_LBRACE = 123, CH_RBRACE = 125;
    const CH_B = 98, CH_F = 102, CH_N = 110, CH_R = 114, CH_T = 116;

    // 容器帧状态：对象 key→colon→value→comma；数组 value→comma
    const F_KEY = 'key', F_COLON = 'colon', F_VALUE = 'value', F_COMMA = 'comma';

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
                    const hex = text.slice(i + 2, i + 6);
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
     * 读一个值 token 并产出对应事件；容器则把新帧压栈。
     *
     * mode 决定字符串的归类：
     *   'top'     —— 顶层：字符串恒为 string
     *   'key'     —— 对象键位：其后是 ':'（或文本到此为止）才是 key，否则为 string
     *   'objValue'—— 对象值位：其后是 ':' 时仍按简报字面规则判为 key（畸形输入的已知取舍）
     *   'elem'    —— 数组元素位：字符串恒为 string
     *
     * 结果写进 res（调用方复用的容器）：
     *   res.event  —— 本次要发出的事件（至多一个；readValue 从不产出零个或多个）
     *   res.kind   —— 'object' | 'array' | 'scalar'
     *   res.closed —— 字符串是否闭合（非字符串 token 恒为 true）
     * 返回 false 表示 token 无法识别（调用方据此判非法）。
     *
     * 性能注记：本函数是普通函数而非生成器 —— 扫描器对每个 token 都要读一次值，
     * 生成器委派（yield*）每次都要建/恢复一个生成器帧，在几十万 token 的量级上
     * 累积成三成左右的回退。事件对象仍逐个新建（消费方会长期持有它们），但描述
     * 结果的容器由调用方复用，避免每 token 一次额外分配。
     */
    function readValue(src, i, len, stack, mode, res) {
        const c = src.charCodeAt(i);
        if (c === CH_LBRACE) {
            stack.push({ type: 'object', state: F_KEY, seenComma: false });
            res.event = { type: 'beginObject', start: i, end: i + 1 };
            res.kind = 'object';
            res.closed = true;
            return true;
        }
        if (c === CH_LBRACKET) {
            stack.push({ type: 'array', state: F_VALUE, seenComma: false });
            res.event = { type: 'beginArray', start: i, end: i + 1 };
            res.kind = 'array';
            res.closed = true;
            return true;
        }
        if (c === CH_QUOTE) {
            const s = scanString(src, i);
            // 未闭合的字符串恒为 string：它还没成形，不能凭"处在键位"就断言是键
            let type = 'string';
            // 只有"键位/对象值位"要靠后随字符判 key；顶层与数组元素位恒为 string，
            // 那两种模式下不必再向后找非空白字符
            if (s.closed && (mode === 'key' || mode === 'objValue')) {
                const after = nextNonWhitespace(src, s.end);
                if (mode === 'key' ? (after === CH_COLON || after === -1) : after === CH_COLON) type = 'key';
            }
            res.event = { type, value: s.value, start: s.start, end: s.end };
            res.kind = 'scalar';
            res.closed = s.closed;
            return true;
        }
        if (c === CH_MINUS || (c >= CH_ZERO && c <= CH_NINE)) {
            const start = i;
            while (i < len && isNumberChar(src.charCodeAt(i))) i++;
            res.event = { type: 'number', value: src.slice(start, i), start, end: i };
            res.kind = 'scalar';
            res.closed = true;
            return true;
        }
        if (c === CH_T || c === CH_F || c === CH_N) {
            const lit = matchLiteral(src, i);
            if (!lit) return false; // 非法字面量
            res.event = { type: lit.type, value: lit.value, start: i, end: lit.end };
            res.kind = 'scalar';
            res.closed = true;
            return true;
        }
        return false; // 未知字符
    }

    // 容器闭合：父帧回到"刚发了值"位（顶层则标记完成）
    // 写成模块级纯函数（而不是 scan 里的闭包）：闭包会把 topDone/stack 塞进
    // context，热循环里每次读都要走一次间接寻址。
    function closeParent(stack, topDone) {
        if (stack.length === 0) return true;
        const p = stack[stack.length - 1];
        p.state = F_COMMA;
        p.seenComma = false;
        return topDone;
    }

    /**
     * 增量扫描：逐字符扫出 SAX 事件流。
     * 事件：{ type, value?, start, end }，start/end 是该 token 在原文中的字符偏移（end 为开区间）。
     *   key    —— 解码后的键名
     *   string —— 解码后的字符串内容
     *   number —— 原始文本（未归一化）
     *   bool/null —— true/false/null
     * startOffset：从 text 的该偏移开始扫（续扫用）；事件偏移仍是相对整段 text 的绝对偏移。
     *
     * 语法：每个容器帧带一个状态机（对象 key→colon→value→comma；数组 value→comma），
     * 序列不合预期（键后缺值、值后缺逗号、尾逗号、缺元素、孤立分隔符……）即判为语法坏
     * （broken）——结构平衡的坏 JSON 也不会被当成完整 JSON 透传给消费方。
     * 结构未闭合/输入非法时正常结束（不抛）；生成器结束时的返回值为 { truncated }。
     */
    function* scan(text, startOffset = 0) {
        const src = typeof text === 'string' ? text : '';
        const len = src.length;
        let i = (typeof startOffset === 'number' && startOffset > 0) ? Math.floor(startOffset) : 0;
        if (i > len) i = len;

        const stack = [];     // 容器帧栈：{ type, state, seenComma }
        // readValue 的复用结果容器（见 readValue 注释）：每次 scan 只建一个
        const res = { event: null, kind: '', closed: true };
        let topDone = false;  // 顶层值是否已完整解析
        let broken = false;   // 是否检出语法错误

        while (i < len) {
            while (i < len && isWhitespace(src.charCodeAt(i))) i++;
            if (i >= len) break;

            const c = src.charCodeAt(i);
            const frame = stack.length ? stack[stack.length - 1] : null;

            // ---------- 顶层：期待一个完整的值 ----------
            if (!frame) {
                if (topDone) { broken = true; break; }            // 顶层值之后还有内容
                if (c === CH_COMMA || c === CH_COLON) { broken = true; i++; continue; } // 顶层孤立分隔符
                if (!readValue(src, i, len, stack, 'top', res)) { broken = true; break; }
                yield res.event;
                i = res.event.end;
                if (res.kind === 'scalar') {
                    topDone = true;
                    if (!res.closed) { broken = true; break; } // 顶层裸字符串未闭合 → 语法坏
                }
                continue;
            }

            if (frame.type === 'object') {
                // ---- 键位：期待成员键或 '}' ----
                if (frame.state === F_KEY) {
                    if (c === CH_RBRACE) {
                        if (frame.seenComma) broken = true; // 尾逗号
                        stack.pop();
                        yield { type: 'endObject', start: i, end: i + 1 };
                        i++;
                        topDone = closeParent(stack, topDone);
                        continue;
                    }
                    if (c === CH_QUOTE) {
                        readValue(src, i, len, stack, 'key', res);
                        yield res.event;
                        i = res.event.end;
                        if (res.event.type === 'key') {
                            frame.state = F_COLON;
                            frame.seenComma = false;
                        } else {
                            broken = true;      // 键位上的字符串其后不是 ':' → 语法坏
                            frame.state = F_COMMA;
                        }
                        if (!res.closed) break;   // 字符串未闭合 → 截断
                        continue;
                    }
                    // 键位期待键名却拿到别的 token → 语法坏，按值处理
                    broken = true;
                    if (!readValue(src, i, len, stack, 'objValue', res)) break;
                    yield res.event;
                    i = res.event.end;
                    if (res.kind === 'scalar') frame.state = F_COMMA;
                    continue;
                }
                // ---- 冒号位：期待 ':' ----
                if (frame.state === F_COLON) {
                    if (c === CH_COLON) { frame.state = F_VALUE; i++; continue; }
                    broken = true;         // 缺 ':' → 把该 token 当作值处理
                    frame.state = F_VALUE;
                    continue;
                }
                // ---- 值位：期待一个值 ----
                if (frame.state === F_VALUE) {
                    if (c === CH_RBRACE) { // 缺值
                        broken = true;
                        stack.pop();
                        yield { type: 'endObject', start: i, end: i + 1 };
                        i++;
                        topDone = closeParent(stack, topDone);
                        continue;
                    }
                    if (c === CH_COMMA) { // 缺值
                        broken = true;
                        frame.state = F_KEY;
                        frame.seenComma = true;
                        i++;
                        continue;
                    }
                    if (!readValue(src, i, len, stack, 'objValue', res)) { broken = true; break; }
                    yield res.event;
                    i = res.event.end;
                    if (res.kind === 'scalar') {
                        frame.state = F_COMMA;
                        frame.seenComma = false;
                        if (res.event.type === 'key') broken = true; // 值位出现键 → 语法坏
                        if (!res.closed) break;              // 字符串未闭合 → 截断
                    }
                    continue;
                }
                // ---- 逗号位：期待 ',' 或 '}' ----
                if (c === CH_COMMA) {
                    frame.state = F_KEY;
                    frame.seenComma = true;
                    i++;
                    continue;
                }
                if (c === CH_RBRACE) {
                    stack.pop();
                    yield { type: 'endObject', start: i, end: i + 1 };
                    i++;
                    topDone = closeParent(stack, topDone);
                    continue;
                }
                if (c === CH_COLON) { broken = true; i++; continue; } // 孤立冒号
                broken = true; // 期待 ',' 或 '}'
                if (!readValue(src, i, len, stack, 'objValue', res)) break;
                yield res.event;
                i = res.event.end;
                if (res.kind === 'scalar') frame.state = F_COMMA;
                continue;
            }

            // ---- 数组帧 ----
            if (frame.state === F_VALUE) {
                if (c === CH_RBRACKET) {
                    if (frame.seenComma) broken = true; // 尾逗号
                    stack.pop();
                    yield { type: 'endArray', start: i, end: i + 1 };
                    i++;
                    topDone = closeParent(stack, topDone);
                    continue;
                }
                if (c === CH_COMMA) { // 缺元素
                    broken = true;
                    frame.seenComma = true;
                    i++;
                    continue;
                }
                if (!readValue(src, i, len, stack, 'elem', res)) { broken = true; break; }
                yield res.event;
                i = res.event.end;
                if (res.kind === 'scalar') {
                    frame.state = F_COMMA;
                    frame.seenComma = false;
                    if (!res.closed) break;
                }
                continue;
            }
            // ---- 逗号位：期待 ',' 或 ']' ----
            if (c === CH_COMMA) {
                frame.state = F_VALUE;
                frame.seenComma = true;
                i++;
                continue;
            }
            if (c === CH_RBRACKET) {
                stack.pop();
                yield { type: 'endArray', start: i, end: i + 1 };
                i++;
                topDone = closeParent(stack, topDone);
                continue;
            }
            broken = true; // 期待 ',' 或 ']'
            if (!readValue(src, i, len, stack, 'elem', res)) break;
            yield res.event;
            i = res.event.end;
            if (res.kind === 'scalar') frame.state = F_COMMA;
            continue;
        }

        // 未闭合的结构（栈未清空）或语法坏/非法输入 → 内容被截断
        return { truncated: broken || stack.length > 0 };
    }

    /**
     * 便捷封装：跑完整个事件流。
     * truncated —— 未取得完整内容（结构未闭合、语法坏、字符串未闭合或输入非法）。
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

    // ---- 严格校验入口（消费者 C：代理请求侧）----
    //
    // 宽松扫描器不能当 body 合法性判据：空串/纯空白、前导零数字（01）、1.2.3、
    // 非法转义（\q、\uZZZZ）、字符串内未转义控制字符都可能 truncated=false。
    // scanStrict 在 scan 事件流之上补一层严格校验，判据与 JSON.parse 的接受集一致；
    // 顺带收集顶层 model 成员的区间（代理请求侧要按偏移改写 model 字段）。

    // JSON 数字文法：整数部分禁止前导零，小数/指数可选（01 / 1.2.3 / +1 / .5 都拒）
    const STRICT_NUMBER_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

    // 合法转义的尾字符：" \ / b f n r t u
    function isStrictEscapeChar(c) {
        return c === CH_QUOTE || c === CH_BACKSLASH || c === CH_SLASH
            || c === CH_B || c === CH_F || c === CH_N || c === CH_R || c === CH_T
            || c === CH_LOWER_U;
    }

    /**
     * 字符串 token 的原文区间复查（[start, end)，end-1 为闭引号；不解码，只查原文）：
     *   - 非法转义：\ 后不是合法尾字符，或 \u 后不是恰 4 位十六进制
     *   - 未转义控制字符：码位 <0x20 的裸字符（JSON 只接受转义形式）
     * 返回 true 表示合法。区间按原文逐字符走，转义序列整体跳过（\uXXXX 不拆开判）。
     */
    function isStrictString(text, start, end) {
        for (let i = start + 1; i < end - 1; i++) {
            const c = text.charCodeAt(i);
            if (c === CH_BACKSLASH) {
                const e = i + 1 < end ? text.charCodeAt(i + 1) : -1;
                if (!isStrictEscapeChar(e)) return false;
                if (e === CH_LOWER_U) {
                    // \u 须恰跟 4 位十六进制（区间不足 4 位即非法，slice 越界返回短串）
                    if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) return false;
                    i += 5; // 跳过 uXXXX（循环自增补上最后一个 X）
                } else {
                    i += 1;
                }
                continue;
            }
            if (c < CH_SPACE) return false;
        }
        return true;
    }

    /**
     * 严格校验：与 JSON.parse 同判据判定文本是否为合法 JSON（不抛）。
     * 逐个消费 scan(text) 事件（不建事件数组），校验：
     *   - truncated 必须为 false（结构坏/未闭合/尾随内容在扫描层已是截断）
     *   - 顶层必须恰好产出一个完整值（空/纯空白 → false）
     *   - 每个 number token 须符合 JSON 数字文法
     *   - 每个 string/key token 的原文区间转义与控制字符合法
     * 同时收集顶层（深度 1）的 model 成员：
     *   modelCount —— 顶层 model 键出现次数（值是什么类型都计数，嵌套不计）
     *   model      —— 最后一个字符串值型成员的 { value, start, end }；
     *                 区间从键的开引号到值的闭引号（整个成员原文）；值非字符串不记。
     * 返回 { valid, model, modelCount }。
     */
    function scanStrict(text) {
        const src = typeof text === 'string' ? text : '';
        const it = scan(src);
        let depth = 0;
        let sawTopValue = false;  // 顶层是否产出过一个完整值（容器或标量）
        let strictOk = true;
        let model = null;
        let modelCount = 0;
        let pendingModelKey = false; // 顶层 model 键已见、等它的值
        let pendingKeyStart = -1;

        let step = it.next();
        while (!step.done) {
            const ev = step.value;
            // 顶层 model 键后第一个事件就是该键的值（容器或标量，事件流保证先后）
            if (pendingModelKey && ev.type !== 'key') {
                pendingModelKey = false;
                modelCount++;
                if (ev.type === 'string') {
                    model = { value: ev.value, start: pendingKeyStart, end: ev.end };
                }
            }
            switch (ev.type) {
                case 'beginObject':
                case 'beginArray':
                    if (depth === 0) sawTopValue = true;
                    depth++;
                    break;
                case 'endObject':
                case 'endArray':
                    depth--;
                    break;
                case 'string':
                case 'number':
                case 'bool':
                case 'null':
                case 'key':
                    if (depth === 0) sawTopValue = true;
                    if (ev.type === 'number' && !STRICT_NUMBER_RE.test(ev.value)) strictOk = false;
                    if ((ev.type === 'string' || ev.type === 'key')
                        && !isStrictString(src, ev.start, ev.end)) strictOk = false;
                    if (ev.type === 'key' && depth === 1 && ev.value === 'model') {
                        pendingModelKey = true;
                        pendingKeyStart = ev.start;
                    }
                    break;
            }
            step = it.next();
        }
        const status = step.value; // 生成器正常结束时的返回值
        const truncated = !!(status && status.truncated);
        return { valid: !truncated && sawTopValue && strictOk, model, modelCount };
    }

    // ---- 逻辑行消费者：事件流 → 缩进后的逻辑行 + token 片段 ----
    //
    // 这是扫描器的"消费者 A"：把 SAX 事件流排版成与 JSON.stringify(_, null, 2)
    // 逐行等价的逻辑行，每行带 token 片段（供高亮）与原文区间（供大 body 页估扫描进度）。
    // 族解析器（消费者 B）不走这条路径，但两者共用同一个扫描器。

    // 缩进单位：JSON.stringify(_, null, 2) 用 2 空格
    const INDENT_UNIT = '  ';

    /**
     * 标量 token 的归一化与着色。
     *   字符串 → JSON.stringify(value)：转义规则与 JSON.stringify 一致
     *   数字   → JSON.stringify(Number(raw))：与 JSON.parse→JSON.stringify 的归一化一致
     *             （1.0 → 1、1e3 → 1000、-0 → 0；非有限数按 JSON.stringify 记为 null）
     *   true/false/null → 字面量
     *   key    → 按键处理（键也是字符串字面量，只是位置特殊）
     *   其余（容器事件）→ 空片段，由调用方自行处理
     */
    function formatScalar(event) {
        if (!event || typeof event !== 'object') return { cls: null, text: '' };
        const value = event.value;
        if (event.type === 'string' || event.type === 'key') {
            const s = typeof value === 'string' ? value : String(value);
            return { cls: event.type === 'key' ? 'jv-key' : 'jv-str', text: JSON.stringify(s) };
        }
        if (event.type === 'number') {
            return { cls: 'jv-num', text: JSON.stringify(Number(value)) };
        }
        if (event.type === 'bool' || event.type === 'null') {
            return { cls: 'jv-lit', text: String(value) };
        }
        return { cls: null, text: '' };
    }

    // 在 [from, to) 区间内找第一个逗号（把上一行的原文区间延到逗号末尾用）
    function findComma(src, from, to) {
        for (let i = from; i < to; i++) {
            if (src.charCodeAt(i) === CH_COMMA) return i;
        }
        return -1;
    }

    /**
     * 逻辑行消费者：把 SAX 事件流转成"缩进后的逻辑行 + token 片段"。
     *
     * 排版严格对齐 JSON.stringify(value, null, 2)：
     *   - 缩进 = 2 空格 × 容器深度（成员行用"入栈后"的深度，闭合行用"出栈后"的深度）
     *   - 对象成员行 `"key": value`；数组元素行 `value`
     *   - 容器跟在键后时开括号与键同行（"a": {）；容器作为数组元素时另起一行
     *   - 空容器闭合括号与开括号同行（{} / []）；非空容器闭合括号另起一行
     *   - 逗号补在下一个成员/元素开始之前（即上一行末尾）
     *
     * 每行带 srcStart/srcEnd（该行覆盖的原文区间，不含缩进）与 indent（缩进层数）：
     * srcStart/srcEnd 只用于**估算扫描进度**（已扫字节 → 外推总行数），不用于重建行文本。
     * 大 body 页随机渲染任意行靠的是本函数产出的**行文本本身**（增量扫描时按序保留），
     * 不必"从字节偏移续扫"（续扫要恢复容器栈，扫描器接口不承载该状态）。
     *
     * 不得拿 srcStart/srcEnd 回原文切片重拼 pretty 行：数字归一（1.0→1、1e3→1000）
     * 与缩进空格都对不上，重拼结果与 JSON.stringify(_, null, 2) 不一致。
     *
     * options.maxLines：至多产出这么多行 —— 增量路径（大文本只扫到可视窗）。
     *   0 = 一行都不产出；undefined / 非数值 = 不限（扫完全文）。
     *
     * 返回形状 { lines, truncated, partial }：
     *   truncated —— 只表示"输入本身非法 / 未闭合"（与 scanAll 同义）。
     *                早停时为 false：早停时扫描器的判定尚未产生，"未证明非法"。
     *   partial   —— 因 maxLines 早停，未覆盖全文（"你看到的不是全部"）。
     *   两者合起来才能区分"body 本身是坏的"与"我们只渲染了一部分"。
     */
    function toLogicalLines(text, options) {
        const src = typeof text === 'string' ? text : '';
        const opt = options && typeof options === 'object' ? options : {};
        const maxLines = (typeof opt.maxLines === 'number' && Number.isFinite(opt.maxLines))
            ? Math.max(0, Math.floor(opt.maxLines)) : Infinity;

        const lines = [];
        const stack = [];   // 容器帧栈（不含顶层）
        // 容器帧状态：
        //   object：key(等键) / awaitValue(已有键、等值) / inValue(值是未闭合的容器) / afterMember(成员已完成)
        //   array ：value(等元素) / inValue(元素是未闭合的容器) / afterElement(元素已完成)
        let cur = null;     // 当前行
        let rootState = 'value'; // 顶层值状态：value(待取值) / open(容器已开) / done(已完成)
        let stopped = false;

        // 开一行；达到 maxLines 上限时拒绝开行并置停止标志（该行之后的内容不再排版）
        function newLine(indent) {
            if (lines.length >= maxLines) { stopped = true; cur = null; return; }
            cur = { text: '', tokens: [], srcStart: -1, srcEnd: -1, indent };
            if (indent > 0) cur.tokens.push({ cls: null, text: INDENT_UNIT.repeat(indent) });
            lines.push(cur);
        }

        // 追加一个 token 片段；带原文偏移时同步维护本行的原文区间
        function addToken(cls, str, start, end) {
            if (!str || !cur) return;
            cur.tokens.push({ cls, text: str });
            if (typeof start === 'number' && start >= 0) {
                if (cur.srcStart < 0) cur.srcStart = start;
                if (typeof end === 'number' && end > cur.srcEnd) cur.srcEnd = end;
            }
        }

        // 给上一行补逗号，并把上一行的原文区间延到逗号末尾
        // （逗号在原文中位于上一行内容与下一个成员/元素之间）
        function appendComma(nextStart) {
            const prev = lines[lines.length - 1];
            if (!prev) return;
            prev.tokens.push({ cls: 'jv-pun', text: ',' });
            if (prev.srcEnd < 0) return;
            const at = findComma(src, prev.srcEnd, nextStart);
            if (at >= 0) prev.srcEnd = at + 1;
        }

        // 容器开始：顶层另起一行；对象成员与键同行；数组元素另起一行
        function beginContainer(ev, open) {
            const top = stack[stack.length - 1];
            if (!top) {
                if (rootState !== 'value') return;
                newLine(0);
                rootState = 'open';
            } else if (top.type === 'object') {
                if (top.state === 'awaitValue') {
                    // 成员的值是容器：开括号与键同行（"a": {）
                    addToken('jv-pun', ':');
                    addToken(null, ' ');
                } else {
                    // 畸形输入：键位上直接出现容器（无键）→ 当作一个无键成员
                    if (top.state === 'afterMember') appendComma(ev.start);
                    newLine(stack.length);
                    top.count++;
                }
                top.state = 'inValue';
            } else {
                // 数组元素是容器：另起一行
                if (top.state === 'afterElement') appendComma(ev.start);
                newLine(stack.length);
                top.count++;
                top.state = 'inValue';
            }
            addToken('jv-pun', open, ev.start, ev.end);
            stack.push({
                type: open === '{' ? 'object' : 'array',
                state: open === '{' ? 'key' : 'value',
                count: 0, // 成员/元素数：0 表示空容器
            });
        }

        // 容器结束：空容器的闭合括号与开括号同行；非空容器的闭合括号另起一行
        function endContainer(ev, close) {
            if (!stack.length) return;
            const frame = stack.pop();
            if (frame.count === 0) {
                addToken('jv-pun', close, ev.start, ev.end);
            } else {
                newLine(stack.length);
                addToken('jv-pun', close, ev.start, ev.end);
            }
            const parent = stack[stack.length - 1];
            if (!parent) rootState = 'done';
            else if (parent.type === 'object') parent.state = 'afterMember';
            else parent.state = 'afterElement';
        }

        // 对象的键：开成员行，键本身着 jv-key
        function beginMember(ev) {
            const top = stack[stack.length - 1];
            if (!top || top.type !== 'object' || top.state === 'awaitValue') {
                // 顶层/数组里的 key 事件，或对象值位上的 key 事件（畸形）→ 当作字符串值
                // （值位上的 key 事件不是键，按字符串着色更贴近其实际含义）
                scalarValue(ev, { cls: 'jv-str', text: JSON.stringify(String(ev.value)) });
                return;
            }
            if (top.state === 'afterMember') appendComma(ev.start);
            newLine(stack.length);
            top.count++;
            const key = formatScalar(ev);
            addToken(key.cls, key.text, ev.start, ev.end);
            top.state = 'awaitValue';
        }

        // 标量值：对象的值跟在 ": " 之后；数组元素独占一行
        function scalarValue(ev, token) {
            const top = stack[stack.length - 1];
            if (!top) {
                if (rootState !== 'value') return;
                newLine(0);
                rootState = 'done';
                addToken(token.cls, token.text, ev.start, ev.end);
                return;
            }
            if (top.type === 'object') {
                if (top.state === 'awaitValue') {
                    addToken('jv-pun', ':');
                    addToken(null, ' ');
                    addToken(token.cls, token.text, ev.start, ev.end);
                } else {
                    // 畸形输入：键位上的标量（无键）→ 当作一个无键成员
                    if (top.state === 'afterMember') appendComma(ev.start);
                    newLine(stack.length);
                    top.count++;
                    addToken(token.cls, token.text, ev.start, ev.end);
                }
                top.state = 'afterMember';
            } else {
                if (top.state === 'afterElement') appendComma(ev.start);
                newLine(stack.length);
                top.count++;
                addToken(token.cls, token.text, ev.start, ev.end);
                top.state = 'afterElement';
            }
        }

        const it = scan(src);
        let step = it.next();
        while (!step.done) {
            const ev = step.value;
            if (ev.type === 'beginObject') beginContainer(ev, '{');
            else if (ev.type === 'beginArray') beginContainer(ev, '[');
            else if (ev.type === 'endObject') endContainer(ev, '}');
            else if (ev.type === 'endArray') endContainer(ev, ']');
            else if (ev.type === 'key') beginMember(ev);
            else if (ev.type === 'string' || ev.type === 'number'
                || ev.type === 'bool' || ev.type === 'null') {
                scalarValue(ev, formatScalar(ev));
            }
            // 其余事件类型：当前扫描器不会产出 —— 显式忽略，不产出空行
            if (stopped) break;
            step = it.next();
        }

        let truncated;
        let partial = false;
        if (stopped) {
            it.return(); // 提前停止：显式收尾扫描器，后续内容不再处理
            truncated = false; // 早停时扫描器的判定尚未产生：未证明非法
            partial = true;    // 但确实没覆盖全文
        } else {
            truncated = !!(step.value && step.value.truncated);
        }

        // 行文本 = token 片段逐字拼接（保证 tokens 与 text 永不失配）
        for (const line of lines) {
            let text = '';
            for (const t of line.tokens) text += t.text;
            line.text = text;
        }

        return { lines, truncated, partial };
    }

    return { apiVersion: API_VERSION, scan, scanAll, toLogicalLines, formatScalar, scanStrict };
});
