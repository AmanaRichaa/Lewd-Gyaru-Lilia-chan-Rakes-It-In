/*:
 * @target MZ
 * @plugindesc Display fix for translated RPG Maker MZ games (dialogue wrap, reflow, ellipsis rendering, UI single-line fit).
 * @author QA Display Fix
 * @orderAfter NameBoxNoUse
 * @orderAfter MessageBetweenLines
 * @orderAfter LL_StandingPicture
 * @orderAfter LL_MenuScreenCustom
 *
 * @param enableMessageWrap
 * @text Enable Message Wrapping
 * @desc Automatically word-wrap Window_Message lines based on real pixel width while preserving normal font size.
 * @type boolean
 * @default true
 *
 * @param reflowMode
 * @text Dialogue Newline Reflow Mode
 * @desc How to handle explicit newlines inside dialogue messages: off, overflowOnly, sentence, all.
 * @type select
 * @option off
 * @option overflowOnly
 * @option sentence
 * @option all
 * @default sentence
 *
 * @param preventWidows
 * @text Prevent Short Widow Lines
 * @desc Avoid leaving a single short word (<= widowMaxChars) alone on the last line of a wrapped paragraph.
 * @type boolean
 * @default true
 *
 * @param widowMaxChars
 * @text Widow Max Characters
 * @desc Maximum visible character count considered a short widow on the last line of a wrapped paragraph.
 * @type number
 * @min 1
 * @max 20
 * @default 8
 *
 * @param rightMargin
 * @text Dialogue Right Margin (px)
 * @desc Extra right-side pixel safety margin inside Window_Message for outline and overhang.
 * @type number
 * @min 0
 * @max 64
 * @default 8
 *
 * @param enableSingleLineFit
 * @text Enable Single-Line UI Fit
 * @desc Compress (up to maxCompressRatio) then shrink (down to minFontScale) single-line UI labels that would overflow.
 * @type boolean
 * @default true
 *
 * @param maxCompressRatio
 * @text Max Horizontal Compression Ratio
 * @desc Maximum measuredWidth / maxWidth allowed via horizontal compression before shrinking font size (1.25 = 25%).
 * @type number
 * @decimals 2
 * @min 1.00
 * @max 1.50
 * @default 1.25
 *
 * @param minFontScale
 * @text Minimum Font Scale
 * @desc Minimum font scale ratio for UI single-line and drawTextEx shrinkage (0.60 = 60%).
 * @type number
 * @decimals 2
 * @min 0.40
 * @max 1.00
 * @default 0.60
 *
 * @param enableDrawTextExWrap
 * @text Enable drawTextEx Wrap
 * @desc Wrap then shrink multi-line drawTextEx blocks (e.g. help/description windows) if they overflow.
 * @type boolean
 * @default true
 *
 * @param replaceEllipsis
 * @text Replace Japanese Ellipsis at Render
 * @desc Render U+2026 (…) as ASCII "..." at draw time so it aligns on the English baseline (data untouched).
 * @type boolean
 * @default true
 *
 * @param traceAdjustments
 * @text Trace Applied Adjustments
 * @desc Record every wrap, compression, or shrink applied in window.__DisplayFixTrace for QA auditing.
 * @type boolean
 * @default true
 *
 * @help TranslationDisplayFix.js
 *
 * Must be placed LAST in js/plugins.js.
 * - Dialogues keep normal font size and native pagination (with visible-height guard and style preservation across pages).
 * - Single-line UI labels that fit naturally are completely untouched (0 pixel diff).
 * - Compatible with NW.js / Chromium 85+ (ES2020, no Intl.Segmenter or .at()).
 */

(() => {
    "use strict";

    const PLUGIN_NAME = "TranslationDisplayFix";
    const rawParams = PluginManager.parameters(PLUGIN_NAME) || {};

    function parseBool(val, def) {
        if (val === undefined || val === null || val === "") return def;
        return String(val).toLowerCase() === "true";
    }
    function parseNum(val, def) {
        if (val === undefined || val === null || val === "") return def;
        const n = Number(val);
        return isNaN(n) ? def : n;
    }
    function parseStr(val, def) {
        if (val === undefined || val === null || val === "") return def;
        return String(val);
    }

    const CFG = {
        enableMessageWrap: parseBool(rawParams.enableMessageWrap, true),
        reflowMode: parseStr(rawParams.reflowMode, "sentence"),
        preventWidows: parseBool(rawParams.preventWidows, true),
        widowMaxChars: parseNum(rawParams.widowMaxChars, 8),
        rightMargin: parseNum(rawParams.rightMargin, 8),
        enableSingleLineFit: parseBool(rawParams.enableSingleLineFit, true),
        maxCompressRatio: parseNum(rawParams.maxCompressRatio, 1.25),
        minFontScale: parseNum(rawParams.minFontScale, 0.60),
        enableDrawTextExWrap: parseBool(rawParams.enableDrawTextExWrap, true),
        replaceEllipsis: parseBool(rawParams.replaceEllipsis, true),
        traceAdjustments: parseBool(rawParams.traceAdjustments, true)
    };

    // Trace & probe registries for Section 3 & 12 verification
    const traceLog = [];
    const activeAdjustedWindows = new Set();
    window.__DisplayFixTrace = traceLog;
    window.__DisplayFixConfig = CFG;
    window.__DisplayFixProbe = function() {
        const stale = [];
        activeAdjustedWindows.forEach(function(win) {
            if (!win) return;
            const isMsg = (typeof Window_Message !== "undefined" && win instanceof Window_Message);
            if (isMsg && !win._textState && !win.isOpen()) {
                if (win._dfPendingPageStyle || win._dfAutoBreaks) {
                    stale.push({ owner: win.constructor ? win.constructor.name : "Window", reason: "stale message state while closed" });
                }
            }
        });
        return stale;
    };

    function recordTrace(entry) {
        if (!CFG.traceAdjustments) return;
        const sceneName = (SceneManager && SceneManager._scene && SceneManager._scene.constructor)
            ? SceneManager._scene.constructor.name
            : "Unknown";
        entry.scene = sceneName;
        traceLog.push(entry);
        if (traceLog.length > 5000) {
            traceLog.splice(0, traceLog.length - 4000);
        }
    }

    // -------------------------------------------------------------------------
    // Private Offscreen Measurement Canvas & Font Cache (Section 7)
    // -------------------------------------------------------------------------
    const measureCanvas = document.createElement("canvas");
    measureCanvas.width = 16;
    measureCanvas.height = 16;
    const measureCtx = measureCanvas.getContext("2d");
    const widthCache = new Map();
    let fontsReadyFlag = false;

    if (typeof document !== "undefined" && document.fonts && document.fonts.ready) {
        document.fonts.ready.then(function() {
            fontsReadyFlag = true;
            widthCache.clear();
        });
    }

    function makeFontSpec(face, size, bold, italic) {
        return (italic ? "Italic " : "") + (bold ? "Bold " : "") + size + "px " + face;
    }

    function measureTextRaw(str, face, size, bold, italic) {
        if (!str) return 0;
        const spec = makeFontSpec(face, size, bold, italic);
        const canCache = fontsReadyFlag || (typeof FontManager !== "undefined" && FontManager.isReady && FontManager.isReady());
        const key = spec + "\u0000" + str;
        if (canCache && widthCache.has(key)) {
            return widthCache.get(key);
        }
        measureCtx.font = spec;
        const w = measureCtx.measureText(str).width;
        if (canCache) {
            if (widthCache.size > 12000) widthCache.clear();
            widthCache.set(key, w);
        }
        return w;
    }

    // -------------------------------------------------------------------------
    // Grapheme Splitter (Chromium 85 / ES2020 safe — no Intl.Segmenter)
    // -------------------------------------------------------------------------
    function splitGraphemes(str) {
        const out = [];
        let i = 0;
        const len = str.length;
        while (i < len) {
            let end = i + 1;
            const c = str.charCodeAt(i);
            // Surrogate pair
            if (c >= 0xD800 && c <= 0xDBFF && end < len) {
                const c2 = str.charCodeAt(end);
                if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
                    end++;
                }
            }
            // Regional indicator pair (flags)
            if (c === 0xD83C && end === i + 2 && i + 3 < len) {
                const lo = str.charCodeAt(i + 1);
                const hi2 = str.charCodeAt(i + 2);
                const lo2 = str.charCodeAt(i + 3);
                if (lo >= 0xDDE6 && lo <= 0xDDFF && hi2 === 0xD83C && lo2 >= 0xDDE6 && lo2 <= 0xDDFF) {
                    end += 2;
                }
            }
            // Combining marks, variation selectors, skin tone modifiers, ZWJ chains
            while (end < len) {
                const nextCh = str.charCodeAt(end);
                // Combining marks (\p{M}) or variation selectors (FE0E/FE0F)
                if (nextCh === 0xFE0E || nextCh === 0xFE0F || (nextCh >= 0x0300 && nextCh <= 0x036F) ||
                    (nextCh >= 0x1AB0 && nextCh <= 0x1AFF) || (nextCh >= 0x1DC0 && nextCh <= 0x1DFF) ||
                    (nextCh >= 0x20D0 && nextCh <= 0x20FF) || (nextCh >= 0xFE20 && nextCh <= 0xFE2F)) {
                    end++;
                    continue;
                }
                // Skin tone modifier surrogate pair (U+1F3FB..U+1F3FF -> D83C DFFB..DFFF)
                if (nextCh === 0xD83C && end + 1 < len) {
                    const lo = str.charCodeAt(end + 1);
                    if (lo >= 0xDFFB && lo <= 0xDFFF) {
                        end += 2;
                        continue;
                    }
                }
                // Zero-Width Joiner chain
                if (nextCh === 0x200D && end + 1 < len) {
                    end++;
                    const j = str.charCodeAt(end);
                    end++;
                    if (j >= 0xD800 && j <= 0xDBFF && end < len) {
                        const j2 = str.charCodeAt(end);
                        if (j2 >= 0xDC00 && j2 <= 0xDFFF) end++;
                    }
                    continue;
                }
                break;
            }
            out.push(str.slice(i, end));
            i = end;
        }
        return out;
    }

    // -------------------------------------------------------------------------
    // Escape Code Tokenizer for Converted MZ Text (\x1b...)
    // -------------------------------------------------------------------------
    // Matches MZ escape codes + optional [param]
    const RE_ESC = /^\x1b([A-Za-z]+|\$|\.|\||\!|>|<|\^|\{|\}|\\)(?:\[([^\]]*)\])?/;
    const RE_POS_CODE = /\x1b(?:PX|PY|LW)\[/i;
    const RE_SENTENCE_END = /[.!?…♡～"'”’]\s*$/;
    const NO_LINE_START = "、。，．・：；？！゛゜ヽヾゝゞ〃仝々〆〇ー―‐／～〜…‥’”）〕］｝〉》」』】ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ♡♪.,!?;:)]}";
    const NO_LINE_END = "‘“（〔［｛〈《「『【([";

    function isCJK(ch) {
        if (!ch) return false;
        const cp = ch.charCodeAt(0);
        return (cp >= 0x3040 && cp <= 0x30FF) || (cp >= 0x3400 && cp <= 0x9FFF) || (cp >= 0xFF01 && cp <= 0xFF60);
    }

    function stripEscapes(s) {
        return s.replace(/\x1b(?:[A-Za-z]+(?:\[[^\]]*\])?|[\$\.\|\!><\^\{\}\\])/g, "");
    }

    function hasVisibleContent(s) {
        if (!s) return false;
        if (/\x1b(?:I\[\d+\]|\$)/i.test(s)) return true;
        return stripEscapes(s).replace(/[\s\u3000\n\r]/g, "").length > 0;
    }

    // Tokenize a single paragraph (no \n) into atomic units: { type: "esc"|"space"|"icon"|"text", raw, code, param }
    function tokenizeParagraph(para) {
        const tokens = [];
        let i = 0;
        const len = para.length;
        while (i < len) {
            if (para.charCodeAt(i) === 0x1b) {
                const m = RE_ESC.exec(para.slice(i));
                if (m) {
                    const code = m[1].toUpperCase();
                    const param = m[2];
                    if (code === "I" && param !== undefined) {
                        tokens.push({ type: "icon", raw: m[0], code: code, param: param });
                    } else {
                        tokens.push({ type: "esc", raw: m[0], code: code, param: param });
                    }
                    i += m[0].length;
                    continue;
                }
            }
            // Collect plain text until next \x1b
            let nextEsc = para.indexOf("\x1b", i);
            if (nextEsc < 0) nextEsc = len;
            const chunk = para.slice(i, nextEsc);
            const graphemes = splitGraphemes(chunk);
            for (let g = 0; g < graphemes.length; g++) {
                const gr = graphemes[g];
                if (gr === " " || gr === "\t") {
                    tokens.push({ type: "space", raw: gr });
                } else {
                    tokens.push({ type: "char", raw: gr });
                }
            }
            i = nextEsc;
        }
        return tokens;
    }

    function nextFontSize(cur, code, param) {
        if (code === "{") return cur <= 96 ? cur + 12 : cur;
        if (code === "}") return cur >= 24 ? cur - 12 : cur;
        if (code === "FS" && param !== undefined) {
            const n = parseInt(param, 10);
            if (!isNaN(n) && n > 0) return n;
        }
        return cur;
    }

    // Measure an array of tokens with exact Section 4 rule: max(sum of graphemes, whole run)
    function measureTokensWidth(tokens, face, initFontSize, bold, italic) {
        let fontSize = initFontSize;
        let total = 0;
        let runBuf = "";
        let runSum = 0;
        const iconAdvance = (typeof ImageManager !== "undefined" && ImageManager.iconWidth ? ImageManager.iconWidth : 32) + 4;

        function flushRun() {
            if (!runBuf) return;
            const whole = measureTextRaw(runBuf, face, fontSize, bold, italic);
            total += Math.max(runSum, whole);
            runBuf = "";
            runSum = 0;
        }

        for (let i = 0; i < tokens.length; i++) {
            const tk = tokens[i];
            if (tk.type === "esc") {
                const nf = nextFontSize(fontSize, tk.code, tk.param);
                if (nf !== fontSize) {
                    flushRun();
                    fontSize = nf;
                }
            } else if (tk.type === "icon") {
                flushRun();
                total += iconAdvance;
            } else {
                runBuf += tk.raw;
                runSum += measureTextRaw(tk.raw, face, fontSize, bold, italic);
            }
        }
        flushRun();
        return { width: total, endFontSize: fontSize };
    }

    // Group tokens into breakable segments (words / hyphenated parts / ellipsis+letter / icon+word / CJK kinsoku)
    function groupBreakableSegments(tokens) {
        const segs = [];
        let cur = [];

        function pushCur() {
            if (cur.length > 0) {
                segs.push(cur);
                cur = [];
            }
        }

        for (let i = 0; i < tokens.length; i++) {
            const tk = tokens[i];
            const prev = cur.length > 0 ? cur[cur.length - 1] : null;
            const next = i + 1 < tokens.length ? tokens[i + 1] : null;

            if (tk.type === "space") {
                pushCur();
                segs.push([tk]);
                continue;
            }

            if (tk.type === "icon") {
                if (cur.length > 0 && cur.some(function(x) { return x.type !== "esc"; })) {
                    pushCur();
                }
                cur.push(tk);
                // Allow break after icon followed by a word/char
                if (next && next.type === "char") {
                    pushCur();
                }
                continue;
            }

            if (tk.type === "esc") {
                cur.push(tk);
                continue;
            }

            // tk.type === "char"
            const ch = tk.raw;
            if (prev && prev.type === "char") {
                const pch = prev.raw;
                // Break between CJK chars respecting kinsoku
                if ((isCJK(pch) || isCJK(ch)) && NO_LINE_START.indexOf(ch) < 0 && NO_LINE_END.indexOf(pch) < 0) {
                    pushCur();
                }
            }

            cur.push(tk);

            // Break after hyphen between letters (e.g. heads-up)
            if (ch === "-" && prev && prev.type === "char" && /[A-Za-z]/.test(prev.raw) &&
                next && next.type === "char" && /[A-Za-z]/.test(next.raw)) {
                pushCur();
                continue;
            }

            // Break after "..." or "…" followed by a letter
            if (ch === "\u2026" && next && next.type === "char" && /[A-Za-z]/.test(next.raw)) {
                pushCur();
                continue;
            }
            if (ch === "." && cur.length >= 3 &&
                cur[cur.length - 2].raw === "." && cur[cur.length - 3].raw === "." &&
                next && next.type === "char" && /[A-Za-z]/.test(next.raw)) {
                pushCur();
                continue;
            }
        }
        pushCur();
        return segs;
    }

    function tokensToString(tokens) {
        let s = "";
        for (let i = 0; i < tokens.length; i++) s += tokens[i].raw;
        return s;
    }

    function trimTrailingSpaces(tokens) {
        let end = tokens.length;
        while (end > 0 && tokens[end - 1].type === "space") end--;
        return tokens.slice(0, end);
    }

    function trimLeadingSpaces(tokens) {
        let start = 0;
        while (start < tokens.length && tokens[start].type === "space") start++;
        return tokens.slice(start);
    }

    // Wrap a single paragraph into an array of line strings, with optional widow prevention
    function wrapSingleParagraph(para, availW, face, initFontSize, bold, italic, preventWidows, widowMaxChars) {
        const tokens = tokenizeParagraph(para);
        const fullMeas = measureTokensWidth(tokens, face, initFontSize, bold, italic);
        if (fullMeas.width <= availW) {
            return { lines: [para], wrapped: false, endFontSize: fullMeas.endFontSize };
        }

        const segs = groupBreakableSegments(tokens);
        const linesTokens = [];
        let curLine = [];
        let curFontSize = initFontSize;

        function lineWidth(tks) {
            return measureTokensWidth(tks, face, curFontSize, bold, italic).width;
        }

        for (let si = 0; si < segs.length; si++) {
            const seg = segs[si];
            const isSpaceSeg = (seg.length === 1 && seg[0].type === "space");

            // Skip leading space at start of wrapped line
            if (curLine.length === 0 && isSpaceSeg) {
                continue;
            }

            const candidate = curLine.concat(seg);
            const candMeas = measureTokensWidth(candidate, face, curFontSize, bold, italic);

            if (candMeas.width <= availW) {
                curLine = candidate;
            } else if (curLine.length > 0) {
                // Flush current line
                const trimmed = trimTrailingSpaces(curLine);
                const endFs = measureTokensWidth(trimmed, face, curFontSize, bold, italic).endFontSize;
                linesTokens.push({ tokens: trimmed, startFontSize: curFontSize });
                curFontSize = endFs;
                curLine = [];
                if (!isSpaceSeg) {
                    // Re-process this segment on the new line
                    si--;
                }
            } else {
                // Single segment exceeds availW: split between grapheme clusters!
                let part = [];
                for (let ti = 0; ti < seg.length; ti++) {
                    const testPart = part.concat([seg[ti]]);
                    if (part.length > 0 && measureTokensWidth(testPart, face, curFontSize, bold, italic).width > availW) {
                        const endFs = measureTokensWidth(part, face, curFontSize, bold, italic).endFontSize;
                        linesTokens.push({ tokens: part, startFontSize: curFontSize });
                        curFontSize = endFs;
                        part = [seg[ti]];
                    } else {
                        part = testPart;
                    }
                }
                curLine = part;
            }
        }
        if (curLine.length > 0) {
            const trimmed = trimTrailingSpaces(curLine);
            if (trimmed.length > 0) {
                linesTokens.push({ tokens: trimmed, startFontSize: curFontSize });
            }
        }

        // Widow prevention (Section 4): if wrapped into >= 2 lines and last line has <= widowMaxChars visible chars
        if (preventWidows && linesTokens.length >= 2) {
            const lastEntry = linesTokens[linesTokens.length - 1];
            const prevEntry = linesTokens[linesTokens.length - 2];
            const lastVis = stripEscapes(tokensToString(lastEntry.tokens)).trim();
            if (lastVis.length > 0 && lastVis.length <= widowMaxChars) {
                // Find last space in prevEntry
                let lastSpaceIdx = -1;
                for (let k = prevEntry.tokens.length - 1; k >= 0; k--) {
                    if (prevEntry.tokens[k].type === "space") {
                        lastSpaceIdx = k;
                        break;
                    }
                }
                if (lastSpaceIdx > 0) {
                    const newPrev = trimTrailingSpaces(prevEntry.tokens.slice(0, lastSpaceIdx));
                    const movedWord = trimLeadingSpaces(prevEntry.tokens.slice(lastSpaceIdx + 1));
                    const newPrevVis = stripEscapes(tokensToString(newPrev)).trim();
                    if (newPrevVis.length > widowMaxChars && movedWord.length > 0) {
                        const newLast = movedWord.concat([{ type: "space", raw: " " }], lastEntry.tokens);
                        const prevEndFs = measureTokensWidth(newPrev, face, prevEntry.startFontSize, bold, italic).endFontSize;
                        const newLastW = measureTokensWidth(newLast, face, prevEndFs, bold, italic).width;
                        if (newLastW <= availW) {
                            prevEntry.tokens = newPrev;
                            lastEntry.tokens = newLast;
                            lastEntry.startFontSize = prevEndFs;
                        }
                    }
                }
            }
        }

        const outLines = linesTokens.map(function(e) { return tokensToString(e.tokens); });
        const finalFs = linesTokens.length > 0
            ? measureTokensWidth(linesTokens[linesTokens.length - 1].tokens, face, linesTokens[linesTokens.length - 1].startFontSize, bold, italic).endFontSize
            : initFontSize;
        return { lines: outLines.length ? outLines : [""], wrapped: outLines.length > 1, endFontSize: finalFs };
    }

    // -------------------------------------------------------------------------
    // Window Owner Tracking via Window.prototype.contents
    // -------------------------------------------------------------------------
    const bitmapOwnerMap = new WeakMap();
    const contentsDesc = Object.getOwnPropertyDescriptor(Window.prototype, "contents");
    if (contentsDesc && contentsDesc.set) {
        Object.defineProperty(Window.prototype, "contents", {
            get: contentsDesc.get,
            set: function(value) {
                contentsDesc.set.call(this, value);
                if (value) {
                    bitmapOwnerMap.set(value, this);
                }
            },
            configurable: true
        });
    }

    // -------------------------------------------------------------------------
    // Dialogue Processing (Window_Message — Section 4)
    // -------------------------------------------------------------------------
    let inMessageDrawDepth = 0;

    function processMessageText(win, text, newLineX) {
        if (!text) return { text: text, autoBreaks: new Set(), adjusted: false };
        // Section 7: do not reflow/wrap if explicit positioning codes exist
        if (RE_POS_CODE.test(text)) {
            return { text: text, autoBreaks: new Set(), adjusted: false };
        }

        let work = text;
        let ellipsisReplaced = false;
        if (CFG.replaceEllipsis && work.indexOf("\u2026") >= 0) {
            work = work.replace(/\u2026/g, "...");
            ellipsisReplaced = true;
        }

        if (!CFG.enableMessageWrap) {
            return { text: work, autoBreaks: new Set(), adjusted: ellipsisReplaced };
        }

        const visibleW = Math.min(win.contents ? win.contents.width : win.innerWidth, win.innerWidth);
        const availW = visibleW - newLineX - CFG.rightMargin;
        const face = win.contents ? win.contents.fontFace : $gameSystem.mainFontFace();
        const baseSize = $gameSystem.mainFontSize();
        const bold = win.contents ? !!win.contents.fontBold : false;
        const italic = win.contents ? !!win.contents.fontItalic : false;

        // Section 4 guard: refuse to wrap if zone < 3 characters wide
        const avgCharW = measureTextRaw("a", face, baseSize, bold, italic) || 11.5;
        if (availW < avgCharW * 3) {
            return { text: work, autoBreaks: new Set(), adjusted: ellipsisReplaced };
        }

        const rawLines = work.split("\n");
        let speakerLine = null;
        let bodyLines = rawLines;

        // Protect NameBoxNoUse speaker header line (line 0) from reflow/merging!
        if ($gameMessage && $gameMessage.speakerName && $gameMessage.speakerName() && rawLines.length > 1) {
            const firstStripped = stripEscapes(rawLines[0]).trim();
            const spName = $gameMessage.speakerName().trim();
            if (firstStripped === spName) {
                speakerLine = rawLines[0];
                bodyLines = rawLines.slice(1);
            }
        }

        // Drop trailing blank/ideographic-space-only lines left behind after \F[...] stripping
        let droppedTrailingBlank = false;
        while (bodyLines.length > 1 && !hasVisibleContent(bodyLines[bodyLines.length - 1])) {
            bodyLines.pop();
            droppedTrailingBlank = true;
        }

        // Apply reflowMode on bodyLines
        const mode = CFG.reflowMode;
        let paragraphs = [];
        let reflowed = false;

        if (mode === "sentence") {
            let buf = bodyLines[0];
            for (let i = 1; i < bodyLines.length; i++) {
                const nextLine = bodyLines[i];
                const prevClean = stripEscapes(buf);
                const nextClean = stripEscapes(nextLine);
                if (nextClean.trim() === "" || prevClean.trim() === "" || RE_SENTENCE_END.test(prevClean)) {
                    paragraphs.push(buf);
                    buf = nextLine;
                } else {
                    buf = buf.replace(/\s+$/, "") + " " + nextLine.replace(/^\s+/, "");
                    reflowed = true;
                }
            }
            paragraphs.push(buf);
        } else if (mode === "all") {
            let buf = bodyLines[0];
            for (let i = 1; i < bodyLines.length; i++) {
                const nextLine = bodyLines[i];
                if (stripEscapes(nextLine).trim() === "" || stripEscapes(buf).trim() === "") {
                    paragraphs.push(buf);
                    buf = nextLine;
                } else {
                    buf = buf.replace(/\s+$/, "") + " " + nextLine.replace(/^\s+/, "");
                    reflowed = true;
                }
            }
            paragraphs.push(buf);
        } else if (mode === "overflowOnly") {
            let i = 0;
            let curFs = baseSize;
            while (i < bodyLines.length) {
                let buf = bodyLines[i];
                let m = measureTokensWidth(tokenizeParagraph(buf), face, curFs, bold, italic);
                // If this line overflows and the next line isn't empty, rejoin it so wrapping doesn't orphan the next line
                while (m.width > availW && i + 1 < bodyLines.length && stripEscapes(bodyLines[i + 1]).trim() !== "") {
                    i++;
                    buf = buf.replace(/\s+$/, "") + " " + bodyLines[i].replace(/^\s+/, "");
                    reflowed = true;
                    m = measureTokensWidth(tokenizeParagraph(buf), face, curFs, bold, italic);
                }
                paragraphs.push(buf);
                curFs = m.endFontSize;
                i++;
            }
        } else {
            // "off"
            paragraphs = bodyLines.slice();
        }

        // Wrap each paragraph and track auto-inserted break positions
        const finalLines = [];
        const autoBreakLineFlags = []; // true if newline AFTER finalLines[k] was auto-inserted
        if (speakerLine !== null) {
            finalLines.push(speakerLine);
            autoBreakLineFlags.push(false);
        }

        let curFontSize = baseSize;
        let didWrap = false;
        for (let pi = 0; pi < paragraphs.length; pi++) {
            const p = paragraphs[pi];
            const res = wrapSingleParagraph(
                p, availW, face, curFontSize, bold, italic,
                CFG.preventWidows, CFG.widowMaxChars
            );
            curFontSize = res.endFontSize;
            if (res.wrapped) didWrap = true;
            for (let li = 0; li < res.lines.length; li++) {
                finalLines.push(res.lines[li]);
                // Newlines inside a wrapped paragraph are auto-breaks; between paragraphs are explicit
                autoBreakLineFlags.push(li < res.lines.length - 1);
            }
        }

        const outText = finalLines.join("\n");
        const autoBreaks = new Set();
        let pos = 0;
        for (let k = 0; k < finalLines.length - 1; k++) {
            pos += finalLines[k].length;
            if (autoBreakLineFlags[k]) {
                autoBreaks.add(pos);
            }
            pos += 1; // '\n'
        }

        const changed = (outText !== text);
        if (changed) {
            recordTrace({
                kind: "message_layout",
                owner: "Window_Message",
                availW: Math.round(availW * 10) / 10,
                reflowed: reflowed,
                wrapped: didWrap,
                ellipsisReplaced: ellipsisReplaced,
                droppedTrailingBlank: droppedTrailingBlank,
                beforeLines: rawLines.length,
                afterLines: finalLines.length,
                sample: stripEscapes(outText).slice(0, 80)
            });
        }
        return { text: outText, autoBreaks: autoBreaks, adjusted: changed };
    }

    // Wrap Window_Message methods
    const _Window_Message_startMessage = Window_Message.prototype.startMessage;
    Window_Message.prototype.startMessage = function() {
        this._dfPendingPageStyle = null;
        this._dfAutoBreaks = null;
        this._dfInStartMessage = true;
        activeAdjustedWindows.add(this);
        try {
            _Window_Message_startMessage.apply(this, arguments);
        } finally {
            this._dfInStartMessage = false;
        }
    };

    const _Window_Message_createTextState = Window_Message.prototype.createTextState;
    Window_Message.prototype.createTextState = function(text, x, y, width) {
        const textState = _Window_Message_createTextState.apply(this, arguments);
        if (this._dfInStartMessage && textState && typeof textState.text === "string") {
            const nlx = this.newLineX(textState);
            const processed = processMessageText(this, textState.text, nlx);
            textState.text = processed.text;
            this._dfAutoBreaks = processed.autoBreaks;
        }
        return textState;
    };

    const _Window_Message_newPage = Window_Message.prototype.newPage;
    Window_Message.prototype.newPage = function(textState) {
        const saved = this._dfPendingPageStyle;
        this._dfPendingPageStyle = null;
        _Window_Message_newPage.apply(this, arguments);
        if (saved && this.contents) {
            this.contents.textColor = saved.textColor;
            this.contents.fontSize = saved.fontSize;
            this.contents.outlineColor = saved.outlineColor;
            this.contents.outlineWidth = saved.outlineWidth;
            if (saved.lineShowFast) {
                this._lineShowFast = true;
            }
            textState.height = this.calcTextHeight(textState);
        }
    };

    const _Window_Message_needsNewPage = Window_Message.prototype.needsNewPage;
    Window_Message.prototype.needsNewPage = function(textState) {
        if (!textState || this.isEndOfText(textState)) return false;
        const rest = textState.text.slice(textState.index);
        // Never open a blank continuation page
        if (!hasVisibleContent(rest)) return false;
        const visibleH = Math.min(this.contents ? this.contents.height : this.innerHeight, this.innerHeight);
        return textState.y + textState.height > visibleH;
    };

    const _Window_Message_processNewLine = Window_Message.prototype.processNewLine;
    Window_Message.prototype.processNewLine = function(textState) {
        const nlIndex = textState.index - 1;
        const wasAuto = !!(this._dfAutoBreaks && this._dfAutoBreaks.has(nlIndex));
        const prevFast = !!this._lineShowFast;
        const snapColor = this.contents ? this.contents.textColor : null;
        const snapSize = this.contents ? this.contents.fontSize : null;
        const snapOutColor = this.contents ? this.contents.outlineColor : null;
        const snapOutW = this.contents ? this.contents.outlineWidth : null;

        _Window_Message_processNewLine.apply(this, arguments);

        if (wasAuto && prevFast) {
            this._lineShowFast = true;
        }
        if (this.needsNewPage(textState) && this.contents) {
            this._dfPendingPageStyle = {
                textColor: snapColor,
                fontSize: snapSize,
                outlineColor: snapOutColor,
                outlineWidth: snapOutW,
                lineShowFast: wasAuto && prevFast
            };
        }
    };

    const _Window_Message_terminateMessage = Window_Message.prototype.terminateMessage;
    Window_Message.prototype.terminateMessage = function() {
        this._dfPendingPageStyle = null;
        this._dfAutoBreaks = null;
        _Window_Message_terminateMessage.apply(this, arguments);
    };

    // Grapheme-safe character consumption + flag during Window_Message drawing
    const _Window_Message_processCharacter = Window_Message.prototype.processCharacter;
    Window_Message.prototype.processCharacter = function(textState) {
        const c = textState.text[textState.index];
        // Consume full grapheme cluster when normal character (non-control, non-newline)
        if (c && c.charCodeAt(0) >= 0x20) {
            const start = textState.index;
            let end = start + 1;
            const code = c.charCodeAt(0);
            const txt = textState.text;
            const len = txt.length;
            if (code >= 0xD800 && code <= 0xDBFF && end < len) {
                const c2 = txt.charCodeAt(end);
                if (c2 >= 0xDC00 && c2 <= 0xDFFF) end++;
            }
            while (end < len) {
                const nc = txt.charCodeAt(end);
                if (nc === 0xFE0E || nc === 0xFE0F || (nc >= 0x0300 && nc <= 0x036F) ||
                    (nc >= 0x1AB0 && nc <= 0x1AFF) || (nc >= 0x1DC0 && nc <= 0x1DFF) ||
                    (nc >= 0x20D0 && nc <= 0x20FF) || (nc >= 0xFE20 && nc <= 0xFE2F)) {
                    end++;
                    continue;
                }
                if (nc === 0xD83C && end + 1 < len && txt.charCodeAt(end + 1) >= 0xDFFB && txt.charCodeAt(end + 1) <= 0xDFFF) {
                    end += 2;
                    continue;
                }
                if (nc === 0x200D && end + 1 < len) {
                    end++;
                    const j = txt.charCodeAt(end);
                    end++;
                    if (j >= 0xD800 && j <= 0xDBFF && end < len && txt.charCodeAt(end) >= 0xDC00 && txt.charCodeAt(end) <= 0xDFFF) {
                        end++;
                    }
                    continue;
                }
                break;
            }
            if (end > start + 1) {
                const cluster = txt.slice(start, end);
                textState.buffer += cluster;
                textState.index = end;
                return;
            }
        }
        inMessageDrawDepth++;
        try {
            _Window_Message_processCharacter.apply(this, arguments);
        } finally {
            inMessageDrawDepth--;
        }
    };

    const _Window_Message_flushTextState = Window_Message.prototype.flushTextState;
    Window_Message.prototype.flushTextState = function(textState) {
        inMessageDrawDepth++;
        try {
            _Window_Message_flushTextState.apply(this, arguments);
        } finally {
            inMessageDrawDepth--;
        }
    };

    // -------------------------------------------------------------------------
    // Single-Line UI Label Fit (Bitmap.prototype.drawText — Section 3 & 5)
    // -------------------------------------------------------------------------
    let inSingleLineFit = false;
    const _Bitmap_drawText = Bitmap.prototype.drawText;
    Bitmap.prototype.drawText = function(text, x, y, maxWidth, lineHeight, align) {
        if (inSingleLineFit || inMessageDrawDepth > 0 || text === undefined || text === null) {
            return _Bitmap_drawText.apply(this, arguments);
        }
        let str = String(text);
        if (str.length === 0) {
            return _Bitmap_drawText.apply(this, arguments);
        }

        const owner = bitmapOwnerMap.get(this);
        // Never touch Window_Message drawing via drawText
        if (owner && typeof Window_Message !== "undefined" && owner instanceof Window_Message) {
            return _Bitmap_drawText.apply(this, arguments);
        }

        let replaced = false;
        if (CFG.replaceEllipsis && str.indexOf("\u2026") >= 0) {
            str = str.replace(/\u2026/g, "...");
            replaced = true;
        }

        if (!CFG.enableSingleLineFit || !(maxWidth > 0)) {
            if (replaced) {
                return _Bitmap_drawText.call(this, str, x, y, maxWidth, lineHeight, align);
            }
            return _Bitmap_drawText.apply(this, arguments);
        }

        const origSize = this.fontSize;
        const mw = this.measureTextWidth(str);

        // Scope guard: if text fits naturally, pass straight through with 0 change!
        if (mw <= maxWidth + 0.5) {
            if (replaced) {
                return _Bitmap_drawText.call(this, str, x, y, maxWidth, lineHeight, align);
            }
            return _Bitmap_drawText.apply(this, arguments);
        }

        // Needs adjustment: allow up to maxCompressRatio (1.25 = 25% compression), else shrink font down to minFontScale
        const ownerName = owner && owner.constructor ? owner.constructor.name : "Bitmap";
        const limitW = maxWidth * CFG.maxCompressRatio;
        let newSize = origSize;
        if (mw > limitW) {
            const minSize = Math.max(10, Math.round(origSize * CFG.minFontScale));
            while (newSize > minSize) {
                newSize--;
                const testW = measureTextRaw(str, this.fontFace, newSize, this.fontBold, this.fontItalic);
                if (testW <= limitW) break;
            }
        }

        recordTrace({
            kind: newSize < origSize ? "single_line_shrink" : "single_line_compress",
            owner: ownerName,
            text: str,
            x: x, y: y, maxWidth: maxWidth,
            measuredWidth: Math.round(mw * 10) / 10,
            origFontSize: origSize,
            newFontSize: newSize
        });

        inSingleLineFit = true;
        this.fontSize = newSize;
        try {
            return _Bitmap_drawText.call(this, str, x, y, maxWidth, lineHeight, align);
        } finally {
            this.fontSize = origSize;
            inSingleLineFit = false;
        }
    };

    // -------------------------------------------------------------------------
    // Multi-line drawTextEx Block Fit (Window_Help, descriptions — Section 5)
    // -------------------------------------------------------------------------
    const _Window_Base_drawTextEx = Window_Base.prototype.drawTextEx;
    Window_Base.prototype.drawTextEx = function(text, x, y, width) {
        if (!CFG.enableDrawTextExWrap || !text ||
            (typeof Window_Message !== "undefined" && this instanceof Window_Message) ||
            (typeof Window_NameBox !== "undefined" && this instanceof Window_NameBox) ||
            !this.visible || this.width <= 0 || this.innerWidth <= 0) {
            return _Window_Base_drawTextEx.apply(this, arguments);
        }
        let work = String(text);
        if (CFG.replaceEllipsis && work.indexOf("\u2026") >= 0) {
            work = work.replace(/\u2026/g, "...");
        }
        const availW = (width && width > 0) ? width : (this.innerWidth - x);
        const availH = this.innerHeight - y;
        if (availW <= 0 || availH <= 0 || RE_POS_CODE.test(work)) {
            return _Window_Base_drawTextEx.call(this, work, x, y, width);
        }

        const converted = this.convertEscapeCharacters(work);
        const face = this.contents ? this.contents.fontFace : $gameSystem.mainFontFace();
        const baseSize = this.contents ? this.contents.fontSize : $gameSystem.mainFontSize();
        const bold = this.contents ? !!this.contents.fontBold : false;
        const italic = this.contents ? !!this.contents.fontItalic : false;

        // Check if already fits without any wrapping or shrinking (0 pixel diff for untouched screens!)
        const origLines = converted.split("\n");
        let needsWrap = false;
        for (let i = 0; i < origLines.length; i++) {
            if (measureTokensWidth(tokenizeParagraph(origLines[i]), face, baseSize, bold, italic).width > availW) {
                needsWrap = true;
                break;
            }
        }
        const origTotalH = origLines.length * this.lineHeight();
        if (!needsWrap && origTotalH <= availH) {
            return _Window_Base_drawTextEx.call(this, work, x, y, width);
        }

        // Wrap and shrink progressively down to minFontScale if height exceeds availH
        const minSize = Math.max(10, Math.round(baseSize * CFG.minFontScale));
        let chosenSize = baseSize;
        let chosenLines = origLines;
        for (let fs = baseSize; fs >= minSize; fs--) {
            const wrapped = [];
            for (let i = 0; i < origLines.length; i++) {
                const res = wrapSingleParagraph(origLines[i], availW, face, fs, bold, italic, false, 0);
                for (let j = 0; j < res.lines.length; j++) wrapped.push(res.lines[j]);
            }
            const scaledLH = Math.max(fs + 4, Math.round(this.lineHeight() * (fs / baseSize)));
            chosenSize = fs;
            chosenLines = wrapped;
            if (wrapped.length * scaledLH <= availH) break;
        }

        recordTrace({
            kind: "drawTextEx_fit",
            owner: this.constructor ? this.constructor.name : "Window",
            availW: availW, availH: availH,
            origFontSize: baseSize, newFontSize: chosenSize,
            lines: chosenLines.length,
            sample: stripEscapes(work).slice(0, 60)
        });

        const savedReset = this.resetFontSettings;
        const savedLH = this.lineHeight;
        const ratio = chosenSize / baseSize;
        this.resetFontSettings = function() {
            savedReset.call(this);
            this.contents.fontSize = chosenSize;
        };
        if (chosenSize < baseSize) {
            this.lineHeight = function() {
                return Math.max(chosenSize + 4, Math.round(savedLH.call(this) * ratio));
            };
        }
        try {
            const textState = this.createTextState(chosenLines.join("\n"), x, y, width);
            // Already converted, avoid double-converting escapes
            textState.text = chosenLines.join("\n");
            this.resetFontSettings();
            this.processAllText(textState);
            return textState.outputWidth;
        } finally {
            this.resetFontSettings = savedReset;
            this.lineHeight = savedLH;
            this.resetFontSettings();
        }
    };
})();
