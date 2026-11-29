import {
    parseWorldBook, parseQrSet, linkEntries, prepareEntries,
    searchEntries, highlightHTML, makeSnippet, escapeHtml,
} from './core.js';

const MODULE = 'wbqrSearch';
const LOG = '[世界书检索]';
const DEFAULTS = {
    activeLibId: null,
    injectMode: 'append',       // append | replace
    execMode: 'text',           // text | qr
    autoSend: false,
    closeAfterInject: true,
    showQuickButton: true,
    hideDisabled: false,
    fields: { name: true, keys: true, content: true, qr: true },
    pageSize: 50,
};

const HOW_TEXT = { manual: '手动', name: '按名称', key: '按关键词', fuzzy: '模糊' };

const ctx = () => SillyTavern.getContext();
let S; // settings

const state = {
    libs: [],
    lib: null,
    prepared: [],
    results: [],
    tokens: [],
    shown: 0,
    active: 0,
    filter: 'all',
    expanded: new Set(),
    linking: null,
};

/* ---------------- 设置 ---------------- */

function initSettings() {
    const es = ctx().extensionSettings;
    es[MODULE] = es[MODULE] || {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (es[MODULE][k] === undefined) es[MODULE][k] = structuredClone(v);
    }
    es[MODULE].fields = Object.assign({}, DEFAULTS.fields, es[MODULE].fields);
    // v1.0.1：默认改为追加到末尾，旧版保存的"替换"一次性迁移过来
    if (!es[MODULE].settingsVersion || es[MODULE].settingsVersion < 2) {
        es[MODULE].injectMode = 'append';
        es[MODULE].settingsVersion = 2;
        ctx().saveSettingsDebounced();
    }
    S = es[MODULE];
}
const saveSettings = () => ctx().saveSettingsDebounced();

/* ---------------- 存储（IndexedDB，世界书可能很大，不放进 settings.json） ---------------- */

const DB_NAME = 'wbqr-search';
const STORE = 'libs';
let dbPromise = null;
let memoryOnly = false;
const memStore = new Map();

function openDb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }
    return dbPromise;
}

async function dbOp(mode, fn) {
    if (memoryOnly) return fn(null);
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = () => reject(tx.error);
    });
}

async function dbAll() {
    try {
        return (await dbOp('readonly', st => st.getAll())) || [];
    } catch (e) {
        console.warn(LOG, 'IndexedDB 不可用，仅保存在内存中', e);
        memoryOnly = true;
        toastr.warning('浏览器存储不可用，导入的库在刷新后会丢失', '世界书检索');
        return [];
    }
}
async function dbPut(lib) {
    if (memoryOnly) { memStore.set(lib.id, lib); return; }
    await dbOp('readwrite', st => st.put(lib));
}
async function dbDel(id) {
    if (memoryOnly) { memStore.delete(id); return; }
    await dbOp('readwrite', st => st.delete(id));
}

/* ---------------- 读取酒馆内已有的世界书 / 快速回复集 ---------------- */

async function worldInfoModule() {
    const urls = [new URL('../../../world-info.js', import.meta.url).href, '/scripts/world-info.js'];
    for (const u of urls) {
        try { return await import(u); } catch { /* 尝试下一个 */ }
    }
    return null;
}

async function getTavernWorldNames() {
    const m = await worldInfoModule();
    if (Array.isArray(m?.world_names) && m.world_names.length) return [...m.world_names];
    const names = [...document.querySelectorAll('#world_editor_select option')]
        .filter(o => o.value !== '')
        .map(o => o.textContent.trim())
        .filter(Boolean);
    return [...new Set(names)];
}

async function loadTavernWorld(name) {
    const c = ctx();
    if (typeof c.loadWorldInfo === 'function') {
        const data = await c.loadWorldInfo(name);
        if (data) return data;
    }
    const m = await worldInfoModule();
    if (typeof m?.loadWorldInfo === 'function') {
        const data = await m.loadWorldInfo(name);
        if (data) return data;
    }
    throw new Error(`无法读取世界书「${name}」`);
}

function qrApi() {
    return window.quickReplyApi || null;
}

function getTavernQrSetNames() {
    try { return qrApi()?.listSets?.() || []; } catch { return []; }
}

function loadTavernQrSet(name) {
    const set = qrApi()?.getSetByName?.(name);
    if (!set) throw new Error(`找不到快速回复集「${name}」`);
    return {
        name,
        qrList: (set.qrList || []).map(q => ({ id: q.id, label: q.label, title: q.title, message: q.message })),
    };
}

/* ---------------- 库 ---------------- */

function useLib(lib) {
    state.lib = lib || null;
    state.expanded.clear();
    state.linking = null;
    if (!lib) { state.prepared = []; return; }
    const qrItems = lib.qr?.items || [];
    const qrById = new Map(qrItems.map(q => [q.id, q]));
    const linkMap = linkEntries(lib.world.entries, qrItems, lib.overrides || {});
    state.prepared = prepareEntries(lib.world.entries, linkMap, qrById);
}

function libStats(lib) {
    const qrItems = lib.qr?.items || [];
    const linkMap = linkEntries(lib.world.entries, qrItems, lib.overrides || {});
    let linked = 0;
    for (const v of linkMap.values()) if (v.qrId) linked++;
    return { entries: lib.world.entries.length, qrs: qrItems.length, linked };
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const stripExt = n => String(n || '').replace(/\.[^.]+$/, '');

async function readJsonFile(file) {
    const text = await file.text();
    try { return JSON.parse(text); } catch { throw new Error(`「${file.name}」不是有效的 JSON 文件`); }
}

/* ---------------- 注入 ---------------- */

function insertText(text) {
    const ta = document.getElementById('send_textarea');
    if (!ta) throw new Error('找不到输入框');
    if (S.injectMode === 'append' && ta.value.trim()) {
        ta.value = ta.value.replace(/\s+$/, '') + ' ' + text;
    } else {
        ta.value = text;
    }
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* ignore */ }
}

function injectTextOf(p) {
    return p.qr ? p.qr.message : (p.e.keys[0] || '');
}

async function injectEntry(p) {
    const text = injectTextOf(p);
    if (!text) { toastr.warning('该条目没有关联快速回复，也没有关键词可注入'); return; }

    if (S.closeAfterInject) closePanel();

    if (p.qr && S.execMode === 'qr' && state.lib?.qr?.name && qrApi()?.executeQuickReply) {
        try {
            await qrApi().executeQuickReply(state.lib.qr.name, p.qr.label);
            return;
        } catch (e) {
            console.warn(LOG, '执行快速回复失败，改为直接注入文本', e);
            toastr.info('酒馆中没有找到同名快速回复集/按钮，已改为直接注入文本');
        }
    }
    try {
        insertText(text);
        if (S.autoSend) document.getElementById('send_but')?.click();
        else if (!S.closeAfterInject) toastr.success(`已注入：${text.length > 30 ? text.slice(0, 30) + '…' : text}`);
    } catch (e) {
        toastr.error(e.message);
    }
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        const t = document.createElement('textarea');
        t.value = text;
        document.body.appendChild(t);
        t.select();
        document.execCommand('copy');
        t.remove();
    }
    toastr.success('已复制');
}

/* ---------------- 面板 UI ---------------- */

const $ = sel => document.querySelector(sel);

function panelHtml() {
    return `
<div id="wbqr_overlay" class="wbqr-hidden">
  <div id="wbqr_panel" role="dialog" aria-label="世界书检索">
    <div class="wbqr-header">
      <div class="wbqr-title"><i class="fa-solid fa-book-open"></i><span>世界书检索</span></div>
      <div class="wbqr-tabs">
        <button class="wbqr-tab active" data-view="search">检索</button>
        <button class="wbqr-tab" data-view="manage">库管理</button>
      </div>
      <div class="wbqr-close fa-solid fa-xmark" title="关闭 (Esc)"></div>
    </div>

    <div class="wbqr-view" data-view="search">
      <div class="wbqr-toolbar">
        <select id="wbqr_lib_select" class="text_pole" title="当前检索库"></select>
        <select id="wbqr_filter" class="text_pole" title="筛选">
          <option value="all">全部条目</option>
          <option value="linked">已关联快速回复</option>
          <option value="unlinked">未关联</option>
        </select>
      </div>
      <input id="wbqr_query" class="text_pole" type="search" autocomplete="off"
             placeholder="搜索名称 / 关键词 / 内容，空格分隔多个词；↑↓ 选择，回车注入">
      <div class="wbqr-scopes">
        <span>搜索范围：</span>
        <label><input type="checkbox" data-field="name">名称</label>
        <label><input type="checkbox" data-field="keys">关键词</label>
        <label><input type="checkbox" data-field="content">内容</label>
        <label><input type="checkbox" data-field="qr">快速回复</label>
        <span id="wbqr_count" class="wbqr-count"></span>
      </div>
      <div id="wbqr_results" class="wbqr-results"></div>
    </div>

    <div class="wbqr-view wbqr-hidden" data-view="manage">
      <div class="wbqr-section-title">已有的检索库</div>
      <div id="wbqr_lib_list" class="wbqr-lib-list"></div>

      <div class="wbqr-section-title">新建检索库</div>
      <div class="wbqr-form">
        <label class="wbqr-row"><span>库名称</span>
          <input id="wbqr_new_name" class="text_pole" placeholder="留空则使用世界书名称">
        </label>

        <label class="wbqr-row"><span>世界书</span>
          <select id="wbqr_wb_src" class="text_pole">
            <option value="tavern">酒馆里已有的世界书</option>
            <option value="file">从 JSON 文件导入</option>
          </select>
        </label>
        <div class="wbqr-row wbqr-sub" data-src="wb-tavern">
          <select id="wbqr_wb_tavern" class="text_pole"></select>
        </div>
        <div class="wbqr-row wbqr-sub wbqr-hidden" data-src="wb-file">
          <input id="wbqr_wb_file" type="file" accept=".json,application/json">
        </div>

        <label class="wbqr-row"><span>快速回复集</span>
          <select id="wbqr_qr_src" class="text_pole">
            <option value="tavern">酒馆里已有的快速回复集</option>
            <option value="file">从 JSON 文件导入</option>
            <option value="none">不使用（直接注入条目的第一个关键词）</option>
          </select>
        </label>
        <div class="wbqr-row wbqr-sub" data-src="qr-tavern">
          <select id="wbqr_qr_tavern" class="text_pole"></select>
        </div>
        <div class="wbqr-row wbqr-sub wbqr-hidden" data-src="qr-file">
          <input id="wbqr_qr_file" type="file" accept=".json,application/json">
        </div>

        <div class="wbqr-hint">
          快速回复会自动和条目配对：按钮名 = 条目名（备注）或关键词，或按钮内容包含条目关键词。
          配对不对的条目，可以在检索结果里点 <i class="fa-solid fa-link"></i> 手动关联。
        </div>
        <button id="wbqr_create" class="menu_button wbqr-primary"><i class="fa-solid fa-plus"></i> 创建</button>
      </div>
    </div>
  </div>
</div>`;
}

function switchView(view) {
    document.querySelectorAll('#wbqr_panel .wbqr-tab').forEach(b => b.classList.toggle('active', b.dataset.view === view));
    document.querySelectorAll('#wbqr_panel .wbqr-view').forEach(v => v.classList.toggle('wbqr-hidden', v.dataset.view !== view));
    if (view === 'manage') { renderLibList(); refreshTavernSources(); }
    else $('#wbqr_query')?.focus();
}

function openPanel(query) {
    $('#wbqr_overlay').classList.remove('wbqr-hidden');
    if (!state.libs.length) { switchView('manage'); return; }
    switchView('search');
    const q = $('#wbqr_query');
    if (typeof query === 'string' && query) q.value = query;
    runSearch();
    q.focus();
    q.select();
}

function closePanel() {
    $('#wbqr_overlay')?.classList.add('wbqr-hidden');
}

function renderLibSelect() {
    const sel = $('#wbqr_lib_select');
    sel.innerHTML = state.libs.length
        ? state.libs.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}</option>`).join('')
        : '<option value="">（还没有检索库）</option>';
    if (state.lib) sel.value = state.lib.id;
}

function runSearch() {
    if (!state.lib) {
        state.results = [];
        $('#wbqr_count').textContent = '';
        $('#wbqr_results').innerHTML = `
          <div class="wbqr-empty">还没有检索库。<br>
            <button class="menu_button wbqr-goto-manage">去导入世界书和快速回复集</button></div>`;
        return;
    }
    const { items, tokens } = searchEntries(state.prepared, $('#wbqr_query').value, {
        fields: S.fields, filter: state.filter, hideDisabled: S.hideDisabled,
    });
    state.results = items;
    state.tokens = tokens;
    state.shown = 0;
    state.active = 0;
    $('#wbqr_results').innerHTML = '';
    $('#wbqr_count').textContent = `${items.length} / ${state.prepared.length} 条`;
    if (!items.length) {
        $('#wbqr_results').innerHTML = '<div class="wbqr-empty">没有找到匹配的条目</div>';
        return;
    }
    renderMore();
}

function renderMore() {
    const box = $('#wbqr_results');
    box.querySelector('.wbqr-more')?.remove();
    const end = Math.min(state.results.length, state.shown + (S.pageSize || 50));
    let html = '';
    for (let i = state.shown; i < end; i++) html += cardHtml(state.results[i].p, i);
    box.insertAdjacentHTML('beforeend', html);
    state.shown = end;
    if (end < state.results.length) {
        box.insertAdjacentHTML('beforeend',
            `<button class="menu_button wbqr-more">显示更多（还有 ${state.results.length - end} 条）</button>`);
    }
    markActive(false);
}

function cardHtml(p, idx) {
    const t = state.tokens;
    const e = p.e;
    const expanded = state.expanded.has(e.uid);
    const badges = [
        e.disabled ? '<span class="wbqr-badge wbqr-badge-off">已禁用</span>' : '',
        e.constant ? '<span class="wbqr-badge">常驻</span>' : '',
        `<span class="wbqr-badge wbqr-badge-dim">#${escapeHtml(e.uid)}</span>`,
    ].join('');
    const keys = e.keys.map(k => `<span class="wbqr-key">${highlightHTML(k, t)}</span>`).join('')
        + e.secondaryKeys.map(k => `<span class="wbqr-key wbqr-key2" title="次要关键词">${highlightHTML(k, t)}</span>`).join('');
    const content = expanded ? highlightHTML(e.content, t) : highlightHTML(makeSnippet(e.content, t), t);

    let qrHtml;
    if (state.linking === e.uid) {
        qrHtml = linkSelectHtml(p);
    } else if (p.qr) {
        const msg = p.qr.message.length > 60 ? p.qr.message.slice(0, 60) + '…' : p.qr.message;
        qrHtml = `<i class="fa-solid fa-bolt"></i>
          <span class="wbqr-qr-label">${highlightHTML(p.qr.label, t)}</span>
          <span class="wbqr-badge wbqr-badge-dim">${HOW_TEXT[p.how] || ''}</span>
          <code title="${escapeHtml(p.qr.message)}">${escapeHtml(msg)}</code>`;
    } else if (state.lib?.qr) {
        qrHtml = `<span class="wbqr-muted">未关联快速回复${e.keys[0] ? '，将注入关键词' : ''}</span>`;
    } else {
        qrHtml = e.keys[0] ? `<span class="wbqr-muted">将注入关键词</span> <code>${escapeHtml(e.keys[0])}</code>` : '';
    }
    const canInject = !!injectTextOf(p);

    return `
<div class="wbqr-item${e.disabled ? ' wbqr-disabled' : ''}" data-idx="${idx}">
  <div class="wbqr-item-head">
    <span class="wbqr-item-name">${highlightHTML(e.name, t)}</span>
    <span class="wbqr-badges">${badges}</span>
  </div>
  ${keys ? `<div class="wbqr-keys">${keys}</div>` : ''}
  ${e.content ? `<div class="wbqr-content${expanded ? ' expanded' : ''}" title="${expanded ? '点击收起' : '点击展开全文'}">${content}</div>` : ''}
  <div class="wbqr-item-foot">
    <div class="wbqr-qr">${qrHtml}</div>
    <div class="wbqr-actions">
      ${state.lib?.qr ? '<button class="menu_button wbqr-act" data-act="link" title="手动关联快速回复"><i class="fa-solid fa-link"></i></button>' : ''}
      <button class="menu_button wbqr-act" data-act="copy" title="复制要注入的内容" ${canInject ? '' : 'disabled'}><i class="fa-solid fa-copy"></i></button>
      <button class="menu_button wbqr-act wbqr-primary" data-act="inject" ${canInject ? '' : 'disabled'}>
        <i class="fa-solid fa-arrow-right-to-bracket"></i> 注入</button>
    </div>
  </div>
</div>`;
}

function linkSelectHtml(p) {
    const items = state.lib.qr.items;
    const ov = state.lib.overrides || {};
    const cur = Object.prototype.hasOwnProperty.call(ov, p.e.uid) ? ov[p.e.uid] : '__auto';
    const opts = [
        `<option value="__auto"${cur === '__auto' ? ' selected' : ''}>（自动匹配）</option>`,
        `<option value=""${cur === '' ? ' selected' : ''}>（不关联）</option>`,
        ...items.map(q => `<option value="${escapeHtml(q.id)}"${cur === q.id ? ' selected' : ''}>${escapeHtml(q.label)}</option>`),
    ];
    return `<select class="text_pole wbqr-link-select">${opts.join('')}</select>`;
}

function markActive(scroll = true) {
    const box = $('#wbqr_results');
    box.querySelectorAll('.wbqr-item.active').forEach(el => el.classList.remove('active'));
    const el = box.querySelector(`.wbqr-item[data-idx="${state.active}"]`);
    if (el) {
        el.classList.add('active');
        if (scroll) el.scrollIntoView({ block: 'nearest' });
    }
}

function rerenderCard(idx) {
    const el = $(`#wbqr_results .wbqr-item[data-idx="${idx}"]`);
    if (el && state.results[idx]) el.outerHTML = cardHtml(state.results[idx].p, idx);
    markActive(false);
}

async function setOverride(uid, value) {
    const lib = state.lib;
    lib.overrides = lib.overrides || {};
    if (value === '__auto') delete lib.overrides[uid];
    else lib.overrides[uid] = value;
    await dbPut(lib);
    state.linking = null;
    const scroll = $('#wbqr_results').scrollTop;
    const shown = state.shown;
    useLib(lib);
    runSearch();
    while (state.shown < shown && state.shown < state.results.length) renderMore();
    $('#wbqr_results').scrollTop = scroll;
}

/* ---------------- 库管理 UI ---------------- */

function renderLibList() {
    const box = $('#wbqr_lib_list');
    if (!state.libs.length) {
        box.innerHTML = '<div class="wbqr-muted">还没有检索库，在下面新建一个吧。</div>';
        return;
    }
    box.innerHTML = state.libs.map(lib => {
        const st = libStats(lib);
        const canSync = lib.world.source?.type === 'tavern' || lib.qr?.source?.type === 'tavern';
        const src = [
            `世界书：${escapeHtml(lib.world.name)}${lib.world.source?.type === 'file' ? '（文件）' : ''}`,
            lib.qr ? `快速回复集：${escapeHtml(lib.qr.name)}${lib.qr.source?.type === 'file' ? '（文件）' : ''}` : '无快速回复集',
        ].join(' · ');
        return `
<div class="wbqr-lib${state.lib?.id === lib.id ? ' current' : ''}" data-id="${escapeHtml(lib.id)}">
  <div class="wbqr-lib-main">
    <div class="wbqr-lib-name">${escapeHtml(lib.name)}${state.lib?.id === lib.id ? ' <span class="wbqr-badge">当前</span>' : ''}</div>
    <div class="wbqr-muted">${st.entries} 个条目 · ${st.qrs} 个快速回复 · 已关联 ${st.linked}</div>
    <div class="wbqr-muted wbqr-small">${src}</div>
  </div>
  <div class="wbqr-actions">
    <button class="menu_button" data-lib-act="use" title="使用"><i class="fa-solid fa-check"></i></button>
    <button class="menu_button" data-lib-act="rename" title="重命名"><i class="fa-solid fa-pen"></i></button>
    ${canSync ? '<button class="menu_button" data-lib-act="sync" title="从酒馆重新读取最新内容"><i class="fa-solid fa-rotate"></i></button>' : ''}
    <button class="menu_button" data-lib-act="delete" title="删除"><i class="fa-solid fa-trash"></i></button>
  </div>
</div>`;
    }).join('');
}

async function refreshTavernSources() {
    const wbSel = $('#wbqr_wb_tavern');
    const qrSel = $('#wbqr_qr_tavern');
    const wbNames = await getTavernWorldNames().catch(() => []);
    const qrNames = getTavernQrSetNames();
    const keepWb = wbSel.value;
    const keepQr = qrSel.value;
    wbSel.innerHTML = wbNames.length
        ? wbNames.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')
        : '<option value="">（没有读取到世界书，请改用文件导入）</option>';
    qrSel.innerHTML = qrNames.length
        ? qrNames.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')
        : '<option value="">（没有读取到快速回复集，请改用文件导入）</option>';
    if (keepWb && wbNames.includes(keepWb)) wbSel.value = keepWb;
    if (keepQr && qrNames.includes(keepQr)) qrSel.value = keepQr;
}

function updateSourceVisibility() {
    const wb = $('#wbqr_wb_src').value;
    const qr = $('#wbqr_qr_src').value;
    document.querySelectorAll('#wbqr_panel [data-src]').forEach(el => {
        const [kind, type] = el.dataset.src.split('-');
        const cur = kind === 'wb' ? wb : qr;
        el.classList.toggle('wbqr-hidden', cur !== type);
    });
}

async function loadWorldFromForm() {
    if ($('#wbqr_wb_src').value === 'file') {
        const f = $('#wbqr_wb_file').files[0];
        if (!f) throw new Error('请选择世界书文件');
        const world = parseWorldBook(await readJsonFile(f), stripExt(f.name));
        world.source = { type: 'file', name: f.name };
        return world;
    }
    const name = $('#wbqr_wb_tavern').value;
    if (!name) throw new Error('请选择世界书');
    const world = parseWorldBook(await loadTavernWorld(name), name);
    world.name = name;
    world.source = { type: 'tavern', name };
    return world;
}

async function loadQrFromForm() {
    const src = $('#wbqr_qr_src').value;
    if (src === 'none') return null;
    if (src === 'file') {
        const f = $('#wbqr_qr_file').files[0];
        if (!f) throw new Error('请选择快速回复集文件，或选择「不使用」');
        const qr = parseQrSet(await readJsonFile(f), stripExt(f.name));
        qr.source = { type: 'file', name: f.name };
        return qr;
    }
    const name = $('#wbqr_qr_tavern').value;
    if (!name) throw new Error('请选择快速回复集，或选择「不使用」');
    const qr = parseQrSet(loadTavernQrSet(name), name);
    qr.name = name;
    qr.source = { type: 'tavern', name };
    return qr;
}

async function createLib() {
    const btn = $('#wbqr_create');
    btn.disabled = true;
    try {
        const world = await loadWorldFromForm();
        const qr = await loadQrFromForm();
        if (!world.entries.length) throw new Error('这个世界书里没有条目');
        const lib = {
            id: newId(),
            name: $('#wbqr_new_name').value.trim() || world.name,
            createdAt: Date.now(),
            world,
            qr,
            overrides: {},
        };
        await dbPut(lib);
        state.libs.push(lib);
        S.activeLibId = lib.id;
        saveSettings();
        useLib(lib);
        renderLibSelect();
        const st = libStats(lib);
        toastr.success(`${st.entries} 个条目${qr ? `，自动关联了 ${st.linked} / ${st.qrs} 个快速回复` : ''}`, `已创建「${lib.name}」`);
        $('#wbqr_new_name').value = '';
        $('#wbqr_wb_file').value = '';
        $('#wbqr_qr_file').value = '';
        switchView('search');
        $('#wbqr_query').value = '';
        runSearch();
    } catch (e) {
        console.error(LOG, e);
        toastr.error(e.message || String(e), '创建失败');
    } finally {
        btn.disabled = false;
    }
}

async function libAction(id, act, btn) {
    const lib = state.libs.find(l => l.id === id);
    if (!lib) return;
    if (act === 'use') {
        S.activeLibId = id;
        saveSettings();
        useLib(lib);
        renderLibSelect();
        switchView('search');
        runSearch();
    } else if (act === 'rename') {
        const nameEl = btn.closest('.wbqr-lib').querySelector('.wbqr-lib-name');
        nameEl.innerHTML = `<input class="text_pole wbqr-rename" value="${escapeHtml(lib.name)}">`;
        const input = nameEl.querySelector('input');
        input.focus();
        input.select();
        let done = false;
        const finish = async (save) => {
            if (done) return;
            done = true;
            const v = input.value.trim();
            if (save && v && v !== lib.name) {
                lib.name = v;
                await dbPut(lib);
                renderLibSelect();
            }
            renderLibList();
        };
        input.addEventListener('keydown', ev => {
            if (ev.key === 'Enter') finish(true);
            if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); }
        });
        input.addEventListener('blur', () => finish(true));
    } else if (act === 'sync') {
        try {
            if (lib.world.source?.type === 'tavern') {
                const w = parseWorldBook(await loadTavernWorld(lib.world.source.name), lib.world.source.name);
                w.name = lib.world.name;
                w.source = lib.world.source;
                lib.world = w;
            }
            if (lib.qr?.source?.type === 'tavern') {
                const q = parseQrSet(loadTavernQrSet(lib.qr.source.name), lib.qr.source.name);
                q.name = lib.qr.name;
                q.source = lib.qr.source;
                lib.qr = q;
            }
            await dbPut(lib);
            if (state.lib?.id === id) useLib(lib);
            renderLibList();
            const st = libStats(lib);
            toastr.success(`${st.entries} 个条目，已关联 ${st.linked} 个快速回复`, '已同步');
        } catch (e) {
            toastr.error(e.message || String(e), '同步失败');
        }
    } else if (act === 'delete') {
        if (btn.dataset.confirm !== '1') {
            btn.dataset.confirm = '1';
            btn.classList.add('wbqr-danger');
            btn.innerHTML = '确认删除？';
            setTimeout(() => {
                if (!btn.isConnected) return;
                btn.dataset.confirm = '';
                btn.classList.remove('wbqr-danger');
                btn.innerHTML = '<i class="fa-solid fa-trash"></i>';
            }, 3000);
            return;
        }
        await dbDel(id);
        state.libs = state.libs.filter(l => l.id !== id);
        if (state.lib?.id === id) {
            const next = state.libs[0] || null;
            S.activeLibId = next?.id || null;
            saveSettings();
            useLib(next);
        }
        renderLibSelect();
        renderLibList();
    }
}

/* ---------------- 事件绑定 ---------------- */

function bindPanel() {
    const overlay = $('#wbqr_overlay');
    overlay.addEventListener('mousedown', ev => { if (ev.target === overlay) closePanel(); });
    overlay.addEventListener('keydown', ev => {
        if (ev.key === 'Escape') { ev.preventDefault(); closePanel(); }
    });
    $('#wbqr_panel .wbqr-close').addEventListener('click', closePanel);
    document.querySelectorAll('#wbqr_panel .wbqr-tab').forEach(b =>
        b.addEventListener('click', () => switchView(b.dataset.view)));

    let timer = null;
    const q = $('#wbqr_query');
    q.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => { timer = null; runSearch(); }, 120);
    });
    q.addEventListener('keydown', ev => {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
            ev.preventDefault();
            if (!state.results.length) return;
            state.active = Math.max(0, Math.min(state.results.length - 1, state.active + (ev.key === 'ArrowDown' ? 1 : -1)));
            if (state.active >= state.shown) renderMore();
            markActive();
        } else if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            if (timer) { clearTimeout(timer); timer = null; runSearch(); }
            const r = state.results[state.active];
            if (r) injectEntry(r.p);
        }
    });

    document.querySelectorAll('#wbqr_panel .wbqr-scopes input[data-field]').forEach(cb => {
        cb.checked = !!S.fields[cb.dataset.field];
        cb.addEventListener('change', () => {
            S.fields[cb.dataset.field] = cb.checked;
            saveSettings();
            runSearch();
        });
    });

    $('#wbqr_lib_select').addEventListener('change', ev => {
        const lib = state.libs.find(l => l.id === ev.target.value);
        if (!lib) return;
        S.activeLibId = lib.id;
        saveSettings();
        useLib(lib);
        runSearch();
    });
    $('#wbqr_filter').addEventListener('change', ev => {
        state.filter = ev.target.value;
        runSearch();
    });

    const results = $('#wbqr_results');
    results.addEventListener('click', ev => {
        const t = ev.target;
        if (t.closest('.wbqr-goto-manage')) { switchView('manage'); return; }
        if (t.closest('.wbqr-more')) { renderMore(); return; }
        const item = t.closest('.wbqr-item');
        if (!item) return;
        const idx = Number(item.dataset.idx);
        const r = state.results[idx];
        if (!r) return;
        const actBtn = t.closest('[data-act]');
        if (actBtn) {
            const act = actBtn.dataset.act;
            if (act === 'inject') injectEntry(r.p);
            else if (act === 'copy') copyText(injectTextOf(r.p));
            else if (act === 'link') {
                state.linking = state.linking === r.p.e.uid ? null : r.p.e.uid;
                rerenderCard(idx);
                $(`#wbqr_results .wbqr-item[data-idx="${idx}"] .wbqr-link-select`)?.focus();
            }
            return;
        }
        if (t.closest('.wbqr-content')) {
            if (window.getSelection()?.toString()) return; // 正在选中文本时不折叠
            const uid = r.p.e.uid;
            if (state.expanded.has(uid)) state.expanded.delete(uid); else state.expanded.add(uid);
            rerenderCard(idx);
            return;
        }
        if (t.closest('select, input, mark, code')) return;
        state.active = idx;
        markActive(false);
    });
    results.addEventListener('change', ev => {
        if (!ev.target.classList.contains('wbqr-link-select')) return;
        const idx = Number(ev.target.closest('.wbqr-item').dataset.idx);
        const r = state.results[idx];
        if (r) setOverride(r.p.e.uid, ev.target.value);
    });

    $('#wbqr_wb_src').addEventListener('change', updateSourceVisibility);
    $('#wbqr_qr_src').addEventListener('change', updateSourceVisibility);
    $('#wbqr_create').addEventListener('click', createLib);
    $('#wbqr_lib_list').addEventListener('click', ev => {
        const btn = ev.target.closest('[data-lib-act]');
        if (!btn) return;
        libAction(btn.closest('.wbqr-lib').dataset.id, btn.dataset.libAct, btn);
    });
}

/* ---------------- 扩展设置抽屉 / 入口按钮 ---------------- */

function settingsHtml() {
    return `
<div class="wbqr-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>世界书检索 · 快速回复注入</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="flex-container">
        <div id="wbqr_open_btn" class="menu_button"><i class="fa-solid fa-magnifying-glass"></i> 打开检索面板</div>
        <div id="wbqr_manage_btn" class="menu_button"><i class="fa-solid fa-database"></i> 管理检索库</div>
      </div>
      <label class="wbqr-row"><span>注入到输入框</span>
        <select id="wbqr_set_inject" class="text_pole">
          <option value="append">追加到已有内容末尾</option>
          <option value="replace">替换输入框内容</option>
        </select>
      </label>
      <label class="wbqr-row"><span>快速回复处理</span>
        <select id="wbqr_set_exec" class="text_pole">
          <option value="text">只注入按钮的文本</option>
          <option value="qr">像点击按钮一样执行（支持 STscript）</option>
        </select>
      </label>
      <label class="checkbox_label"><input type="checkbox" id="wbqr_set_autosend"> 注入后自动发送</label>
      <label class="checkbox_label"><input type="checkbox" id="wbqr_set_close"> 注入后关闭面板</label>
      <label class="checkbox_label"><input type="checkbox" id="wbqr_set_quick"> 在输入框旁显示快捷按钮</label>
      <label class="checkbox_label"><input type="checkbox" id="wbqr_set_hidedis"> 隐藏已禁用的条目</label>
      <small class="wbqr-muted">也可以用斜杠命令 <code>/wbsearch 搜索词</code> 打开面板，方便放进快速回复按钮里。</small>
    </div>
  </div>
</div>`;
}

function bindSettings() {
    $('#wbqr_open_btn').addEventListener('click', () => openPanel());
    $('#wbqr_manage_btn').addEventListener('click', () => { openPanel(); switchView('manage'); });
    const sel = (id, key) => {
        const el = $(id);
        el.value = S[key];
        el.addEventListener('change', () => { S[key] = el.value; saveSettings(); });
    };
    const chk = (id, key, after) => {
        const el = $(id);
        el.checked = !!S[key];
        el.addEventListener('change', () => { S[key] = el.checked; saveSettings(); after?.(); });
    };
    sel('#wbqr_set_inject', 'injectMode');
    sel('#wbqr_set_exec', 'execMode');
    chk('#wbqr_set_autosend', 'autoSend');
    chk('#wbqr_set_close', 'closeAfterInject');
    chk('#wbqr_set_quick', 'showQuickButton', updateQuickButton);
    chk('#wbqr_set_hidedis', 'hideDisabled', () => { if (state.lib) runSearch(); });
}

function addMenuEntries() {
    const menu = document.getElementById('extensionsMenu');
    if (menu && !document.getElementById('wbqr_menu_btn')) {
        const item = document.createElement('div');
        item.id = 'wbqr_menu_btn';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        item.innerHTML = '<div class="fa-solid fa-book-open extensionsMenuExtensionButton"></div><span>世界书检索</span>';
        item.addEventListener('click', () => openPanel());
        menu.appendChild(item);
    }
    updateQuickButton();
}

function updateQuickButton() {
    let btn = document.getElementById('wbqr_quick_btn');
    if (!S.showQuickButton) { btn?.remove(); return; }
    if (btn) return;
    const form = document.getElementById('leftSendForm');
    if (!form) return;
    btn = document.createElement('div');
    btn.id = 'wbqr_quick_btn';
    btn.className = 'fa-solid fa-book-open interactable';
    btn.title = '世界书检索';
    btn.tabIndex = 0;
    btn.addEventListener('click', () => openPanel());
    form.appendChild(btn);
}

function registerCommand() {
    const c = ctx();
    const cb = (_args, value) => { openPanel(String(value ?? '').trim()); return ''; };
    try {
        if (c.SlashCommandParser?.addCommandObject && c.SlashCommand?.fromProps) {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({
                name: 'wbsearch',
                callback: cb,
                helpString: '打开世界书检索面板，可附带搜索词。例：<code>/wbsearch 魔法学院</code>',
            }));
            return;
        }
    } catch (e) { console.warn(LOG, e); }
    try { c.registerSlashCommand?.('wbsearch', cb, [], '打开世界书检索面板，可附带搜索词', true, true); } catch (e) { console.warn(LOG, e); }
}

/* ---------------- 启动 ---------------- */

jQuery(async () => {
    try {
        initSettings();
        document.body.insertAdjacentHTML('beforeend', panelHtml());
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        host?.insertAdjacentHTML('beforeend', settingsHtml());
        bindPanel();
        if (host) bindSettings();
        addMenuEntries();
        registerCommand();

        state.libs = (await dbAll()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        useLib(state.libs.find(l => l.id === S.activeLibId) || state.libs[0] || null);
        renderLibSelect();
        updateSourceVisibility();

        // 某些情况下底部输入栏比扩展晚渲染
        const { eventSource, event_types } = ctx();
        eventSource?.on?.(event_types?.APP_READY, addMenuEntries);
        console.log(LOG, `已加载，${state.libs.length} 个检索库`);
    } catch (e) {
        console.error(LOG, '初始化失败', e);
    }
});
