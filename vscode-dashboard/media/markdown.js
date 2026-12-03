// A small GitHub-flavored markdown renderer for review comments, with syntax
// highlighting of Python and XML code blocks. It builds DOM nodes and only ever
// sets textContent, so comment text can't inject markup.
(function () {
    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    // ------------------------------------------------------------ highlighting

    const PY_KEYWORDS = new Set(('and as assert async await break class continue def del elif else except finally for from '
        + 'global if import in is lambda nonlocal not or pass raise return try while with yield match case').split(' '));
    const PY_CONSTANTS = new Set(['True', 'False', 'None', 'self', 'cls']);
    const PY_BUILTINS = new Set(('abs all any bool dict enumerate filter float getattr hasattr int isinstance len list map '
        + 'max min next print range repr round set setattr sorted str sum super tuple type zip').split(' '));

    // One alternation, tried in order at each position: comments, strings, numbers, decorators, names, the rest.
    const PY_TOKEN = new RegExp([
        /(#[^\n]*)/.source,
        /([rRbBuUfF]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?))/.source,
        /(\b(?:0[xXoObB][\da-fA-F_]+|\d[\d_]*\.?[\d_]*(?:[eE][+-]?\d+)?j?)\b)/.source,
        /(@[\w.]+)/.source,
        /([A-Za-z_]\w*)/.source,
    ].join('|'), 'g');

    function highlightPython(code, out) {
        let last = 0;
        let previous = '';
        for (const m of code.matchAll(PY_TOKEN)) {
            if (m.index > last) out.append(code.slice(last, m.index));
            last = m.index + m[0].length;
            const [text, comment, string, number, decorator, name] = m;
            let cls = '';
            if (comment) cls = 'tok-comment';
            else if (string) cls = 'tok-string';
            else if (number) cls = 'tok-number';
            else if (decorator) cls = 'tok-decorator';
            else if (name) {
                if (PY_KEYWORDS.has(name)) cls = 'tok-keyword';
                else if (PY_CONSTANTS.has(name)) cls = 'tok-constant';
                else if (previous === 'def') cls = 'tok-function';
                else if (previous === 'class') cls = 'tok-class';
                else if (/^\s*\(/.test(code.slice(last))) cls = PY_BUILTINS.has(name) ? 'tok-builtin' : 'tok-function';
                else if (/^[A-Z][A-Z\d_]+$/.test(name)) cls = 'tok-constant';
                previous = name;
            }
            out.append(cls ? el('span', cls, text) : text);
        }
        if (last < code.length) out.append(code.slice(last));
    }

    const XML_TOKEN = /(<!--[\s\S]*?(?:-->|$))|(<!\[CDATA\[[\s\S]*?(?:\]\]>|$))|(<\/?)([\w:.-]+)((?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"]*"?|'[^']*'?))?)*)(\s*\/?>)?|(&[#\w]+;)/g;
    const XML_ATTR = /([\w:.-]+)(?:(\s*=\s*)("[^"]*"?|'[^']*'?))?/g;

    function highlightXml(code, out) {
        let last = 0;
        for (const m of code.matchAll(XML_TOKEN)) {
            if (m.index > last) out.append(code.slice(last, m.index));
            last = m.index + m[0].length;
            const [text, comment, cdata, open, tagName, attrs, close, entity] = m;
            if (comment) out.append(el('span', 'tok-comment', text));
            else if (cdata) out.append(el('span', 'tok-string', text));
            else if (entity) out.append(el('span', 'tok-constant', text));
            else {
                out.append(el('span', 'tok-punct', open), el('span', 'tok-tag', tagName));
                let at = 0;
                for (const a of (attrs || '').matchAll(XML_ATTR)) {
                    if (a.index > at) out.append(attrs.slice(at, a.index));
                    at = a.index + a[0].length;
                    out.append(el('span', 'tok-attr', a[1]));
                    if (a[2]) out.append(a[2], el('span', 'tok-string', a[3]));
                }
                if (attrs && at < attrs.length) out.append(attrs.slice(at));
                if (close) out.append(el('span', 'tok-punct', close));
            }
        }
        if (last < code.length) out.append(code.slice(last));
    }

    const LANGUAGES = {
        py: highlightPython, python: highlightPython, python3: highlightPython, pycon: highlightPython,
        xml: highlightXml, html: highlightXml, qweb: highlightXml,
    };

    /** The language of a block: its fence label, else a guess from the file it comments on and its content. */
    function blockLanguage(label, code, path) {
        label = label.toLowerCase();
        if (LANGUAGES[label]) return label;
        if (label && label !== 'suggestion') return '';
        if (/^\s*</.test(code)) return 'xml';
        // Code in Odoo's XML files is mostly Python (salary rules, server actions, domains).
        if (!path || /\.(py|xml)$/.test(path)) return 'python';
        return '';
    }

    /** Highlighted `code`, one <span class="md-line"> per line (tokens split at line breaks). */
    function highlightedLines(code, lang) {
        const flat = el('code');
        if (lang) LANGUAGES[lang](code, flat);
        else flat.textContent = code;
        const lines = [el('span', 'md-line')];
        for (const node of [...flat.childNodes]) {
            const parts = node.textContent.split('\n');
            parts.forEach((part, i) => {
                if (i) lines.push(el('span', 'md-line'));
                if (part) lines[lines.length - 1].append(node.nodeType === 1 ? el('span', node.className, part) : part);
            });
        }
        return lines;
    }

    /** A suggestion as GitHub shows it: the commented lines removed, the suggested ones added. */
    function suggestionDiff(code, original, lang) {
        const table = el('div', 'md-diff');
        const side = (lines, cls, sign) => {
            if (!lines.length) return;
            for (const line of highlightedLines(lines.join('\n'), lang)) {
                const row = el('div', `md-diff-line ${cls}`);
                row.append(el('span', 'md-diff-sign', sign), line);
                table.append(row);
            }
        };
        side(original, 'del', '-');
        // An empty suggestion deletes the lines.
        side(code ? code.split('\n') : [], 'add', '+');
        return table;
    }

    function codeBlock(label, code, ctx) {
        const suggestion = label.toLowerCase() === 'suggestion';
        const wrap = el('div', `md-code${suggestion ? ' suggestion' : ''}`);
        const lang = blockLanguage(label, code || (ctx.original || []).join('\n'), ctx.path);
        if (suggestion || label) wrap.append(el('div', 'md-code-label', suggestion ? 'Suggested change' : label));
        const pre = el('pre');
        if (suggestion && ctx.original?.length) {
            pre.append(suggestionDiff(code, ctx.original, lang));
        } else {
            const codeNode = el('code');
            if (lang) LANGUAGES[lang](code, codeNode);
            else codeNode.textContent = code;
            pre.append(codeNode);
        }
        wrap.append(pre);
        return wrap;
    }

    // ------------------------------------------------------------------ inline

    const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|!\[([^\]]*)\]\((\S+?)(?:\s+"[^"]*")?\)|(<img\b[^>]*>)|\*\*([^*]+)\*\*|__([^_]+)__|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|(?<!\w)_([^_\s][^_]*?)_(?!\w)|~~([^~]+)~~|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

    // The images of the comment being rendered, as data: URIs in the order of the markdown (null
    // when it could not be downloaded): GitHub's links to them need a browser session.
    let images = null;
    let nextImage = 0;

    function htmlAttr(tag, name) {
        const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
        return m ? (m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, '&') : '';
    }

    /** The image, linked to its URL; a mere link when it is not loaded (or in a one-line preview). */
    function image(src, alt, width) {
        const data = images ? images[nextImage++] : null;
        const a = el('a', 'md-link');
        if (/^https?:\/\//.test(src)) a.href = src;
        if (!data) {
            a.textContent = `🖼 ${alt || 'image'}`;
            return a;
        }
        const img = el('img', 'md-image');
        img.src = data;
        img.alt = alt || '';
        if (/^\d+$/.test(width || '')) img.width = Number(width);
        a.title = alt || src;
        a.append(img);
        return a;
    }

    function inline(text, out) {
        let last = 0;
        for (const m of text.matchAll(INLINE)) {
            if (m.index > last) out.append(text.slice(last, m.index));
            last = m.index + m[0].length;
            const [, , code, imageAlt, imageUrl, imageTag, bold, bold2, italic, italic2, strike, linkText, linkUrl, url] = m;
            if (code !== undefined) out.append(el('code', 'md-inline', code.replace(/^ (.*) $/, '$1')));
            else if (imageUrl) out.append(image(imageUrl, imageAlt));
            else if (imageTag) out.append(image(htmlAttr(imageTag, 'src'), htmlAttr(imageTag, 'alt'), htmlAttr(imageTag, 'width')));
            else if (bold || bold2) inline(bold || bold2, out.appendChild(el('strong')));
            else if (italic || italic2) inline(italic || italic2, out.appendChild(el('em')));
            else if (strike) inline(strike, out.appendChild(el('s')));
            else {
                const a = el('a', 'md-link', linkText || url);
                a.href = linkUrl || url;
                out.append(a);
            }
        }
        if (last < text.length) out.append(text.slice(last));
    }

    /** Lines of a paragraph, kept apart as on GitHub comments. */
    function paragraph(lines, tagName = 'p') {
        const p = el(tagName);
        lines.forEach((line, i) => {
            if (i) p.append(el('br'));
            inline(line, p);
        });
        return p;
    }

    // ------------------------------------------------------------------ blocks

    const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
    const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

    function blocks(text, ctx, out) {
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        let i = 0;
        let para = [];
        const flush = () => {
            if (para.length) out.append(paragraph(para));
            para = [];
        };
        while (i < lines.length) {
            const line = lines[i];
            const fence = line.match(FENCE);
            if (fence) {
                flush();
                const indent = line.match(/^\s*/)[0].length;
                const body = [];
                i++;
                while (i < lines.length && !lines[i].trim().startsWith(fence[1])) {
                    body.push(lines[i].slice(Math.min(indent, lines[i].match(/^\s*/)[0].length)));
                    i++;
                }
                i++;
                out.append(codeBlock(fence[2], body.join('\n'), ctx));
                continue;
            }
            if (!line.trim()) {
                flush();
                i++;
                continue;
            }
            const heading = line.match(/^(#{1,6})\s+(.*)$/);
            if (heading) {
                flush();
                out.append(paragraph([heading[2]], 'h4'));
                i++;
                continue;
            }
            if (/^\s*>/.test(line)) {
                flush();
                const quoted = [];
                while (i < lines.length && /^\s*>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s*> ?/, ''));
                const quote = el('blockquote', 'md-quote');
                blocks(quoted.join('\n'), ctx, quote);
                out.append(quote);
                continue;
            }
            const item = line.match(LIST_ITEM);
            if (item) {
                flush();
                const list = el(/\d/.test(item[2]) ? 'ol' : 'ul', 'md-list');
                while (i < lines.length) {
                    const m = lines[i].match(LIST_ITEM);
                    if (m) {
                        const li = el('li');
                        const task = m[3].match(/^\[([ xX])\]\s+(.*)$/);
                        if (task) {
                            li.className = 'md-task';
                            li.append(task[1] === ' ' ? '☐ ' : '☑ ');
                        }
                        inline(task ? task[2] : m[3], li);
                        list.append(li);
                    } else if (lines[i].trim() && /^\s+/.test(lines[i]) && list.lastChild) {
                        // Continuation of the previous item.
                        list.lastChild.append(' ');
                        inline(lines[i].trim(), list.lastChild);
                    } else {
                        break;
                    }
                    i++;
                }
                out.append(list);
                continue;
            }
            para.push(line);
            i++;
        }
        flush();
    }

    /**
     * Renders markdown into a new <div class="{className} markdown">. `ctx.path` is the file the
     * comment is on, used to pick the language of ```suggestion and unlabeled code blocks;
     * `ctx.original` the lines it is on, shown as removed above a suggestion; `ctx.images` its
     * images in order, as data: URIs.
     */
    window.renderMarkdown = function (text, className = '', ctx = {}) {
        const root = el('div', `${className} markdown`.trim());
        images = ctx.images || null;
        nextImage = 0;
        try {
            blocks(String(text || '').trim(), ctx, root);
        } finally {
            images = null;
        }
        return root;
    };

    /**
     * The code a comment targets, as rows { sign: ' ' | '+' | '-' | 'gap', text, no, target }:
     * a small diff with line numbers, the targeted lines marked.
     */
    window.renderExcerpt = function (rows, path, className = '') {
        const lang = blockLanguage('', rows.map((r) => r.text).join('\n'), path);
        const highlighted = highlightedLines(rows.map((r) => r.text).join('\n'), lang);
        const table = el('div', 'md-diff');
        rows.forEach((r, i) => {
            if (r.sign === 'gap') {
                const gap = el('div', 'md-diff-line gap');
                gap.append(el('span', 'md-diff-no'), el('span', 'md-diff-sign'), el('span', '', '⋯'));
                table.append(gap);
                return;
            }
            const cls = { '+': 'add', '-': 'del' }[r.sign] || '';
            const row = el('div', `md-diff-line ${cls}${r.target ? ' target' : ''}`);
            row.append(el('span', 'md-diff-no', r.no ? String(r.no) : ''), el('span', 'md-diff-sign', r.sign.trim()), highlighted[i]);
            table.append(row);
        });
        const pre = el('pre');
        pre.append(table);
        const wrap = el('div', `md-code excerpt ${className}`.trim());
        wrap.append(pre);
        return wrap;
    };

    /** Appends one line of inline markdown (code spans, emphasis, links) to `out`. */
    window.renderInlineMarkdown = function (text, out) {
        inline(String(text || ''), out);
        return out;
    };
})();
