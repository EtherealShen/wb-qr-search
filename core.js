// 纯逻辑：解析世界书 / 快速回复集、自动关联、搜索、高亮。不依赖 DOM，方便测试。

export function toArray(v) {
    if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
    if (v == null) return [];
    if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
    return [];
}

export function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** 用于关联匹配的强归一化：全角转半角、小写、去空白 */
export function normLink(s) {
    return String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

/**
 * 解析世界书 JSON。支持：
 * - 酒馆导出的世界书 { entries: { "0": {...} } }
 * - 角色卡内嵌世界书 { data: { character_book: { entries: [...] } } } 或 { character_book: ... }
 * - 直接是 entries 数组
 */
export function parseWorldBook(json, fallbackName = '世界书') {
    if (typeof json === 'string') json = JSON.parse(json);
    let src = json;
    let name = json?.name || fallbackName;
    if (Array.isArray(json)) {
        src = { entries: json };
    } else if (json?.data?.character_book) {
        src = json.data.character_book;
        name = src.name || json.data.name || name;
    } else if (json?.character_book) {
        src = json.character_book;
        name = src.name || name;
    }
    const raw = src?.entries;
    if (!raw || typeof raw !== 'object') {
        throw new Error('没有找到 entries 字段，这似乎不是世界书文件');
    }
    const list = Array.isArray(raw) ? raw : Object.values(raw);
    const entries = list
        .filter(e => e && typeof e === 'object')
        .map((e, i) => {
            const uid = e.uid ?? e.id ?? i;
            const keys = toArray(e.key ?? e.keys);
            const secondaryKeys = toArray(e.keysecondary ?? e.secondary_keys);
            const comment = String(e.comment ?? e.name ?? '').trim();
            return {
                uid: String(uid),
                name: comment || keys[0] || `条目 #${uid}`,
                keys,
                secondaryKeys,
                content: String(e.content ?? ''),
                disabled: e.disable === true || e.enabled === false,
                constant: !!e.constant,
                sort: Number.isFinite(Number(e.displayIndex)) ? Number(e.displayIndex) : i,
            };
        });
    entries.sort((a, b) => a.sort - b.sort);
    entries.forEach((e, i) => { e.sort = i; });
    return { name: String(name), entries };
}

/**
 * 解析快速回复集 JSON。支持：
 * - 新版 (v2) { name, qrList: [{ id, label, title, message }] }
 * - 旧版 (v1) { name, quickReplySlots: [{ label, mes }] }
 * - 直接是数组
 */
export function parseQrSet(json, fallbackName = '快速回复集') {
    if (typeof json === 'string') json = JSON.parse(json);
    if (Array.isArray(json)) json = { qrList: json };
    const name = json?.name || fallbackName;
    const list = json?.qrList ?? json?.quickReplySlots ?? json?.quickReplies;
    if (!Array.isArray(list)) {
        throw new Error('没有找到 qrList 字段，这似乎不是快速回复集文件');
    }
    const items = list
        .filter(q => q && typeof q === 'object')
        .map((q, i) => ({
            id: String(q.id ?? i),
            label: String(q.label ?? '').trim(),
            title: String(q.title ?? ''),
            message: String(q.message ?? q.mes ?? ''),
        }))
        .filter(q => q.label || q.message);
    // 保证 id 唯一
    const seen = new Set();
    items.forEach((q, i) => {
        if (seen.has(q.id)) q.id = `${q.id}_${i}`;
        seen.add(q.id);
        if (!q.label) q.label = q.title || q.message.slice(0, 20);
    });
    return { name: String(name), items };
}

/**
 * 自动把世界书条目和快速回复配对。
 * 优先级：手动指定 > 按钮名 = 条目名/关键词 > 按钮内容 = 关键词 > 按钮内容包含关键词 > 名称互相包含
 * overrides: { [entryUid]: qrId | '' }，'' 表示明确不关联
 * 返回 Map<uid, { qrId, how }>
 */
export function linkEntries(entries, qrItems, overrides = {}) {
    const result = new Map();
    const used = new Set();
    const qrs = qrItems.map(q => ({ q, nl: normLink(q.label), nm: normLink(q.message) }));
    const qrIds = new Set(qrItems.map(q => q.id));
    const pending = [];

    for (const e of entries) {
        if (Object.prototype.hasOwnProperty.call(overrides, e.uid)) {
            const id = overrides[e.uid];
            if (id === '') { result.set(e.uid, { qrId: null, how: 'manual' }); continue; }
            if (qrIds.has(id)) { result.set(e.uid, { qrId: id, how: 'manual' }); used.add(id); continue; }
        }
        pending.push({ e, nn: normLink(e.name), nk: e.keys.map(normLink).filter(Boolean) });
    }

    const assign = (p, qr, how) => {
        result.set(p.e.uid, { qrId: qr.q.id, how });
        used.add(qr.q.id);
    };

    const passes = [
        // 1. 按钮名 == 条目名
        ['name', (p, qr) => qr.nl && qr.nl === p.nn],
        // 2. 按钮名 == 某个关键词
        ['name', (p, qr) => qr.nl && p.nk.includes(qr.nl)],
        // 3. 按钮内容 == 某个关键词
        ['key', (p, qr) => qr.nm && p.nk.includes(qr.nm)],
        // 4. 按钮内容包含某个关键词（关键词至少 2 个字，避免误配）
        ['key', (p, qr) => qr.nm && p.nk.some(k => k.length >= 2 && qr.nm.includes(k))],
        // 5. 按钮名与条目名互相包含，或按钮名包含某个关键词（至少 2 个字）
        ['fuzzy', (p, qr) => qr.nl.length >= 2 && (
            (p.nn.length >= 2 && (qr.nl.includes(p.nn) || p.nn.includes(qr.nl)))
            || p.nk.some(k => k.length >= 2 && qr.nl.includes(k))
        )],
    ];

    for (const [how, test] of passes) {
        for (const p of pending) {
            if (result.has(p.e.uid)) continue;
            const hit = qrs.find(qr => !used.has(qr.q.id) && test(p, qr));
            if (hit) assign(p, hit, how);
        }
    }
    for (const p of pending) {
        if (!result.has(p.e.uid)) result.set(p.e.uid, { qrId: null, how: null });
    }
    return result;
}

/** 预处理：附上关联的快速回复，并缓存小写文本 */
export function prepareEntries(entries, linkMap, qrById) {
    return entries.map(e => {
        const link = linkMap.get(e.uid) || { qrId: null, how: null };
        const qr = link.qrId ? qrById.get(link.qrId) || null : null;
        return {
            e,
            qr,
            how: qr ? link.how : (link.how === 'manual' ? 'manual' : null),
            n: e.name.toLowerCase(),
            k: e.keys.map(k => k.toLowerCase()),
            s: e.secondaryKeys.map(k => k.toLowerCase()),
            c: e.content.toLowerCase(),
            q: qr ? `${qr.label}\n${qr.title}\n${qr.message}`.toLowerCase() : '',
        };
    });
}

export function tokenize(query) {
    return String(query ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);
}

function scoreToken(p, t, f) {
    let best = 0;
    if (f.name) {
        if (p.n === t) best = Math.max(best, 100);
        else if (p.n.startsWith(t)) best = Math.max(best, 70);
        else if (p.n.includes(t)) best = Math.max(best, 50);
    }
    if (f.keys) {
        for (const k of p.k) {
            if (k === t) best = Math.max(best, 90);
            else if (k.includes(t)) best = Math.max(best, 40);
        }
        for (const k of p.s) {
            if (k.includes(t)) best = Math.max(best, 20);
        }
    }
    if (f.qr && p.q.includes(t)) best = Math.max(best, 30);
    if (f.content && p.c.includes(t)) best = Math.max(best, 10);
    return best;
}

/**
 * 搜索。多个词之间为“且”关系。
 * opts: { fields: {name,keys,content,qr}, filter: 'all'|'linked'|'unlinked', hideDisabled }
 */
export function searchEntries(prepared, query, opts = {}) {
    const tokens = tokenize(query);
    let f = opts.fields || {};
    if (!f.name && !f.keys && !f.content && !f.qr) f = { name: true, keys: true, content: true, qr: true };
    const filter = opts.filter || 'all';
    const out = [];
    for (const p of prepared) {
        if (opts.hideDisabled && p.e.disabled) continue;
        if (filter === 'linked' && !p.qr) continue;
        if (filter === 'unlinked' && p.qr) continue;
        let score = 0;
        let ok = true;
        for (const t of tokens) {
            const s = scoreToken(p, t, f);
            if (!s) { ok = false; break; }
            score += s;
        }
        if (ok) out.push({ p, score });
    }
    if (tokens.length) out.sort((a, b) => b.score - a.score || a.p.e.sort - b.p.e.sort);
    return { items: out, tokens };
}

export const DEFAULT_TEMPLATE = 'Request: 引入{}的情节或设计。请根据{}的描述、效果和动态，主动、自然地将此内容引入到当前故事中，确保人物和位置关系不出错，不需要做额外铺垫。确保角色的行为和心理转变符合设定描述。';

/**
 * 填充注入模板。
 * {} 或 {key} → 关键词；{name} → 条目名（备注）
 * 模板为空时只注入关键词本身。
 */
export function fillTemplate(template, { key, name }) {
    const k = String(key ?? '');
    const n = String(name ?? k);
    const tpl = String(template ?? '');
    if (!tpl.trim()) return k;
    return tpl.replace(/\{(key|name)?\}/g, (_, tag) => (tag === 'name' ? n : k));
}

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PH = /^\{(key|name)?\}$/;

/**
 * 把模板编译成正则，用来在输入框里找到之前由同一模板生成的句子。
 * 同一个占位符第二次出现时用反向引用，保证前后填的是同一组词。
 */
export function templateRegex(template) {
    const tpl = String(template ?? '');
    if (!tpl.trim()) return null;
    const parts = tpl.split(/(\{(?:key|name)?\})/).filter(x => x !== '');
    let src = '';
    let kIdx = 0;
    let nIdx = 0;
    let groups = 0;
    parts.forEach((part, i) => {
        if (!PH.test(part)) { src += escapeRegex(part); return; }
        const isName = part === '{name}';
        const ref = isName ? nIdx : kIdx;
        if (ref) { src += `\\${ref}`; return; }
        const atStart = i === 0;
        const atEnd = i === parts.length - 1;
        // 两头没有固定文字时，不能跨越空白，以免吞掉输入框里的其他内容
        src += atEnd ? '(\\S+)' : atStart ? '(\\S+?)' : '([^]+?)';
        groups++;
        if (isName) nIdx = groups; else kIdx = groups;
    });
    if (!groups) return null;
    return { re: new RegExp(src), kIdx, nIdx };
}

/**
 * 尝试把新词并入输入框里已有的同模板句子。
 * 返回 null：没找到可合并的句子；{ dup: true }：这个词已经引入过；否则 { text } 为合并后的输入框内容。
 */
export function mergeIntoText(text, template, { key, name }, sep = '、') {
    const t = templateRegex(template);
    if (!t) return null;
    const m = t.re.exec(String(text ?? ''));
    if (!m) return null;
    sep = sep || '、';
    const keys = t.kIdx ? m[t.kIdx].split(sep) : [];
    const names = t.nIdx ? m[t.nIdx].split(sep) : [];
    if (t.kIdx ? keys.includes(key) : names.includes(name)) return { dup: true };
    keys.push(key);
    names.push(name);
    const filled = fillTemplate(template, { key: keys.join(sep), name: names.join(sep) });
    return { text: text.slice(0, m.index) + filled + text.slice(m.index + m[0].length) };
}

/** 把匹配到的词用 <mark> 包起来，其余文本做 HTML 转义 */
export function highlightHTML(text, tokens) {
    text = String(text ?? '');
    const lower = text.toLowerCase();
    if (!tokens?.length || lower.length !== text.length) return escapeHtml(text);
    const ranges = [];
    for (const t of tokens) {
        let i = lower.indexOf(t);
        while (i !== -1) {
            ranges.push([i, i + t.length]);
            i = lower.indexOf(t, i + t.length);
        }
    }
    if (!ranges.length) return escapeHtml(text);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [ranges[0]];
    for (const r of ranges.slice(1)) {
        const last = merged[merged.length - 1];
        if (r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
        else merged.push(r);
    }
    let html = '';
    let pos = 0;
    for (const [a, b] of merged) {
        html += escapeHtml(text.slice(pos, a)) + '<mark>' + escapeHtml(text.slice(a, b)) + '</mark>';
        pos = b;
    }
    return html + escapeHtml(text.slice(pos));
}

/** 截取内容摘要：如果命中在后面，就截取命中位置附近 */
export function makeSnippet(text, tokens, len = 150) {
    text = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (text.length <= len) return text;
    const lower = text.toLowerCase();
    let pos = -1;
    for (const t of tokens || []) {
        const i = lower.indexOf(t);
        if (i !== -1 && (pos === -1 || i < pos)) pos = i;
    }
    if (pos === -1 || pos < len - 40) return text.slice(0, len) + '…';
    const start = Math.max(0, pos - 40);
    const end = Math.min(text.length, start + len);
    return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}
