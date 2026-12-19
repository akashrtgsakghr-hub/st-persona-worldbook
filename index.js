/**
 * 人设世界书方案管理 (Persona Worldbook Manager) v3.0.0
 * SillyTavern 原生第三方扩展
 *
 * 设计理念（极简一步到位）：
 * - 方案严格跟着当前选中的 User 人设走：切到哪个 User，就管理并联动哪个 User 自己的方案
 * - 单页零概念：去掉「常驻词条库 / 世界书条目集 / 方案」三层拆分，每个方案直接包含「常驻设定 + 本方案世界书条目」
 * - 一键整套切换：同时写入原生人设框 + 覆写并绑定角色专属原生世界书 PersonaWB_<角色名>（优先原生人设世界书槽位）
 * - 特殊条目手动开关：任意条目可勾「标为特殊」，默认拦截，生效卡片里一键手动开关，随方案独立记忆
 * - 深度适配 SillyTavern 伴侣 (st-mate) 与 砚台 · 人设馆 (yantai-persona-studio)：
 *   官方 .persona_controls_buttons_block 入口收录、双向 PERSONA_UPDATED 同步、关闭人设面板自动收起不漏到聊天页
 */

export const MODULE_NAME = 'persona_worldbook';
export const BOOK_PREFIX = 'PersonaWB_';
export const SCHEMA_VERSION = 3;

const INLINE_PANEL_ID = 'pwb-inline-panel';
const PERSONA_CONTROL_BTN_ID = 'pwb-persona-control-btn';
const WAND_ENTRY_ID = 'pwb-wand-entry';
const MODAL_BACKDROP_ID = 'pwb-modal-backdrop';

const POSITION_OPTIONS = [
    { value: 0, label: '角色定义之前 (Before Char)' },
    { value: 1, label: '角色定义之后 (After Char)' },
    { value: 2, label: '作者注释之前 (Before AN)' },
    { value: 3, label: '作者注释之后 (After AN)' },
    { value: 4, label: '按深度插入 (@D)' },
    { value: 5, label: '示例消息之前 (Before EM)' },
    { value: 6, label: '示例消息之后 (After EM)' },
];

const SELECTIVE_LOGIC_OPTIONS = [
    { value: 0, label: '包含任意次关键词 (AND ANY)' },
    { value: 1, label: '不包含全部次关键词 (NOT ALL)' },
    { value: 2, label: '不包含任意次关键词 (NOT ANY)' },
    { value: 3, label: '包含全部次关键词 (AND ALL)' },
];

const DEPTH_ROLE_OPTIONS = [
    { value: 0, label: '系统 (System)' },
    { value: 1, label: '用户 (User)' },
    { value: 2, label: 'AI 角色 (Assistant)' },
];

const TRI_STATE_OPTIONS = [
    { value: 'null', label: '跟随全局' },
    { value: 'true', label: '强制开启' },
    { value: 'false', label: '强制关闭' },
];

let worldInfoModule = null;
let personasModule = null;
let lastKnownPersonaAvatar = '';
let isApplyingPreset = false;
let initialized = false;

let mountObserver = null;
let drawerCloseObserver = null;
let retryTimers = [];
let registeredEventBindings = [];
let docChangeHandler = null;
let keydownHandler = null;

const modalState = {
    open: false,
    openedFromPersonaDrawer: false,
    scope: 'current', // 'current' | 'all'
    search: '',
    showSettings: false,
    batchMode: false,
    selectedIds: new Set(),
    editingPresetId: null,
    draftPreset: null,
    availableWorldBooks: [],
    importWorldBookName: '',
};

function cloneData(value) {
    if (typeof structuredClone === 'function') {
        return structuredClone(value);
    }
    return JSON.parse(JSON.stringify(value));
}

function getSTContext() {
    if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
        return SillyTavern.getContext();
    }
    return null;
}

async function ensureWorldInfoModule() {
    if (worldInfoModule) return worldInfoModule;
    const candidatePaths = [
        '../../../world-info.js',
        '../../../../scripts/world-info.js',
    ];
    for (const p of candidatePaths) {
        try {
            worldInfoModule = await import(p);
            if (worldInfoModule) return worldInfoModule;
        } catch (_err) {
            // 尝试下一个路径
        }
    }
    return null;
}

async function ensurePersonasModule() {
    if (personasModule) return personasModule;
    const candidatePaths = [
        '../../../personas.js',
        '../../../../scripts/personas.js',
    ];
    for (const p of candidatePaths) {
        try {
            personasModule = await import(p);
            if (personasModule) return personasModule;
        } catch (_err) {
            // 尝试下一个路径
        }
    }
    return null;
}

export function uid(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function parseKeywords(raw) {
    if (Array.isArray(raw)) {
        return raw.map(s => String(s).trim()).filter(Boolean);
    }
    return String(raw ?? '')
        .split(/[,，\n]+/)
        .map(s => s.trim())
        .filter(Boolean);
}

function formatKeywords(arr) {
    return Array.isArray(arr) ? arr.join(', ') : '';
}

export function sanitizeBookSegment(name) {
    const cleaned = String(name || '未命名人设')
        .trim()
        .replace(/[\\/:*?"<>|#%&{}]/g, '_')
        .replace(/\s+/g, ' ')
        .slice(0, 48);
    return cleaned || '未命名人设';
}

export function getBookNameForRole(roleName) {
    return `${BOOK_PREFIX}${sanitizeBookSegment(roleName)}`;
}

function notify(type, message) {
    if (typeof toastr !== 'undefined' && typeof toastr[type] === 'function') {
        toastr[type](message, '人设世界书方案');
    } else {
        console.log(`[PersonaWB][${type}] ${message}`);
    }
}

export function createDefaultEntry(overrides = {}) {
    return {
        id: uid('entry'),
        comment: '',
        tag: '',
        isSpecial: false,
        disable: false,
        constant: false, // 默认绿灯关键词触发，省 Token 防全知
        key: [],
        keysecondary: [],
        selectiveLogic: 0,
        content: '',
        position: 1, // 默认角色定义之后
        depth: 4,
        role: 0,
        order: 100,
        probability: 100,
        useProbability: true,
        excludeRecursion: true,
        preventRecursion: true,
        delayUntilRecursion: false,
        scanDepth: null,
        caseSensitive: null,
        matchWholeWords: null,
        sticky: 0,
        cooldown: 0,
        delay: 0,
        ...overrides,
    };
}

export function normalizeEntry(raw = {}) {
    const base = createDefaultEntry();
    const scanDepthNum =
        raw.scanDepth === '' || raw.scanDepth === null || raw.scanDepth === undefined
            ? null
            : Number(raw.scanDepth);
    return {
        ...base,
        ...raw,
        id: raw.id || uid('entry'),
        comment: String(raw.comment ?? ''),
        tag: String(raw.tag ?? ''),
        isSpecial: Boolean(raw.isSpecial),
        disable: Boolean(raw.disable),
        constant: Boolean(raw.constant),
        key: parseKeywords(raw.key),
        keysecondary: parseKeywords(raw.keysecondary),
        selectiveLogic: Number(raw.selectiveLogic ?? 0),
        content: String(raw.content ?? ''),
        position: Number(raw.position ?? 1),
        depth: Number(raw.depth ?? 4),
        role: Number(raw.role ?? 0),
        order: Number(raw.order ?? 100),
        probability: Number(raw.probability ?? 100),
        useProbability: raw.useProbability !== false,
        excludeRecursion: raw.excludeRecursion !== undefined ? Boolean(raw.excludeRecursion) : true,
        preventRecursion: raw.preventRecursion !== undefined ? Boolean(raw.preventRecursion) : true,
        delayUntilRecursion: Boolean(raw.delayUntilRecursion),
        scanDepth: Number.isFinite(scanDepthNum) ? scanDepthNum : null,
        caseSensitive: raw.caseSensitive === true ? true : raw.caseSensitive === false ? false : null,
        matchWholeWords: raw.matchWholeWords === true ? true : raw.matchWholeWords === false ? false : null,
        sticky: Number(raw.sticky ?? 0) || 0,
        cooldown: Number(raw.cooldown ?? 0) || 0,
        delay: Number(raw.delay ?? 0) || 0,
    };
}

/**
 * 统一数据结构，并将 v1/v2 三层拆分的旧数据无损合并进单层方案对象中
 */
export function normalizeStore(rawStore) {
    const store = rawStore && typeof rawStore === 'object' ? rawStore : {};
    const legacyBases = store.baseProfiles && typeof store.baseProfiles === 'object' ? store.baseProfiles : {};
    const legacyBundles = store.loreBundles && typeof store.loreBundles === 'object' ? store.loreBundles : {};

    store.schemaVersion = SCHEMA_VERSION;
    store.activePresetByPersona =
        store.activePresetByPersona && typeof store.activePresetByPersona === 'object'
            ? store.activePresetByPersona
            : {};
    store.managedBookNames = Array.isArray(store.managedBookNames) ? store.managedBookNames : [];
    store.presets = store.presets && typeof store.presets === 'object' ? store.presets : {};

    store.settings = {
        autoSyncOnPersonaChange: true,
        preferNativePersonaLorebook: true,
        runtimeIntercept: true,
        ...(store.settings && typeof store.settings === 'object' ? store.settings : {}),
    };

    Object.entries(store.presets).forEach(([id, rawPreset]) => {
        if (!rawPreset || typeof rawPreset !== 'object') {
            delete store.presets[id];
            return;
        }
        const preset = rawPreset;
        preset.id = preset.id || id;
        preset.roleName = String(preset.roleName || '未命名人设').trim();
        preset.personaKey = String(preset.personaKey || preset.boundPersonaKey || preset.roleName || '__default__');
        preset.name = String(preset.name || `${preset.roleName} - 方案`).trim();
        preset.note = String(preset.note || '');
        if (!preset.specialOverrides || typeof preset.specialOverrides !== 'object') {
            preset.specialOverrides = {};
        }

        // 无损迁移旧版 baseProfiles -> preset.baseContent
        if (typeof preset.baseContent !== 'string') {
            const legacyBase = preset.baseProfileId ? legacyBases[preset.baseProfileId] : null;
            preset.baseContent = typeof legacyBase?.content === 'string' ? legacyBase.content : '';
        }

        // 无损迁移旧版 loreBundles -> preset.entries
        if (!Array.isArray(preset.entries)) {
            const legacyBundle = preset.loreBundleId ? legacyBundles[preset.loreBundleId] : null;
            const rawEntries = Array.isArray(legacyBundle?.entries) ? legacyBundle.entries : [];
            preset.entries = rawEntries.map(e => normalizeEntry(cloneData(e)));
        } else {
            preset.entries = preset.entries.map(e => normalizeEntry(e));
        }

        preset.updatedAt = Number(preset.updatedAt || Date.now());
    });

    return store;
}

function getStore() {
    const ctx = getSTContext();
    const rootSettings = ctx?.extensionSettings || (window.extension_settings = window.extension_settings || {});
    if (!rootSettings[MODULE_NAME]) {
        rootSettings[MODULE_NAME] = normalizeStore({});
    }
    return normalizeStore(rootSettings[MODULE_NAME]);
}

function saveStore() {
    const ctx = getSTContext();
    if (typeof ctx?.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    } else if (typeof window !== 'undefined' && typeof window.saveSettingsDebounced === 'function') {
        window.saveSettingsDebounced();
    }
}

function getPowerUser() {
    const ctx = getSTContext();
    return ctx?.powerUserSettings || (typeof window !== 'undefined' ? window.power_user : null);
}

function resolveCurrentAvatarId() {
    if (personasModule && typeof personasModule.user_avatar === 'string' && personasModule.user_avatar) {
        return personasModule.user_avatar;
    }
    if (lastKnownPersonaAvatar) {
        return lastKnownPersonaAvatar;
    }
    if (typeof document !== 'undefined') {
        const selectedEl = document.querySelector('#user_avatar_block .avatar-container.selected');
        const domAvatar = selectedEl?.getAttribute('data-avatar-id') || selectedEl?.dataset?.avatarId;
        if (domAvatar) return domAvatar;
    }
    if (typeof window !== 'undefined' && typeof window.user_avatar === 'string' && window.user_avatar) {
        return window.user_avatar;
    }
    const powerUser = getPowerUser();
    if (typeof powerUser?.default_persona === 'string' && powerUser.default_persona) {
        return powerUser.default_persona;
    }
    return '';
}

function getCurrentPersonaInfo() {
    const ctx = getSTContext();
    const powerUser = getPowerUser();
    const avatar = resolveCurrentAvatarId();
    const nameInput = typeof document !== 'undefined' ? document.querySelector('#your_name') : null;
    const descInput = typeof document !== 'undefined' ? document.querySelector('#persona_description') : null;

    const personaName =
        (avatar && powerUser?.personas?.[avatar]) ||
        (nameInput && (nameInput.value || nameInput.textContent)) ||
        ctx?.name1 ||
        '当前人设';

    const description =
        (descInput && typeof descInput.value === 'string' ? descInput.value : '') ||
        (avatar && powerUser?.persona_descriptions?.[avatar]?.description) ||
        powerUser?.persona_description ||
        '';

    return {
        avatar,
        personaKey: avatar || String(personaName).trim() || '__default__',
        roleName: String(personaName).trim() || '未命名人设',
        description,
    };
}

export function presetMatchesPersona(preset, personaInfo) {
    if (!preset || !personaInfo) return false;
    if (preset.personaKey && personaInfo.personaKey && preset.personaKey === personaInfo.personaKey) {
        return true;
    }
    // 兼容旧版按角色名存的方案（无头像文件名时）
    if (preset.roleName && personaInfo.roleName && preset.roleName === personaInfo.roleName) {
        return !preset.personaKey || preset.personaKey === preset.roleName || preset.personaKey === '__default__';
    }
    return false;
}

export function getActivePresetForPersona(store, personaInfo) {
    if (!store || !personaInfo) return null;
    const byKey = store.activePresetByPersona?.[personaInfo.personaKey];
    if (byKey && store.presets?.[byKey]) {
        return store.presets[byKey];
    }
    return null;
}

function getActivePresetForCurrentPersona() {
    return getActivePresetForPersona(getStore(), getCurrentPersonaInfo());
}

function supportsNativePersonaLorebook(powerUser) {
    if (typeof document !== 'undefined' && document.querySelector('#persona_lore_button')) {
        return true;
    }
    return Boolean(powerUser && Object.prototype.hasOwnProperty.call(powerUser, 'persona_description_lorebook'));
}

function ensurePersonaDescriptor(powerUser, avatar) {
    if (!powerUser || !avatar) return null;
    powerUser.persona_descriptions = powerUser.persona_descriptions || {};
    if (!powerUser.persona_descriptions[avatar] || typeof powerUser.persona_descriptions[avatar] !== 'object') {
        powerUser.persona_descriptions[avatar] = {
            description: '',
            position: 0,
            depth: 2,
            role: 0,
            lorebook: '',
            connections: [],
            title: '',
        };
    }
    return powerUser.persona_descriptions[avatar];
}

function writePersonaDescription(newDescription) {
    const powerUser = getPowerUser();
    const avatar = resolveCurrentAvatarId();
    const descEl = typeof document !== 'undefined' ? document.querySelector('#persona_description') : null;

    if (descEl) {
        descEl.value = newDescription;
        descEl.dispatchEvent(new Event('input', { bubbles: true }));
        descEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (powerUser) {
        powerUser.persona_description = newDescription;
        if (avatar) {
            const descriptor = ensurePersonaDescriptor(powerUser, avatar);
            if (descriptor) {
                descriptor.description = newDescription;
            }
        }
        saveStore();
    }
}

export function isEntryEffectivelyEnabled(entry, preset) {
    if (!entry) return false;
    if (entry.isSpecial) {
        return Boolean(preset?.specialOverrides?.[entry.id]);
    }
    return !entry.disable;
}

export function computeEffectiveEntries(preset) {
    const rawEntries = Array.isArray(preset?.entries) ? preset.entries : [];
    const allowedUids = new Set();
    let enabledCount = 0;
    let blockedCount = 0;
    let specialCount = 0;
    let enabledSpecialCount = 0;

    const effectiveEntries = rawEntries.map((raw, index) => {
        const entry = normalizeEntry(raw);
        const active = isEntryEffectivelyEnabled(entry, preset);
        if (entry.isSpecial) {
            specialCount++;
            if (active) enabledSpecialCount++;
        }
        if (active) {
            enabledCount++;
            allowedUids.add(index);
        } else {
            blockedCount++;
        }
        return {
            ...entry,
            disable: !active,
        };
    });

    return {
        entries: effectiveEntries,
        enabledCount,
        blockedCount,
        specialCount,
        enabledSpecialCount,
        totalCount: effectiveEntries.length,
        allowedUids,
    };
}

export function buildNativeWorldInfoEntries(entriesList) {
    const entries = {};
    (entriesList || []).forEach((rawItem, index) => {
        const item = normalizeEntry(rawItem);
        const key = parseKeywords(item.key);
        const keysecondary = parseKeywords(item.keysecondary);
        entries[String(index)] = {
            uid: index,
            key,
            keysecondary,
            comment: String(item.comment || `人设条目 ${index + 1}`),
            content: String(item.content || ''),
            constant: Boolean(item.constant),
            vectorized: false,
            selective: keysecondary.length > 0,
            selectiveLogic: Number(item.selectiveLogic ?? 0),
            addMemo: true,
            order: Number(item.order ?? 100),
            position: Number(item.position ?? 1),
            disable: Boolean(item.disable),
            excludeRecursion: Boolean(item.excludeRecursion),
            preventRecursion: Boolean(item.preventRecursion),
            delayUntilRecursion: Boolean(item.delayUntilRecursion),
            probability: Number(item.probability ?? 100),
            useProbability: item.useProbability !== false,
            depth: Number(item.depth ?? 4),
            role: Number(item.role ?? 0),
            group: item.tag || '',
            groupOverride: false,
            groupWeight: 100,
            scanDepth: item.scanDepth,
            caseSensitive: item.caseSensitive,
            matchWholeWords: item.matchWholeWords,
            useGroupScoring: null,
            automationId: '',
            sticky: Number(item.sticky ?? 0) || 0,
            cooldown: Number(item.cooldown ?? 0) || 0,
            delay: Number(item.delay ?? 0) || 0,
        };
    });
    return entries;
}

export function convertNativeWorldInfoToEntries(bookData) {
    const rawObj = bookData?.entries;
    if (!rawObj || typeof rawObj !== 'object') return [];
    const list = Array.isArray(rawObj) ? rawObj : Object.values(rawObj);
    return list
        .filter(item => item && typeof item === 'object')
        .map((item, idx) =>
            normalizeEntry({
                id: uid('entry'),
                comment: item.comment || `导入条目 ${idx + 1}`,
                tag: item.group || '',
                isSpecial: false,
                disable: Boolean(item.disable),
                constant: Boolean(item.constant),
                key: item.key,
                keysecondary: item.keysecondary,
                selectiveLogic: item.selectiveLogic,
                content: item.content,
                position: item.position,
                depth: item.depth,
                role: item.role,
                order: item.order,
                probability: item.probability,
                useProbability: item.useProbability,
                excludeRecursion: item.excludeRecursion,
                preventRecursion: item.preventRecursion,
                delayUntilRecursion: item.delayUntilRecursion,
                scanDepth: item.scanDepth,
                caseSensitive: item.caseSensitive,
                matchWholeWords: item.matchWholeWords,
                sticky: item.sticky,
                cooldown: item.cooldown,
                delay: item.delay,
            })
        );
}

function isManagedBookName(name, managedSet) {
    if (!name || typeof name !== 'string') return false;
    return managedSet.has(name) || name.startsWith(BOOK_PREFIX);
}

function updateGlobalWorldSelection(wi, managedSet, bookNameToActivate) {
    const worldSelect = typeof document !== 'undefined' ? document.querySelector('#world_info') : null;
    if (worldSelect && typeof window !== 'undefined' && typeof window.$ === 'function') {
        const $sel = window.$(worldSelect);
        let currentVals = $sel.val();
        if (!Array.isArray(currentVals)) {
            currentVals = currentVals ? [currentVals] : [];
        }
        const options = Array.from(worldSelect.options || []);
        const valToName = new Map();
        const nameToVal = new Map();
        options.forEach(opt => {
            const text = (opt.textContent || '').trim();
            valToName.set(opt.value, text);
            nameToVal.set(text, opt.value);
        });

        const nextVals = currentVals.filter(v => {
            const name = valToName.get(v) || v;
            return !isManagedBookName(name, managedSet);
        });

        if (bookNameToActivate) {
            const targetVal = nameToVal.get(bookNameToActivate);
            if (targetVal !== undefined) {
                nextVals.push(targetVal);
            }
        }

        const changed =
            nextVals.length !== currentVals.length ||
            nextVals.some((v, idx) => currentVals[idx] !== v);
        if (changed) {
            $sel.val(nextVals).trigger('change');
        }
        return true;
    }

    if (Array.isArray(wi?.selected_world_info)) {
        const arr = wi.selected_world_info;
        for (let i = arr.length - 1; i >= 0; i--) {
            if (isManagedBookName(arr[i], managedSet)) {
                arr.splice(i, 1);
            }
        }
        if (bookNameToActivate) {
            arr.push(bookNameToActivate);
        }
        saveStore();
        return true;
    }

    return false;
}

async function clearManagedGlobalSelection() {
    const wi = await ensureWorldInfoModule();
    const store = getStore();
    const managedSet = new Set(store.managedBookNames);
    updateGlobalWorldSelection(wi, managedSet, null);
}

async function syncWorldBookForPreset(preset) {
    const wi = await ensureWorldInfoModule();
    const ctx = getSTContext();
    const powerUser = getPowerUser();
    const loadWI = wi?.loadWorldInfo || ctx?.loadWorldInfo;
    const saveWI = wi?.saveWorldInfo || ctx?.saveWorldInfo;
    const createWI = wi?.createNewWorldInfo;
    const updateWIList = wi?.updateWorldInfoList;

    const effective = computeEffectiveEntries(preset);

    if (!loadWI || !saveWI) {
        notify('warning', '未检测到世界书写入接口，已同步常驻词条，请检查 SillyTavern 版本。');
        return { ok: false, bookName: null, bindingMode: 'none', ...effective };
    }

    const store = getStore();
    const currentPersona = getCurrentPersonaInfo();
    const bookName = getBookNameForRole(currentPersona.roleName || preset.roleName);
    const shouldActivate = effective.enabledCount > 0;

    const existingNames = Array.isArray(wi?.world_names) ? wi.world_names : [];
    if (shouldActivate || existingNames.includes(bookName)) {
        if (!existingNames.includes(bookName) && typeof createWI === 'function') {
            try {
                await createWI(bookName, { interactive: false });
            } catch (err) {
                console.warn('[PersonaWB] createNewWorldInfo 尝试失败，尝试直接保存创建:', err);
            }
        }

        let bookData = null;
        try {
            bookData = await loadWI(bookName);
        } catch (_err) {
            bookData = null;
        }
        if (!bookData || typeof bookData !== 'object') {
            bookData = { entries: {} };
        }
        bookData.entries = buildNativeWorldInfoEntries(effective.entries);
        await saveWI(bookName, bookData, true);

        if (!store.managedBookNames.includes(bookName)) {
            store.managedBookNames.push(bookName);
        }

        if (typeof updateWIList === 'function') {
            try {
                await updateWIList();
            } catch (_err) {
                // 忽略列表刷新异常
            }
        }
    }

    const managedSet = new Set(store.managedBookNames);
    const avatar = resolveCurrentAvatarId();
    const useNativeSlot =
        Boolean(store.settings.preferNativePersonaLorebook) &&
        supportsNativePersonaLorebook(powerUser) &&
        Boolean(avatar);

    let bindingMode = 'global';
    if (useNativeSlot) {
        bindingMode = 'persona-native';
        const descriptor = ensurePersonaDescriptor(powerUser, avatar);
        const currentBound = descriptor?.lorebook || powerUser.persona_description_lorebook || '';
        if (shouldActivate) {
            if (descriptor) descriptor.lorebook = bookName;
            powerUser.persona_description_lorebook = bookName;
        } else if (isManagedBookName(currentBound, managedSet)) {
            if (descriptor) descriptor.lorebook = '';
            powerUser.persona_description_lorebook = '';
        }

        if (typeof document !== 'undefined') {
            const loreBtn = document.querySelector('#persona_lore_button');
            if (loreBtn) {
                loreBtn.classList.toggle('world_set', Boolean(powerUser.persona_description_lorebook));
            }
        }

        updateGlobalWorldSelection(wi, managedSet, null);
    } else {
        updateGlobalWorldSelection(wi, managedSet, shouldActivate ? bookName : null);
    }

    saveStore();
    return {
        ok: true,
        bookName,
        activated: shouldActivate,
        bindingMode,
        ...effective,
    };
}

function notifyPersonaUpdated(avatarId = '') {
    try {
        const ctx = getSTContext();
        const es = ctx?.eventSource;
        const et = ctx?.eventTypes || ctx?.event_types;
        const evtName = et?.PERSONA_UPDATED;
        if (es && evtName && typeof es.emit === 'function') {
            es.emit(evtName, avatarId || resolveCurrentAvatarId());
        }
    } catch (_err) {
        // 忽略事件广播异常
    }
}

function updatePersonaControlButton() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById(PERSONA_CONTROL_BTN_ID);
    if (!btn) return;
    const active = getActivePresetForCurrentPersona();
    const isActive = Boolean(active);
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    btn.title = isActive ? `人设世界书方案（当前：${active.name}）` : '人设世界书方案';
}

function mountPersonaControlButton() {
    if (typeof document === 'undefined') return false;
    if (document.getElementById(PERSONA_CONTROL_BTN_ID)) {
        updatePersonaControlButton();
        return true;
    }

    const container =
        document.querySelector('#persona-management-block .persona_controls_buttons_block') ||
        document.querySelector('.persona_controls_buttons_block');
    if (!container) return false;

    const btn = document.createElement('div');
    btn.id = PERSONA_CONTROL_BTN_ID;
    btn.className = 'menu_button fa-solid fa-book-bookmark interactable';
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    btn.title = '人设世界书方案';

    const triggerOpen = e => {
        e.preventDefault();
        e.stopPropagation();
        openModal({ fromPersonaDrawer: true });
    };
    btn.addEventListener('click', triggerOpen);
    btn.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
            triggerOpen(e);
        }
    });

    const loreBtn = container.querySelector('#persona_lore_button');
    if (loreBtn && loreBtn.parentElement === container) {
        loreBtn.insertAdjacentElement('afterend', btn);
    } else {
        container.appendChild(btn);
    }

    updatePersonaControlButton();

    const ytWorkspace = document.getElementById('yt-persona-native-workspace');
    if (ytWorkspace && !ytWorkspace.querySelector(`[data-ext-key="${PERSONA_CONTROL_BTN_ID}"]`)) {
        notifyPersonaUpdated();
    }

    return true;
}

async function applyPreset(presetId, { silent = false, skipDescriptionWrite = false } = {}) {
    if (isApplyingPreset) return;
    isApplyingPreset = true;
    try {
        const store = getStore();
        const preset = store.presets[presetId];
        if (!preset) {
            if (!silent) notify('error', '未找到目标方案');
            return;
        }

        const currentPersona = getCurrentPersonaInfo();

        if (!skipDescriptionWrite && typeof preset.baseContent === 'string') {
            writePersonaDescription(preset.baseContent);
        }

        const wiRes = await syncWorldBookForPreset(preset);

        store.activePresetByPersona[currentPersona.personaKey] = preset.id;
        preset.personaKey = currentPersona.personaKey;
        preset.roleName = currentPersona.roleName;
        saveStore();

        renderInlinePanel();
        updatePersonaControlButton();
        if (modalState.open) renderModal();
        notifyPersonaUpdated(currentPersona.avatar);

        if (!silent) {
            const slotLabel = wiRes?.bindingMode === 'persona-native' ? '原生人设槽位' : '全局专属槽位';
            notify(
                'success',
                `已切换「${currentPersona.roleName}」至「${preset.name}」（${slotLabel}：启用 ${wiRes?.enabledCount ?? 0} 条 / 拦截 ${wiRes?.blockedCount ?? 0} 条）`
            );
        }
    } finally {
        isApplyingPreset = false;
    }
}

export function filterLoadedWorldInfoPayload(payload, store, activePreset, currentRoleName = '') {
    if (!payload || typeof payload !== 'object') return 0;
    if (!store?.settings?.runtimeIntercept) return 0;

    const managedSet = new Set(store.managedBookNames || []);
    const activeBookName = activePreset
        ? getBookNameForRole(currentRoleName || activePreset.roleName)
        : null;
    const effective = activePreset ? computeEffectiveEntries(activePreset) : null;
    const allowedUids = effective ? effective.allowedUids : new Set();

    let removed = 0;
    const filterList = list => {
        if (!Array.isArray(list)) return;
        for (let i = list.length - 1; i >= 0; i--) {
            const item = list[i];
            if (!item || typeof item !== 'object') continue;
            const worldName = item.world;
            if (!isManagedBookName(worldName, managedSet)) continue;

            // 仅过滤本扩展管理的 PersonaWB_*：非当前人设生效方案的一律拦截
            if (!activeBookName || worldName !== activeBookName || !allowedUids.has(Number(item.uid))) {
                list.splice(i, 1);
                removed++;
            }
        }
    };

    // 绝不触碰 chatLore（保护伴侣砚台记忆书）与 characterLore（保护角色卡主世界书）
    filterList(payload.personaLore);
    filterList(payload.globalLore);
    return removed;
}

async function toggleSpecialEntryForActivePreset(entryId, nextChecked) {
    const store = getStore();
    const active = getActivePresetForCurrentPersona();
    if (!active) return;
    active.specialOverrides = active.specialOverrides || {};
    active.specialOverrides[entryId] = Boolean(nextChecked);
    active.updatedAt = Date.now();
    saveStore();

    const wiRes = await syncWorldBookForPreset(active);
    renderInlinePanel();
    updatePersonaControlButton();
    if (modalState.open) renderModal();
    notifyPersonaUpdated();
    notify(
        'info',
        `特殊条目已${nextChecked ? '开启' : '关闭'}并同步（当前启用 ${wiRes?.enabledCount ?? 0} 条 / 拦截 ${wiRes?.blockedCount ?? 0} 条）`
    );
}

function getPresetsForScope(store, currentPersona, scope = 'current') {
    const all = Object.values(store.presets);
    const scoped =
        scope === 'all'
            ? all
            : all.filter(p => presetMatchesPersona(p, currentPersona));
    return scoped.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function createDraftPresetFromCurrent(overrides = {}) {
    const current = getCurrentPersonaInfo();
    const existingCount = getPresetsForScope(getStore(), current, 'current').length;
    return {
        id: uid('preset'),
        personaKey: current.personaKey,
        roleName: current.roleName,
        name: `${current.roleName} · 方案 ${existingCount + 1}`,
        note: '',
        baseContent: current.description || '',
        entries: [],
        specialOverrides: {},
        updatedAt: Date.now(),
        ...overrides,
    };
}

function renderInlinePanel() {
    if (typeof document === 'undefined') return;
    const container = document.querySelector(`#${INLINE_PANEL_ID}`);
    if (!container) return;

    const store = getStore();
    const current = getCurrentPersonaInfo();
    const myPresets = getPresetsForScope(store, current, 'current');
    const activePreset = getActivePresetForCurrentPersona();
    const eff = activePreset ? computeEffectiveEntries(activePreset) : null;
    const specialEntries = (activePreset?.entries || []).filter(e => e.isSpecial);

    const optionsHtml = myPresets.length
        ? myPresets
              .map(p => {
                  const selected = activePreset && activePreset.id === p.id ? 'selected' : '';
                  const stats = computeEffectiveEntries(p);
                  return `<option value="${escapeHtml(p.id)}" ${selected}>${escapeHtml(p.name)}（${stats.enabledCount}/${stats.totalCount}条）</option>`;
              })
              .join('')
        : '<option value="">当前人设暂无方案，点下方「新建方案」</option>';

    const specialQuickHtml =
        activePreset && specialEntries.length
            ? `
                <div class="pwb-special-quick">
                    <div class="pwb-help-text">特殊条目手动开关（已开 ${eff.enabledSpecialCount}/${specialEntries.length}，点选即时同步）：</div>
                    <div class="pwb-special-pills">
                        ${specialEntries
                            .map(entry => {
                                const on = Boolean(activePreset.specialOverrides?.[entry.id]);
                                return `
                                    <label class="pwb-special-pill ${on ? 'pwb-special-on' : ''}">
                                        <input type="checkbox" data-pwb-inline-special="${escapeHtml(entry.id)}" ${on ? 'checked' : ''}>
                                        <span>${escapeHtml(entry.comment || '未命名特殊条目')}</span>
                                    </label>
                                `;
                            })
                            .join('')}
                    </div>
                </div>
            `
            : '';

    container.innerHTML = `
        <div class="pwb-header">
            <div class="pwb-title-group">
                <i class="fa-solid fa-book-bookmark"></i>
                <span>人设世界书方案</span>
                <span class="pwb-badge">${escapeHtml(current.roleName)}</span>
                ${
                    activePreset
                        ? `<span class="pwb-badge pwb-badge-active">${escapeHtml(activePreset.name)}</span>`
                        : ''
                }
            </div>
            <div class="pwb-row">
                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-primary" data-pwb-action="open-new">
                    <i class="fa-solid fa-plus"></i> 新建方案
                </button>
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-action="open-manager">
                    <i class="fa-solid fa-sliders"></i> 管理 (${myPresets.length})
                </button>
            </div>
        </div>

        <div class="pwb-row">
            <div class="pwb-grow">
                <select class="pwb-select" id="pwb-quick-preset-select" aria-label="选择当前人设方案">
                    ${optionsHtml}
                </select>
            </div>
            <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-action="apply-selected" ${myPresets.length ? '' : 'disabled'}>
                <i class="fa-solid fa-rotate"></i> 切换方案
            </button>
        </div>

        ${specialQuickHtml}

        <div class="pwb-summary-line">
            ${
                activePreset
                    ? `生效中：世界书启用 ${eff.enabledCount} 条 / 拦截 ${eff.blockedCount} 条（绑定至 <code>${escapeHtml(getBookNameForRole(current.roleName))}</code>）`
                    : `方案跟着当前 User 人设走。点「新建方案」即可直接把经历拆进专属世界书并存成多个版本。`
            }
        </div>
    `;
}

async function refreshAvailableWorldBooks() {
    const wi = await ensureWorldInfoModule();
    const names = Array.isArray(wi?.world_names) ? [...wi.world_names] : [];
    modalState.availableWorldBooks = names.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    if (
        modalState.importWorldBookName &&
        !modalState.availableWorldBooks.includes(modalState.importWorldBookName)
    ) {
        modalState.importWorldBookName = '';
    }
}

function stopDrawerCloseWatcher() {
    if (drawerCloseObserver) {
        drawerCloseObserver.disconnect();
        drawerCloseObserver = null;
    }
}

function startDrawerCloseWatcher() {
    stopDrawerCloseWatcher();
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const drawer = document.getElementById('PersonaManagement');
    if (!drawer) return;

    drawerCloseObserver = new MutationObserver(() => {
        if (!modalState.open || !modalState.openedFromPersonaDrawer) return;
        const isOpen = drawer.classList.contains('openDrawer') && !drawer.hidden;
        if (!isOpen) {
            closeModal();
        }
    });
    drawerCloseObserver.observe(drawer, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
}

async function openModal(opts = {}) {
    modalState.open = true;
    modalState.openedFromPersonaDrawer = Boolean(opts.fromPersonaDrawer);
    modalState.scope = 'current';
    modalState.batchMode = false;
    modalState.selectedIds = new Set();
    modalState.editingPresetId = opts.editPresetId || null;
    modalState.draftPreset = null;

    const store = getStore();
    if (opts.createNew) {
        modalState.draftPreset = createDraftPresetFromCurrent();
        await refreshAvailableWorldBooks();
    } else if (modalState.editingPresetId && store.presets[modalState.editingPresetId]) {
        modalState.draftPreset = cloneData(store.presets[modalState.editingPresetId]);
        await refreshAvailableWorldBooks();
    }

    if (modalState.openedFromPersonaDrawer) {
        startDrawerCloseWatcher();
    } else {
        stopDrawerCloseWatcher();
    }

    renderModal();
}

function closeModal() {
    modalState.open = false;
    modalState.openedFromPersonaDrawer = false;
    modalState.editingPresetId = null;
    modalState.draftPreset = null;
    stopDrawerCloseWatcher();
    if (typeof document === 'undefined') return;
    const el = document.querySelector(`#${MODAL_BACKDROP_ID}`);
    if (el) el.remove();
}

function renderSettingsPanel(store) {
    const nativeSupported = supportsNativePersonaLorebook(getPowerUser());
    return `
        <div class="pwb-settings-panel">
            <div class="pwb-card-title">扩展与拦截选项</div>
            <div class="pwb-setting-row">
                <div class="pwb-setting-copy">
                    <div><b>优先绑定原生人设世界书槽位</b></div>
                    <div class="pwb-help-text">
                        ${
                            nativeSupported
                                ? '当前酒馆支持原生人设世界书槽位，开启后不会占用全局世界书列表。'
                                : '未检测到原生人设世界书槽位，将自动使用全局专属书（PersonaWB_*）兼容模式。'
                        }
                    </div>
                </div>
                <label class="pwb-checkbox-label">
                    <input type="checkbox" data-pwb-setting="preferNativePersonaLorebook" ${store.settings.preferNativePersonaLorebook ? 'checked' : ''}>
                    <span>开启</span>
                </label>
            </div>
            <div class="pwb-setting-row">
                <div class="pwb-setting-copy">
                    <div><b>切换 User 人设时自动跟随该人设的方案</b></div>
                    <div class="pwb-help-text">在笑脸面板或砚台人设馆切到别的 User 时，自动同步该 User 上次启用的世界书方案。</div>
                </div>
                <label class="pwb-checkbox-label">
                    <input type="checkbox" data-pwb-setting="autoSyncOnPersonaChange" ${store.settings.autoSyncOnPersonaChange ? 'checked' : ''}>
                    <span>开启</span>
                </label>
            </div>
            <div class="pwb-setting-row">
                <div class="pwb-setting-copy">
                    <div><b>发送前二次拦截防串台</b></div>
                    <div class="pwb-help-text">发给 AI 前再核对一次，拦截非当前人设/未开启的专属条目（绝不碰聊天记忆书与角色卡主世界书）。</div>
                </div>
                <label class="pwb-checkbox-label">
                    <input type="checkbox" data-pwb-setting="runtimeIntercept" ${store.settings.runtimeIntercept ? 'checked' : ''}>
                    <span>开启</span>
                </label>
            </div>
        </div>
    `;
}

function renderTriStateOptions(val) {
    const strVal = val === true ? 'true' : val === false ? 'false' : 'null';
    return TRI_STATE_OPTIONS.map(
        opt => `<option value="${opt.value}" ${strVal === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
    ).join('');
}

function renderPresetEditor() {
    const dp = modalState.draftPreset;
    if (!dp) return '';

    const wbOpts = [
        '<option value="">-- 从酒馆现有世界书导入条目（可选） --</option>',
        ...modalState.availableWorldBooks.map(
            name => `<option value="${escapeHtml(name)}" ${modalState.importWorldBookName === name ? 'selected' : ''}>${escapeHtml(name)}</option>`
        ),
    ].join('');

    const entriesHtml = (dp.entries || [])
        .map((rawEntry, idx) => {
            const entry = normalizeEntry(rawEntry);
            const posOptions = POSITION_OPTIONS.map(
                opt => `<option value="${opt.value}" ${Number(entry.position) === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
            ).join('');
            const logicOptions = SELECTIVE_LOGIC_OPTIONS.map(
                opt => `<option value="${opt.value}" ${Number(entry.selectiveLogic) === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
            ).join('');
            const roleOptions = DEPTH_ROLE_OPTIONS.map(
                opt => `<option value="${opt.value}" ${Number(entry.role) === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
            ).join('');

            return `
                <div class="pwb-entry-card" data-pwb-entry-idx="${idx}">
                    <div class="pwb-card-top">
                        <div class="pwb-card-title-wrap">
                            <label class="pwb-checkbox-label" title="${entry.isSpecial ? '已标记为特殊条目：由方案卡片上的手动开关控制' : '控制该条目在当前方案中是否启用'}">
                                <input type="checkbox" data-pwb-entry-field="enabled" data-idx="${idx}" ${entry.disable ? '' : 'checked'} ${entry.isSpecial ? 'disabled' : ''}>
                                <span>${entry.isSpecial ? '手动控制' : '启用'}</span>
                            </label>
                            <label class="pwb-checkbox-label" title="勾选后默认拦截，需在方案卡片里手动点选开启">
                                <input type="checkbox" data-pwb-entry-field="isSpecial" data-idx="${idx}" ${entry.isSpecial ? 'checked' : ''}>
                                <span>标为特殊</span>
                            </label>
                            <button type="button" class="pwb-btn pwb-btn-sm ${entry.constant ? 'pwb-badge-blue' : 'pwb-badge-green'}" data-pwb-entry-toggle-const="${idx}" title="点击切换蓝灯常驻 / 绿灯关键词触发">
                                ${entry.constant ? '🔵 蓝灯常驻' : '🟢 绿灯触发'}
                            </button>
                            <span class="pwb-card-title">#${idx + 1}</span>
                        </div>
                        <div class="pwb-row">
                            <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-entry-dup="${idx}">复制</button>
                            <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-entry-del="${idx}">删除</button>
                        </div>
                    </div>

                    <div class="pwb-grid-2">
                        <div class="pwb-field">
                            <label>条目标题</label>
                            <input type="text" class="pwb-input" data-pwb-entry-field="comment" data-idx="${idx}" value="${escapeHtml(entry.comment || '')}" placeholder="例如：童年经历 / 隐藏身份">
                        </div>
                        <div class="pwb-field">
                            <label>触发关键词（逗号分隔，蓝灯可留空）</label>
                            <input type="text" class="pwb-input" data-pwb-entry-field="key" data-idx="${idx}" value="${escapeHtml(formatKeywords(entry.key))}" placeholder="例如：过去, 童年, 秘密">
                        </div>
                    </div>

                    <div class="pwb-field">
                        <label>条目正文</label>
                        <textarea class="pwb-textarea" rows="3" data-pwb-entry-field="content" data-idx="${idx}" placeholder="填写仅在需要时发给 AI 的经历、关系或阶段设定...">${escapeHtml(entry.content || '')}</textarea>
                    </div>

                    <details class="pwb-entry-advanced">
                        <summary>更多世界书参数（位置 / 深度 / 顺序 / 概率 / 递归，与原生世界书一致）</summary>
                        <div class="pwb-grid-3" style="margin-top: 8px;">
                            <div class="pwb-field">
                                <label>插入位置</label>
                                <select class="pwb-select" data-pwb-entry-field="position" data-idx="${idx}">${posOptions}</select>
                            </div>
                            <div class="pwb-field">
                                <label>顺序 (Order)</label>
                                <input type="number" class="pwb-input" data-pwb-entry-field="order" data-idx="${idx}" value="${Number(entry.order ?? 100)}">
                            </div>
                            <div class="pwb-field">
                                <label>触发概率 (%)</label>
                                <input type="number" min="0" max="100" class="pwb-input" data-pwb-entry-field="probability" data-idx="${idx}" value="${Number(entry.probability ?? 100)}">
                            </div>
                        </div>
                        <div class="pwb-grid-3" style="margin-top: 6px;">
                            <div class="pwb-field">
                                <label>@D 插入深度</label>
                                <input type="number" min="0" class="pwb-input" data-pwb-entry-field="depth" data-idx="${idx}" value="${Number(entry.depth ?? 4)}">
                            </div>
                            <div class="pwb-field">
                                <label>@D 插入角色</label>
                                <select class="pwb-select" data-pwb-entry-field="role" data-idx="${idx}">${roleOptions}</select>
                            </div>
                            <div class="pwb-field">
                                <label>次关键词逻辑</label>
                                <select class="pwb-select" data-pwb-entry-field="selectiveLogic" data-idx="${idx}">${logicOptions}</select>
                            </div>
                        </div>
                        <div class="pwb-grid-3" style="margin-top: 6px;">
                            <div class="pwb-field">
                                <label>扫描深度（留空跟随全局）</label>
                                <input type="number" min="0" class="pwb-input" data-pwb-entry-field="scanDepth" data-idx="${idx}" value="${entry.scanDepth === null ? '' : Number(entry.scanDepth)}" placeholder="全局默认">
                            </div>
                            <div class="pwb-field">
                                <label>区分大小写</label>
                                <select class="pwb-select" data-pwb-entry-field="caseSensitive" data-idx="${idx}">${renderTriStateOptions(entry.caseSensitive)}</select>
                            </div>
                            <div class="pwb-field">
                                <label>全词匹配</label>
                                <select class="pwb-select" data-pwb-entry-field="matchWholeWords" data-idx="${idx}">${renderTriStateOptions(entry.matchWholeWords)}</select>
                            </div>
                        </div>
                        <div class="pwb-grid-3" style="margin-top: 6px;">
                            <div class="pwb-field">
                                <label>黏性 (Sticky)</label>
                                <input type="number" min="0" class="pwb-input" data-pwb-entry-field="sticky" data-idx="${idx}" value="${Number(entry.sticky ?? 0)}">
                            </div>
                            <div class="pwb-field">
                                <label>冷却 (Cooldown)</label>
                                <input type="number" min="0" class="pwb-input" data-pwb-entry-field="cooldown" data-idx="${idx}" value="${Number(entry.cooldown ?? 0)}">
                            </div>
                            <div class="pwb-field">
                                <label>延迟 (Delay)</label>
                                <input type="number" min="0" class="pwb-input" data-pwb-entry-field="delay" data-idx="${idx}" value="${Number(entry.delay ?? 0)}">
                            </div>
                        </div>
                        <div class="pwb-grid-2" style="margin-top: 6px;">
                            <div class="pwb-field">
                                <label>次关键词（可选，逗号分隔）</label>
                                <input type="text" class="pwb-input" data-pwb-entry-field="keysecondary" data-idx="${idx}" value="${escapeHtml(formatKeywords(entry.keysecondary))}" placeholder="留空不启用">
                            </div>
                            <div class="pwb-field">
                                <label>分组标签（可选）</label>
                                <input type="text" class="pwb-input" data-pwb-entry-field="tag" data-idx="${idx}" value="${escapeHtml(entry.tag || '')}" placeholder="例如：主线 / 武装">
                            </div>
                        </div>
                        <div class="pwb-row" style="margin-top: 8px;">
                            <label class="pwb-checkbox-label">
                                <input type="checkbox" data-pwb-entry-field="useProbability" data-idx="${idx}" ${entry.useProbability !== false ? 'checked' : ''}>
                                <span>启用概率判定</span>
                            </label>
                            <label class="pwb-checkbox-label">
                                <input type="checkbox" data-pwb-entry-field="excludeRecursion" data-idx="${idx}" ${entry.excludeRecursion ? 'checked' : ''}>
                                <span>不可被递归触发</span>
                            </label>
                            <label class="pwb-checkbox-label">
                                <input type="checkbox" data-pwb-entry-field="preventRecursion" data-idx="${idx}" ${entry.preventRecursion ? 'checked' : ''}>
                                <span>防止继续递归</span>
                            </label>
                            <label class="pwb-checkbox-label">
                                <input type="checkbox" data-pwb-entry-field="delayUntilRecursion" data-idx="${idx}" ${entry.delayUntilRecursion ? 'checked' : ''}>
                                <span>仅在递归时触发</span>
                            </label>
                        </div>
                    </details>
                </div>
            `;
        })
        .join('');

    return `
        <div class="pwb-form-box">
            <div class="pwb-card-top">
                <div class="pwb-card-title">${modalState.editingPresetId ? '编辑方案' : '新建方案'}（绑定至：${escapeHtml(dp.roleName)}）</div>
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="cancel-edit">返回列表</button>
            </div>

            <div class="pwb-grid-2">
                <div class="pwb-field">
                    <label>方案名称</label>
                    <input type="text" class="pwb-input" data-pwb-draft="name" value="${escapeHtml(dp.name || '')}" placeholder="例如：日常版 / 少年期 / 十年后">
                </div>
                <div class="pwb-field">
                    <label>备注（可选）</label>
                    <input type="text" class="pwb-input" data-pwb-draft="note" value="${escapeHtml(dp.note || '')}" placeholder="例如：只放外貌常驻，过往经历走绿灯">
                </div>
            </div>

            <div class="pwb-field">
                <div class="pwb-row" style="justify-content: space-between;">
                    <label>常驻人设（写入笑脸人设框，每轮对 AI 可见）</label>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="fill-from-native">
                        <i class="fa-solid fa-file-import"></i> 读取当前人设框
                    </button>
                </div>
                <textarea class="pwb-textarea" rows="5" data-pwb-draft="baseContent" placeholder="留放外貌、基础性格、公开身份等常驻设定...">${escapeHtml(dp.baseContent || '')}</textarea>
            </div>

            <div class="pwb-section-head">
                <div class="pwb-title-group">
                    <span>专属世界书条目（共 ${(dp.entries || []).length} 条）</span>
                    <span class="pwb-help-text">默认绿灯触发 + 防递归</span>
                </div>
                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-primary" data-pwb-modal="add-entry">
                    <i class="fa-solid fa-plus"></i> 添加世界书条目
                </button>
            </div>

            <div class="pwb-import-bar">
                <div class="pwb-grow">
                    <select class="pwb-select" data-pwb-import-wb="select" aria-label="从现有世界书导入">${wbOpts}</select>
                </div>
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="import-from-native-wb" ${modalState.importWorldBookName ? '' : 'disabled'}>
                    <i class="fa-solid fa-file-import"></i> 导入条目
                </button>
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="refresh-native-wbs" title="刷新世界书列表">
                    <i class="fa-solid fa-arrows-rotate"></i>
                </button>
            </div>

            <div class="pwb-card-list">
                ${entriesHtml || '<div class="pwb-empty">还没有世界书条目。点上方「+ 添加世界书条目」直接写，或者从现有世界书一键导入。</div>'}
            </div>

            <div class="pwb-row">
                <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="save-and-apply">
                    <i class="fa-solid fa-bolt"></i> 保存并立即启用
                </button>
                <button type="button" class="pwb-btn" data-pwb-modal="save-only">
                    <i class="fa-solid fa-floppy-disk"></i> 仅保存
                </button>
                <button type="button" class="pwb-btn" data-pwb-modal="cancel-edit">取消</button>
            </div>
        </div>
    `;
}

function renderPresetList(store, currentPersona) {
    const activePreset = getActivePresetForCurrentPersona();
    const myCount = getPresetsForScope(store, currentPersona, 'current').length;
    const allCount = Object.keys(store.presets).length;

    const q = modalState.search.trim().toLowerCase();
    const list = getPresetsForScope(store, currentPersona, modalState.scope).filter(p => {
        if (!q) return true;
        const entryNames = (p.entries || []).map(e => `${e.comment} ${formatKeywords(e.key)}`).join(' ');
        return `${p.roleName} ${p.name} ${p.note || ''} ${entryNames}`.toLowerCase().includes(q);
    });

    const batchBarHtml = modalState.batchMode
        ? `
            <div class="pwb-batch-bar">
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-all">全选</button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-none">取消</button>
                    <span>已选 <b>${modalState.selectedIds.size}</b> 个方案</span>
                </div>
                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-modal="batch-delete" ${modalState.selectedIds.size ? '' : 'disabled'}>
                    <i class="fa-solid fa-trash"></i> 删除选中方案
                </button>
            </div>
        `
        : '';

    const cardsHtml = list.length
        ? list
              .map(p => {
                  const isCurrentPersona = presetMatchesPersona(p, currentPersona);
                  const isActive = Boolean(activePreset && activePreset.id === p.id && isCurrentPersona);
                  const checked = modalState.selectedIds.has(p.id) ? 'checked' : '';
                  const eff = computeEffectiveEntries(p);
                  const specials = (p.entries || []).filter(e => e.isSpecial);
                  const baseLen = (p.baseContent || '').trim().length;

                  const specialRowHtml =
                      isActive && specials.length
                          ? `
                              <div class="pwb-special-quick">
                                  <div class="pwb-row" style="justify-content: space-between;">
                                      <span class="pwb-help-text">特殊条目手动开关（已开 ${eff.enabledSpecialCount}/${specials.length}）：</span>
                                      ${
                                          eff.enabledSpecialCount
                                              ? `<button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="clear-active-specials">全关</button>`
                                              : ''
                                      }
                                  </div>
                                  <div class="pwb-special-pills">
                                      ${specials
                                          .map(entry => {
                                              const on = Boolean(p.specialOverrides?.[entry.id]);
                                              return `
                                                  <label class="pwb-special-pill ${on ? 'pwb-special-on' : ''}">
                                                      <input type="checkbox" data-pwb-modal-special="${escapeHtml(entry.id)}" ${on ? 'checked' : ''}>
                                                      <span>${escapeHtml(entry.comment || '未命名特殊条目')}${entry.tag ? ` · ${escapeHtml(entry.tag)}` : ''}</span>
                                                  </label>
                                              `;
                                          })
                                          .join('')}
                                  </div>
                              </div>
                          `
                          : '';

                  return `
                      <div class="pwb-card ${isActive ? 'pwb-card-active' : ''}">
                          <div class="pwb-card-top">
                              <div class="pwb-card-title-wrap">
                                  ${modalState.batchMode ? `<input type="checkbox" data-pwb-batch-id="${escapeHtml(p.id)}" ${checked}>` : ''}
                                  ${modalState.scope === 'all' ? `<span class="pwb-badge">${escapeHtml(p.roleName)}</span>` : ''}
                                  <span class="pwb-card-title">${escapeHtml(p.name)}</span>
                                  ${isActive ? '<span class="pwb-badge pwb-badge-active">生效中</span>' : ''}
                              </div>
                              <div class="pwb-row">
                                  ${
                                      isCurrentPersona
                                          ? `<button type="button" class="pwb-btn pwb-btn-sm pwb-btn-primary" data-pwb-preset-apply="${escapeHtml(p.id)}">
                                                 <i class="fa-solid fa-rotate"></i> ${isActive ? '重新同步' : '切换启用'}
                                             </button>`
                                          : `<button type="button" class="pwb-btn pwb-btn-sm" data-pwb-preset-clone-here="${escapeHtml(p.id)}" title="复制一份到当前人设使用">
                                                 <i class="fa-solid fa-copy"></i> 复制给当前人设
                                             </button>`
                                  }
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-preset-edit="${escapeHtml(p.id)}">编辑</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-preset-dup="${escapeHtml(p.id)}" title="复制一份用来微调成新版本">复制</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-preset-del="${escapeHtml(p.id)}">删除</button>
                              </div>
                          </div>
                          ${p.note ? `<div class="pwb-card-note">${escapeHtml(p.note)}</div>` : ''}
                          <div class="pwb-card-meta">
                              <span class="pwb-badge">常驻 ${baseLen} 字</span>
                              <span class="pwb-badge">世界书 ${eff.enabledCount} 启用 / ${eff.blockedCount} 拦截</span>
                              ${eff.specialCount ? `<span class="pwb-badge pwb-badge-special">特殊 ${eff.enabledSpecialCount}/${eff.specialCount}</span>` : ''}
                          </div>
                          ${baseLen ? `<div class="pwb-preview-box">${escapeHtml(p.baseContent)}</div>` : ''}
                          ${specialRowHtml}
                      </div>
                  `;
              })
              .join('')
        : `
            <div class="pwb-empty">
                当前人设「<b>${escapeHtml(currentPersona.roleName)}</b>」还没有保存方案。<br>
                点上方「<b>+ 新建方案</b>」即可直接读取当前人设框，把过往经历/秘密拆成专属世界书条目，随时一键切换多个版本。
            </div>
        `;

    return `
        <div class="pwb-toolbar">
            <div class="pwb-row">
                <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="new-preset">
                    <i class="fa-solid fa-plus"></i> 新建方案
                </button>
                <div class="pwb-scope-seg" role="group" aria-label="方案范围">
                    <button type="button" class="pwb-scope-btn ${modalState.scope === 'current' ? 'pwb-scope-active' : ''}" data-pwb-scope="current">
                        仅当前人设 (${myCount})
                    </button>
                    <button type="button" class="pwb-scope-btn ${modalState.scope === 'all' ? 'pwb-scope-active' : ''}" data-pwb-scope="all">
                        全部人设 (${allCount})
                    </button>
                </div>
            </div>
            <div class="pwb-row">
                ${
                    allCount > 2 || modalState.search
                        ? `<input type="text" class="pwb-input" style="width: 170px;" data-pwb-filter="search" value="${escapeHtml(modalState.search)}" placeholder="搜索方案或条目...">`
                        : ''
                }
                <button type="button" class="pwb-btn pwb-btn-sm ${modalState.batchMode ? 'pwb-btn-danger' : ''}" data-pwb-modal="toggle-batch" ${list.length ? '' : 'disabled'}>
                    <i class="fa-solid fa-check-double"></i> ${modalState.batchMode ? '退出批量' : '批量删除'}
                </button>
            </div>
        </div>
        ${batchBarHtml}
        <div class="pwb-card-list">${cardsHtml}</div>
    `;
}

function renderModal() {
    if (typeof document === 'undefined') return;
    let backdrop = document.querySelector(`#${MODAL_BACKDROP_ID}`);
    if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = MODAL_BACKDROP_ID;
        backdrop.className = 'pwb-modal-backdrop';
        document.body.appendChild(backdrop);
        // 阻止点击/按下事件冒泡到酒馆顶层抽屉的“点外部关闭”监听，防止操作弹窗时误关底下的「砚台 · 人设馆」
        ['pointerdown', 'mousedown', 'touchstart'].forEach(evtType => {
            backdrop.addEventListener(evtType, e => e.stopPropagation());
        });
        backdrop.addEventListener('click', onModalClick);
        backdrop.addEventListener('change', onModalChange);
        backdrop.addEventListener('input', onModalInput);
    }

    const store = getStore();
    const currentPersona = getCurrentPersonaInfo();
    const bodyHtml = modalState.draftPreset
        ? renderPresetEditor()
        : renderPresetList(store, currentPersona);

    backdrop.innerHTML = `
        <div class="pwb-modal" role="dialog" aria-modal="true" aria-label="人设世界书方案">
            <div class="pwb-modal-header">
                <div class="pwb-modal-title">
                    <i class="fa-solid fa-book-bookmark"></i>
                    <span>人设世界书方案</span>
                    <span class="pwb-badge pwb-badge-active">当前人设：${escapeHtml(currentPersona.roleName)}</span>
                </div>
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm ${modalState.showSettings ? 'pwb-btn-primary' : ''}" data-pwb-modal="toggle-settings" title="展开/收起扩展选项">
                        <i class="fa-solid fa-gear"></i> 选项
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="export-json" title="导出全部方案 JSON 备份">
                        <i class="fa-solid fa-download"></i> 导出
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="import-json" title="从 JSON 导入方案">
                        <i class="fa-solid fa-upload"></i> 导入
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="close" aria-label="关闭">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>

            <div class="pwb-modal-body">
                ${modalState.showSettings ? renderSettingsPanel(store) : ''}
                ${bodyHtml}
            </div>
        </div>
    `;
}

function deletePresets(ids) {
    const store = getStore();
    ids.forEach(id => {
        delete store.presets[id];
        Object.keys(store.activePresetByPersona).forEach(k => {
            if (store.activePresetByPersona[k] === id) delete store.activePresetByPersona[k];
        });
    });

    saveStore();
    renderInlinePanel();
    updatePersonaControlButton();
    renderModal();
    notifyPersonaUpdated();
    notify('success', `已删除 ${ids.length} 个方案`);
}

function exportStoreJson() {
    const store = getStore();
    const payload = {
        exportedAt: new Date().toISOString(),
        schemaVersion: SCHEMA_VERSION,
        presets: store.presets,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `persona-worldbook-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify('success', '已导出方案备份 JSON');
}

function importStoreJson() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const data = JSON.parse(text);
            const store = getStore();
            const normalizedImport = normalizeStore(cloneData(data));
            let added = 0;

            Object.entries(normalizedImport.presets || {}).forEach(([k, v]) => {
                if (v && typeof v === 'object') {
                    store.presets[k] = v;
                    added++;
                }
            });

            saveStore();
            renderInlinePanel();
            updatePersonaControlButton();
            renderModal();
            notify('success', `导入合并成功（共写入 ${added} 个方案）`);
        } catch (err) {
            notify('error', `JSON 导入失败：${err.message}`);
        }
    });
    input.click();
}

async function importEntriesFromNativeWorldBook() {
    if (!modalState.draftPreset || !modalState.importWorldBookName) return;
    const wi = await ensureWorldInfoModule();
    const ctx = getSTContext();
    const loadWI = wi?.loadWorldInfo || ctx?.loadWorldInfo;
    if (!loadWI) {
        notify('warning', '未检测到世界书读取接口，无法导入。');
        return;
    }

    try {
        const bookData = await loadWI(modalState.importWorldBookName);
        const imported = convertNativeWorldInfoToEntries(bookData);
        if (!imported.length) {
            notify('info', `世界书「${modalState.importWorldBookName}」中没有可导入的条目。`);
            return;
        }
        modalState.draftPreset.entries = [...(modalState.draftPreset.entries || []), ...imported];
        renderModal();
        notify('success', `已从「${modalState.importWorldBookName}」导入 ${imported.length} 条世界书条目`);
    } catch (err) {
        notify('error', `读取世界书失败：${err.message}`);
    }
}

async function onModalClick(e) {
    e.stopPropagation();
    if (e.target.id === MODAL_BACKDROP_ID) {
        closeModal();
        return;
    }

    const btn = e.target.closest('button');
    if (!btn) return;
    const store = getStore();
    const current = getCurrentPersonaInfo();

    const scope = btn.dataset.pwbScope;
    if (scope) {
        modalState.scope = scope;
        modalState.selectedIds = new Set();
        renderModal();
        return;
    }

    const action = btn.dataset.pwbModal;
    if (action) {
        if (action === 'close') return closeModal();
        if (action === 'toggle-settings') {
            modalState.showSettings = !modalState.showSettings;
            return renderModal();
        }
        if (action === 'export-json') return exportStoreJson();
        if (action === 'import-json') return importStoreJson();
        if (action === 'toggle-batch') {
            modalState.batchMode = !modalState.batchMode;
            modalState.selectedIds = new Set();
            return renderModal();
        }
        if (action === 'select-all') {
            const visible = getPresetsForScope(store, current, modalState.scope);
            modalState.selectedIds = new Set(visible.map(p => p.id));
            return renderModal();
        }
        if (action === 'select-none') {
            modalState.selectedIds = new Set();
            return renderModal();
        }
        if (action === 'cancel-edit') {
            modalState.editingPresetId = null;
            modalState.draftPreset = null;
            return renderModal();
        }
        if (action === 'new-preset') {
            modalState.editingPresetId = null;
            modalState.draftPreset = createDraftPresetFromCurrent();
            await refreshAvailableWorldBooks();
            return renderModal();
        }
        if (action === 'fill-from-native' && modalState.draftPreset) {
            modalState.draftPreset.baseContent = getCurrentPersonaInfo().description || '';
            return renderModal();
        }
        if (action === 'add-entry' && modalState.draftPreset) {
            modalState.draftPreset.entries = modalState.draftPreset.entries || [];
            modalState.draftPreset.entries.push(
                createDefaultEntry({ comment: `人设条目 ${modalState.draftPreset.entries.length + 1}` })
            );
            return renderModal();
        }
        if (action === 'refresh-native-wbs') {
            await refreshAvailableWorldBooks();
            return renderModal();
        }
        if (action === 'import-from-native-wb') {
            return await importEntriesFromNativeWorldBook();
        }
        if ((action === 'save-only' || action === 'save-and-apply') && modalState.draftPreset) {
            const dp = modalState.draftPreset;
            dp.personaKey = dp.personaKey || current.personaKey;
            dp.roleName = (dp.roleName || current.roleName || '未命名人设').trim();
            dp.name = (dp.name || `${dp.roleName} · 方案`).trim();
            dp.entries = (dp.entries || []).map(e => normalizeEntry(e));
            dp.specialOverrides = dp.specialOverrides || {};
            dp.updatedAt = Date.now();

            store.presets[dp.id] = cloneData(dp);
            saveStore();
            const savedId = dp.id;
            const active = getActivePresetForCurrentPersona();

            modalState.editingPresetId = null;
            modalState.draftPreset = null;
            renderInlinePanel();
            updatePersonaControlButton();
            renderModal();

            if (action === 'save-and-apply') {
                await applyPreset(savedId);
            } else if (active && active.id === savedId) {
                await applyPreset(savedId, { silent: true });
                notify('success', `已保存并自动同步当前生效方案「${dp.name}」`);
            } else {
                notify('success', `已保存方案「${dp.name}」`);
            }
            return;
        }
        if (action === 'clear-active-specials') {
            const active = getActivePresetForCurrentPersona();
            if (!active) return;
            active.specialOverrides = {};
            active.updatedAt = Date.now();
            saveStore();
            await syncWorldBookForPreset(active);
            renderInlinePanel();
            updatePersonaControlButton();
            renderModal();
            notifyPersonaUpdated();
            notify('info', '已关闭当前方案的全部特殊条目并同步');
            return;
        }
        if (action === 'batch-delete') {
            const ids = Array.from(modalState.selectedIds);
            if (!ids.length) return;
            const ok = window.confirm(`确认删除选中的 ${ids.length} 个方案吗？`);
            if (!ok) return;
            modalState.selectedIds = new Set();
            deletePresets(ids);
            return;
        }
    }

    if (btn.dataset.pwbPresetApply) {
        return await applyPreset(btn.dataset.pwbPresetApply);
    }
    if (btn.dataset.pwbPresetEdit) {
        const id = btn.dataset.pwbPresetEdit;
        if (store.presets[id]) {
            modalState.editingPresetId = id;
            modalState.draftPreset = cloneData(store.presets[id]);
            await refreshAvailableWorldBooks();
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbPresetDup) {
        const src = store.presets[btn.dataset.pwbPresetDup];
        if (src) {
            const copy = cloneData(src);
            copy.id = uid('preset');
            copy.name = `${src.name} (副本)`;
            copy.updatedAt = Date.now();
            modalState.editingPresetId = null;
            modalState.draftPreset = copy;
            await refreshAvailableWorldBooks();
            renderModal();
            notify('info', '已复制方案内容，可直接微调常驻或世界书条目后保存为新版本。');
        }
        return;
    }
    if (btn.dataset.pwbPresetCloneHere) {
        const src = store.presets[btn.dataset.pwbPresetCloneHere];
        if (src) {
            const copy = cloneData(src);
            copy.id = uid('preset');
            copy.personaKey = current.personaKey;
            copy.roleName = current.roleName;
            copy.name = `${src.name} (${current.roleName})`;
            copy.updatedAt = Date.now();
            modalState.scope = 'current';
            modalState.editingPresetId = null;
            modalState.draftPreset = copy;
            await refreshAvailableWorldBooks();
            renderModal();
            notify('info', `已复制到当前人设「${current.roleName}」，确认后保存即可使用。`);
        }
        return;
    }
    if (btn.dataset.pwbPresetDel) {
        const id = btn.dataset.pwbPresetDel;
        const p = store.presets[id];
        if (!p) return;
        const ok = window.confirm(`确认删除方案「${p.name}」吗？`);
        if (ok) deletePresets([id]);
        return;
    }

    if (btn.dataset.pwbEntryToggleConst !== undefined && modalState.draftPreset) {
        const idx = Number(btn.dataset.pwbEntryToggleConst);
        const entry = modalState.draftPreset.entries[idx];
        if (entry) {
            entry.constant = !entry.constant;
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbEntryDup !== undefined && modalState.draftPreset) {
        const idx = Number(btn.dataset.pwbEntryDup);
        const entry = modalState.draftPreset.entries[idx];
        if (entry) {
            const copy = cloneData(entry);
            copy.id = uid('entry');
            copy.comment = `${entry.comment || '条目'} (副本)`;
            modalState.draftPreset.entries.splice(idx + 1, 0, copy);
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbEntryDel !== undefined && modalState.draftPreset) {
        const idx = Number(btn.dataset.pwbEntryDel);
        modalState.draftPreset.entries.splice(idx, 1);
        renderModal();
        return;
    }
}

async function onModalChange(e) {
    const el = e.target;
    if (el.dataset.pwbSetting) {
        const store = getStore();
        const key = el.dataset.pwbSetting;
        store.settings[key] = Boolean(el.checked);
        saveStore();
        renderInlinePanel();
        if (key === 'preferNativePersonaLorebook') {
            const active = getActivePresetForCurrentPersona();
            if (active) {
                await syncWorldBookForPreset(active);
                notify('info', '已按新槽位模式重新同步当前人设世界书');
            }
        }
        renderModal();
        return;
    }
    if (el.dataset.pwbModalSpecial) {
        await toggleSpecialEntryForActivePreset(el.dataset.pwbModalSpecial, el.checked);
        return;
    }
    if (el.dataset.pwbImportWb === 'select') {
        modalState.importWorldBookName = el.value;
        renderModal();
        return;
    }
    if (el.dataset.pwbBatchId) {
        const id = el.dataset.pwbBatchId;
        if (el.checked) modalState.selectedIds.add(id);
        else modalState.selectedIds.delete(id);
        renderModal();
        return;
    }
    if (el.dataset.pwbEntryField && modalState.draftPreset) {
        const idx = Number(el.dataset.idx);
        const entry = modalState.draftPreset.entries[idx];
        if (!entry) return;
        const field = el.dataset.pwbEntryField;
        if (field === 'enabled') {
            entry.disable = !el.checked;
        } else if (field === 'isSpecial') {
            entry.isSpecial = Boolean(el.checked);
            renderModal();
        } else if (['useProbability', 'excludeRecursion', 'preventRecursion', 'delayUntilRecursion'].includes(field)) {
            entry[field] = Boolean(el.checked);
        } else if (['caseSensitive', 'matchWholeWords'].includes(field)) {
            entry[field] = el.value === 'true' ? true : el.value === 'false' ? false : null;
        } else if (['position', 'order', 'probability', 'depth', 'role', 'selectiveLogic', 'sticky', 'cooldown', 'delay'].includes(field)) {
            entry[field] = Number(el.value);
        } else if (field === 'scanDepth') {
            entry.scanDepth = el.value === '' ? null : Number(el.value);
        }
    }
}

function onModalInput(e) {
    const el = e.target;
    if (el.dataset.pwbFilter === 'search') {
        modalState.search = el.value;
        const pos = el.selectionStart;
        renderModal();
        const nextInput = document.querySelector(`#${MODAL_BACKDROP_ID} [data-pwb-filter="search"]`);
        if (nextInput) {
            nextInput.focus();
            if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
        }
        return;
    }
    if (el.dataset.pwbDraft && modalState.draftPreset) {
        modalState.draftPreset[el.dataset.pwbDraft] = el.value;
        return;
    }
    if (el.dataset.pwbEntryField && modalState.draftPreset) {
        const idx = Number(el.dataset.idx);
        const entry = modalState.draftPreset.entries[idx];
        if (!entry) return;
        const field = el.dataset.pwbEntryField;
        if (field === 'key' || field === 'keysecondary') {
            entry[field] = parseKeywords(el.value);
        } else if (field === 'comment' || field === 'content' || field === 'tag') {
            entry[field] = el.value;
        } else if (['order', 'probability', 'depth', 'sticky', 'cooldown', 'delay'].includes(field)) {
            entry[field] = Number(el.value);
        } else if (field === 'scanDepth') {
            entry.scanDepth = el.value === '' ? null : Number(el.value);
        }
    }
}

function mountInlinePanel() {
    if (typeof document === 'undefined') return false;
    if (document.querySelector(`#${INLINE_PANEL_ID}`)) return true;

    const personaDrawer = document.querySelector('#PersonaManagement');
    const descEl = document.querySelector('#PersonaManagement #persona_description') || document.querySelector('#persona_description');
    if (!descEl || !descEl.parentElement) return false;
    // 确保只挂在原生人设抽屉内部，绝不漏到聊天页
    if (personaDrawer && !personaDrawer.contains(descEl)) return false;

    const panel = document.createElement('div');
    panel.id = INLINE_PANEL_ID;
    panel.className = 'pwb-root';
    descEl.insertAdjacentElement('afterend', panel);

    panel.addEventListener('click', async e => {
        const btn = e.target.closest('button');
        if (!btn) return;
        const action = btn.dataset.pwbAction;
        if (action === 'open-manager') {
            await openModal({ fromPersonaDrawer: true });
        } else if (action === 'open-new') {
            await openModal({ fromPersonaDrawer: true, createNew: true });
        } else if (action === 'apply-selected') {
            const sel = document.querySelector('#pwb-quick-preset-select');
            if (sel && sel.value) {
                await applyPreset(sel.value);
            }
        }
    });

    panel.addEventListener('change', async e => {
        const el = e.target;
        if (el && el.dataset && el.dataset.pwbInlineSpecial) {
            await toggleSpecialEntryForActivePreset(el.dataset.pwbInlineSpecial, el.checked);
        }
    });

    renderInlinePanel();
    return true;
}

function mountMagicWandEntry() {
    if (typeof document === 'undefined') return false;
    if (document.querySelector(`#${WAND_ENTRY_ID}`)) return true;
    const menu = document.querySelector('#extensionsMenu');
    if (!menu) return false;

    const item = document.createElement('div');
    item.id = WAND_ENTRY_ID;
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.title = '快速切换与管理当前 User 人设的世界书方案';
    item.innerHTML = `
        <div class="fa-fw fa-solid fa-book-bookmark extensionsMenuExtensionButton"></div>
        <span>人设世界书方案</span>
    `;

    const triggerOpen = e => {
        e.preventDefault();
        e.stopPropagation();
        openModal({ fromPersonaDrawer: false });
        try {
            if (menu.style.display !== 'none') {
                document.getElementById('extensionsMenuButton')?.click();
            }
        } catch (_err) {
            // 忽略菜单关闭异常
        }
    };

    item.addEventListener('click', triggerOpen);
    item.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
            triggerOpen(e);
        }
    });

    menu.appendChild(item);
    return true;
}

function registerSlashCommands() {
    const ctx = getSTContext();
    const parser = ctx?.SlashCommandParser;
    const SlashCommand = ctx?.SlashCommand;
    if (!parser || !SlashCommand) return;
    if (parser.commands && parser.commands.pwb) return;

    try {
        parser.addCommandObject(
            SlashCommand.fromProps({
                name: 'pwb',
                callback: async (_args, value) => {
                    const targetName = String(value || '').trim();
                    if (!targetName) {
                        await openModal({ fromPersonaDrawer: false });
                        return '';
                    }
                    const store = getStore();
                    const current = getCurrentPersonaInfo();
                    const myPresets = getPresetsForScope(store, current, 'current');
                    const found =
                        myPresets.find(p => p.name.toLowerCase() === targetName.toLowerCase()) ||
                        Object.values(store.presets).find(p => p.name.toLowerCase() === targetName.toLowerCase());
                    if (!found) {
                        notify('warning', `未找到名为「${targetName}」的人设方案`);
                        return '';
                    }
                    await applyPreset(found.id);
                    return `已切换人设方案：${found.name}`;
                },
                helpString: '打开当前人设的世界书方案管理弹窗；传入方案名可直接切换（例如 /pwb 日常版）',
                returns: '切换结果',
            })
        );
    } catch (err) {
        console.warn('[PersonaWB] 注册斜杠指令 /pwb 失败（不影响面板使用）:', err);
    }
}

function subscribeSTEvent(es, eventName, handler) {
    if (!es || !eventName || typeof es.on !== 'function') return;
    es.on(eventName, handler);
    registeredEventBindings.push({ es, eventName, handler });
}

function initExtension() {
    if (initialized || typeof document === 'undefined') return;
    initialized = true;

    getStore();
    ensurePersonasModule().then(() => {
        renderInlinePanel();
        updatePersonaControlButton();
    });
    registerSlashCommands();

    const tryMountAll = () => {
        const inlineReady = mountInlinePanel();
        const controlBtnReady = mountPersonaControlButton();
        const wandReady = mountMagicWandEntry();
        return inlineReady && controlBtnReady && wandReady;
    };

    if (!tryMountAll() && typeof MutationObserver !== 'undefined' && document.body) {
        mountObserver = new MutationObserver(() => {
            if (tryMountAll() && mountObserver) {
                mountObserver.disconnect();
                mountObserver = null;
            }
        });
        mountObserver.observe(document.body, { childList: true, subtree: true });
    }

    retryTimers = [
        setTimeout(() => tryMountAll(), 800),
        setTimeout(() => tryMountAll(), 2500),
    ];

    const ctx = getSTContext();
    const es = ctx?.eventSource;
    const et = ctx?.eventTypes || ctx?.event_types;

    if (es && et) {
        if (et.PERSONA_CHANGED) {
            subscribeSTEvent(es, et.PERSONA_CHANGED, async newAvatar => {
                if (typeof newAvatar === 'string' && newAvatar) {
                    lastKnownPersonaAvatar = newAvatar;
                }
                mountInlinePanel();
                mountPersonaControlButton();
                renderInlinePanel();
                updatePersonaControlButton();
                if (modalState.open && !modalState.draftPreset) {
                    renderModal();
                }

                const store = getStore();
                if (!store.settings.autoSyncOnPersonaChange || isApplyingPreset) return;
                const current = getCurrentPersonaInfo();
                const boundPreset = getActivePresetForPersona(store, current);
                if (boundPreset) {
                    await applyPreset(boundPreset.id, { silent: true, skipDescriptionWrite: true });
                } else {
                    await clearManagedGlobalSelection();
                }
            });
        }

        if (et.PERSONA_UPDATED) {
            subscribeSTEvent(es, et.PERSONA_UPDATED, () => {
                mountInlinePanel();
                mountPersonaControlButton();
                renderInlinePanel();
                updatePersonaControlButton();
                if (modalState.open && !modalState.draftPreset) {
                    renderModal();
                }
            });
        }

        if (et.CHAT_CHANGED) {
            subscribeSTEvent(es, et.CHAT_CHANGED, () => {
                if (modalState.open) closeModal();
                tryMountAll();
                renderInlinePanel();
                updatePersonaControlButton();
            });
        }

        if (et.SETTINGS_UPDATED) {
            subscribeSTEvent(es, et.SETTINGS_UPDATED, () => {
                tryMountAll();
                renderInlinePanel();
                updatePersonaControlButton();
            });
        }

        const wiLoadedEvent = et.WORLDINFO_ENTRIES_LOADED || 'worldinfo_entries_loaded';
        subscribeSTEvent(es, wiLoadedEvent, payload => {
            const store = getStore();
            const current = getCurrentPersonaInfo();
            const activePreset = getActivePresetForPersona(store, current);
            filterLoadedWorldInfoPayload(payload, store, activePreset, current.roleName);
        });
    }

    docChangeHandler = e => {
        if (e.target && (e.target.id === 'persona_description' || e.target.id === 'your_name')) {
            renderInlinePanel();
        }
    };
    document.addEventListener('change', docChangeHandler);

    keydownHandler = e => {
        if (e.key === 'Escape' && modalState.open) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            closeModal();
        }
    };
    document.addEventListener('keydown', keydownHandler, true);

    console.log('[PersonaWB] 人设世界书方案管理扩展 v3.0.0 已加载');
}

export function onExtensionDisable() {
    closeModal();
    if (mountObserver) {
        mountObserver.disconnect();
        mountObserver = null;
    }
    retryTimers.forEach(t => clearTimeout(t));
    retryTimers = [];

    registeredEventBindings.forEach(({ es, eventName, handler }) => {
        try {
            if (typeof es.removeListener === 'function') {
                es.removeListener(eventName, handler);
            } else if (typeof es.off === 'function') {
                es.off(eventName, handler);
            }
        } catch (_err) {
            // 忽略卸载清理异常
        }
    });
    registeredEventBindings = [];

    if (typeof document !== 'undefined') {
        if (docChangeHandler) {
            document.removeEventListener('change', docChangeHandler);
            docChangeHandler = null;
        }
        if (keydownHandler) {
            document.removeEventListener('keydown', keydownHandler, true);
            keydownHandler = null;
        }
        document.getElementById(INLINE_PANEL_ID)?.remove();
        document.getElementById(PERSONA_CONTROL_BTN_ID)?.remove();
        document.getElementById(WAND_ENTRY_ID)?.remove();
    }

    initialized = false;
}

export function onExtensionClean() {
    onExtensionDisable();
}

if (typeof document !== 'undefined') {
    if (typeof jQuery !== 'undefined') {
        jQuery(() => initExtension());
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initExtension);
    } else {
        initExtension();
    }
}
