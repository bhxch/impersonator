// json-scan.js —— 增量 JSON 扫描器（浏览器/node 双端共享模块）
//
// 本文件在 node 侧被 require、在浏览器侧经 /_admin/viewer/json-scan.js 加载，
// 两侧共用同一份实现（避免"两份解析逻辑漂移"）。
//
// 约束：不依赖任何 node 内建模块、不触碰 DOM。

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ViewerJsonScan = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const API_VERSION = 1;

    return { apiVersion: API_VERSION };
});
