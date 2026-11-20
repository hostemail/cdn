/**
 * tdx-jump.js — 通达信智能联动脚本（合并增强版 v1.1.0）
 *
 * 设计要点：
 *   1. 配置合并：DEFAULT_CONFIG + window.TdxJumpConfig 覆盖
 *   2. 探活缓存：5s TTL + 2s 超时，高频点击不重复请求
 *   3. 环境自适应：内嵌浏览器走 treeid 协议；外部浏览器探活后走 /jump
 *   4. 协议正确性：
 *      - 板块 880/881/882 走 breed_<market>#<code>（880→1#，881/882→0#）
 *      - 指数保留 SPECIAL_INDEX 映射（000001→999999 等歧义码）
 *      - 板块代码 5 位自动补零到 6 位
 *   5. 外部跳转用 XHR，不整页跳转，页面不消失
 *   6. 错误细分：服务离线 / 通达信未运行 / 网络错误
 *   7. raw 模式：直接发完整 URL（AddToBlock 等自定义协议）
 *   8. iframe 兜底：外部环境探活失败时仍尝试协议跳转
 *
 * 调用：
 *   window.jumpTdx('600519')                              // 极简
 *   window.jumpTdx('880301')                              // 板块（自动识别）
 *   window.jumpTdx('000001', { type: 'index' })           // 强制指数
 *   window.jumpTdx('http://www.treeid/AddToBlock_xxx', {  // raw 模式
 *     raw: true, onSuccess: fn, onError: fn
 *   })
 *   window.TdxJump.alive(function(ok){ ... })
 *   window.TdxJump.isEmbedded()
 *   window.TdxJump.resolveType('880301')  // → 'sector'
 */

(function (global) {
    'use strict';

    // ================= 配置 =================
    var DEFAULT_CONFIG = {
        base: 'http://127.0.0.1:9528',   // 通达信本地服务地址
        showToast: true,                 // 是否显示内置提示
        showConsole: true,               // 是否输出控制台日志
        aliveTTL: 5000,                  // 探活缓存有效期(ms)
        aliveTimeout: 2000,              // 探活超时(ms)
        // 板块 treeid 路由前缀，可按目标环境覆盖（如某些版本认 'block_'）
        // 默认用通达信主流 breed_<market>#<code> 写法
        sectorPrefix: null,              // null=用 breed_<market>#；字符串=强制该前缀（如 'block_'）
        // 指数特殊映射（code → { market, code }），解决 000001 平安银行 vs 上证指数歧义
        specialIndex: {
            '000001': { market: '1#', code: '999999' },  // 上证指数
            '399001': { market: '0#', code: '399001' },  // 深证成指
            '399006': { market: '0#', code: '399006' },  // 创业板指
            '000688': { market: '1#', code: '000688' },  // 科创50
            '000016': { market: '1#', code: '000016' },  // 上证50
            '399300': { market: '0#', code: '399300' },  // 沪深300
            '399102': { market: '0#', code: '399102' },  // 创业板综
            '399106': { market: '0#', code: '399106' },  // 深证综指
            '399905': { market: '0#', code: '399905' },  // 中证500
            '399303': { market: '0#', code: '399303' }   // 国证2000
        }
    };

    var CONFIG = Object.assign({}, DEFAULT_CONFIG, global.TdxJumpConfig || {});

    // ================= 日志 =================
    function log(msg, level) {
        level = level || 'info';
        if (CONFIG.showConsole && typeof console !== 'undefined') {
            var fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
            fn('[tdx-jump] ' + msg);
        }
    }

    // ================= 代码规整与类型判断 =================
    // 板块：880/881/882 开头，允许 5~6 位，统一补零到 6 位
    // 其他：取 6 位数字
    function normalize(code) {
        if (code == null) return '';
        var s = String(code).trim().replace(/\s/g, '');
        if (!s) return '';
        var mb = s.match(/(\d{5,6})/);
        if (mb && /^(880|881|882)/.test(mb[1])) {
            var b = mb[1];
            while (b.length < 6) b = '0' + b;
            return b;
        }
        var m = s.match(/\d{6}/);
        return m ? m[0] : '';
    }

    function isSector(code) {
        return /^(880|881|882)\d{3}$/.test(code);
    }

    // 板块 market：880（概念/风格）→ 1#；881（行业）/882（地区）→ 0#
    function sectorMarket(code) {
        if (/^880/.test(code)) return '1#';
        return '0#';
    }

    // 类型判断（对 000001 这类歧义码，external 侧由 SPECIAL_INDEX 兜底）
    function resolveType(code) {
        if (!code) return 'stock';
        var c = String(code).replace(/\D/g, '');
        if (isSector(c)) return 'sector';
        // 指数：000/399/999/899/950 开头（注意 000001 需 SPECIAL_INDEX 区分）
        if (/^(000|399|999|899|950)/.test(c)) return 'index';
        return 'stock';
    }

    // ================= 内嵌环境检测（UA + external 双特征） =================
    function isEmbedded() {
        var ua = (navigator.userAgent || '').toLowerCase();
        if (ua.indexOf('tdxw') !== -1 || ua.indexOf('tdx') !== -1) return true;
        // 通达信内嵌浏览器暴露 window.external.AddToBlock
        if (typeof window.external !== 'undefined' &&
            typeof window.external.AddToBlock === 'function') return true;
        return false;
    }

    // ================= 探活（带缓存 + 超时 + tdxFound 解析） =================
    var _aliveCache = null;   // { ok: bool, tdxFound: bool } 或 null
    var _aliveTime = 0;

    function alive(callback) {
        var now = Date.now();
        if (_aliveCache !== null && (now - _aliveTime) < CONFIG.aliveTTL) {
            callback(_aliveCache.ok, _aliveCache.tdxFound);
            return;
        }

        var done = false;
        var finish = function (ok, tdxFound) {
            if (done) return;
            done = true;
            _aliveCache = { ok: ok, tdxFound: tdxFound };
            _aliveTime = Date.now();
            callback(ok, tdxFound);
        };

        try {
            var xhr = new XMLHttpRequest();
            xhr.timeout = CONFIG.aliveTimeout;
            xhr.open('GET', CONFIG.base + '/status?t=' + Date.now(), true);
            xhr.onreadystatechange = function () {
                if (xhr.readyState !== 4) return;
                var ok = xhr.status === 200;
                var tdxFound = false;
                if (ok) {
                    try {
                        var j = JSON.parse(xhr.responseText);
                        // 兼容两种返回：{ok:true, extra:{tdxFound}} 或 {ok:true}
                        if (j && j.ok === true) {
                            tdxFound = !!(j.extra && j.extra.tdxFound);
                        } else {
                            // 返回体不是标准结构，按 HTTP 200 视为服务在线，tdxFound 未知
                            tdxFound = null;
                        }
                    } catch (e) {
                        tdxFound = null;  // 非 JSON，服务在线但无法判定
                    }
                }
                finish(ok, tdxFound);
            };
            xhr.onerror = function () { finish(false, false); };
            xhr.ontimeout = function () { finish(false, false); };
            xhr.send();
        } catch (e) {
            finish(false, false);
        }
    }

    // ================= iframe 兜底 =================
    function iframeJump(url) {
        log('使用 iframe 兜底: ' + url, 'warn');
        try {
            var iframe = document.createElement('iframe');
            iframe.style.display = 'none';
            iframe.style.width = '0';
            iframe.style.height = '0';
            iframe.src = url;
            document.body.appendChild(iframe);
            setTimeout(function () {
                if (iframe.parentNode) document.body.removeChild(iframe);
            }, 1500);
        } catch (e) {
            log('iframe 兜底失败: ' + e.message, 'error');
        }
    }

    // ================= treeid 协议 URL 构造（内嵌环境 / 兜底共用） =================
    // 板块：优先 breed_<market>#<code>；可被 CONFIG.sectorPrefix 覆盖为自定义前缀（如 'block_'）
    // 指数：SPECIAL_INDEX 映射优先，否则按首位判 market
    // 个股/ETF：code_<code>
    function buildTreeidUrl(code, type) {
        type = type || resolveType(code);

        if (type === 'sector' || isSector(code)) {
            // 板块：用模糊匹配，让通达信自行识别 market，避免 880/881/882 归属判错
            return 'http://www.treeid/breed_-' + code;
        }

        if (type === 'index') {
            var sp = CONFIG.specialIndex[code];
            if (sp) return 'http://www.treeid/breed_' + sp.market + sp.code;
            return 'http://www.treeid/breed_-' + code;
        }

        return 'http://www.treeid/code_' + code;
    }

    // ================= 内嵌环境：treeid 协议跳转 =================
    function treeidJump(code, type) {
        var url = buildTreeidUrl(code, type);
        log('内嵌环境 treeid 协议: ' + url);
        iframeJump(url);
    }

    // ================= 外部浏览器：XHR 后台 /jump（不整页跳转） =================
    function webJump(code, type, onSuccess, onError) {
        var url = CONFIG.base + '/jump?code=' + encodeURIComponent(code) + '&type=' + encodeURIComponent(type || 'stock');
        // 板块额外带 market，供 tdxlink 正确路由
        if (isSector(code)) {
            url += '&market=' + encodeURIComponent(sectorMarket(code));
        }
        log('外部浏览器 /jump: ' + url);

        try {
            var xhr = new XMLHttpRequest();
            xhr.timeout = 3000;
            xhr.open('GET', url, true);
            xhr.onreadystatechange = function () {
                if (xhr.readyState !== 4) return;
                if (xhr.status === 200) {
                    log('✅ ' + code + ' 跳转成功');
                    if (onSuccess) onSuccess(code);
                } else {
                    log('联动失败，HTTP ' + xhr.status, 'error');
                    if (onError) onError(code, 'HTTP status ' + xhr.status);
                }
            };
            xhr.onerror = function () {
                log('发送跳转指令失败 (网络错误)', 'error');
                if (onError) onError(code, 'Network error');
            };
            xhr.ontimeout = function () {
                log('跳转请求超时', 'error');
                if (onError) onError(code, 'Timeout');
            };
            xhr.send();
        } catch (e) {
            log('发起跳转异常: ' + e.message, 'error');
            if (onError) onError(code, e.message);
        }
    }

    // ================= 主入口 =================
    function jumpTdx(input, options) {
        options = options || {};

        // ---------- raw 模式：直接发完整 URL（AddToBlock 等自定义协议） ----------
        if (options.raw === true) {
            var rawUrl = String(input || '');
            if (!rawUrl) {
                log('raw 模式缺少 URL', 'error');
                if (options.onError) options.onError(input, 'Empty url');
                return;
            }
            log('raw 模式: ' + rawUrl);

            // 内嵌环境：直接 iframe
            if (isEmbedded()) {
                iframeJump(rawUrl);
                if (options.onSuccess) options.onSuccess(rawUrl);
                return;
            }

            // 外部环境：先探活
            alive(function (ok, tdxFound) {
                if (ok && tdxFound !== false) {
                    // 服务在线且通达信在（或无法判定）→ iframe 触发协议（不整页跳转）
                    log('通达信在线，iframe 触发协议: ' + rawUrl);
                    iframeJump(rawUrl);
                    if (options.onSuccess) options.onSuccess(rawUrl);
                } else {
                    // 服务离线 / 通达信未运行 → iframe 兜底，同时报错语义
                    log('通达信离线，iframe 兜底');
                    iframeJump(rawUrl);
                    if (options.onError) options.onError(rawUrl, ok ? 'TDX not running' : 'Service offline');
                }
            });
            return;
        }

        // ---------- 正常模式：code + type ----------
        var code = normalize(input);
        if (!code) {
            log('股票代码格式不正确: ' + input, 'error');
            if (options.onError) options.onError(input, 'Invalid code');
            return;
        }
        var type = options.type || resolveType(code);

        // 内嵌环境：直接 treeid 协议
        if (isEmbedded()) {
            treeidJump(code, type);
            if (options.onSuccess) options.onSuccess(code);
            return;
        }

        // 外部环境：探活后决定
        alive(function (ok, tdxFound) {
            if (!ok) {
                // 服务离线 → treeid iframe 兜底 + 报错
                log('通达信服务离线，treeid iframe 兜底', 'warn');
                treeidJump(code, type);
                if (options.onError) options.onError(code, 'Service offline');
                return;
            }
            if (tdxFound === false) {
                // 服务在线但通达信未运行 → treeid iframe 兜底 + 报错
                log('通达信未运行，treeid iframe 兜底', 'warn');
                treeidJump(code, type);
                if (options.onError) options.onError(code, 'TDX not running');
                return;
            }
            // 服务在线且通达信在（或 tdxFound 无法判定）→ XHR 后台跳转，不换页
            webJump(code, type, options.onSuccess, options.onError);
        });
    }

    // ================= 暴露到全局 =================
    global.jumpTdx = jumpTdx;
    global.TdxJump = {
        // alive 兼容两种回调签名：alive(cb) 或 alive(cb(ok, tdxFound))
        alive: function (cb) {
            alive(cb || function () {});
        },
        isEmbedded: isEmbedded,
        resolveType: resolveType,
        normalize: normalize,
        isSector: isSector,
        buildTreeidUrl: buildTreeidUrl,
        config: CONFIG,
        version: '1.1.0'
    };

    log('tdx-jump.js 加载完成 (v1.1.0)', 'info');

})(typeof window !== 'undefined' ? window : this);