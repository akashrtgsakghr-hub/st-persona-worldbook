/**
 * 人设世界书方案管理 (Persona Worldbook Manager) v2.0.0
 * SillyTavern 原生第三方扩展
 *
 * 核心能力：
 * - 在原生 User 人设（笑脸）界面 + 底栏魔法棒（#extensionsMenu）直接管理并一键整套切换人设方案
 * - 三层解耦：常驻词条库 (baseProfiles) + 世界书条目集 (loreBundles) + 组合方案 (presets)
 * - 整套切换与防串台隔离：切方案时同步写入常驻描述 + 覆写专属原生世界书 PersonaWB_<角色名>，
 *   优先绑定 SillyTavern 原生人设世界书槽位（旧版平滑回退全局槽位），并附带发送前二次拦截
 * - 特殊 / 可选条目手动开关：条目可标记为「特殊」，在方案页与内嵌面板中一键手动启停，随方案独立记忆
 * - 支持从酒馆现有世界书一键导入条目、多选批量删除（引用保护）、JSON 备份导入导出、/pwb 快捷指令
 * - 深度适配 SillyTavern 伴侣 (st-mate)：严格遵守 THEME-COMPAT.md 防冲突规范，不碰聊天世界书与砚台记忆书
 */

export const MODULE_NAME = 'persona_worldbook';
export const BOOK_PREFIX = 'PersonaWB_';
export const SCHEMA_VERSION = 2;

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
let retryTimers = [];
let registeredEventBindings = [];
let docChangeHandler = null;
let keydownHandler = null;

const modalState = {
    open: false,
    tab: 'presets', // 'presets' | 'bases' | 'bundles'
    roleFilter: '__ALL__',
    search: '',
    specialSearch: '',
    showSettings: false,
    batchMode: false,
    selectedIds: new Set(),
    editingPresetId: null,
    editingBaseId: null,
    editingBundleId: null,
    draftPreset: null,
    draftBase: null,
    draftBundle: null,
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
        toastr[type](message, '人设世界书管理');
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
    const scanDepthNum = raw.scanDepth === '' || raw.scanDepth === null || raw.scanDepth === undefined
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

export function normalizeStore(rawStore) {
    const store = rawStore && typeof rawStore === 'object' ? rawStore : {};
    store.schemaVersion = SCHEMA_VERSION;
    if (store.activePresetId === undefined) store.activePresetId = null;
    store.activePresetByPersona =
        store.activePresetByPersona && typeof store.activePresetByPersona === 'object'
            ? store.activePresetByPersona
            : {};
    store.managedBookNames = Array.isArray(store.managedBookNames) ? store.managedBookNames : [];
    store.baseProfiles =
        store.baseProfiles && typeof store.baseProfiles === 'object' ? store.baseProfiles : {};
    store.loreBundles =
        store.loreBundles && typeof store.loreBundles === 'object' ? store.loreBundles : {};
    store.presets =
        store.presets && typeof store.presets === 'object' ? store.presets : {};

    store.settings = {
        autoSyncOnPersonaChange: true,
        preferNativePersonaLorebook: true,
        runtimeIntercept: true,
        ...(store.settings && typeof store.settings === 'object' ? store.settings : {}),
    };

    Object.values(store.loreBundles).forEach(bundle => {
        if (!bundle || typeof bundle !== 'object') return;
        bundle.entries = Array.isArray(bundle.entries)
            ? bundle.entries.map(e => normalizeEntry(e))
            : [];
    });

    Object.values(store.presets).forEach(preset => {
        if (!preset || typeof preset !== 'object') return;
        if (!preset.specialOverrides || typeof preset.specialOverrides !== 'object') {
            preset.specialOverrides = {};
        }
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
        (nameInput && nameInput.value) ||
        ctx?.name1 ||
        '当前人设';

    const description =
        (descInput && typeof descInput.value === 'string' ? descInput.value : '') ||
        (avatar && powerUser?.persona_descriptions?.[avatar]?.description) ||
        powerUser?.persona_description ||
        '';

    return {
        avatar,
        personaKey: avatar || personaName || '__default__',
        roleName: String(personaName).trim() || '未命名人设',
        description,
    };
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

export function computeEffectiveEntries(preset, bundle) {
    const rawEntries = Array.isArray(bundle?.entries) ? bundle.entries : [];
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

async function syncWorldBookForPreset(preset, bundle) {
    const wi = await ensureWorldInfoModule();
    const ctx = getSTContext();
    const powerUser = getPowerUser();
    const loadWI = wi?.loadWorldInfo || ctx?.loadWorldInfo;
    const saveWI = wi?.saveWorldInfo || ctx?.saveWorldInfo;
    const createWI = wi?.createNewWorldInfo;
    const updateWIList = wi?.updateWorldInfoList;

    const effective = computeEffectiveEntries(preset, bundle);

    if (!loadWI || !saveWI) {
        notify('warning', '未检测到世界书写入接口，已同步常驻词条，请检查 SillyTavern 版本。');
        return { ok: false, bookName: null, bindingMode: 'none', ...effective };
    }

    const store = getStore();
    const bookName = getBookNameForRole(preset.roleName);
    const shouldActivate = effective.enabledCount > 0;

    // 1. 若目标专属世界书尚不存在，静默创建
    const existingNames = Array.isArray(wi?.world_names) ? wi.world_names : [];
    if (shouldActivate || existingNames.includes(bookName)) {
        if (!existingNames.includes(bookName) && typeof createWI === 'function') {
            try {
                await createWI(bookName, { interactive: false });
            } catch (err) {
                console.warn('[PersonaWB] createNewWorldInfo 尝试失败，尝试直接保存创建:', err);
            }
        }

        // 2. 读取并覆写本方案的整套世界书条目（含已拦截条目的 disable: true 状态）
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
            // 仅解绑本扩展管理的专属书，绝不覆盖用户自己手动绑定的其他世界书
            if (descriptor) descriptor.lorebook = '';
            powerUser.persona_description_lorebook = '';
        }

        if (typeof document !== 'undefined') {
            const loreBtn = document.querySelector('#persona_lore_button');
            if (loreBtn) {
                loreBtn.classList.toggle('world_set', Boolean(powerUser.persona_description_lorebook));
            }
        }

        // 清理全局世界书里可能残留的旧版 PersonaWB_*，避免双份注入
        updateGlobalWorldSelection(wi, managedSet, null);
    } else {
        // 兼容旧版 ST：仅维护全局世界书列表中的本扩展专属书，绝不触碰聊天世界书或用户其他全局书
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
    btn.title = isActive
        ? `人设世界书方案（当前：${active.name}）`
        : '人设世界书方案';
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
        openModal('presets');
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

    // 若「砚台 · 人设馆」已先挂载且尚未收录本按钮，触发一次 PERSONA_UPDATED 让其刷新顶部第三方插件栏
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

        const base = store.baseProfiles[preset.baseProfileId];
        const bundle = store.loreBundles[preset.loreBundleId];

        // 1. 切换常驻词条
        if (!skipDescriptionWrite && base) {
            writePersonaDescription(base.content || '');
        }

        // 2. 整套切换世界书条目（同步写入 + 槽位绑定）
        const wiRes = await syncWorldBookForPreset(preset, bundle);

        // 3. 记录激活状态
        const currentPersona = getCurrentPersonaInfo();
        store.activePresetId = preset.id;
        store.activePresetByPersona[currentPersona.personaKey] = preset.id;
        preset.boundPersonaKey = currentPersona.personaKey;
        saveStore();

        renderInlinePanel();
        updatePersonaControlButton();
        if (modalState.open) renderModal();
        notifyPersonaUpdated(currentPersona.avatar);

        if (!silent) {
            const slotLabel = wiRes?.bindingMode === 'persona-native' ? '原生人设槽位' : '全局专属槽位';
            notify(
                'success',
                `已整套切换至「${preset.name}」（${slotLabel}：启用 ${wiRes?.enabledCount ?? 0} 条 / 拦截 ${wiRes?.blockedCount ?? 0} 条）`
            );
        }
    } finally {
        isApplyingPreset = false;
    }
}

export function filterLoadedWorldInfoPayload(payload, store, activePreset) {
    if (!payload || typeof payload !== 'object') return 0;
    if (!store?.settings?.runtimeIntercept) return 0;

    const managedSet = new Set(store.managedBookNames || []);
    const activeBookName = activePreset ? getBookNameForRole(activePreset.roleName) : null;
    const activeBundle = activePreset ? store.loreBundles?.[activePreset.loreBundleId] : null;
    const effective = activePreset ? computeEffectiveEntries(activePreset, activeBundle) : null;
    const allowedUids = effective ? effective.allowedUids : new Set();

    let removed = 0;
    const filterList = list => {
        if (!Array.isArray(list)) return;
        for (let i = list.length - 1; i >= 0; i--) {
            const item = list[i];
            if (!item || typeof item !== 'object') continue;
            const worldName = item.world;
            if (!isManagedBookName(worldName, managedSet)) continue;

            // 仅拦截本扩展管理的 PersonaWB_*：非当前方案书全部拦截，当前方案书按 allowedUids 二次校验
            if (!activeBookName || worldName !== activeBookName || !allowedUids.has(Number(item.uid))) {
                list.splice(i, 1);
                removed++;
            }
        }
    };

    // 仅过滤 personaLore 与 globalLore；绝不碰 chatLore（保护伴侣砚台记忆书）和 characterLore（保护角色卡主世界书）
    filterList(payload.personaLore);
    filterList(payload.globalLore);
    return removed;
}

function getAllRoleNames() {
    const store = getStore();
    const set = new Set();
    const current = getCurrentPersonaInfo().roleName;
    if (current) set.add(current);
    Object.values(store.presets).forEach(p => p.roleName && set.add(p.roleName));
    Object.values(store.baseProfiles).forEach(b => b.roleName && set.add(b.roleName));
    Object.values(store.loreBundles).forEach(l => l.roleName && set.add(l.roleName));
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function countBaseReferences(baseId) {
    const store = getStore();
    return Object.values(store.presets).filter(p => p.baseProfileId === baseId);
}

function countBundleReferences(bundleId) {
    const store = getStore();
    return Object.values(store.presets).filter(p => p.loreBundleId === bundleId);
}

function getActivePresetForCurrentPersona() {
    const store = getStore();
    const current = getCurrentPersonaInfo();
    const byPersonaId = store.activePresetByPersona[current.personaKey];
    if (byPersonaId && store.presets[byPersonaId]) {
        return store.presets[byPersonaId];
    }
    if (store.activePresetId && store.presets[store.activePresetId]) {
        return store.presets[store.activePresetId];
    }
    return null;
}

async function toggleSpecialEntryForActivePreset(entryId, nextChecked) {
    const store = getStore();
    const active = getActivePresetForCurrentPersona();
    if (!active) return;
    active.specialOverrides = active.specialOverrides || {};
    active.specialOverrides[entryId] = Boolean(nextChecked);
    active.updatedAt = Date.now();
    saveStore();

    const bundle = store.loreBundles[active.loreBundleId];
    const wiRes = await syncWorldBookForPreset(active, bundle);
    renderInlinePanel();
    updatePersonaControlButton();
    if (modalState.open) renderModal();
    notifyPersonaUpdated();
    notify(
        'info',
        `特殊条目已${nextChecked ? '开启' : '关闭'}并同步（当前启用 ${wiRes?.enabledCount ?? 0} 条 / 拦截 ${wiRes?.blockedCount ?? 0} 条）`
    );
}

function quickCreateFromCurrent(mode = 'full') {
    const store = getStore();
    const current = getCurrentPersonaInfo();
    const activePreset = getActivePresetForCurrentPersona();

    if (mode === 'new-base-reuse-bundle' && activePreset) {
        const newBaseId = uid('base');
        store.baseProfiles[newBaseId] = {
            id: newBaseId,
            roleName: activePreset.roleName || current.roleName,
            title: `${activePreset.roleName || current.roleName} - 常驻新版本`,
            content: current.description || '',
            updatedAt: Date.now(),
        };
        const newPresetId = uid('preset');
        store.presets[newPresetId] = {
            id: newPresetId,
            roleName: activePreset.roleName || current.roleName,
            name: `${activePreset.name} (新常驻)`,
            note: '仅更换常驻词条，复用原有世界书条目集',
            baseProfileId: newBaseId,
            loreBundleId: activePreset.loreBundleId,
            specialOverrides: cloneData(activePreset.specialOverrides || {}),
            boundPersonaKey: current.personaKey,
            updatedAt: Date.now(),
        };
        saveStore();
        openModal('presets', { editPresetId: newPresetId });
        notify('info', '已复制当前人设框为新常驻词条并复用当前世界书，请修改方案名称后保存。');
        return;
    }

    if (mode === 'reuse-base-new-bundle' && activePreset) {
        const newBundleId = uid('bundle');
        store.loreBundles[newBundleId] = {
            id: newBundleId,
            roleName: activePreset.roleName || current.roleName,
            title: `${activePreset.roleName || current.roleName} - 新世界书线`,
            entries: [createDefaultEntry({ comment: '背景 / 阶段设定 1' })],
            updatedAt: Date.now(),
        };
        const newPresetId = uid('preset');
        store.presets[newPresetId] = {
            id: newPresetId,
            roleName: activePreset.roleName || current.roleName,
            name: `${activePreset.name} (新世界书线)`,
            note: '复用原有常驻词条，搭配全新世界书条目集',
            baseProfileId: activePreset.baseProfileId,
            loreBundleId: newBundleId,
            specialOverrides: {},
            boundPersonaKey: current.personaKey,
            updatedAt: Date.now(),
        };
        saveStore();
        openModal('bundles', { editBundleId: newBundleId });
        notify('info', '已复用当前常驻词条并新建世界书条目集，可以直接添加条目。');
        return;
    }

    // 默认：从当前原生人设框新建完整一套方案
    const baseId = uid('base');
    const bundleId = uid('bundle');
    const presetId = uid('preset');
    const roleName = current.roleName;

    store.baseProfiles[baseId] = {
        id: baseId,
        roleName,
        title: `${roleName} - 常驻基础版`,
        content: current.description || '',
        updatedAt: Date.now(),
    };
    store.loreBundles[bundleId] = {
        id: bundleId,
        roleName,
        title: `${roleName} - 世界书条目集`,
        entries: [createDefaultEntry({ comment: '过去经历 / 隐藏设定' })],
        updatedAt: Date.now(),
    };
    store.presets[presetId] = {
        id: presetId,
        roleName,
        name: `${roleName} - 方案 1`,
        note: '',
        baseProfileId: baseId,
        loreBundleId: bundleId,
        specialOverrides: {},
        boundPersonaKey: current.personaKey,
        updatedAt: Date.now(),
    };
    saveStore();
    openModal('presets', { editPresetId: presetId });
}

function renderInlinePanel() {
    if (typeof document === 'undefined') return;
    const container = document.querySelector(`#${INLINE_PANEL_ID}`);
    if (!container) return;

    const store = getStore();
    const current = getCurrentPersonaInfo();
    const allPresets = Object.values(store.presets).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const activePreset = getActivePresetForCurrentPersona();

    const activeBase = activePreset ? store.baseProfiles[activePreset.baseProfileId] : null;
    const activeBundle = activePreset ? store.loreBundles[activePreset.loreBundleId] : null;
    const eff = activePreset ? computeEffectiveEntries(activePreset, activeBundle) : null;
    const specialEntries = (activeBundle?.entries || []).filter(e => e.isSpecial);

    const optionsHtml = allPresets.length
        ? allPresets
              .map(p => {
                  const selected = activePreset && activePreset.id === p.id ? 'selected' : '';
                  const bundle = store.loreBundles[p.loreBundleId];
                  const stats = computeEffectiveEntries(p, bundle);
                  return `<option value="${escapeHtml(p.id)}" ${selected}>[${escapeHtml(p.roleName)}] ${escapeHtml(p.name)}（${stats.enabledCount}/${stats.totalCount}条）</option>`;
              })
              .join('')
        : '<option value="">暂无已保存方案，点击下方新建</option>';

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
                                    <label class="pwb-special-pill ${on ? 'pwb-special-on' : ''}" title="${escapeHtml(entry.tag ? `[${entry.tag}] ` : '')}${escapeHtml(entry.comment || '未命名条目')}">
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

    const nativeSlotReady =
        store.settings.preferNativePersonaLorebook && supportsNativePersonaLorebook(getPowerUser());

    container.innerHTML = `
        <div class="pwb-header">
            <div class="pwb-title-group">
                <i class="fa-solid fa-book-bookmark"></i>
                <span>人设世界书方案</span>
                ${
                    activePreset
                        ? `<span class="pwb-badge pwb-badge-active" title="${escapeHtml(activePreset.note || '')}">${escapeHtml(activePreset.name)}</span>`
                        : `<span class="pwb-badge">未启用方案</span>`
                }
                <span class="pwb-badge" title="绑定模式">${nativeSlotReady ? '原生人设槽位' : '全局专属槽位'}</span>
            </div>
            <div class="pwb-row">
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-action="open-bundles">
                    <i class="fa-solid fa-list-ul"></i> 编辑条目
                </button>
                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-primary" data-pwb-action="open-manager">
                    <i class="fa-solid fa-sliders"></i> 方案管理
                </button>
            </div>
        </div>

        <div class="pwb-row">
            <div class="pwb-grow">
                <select class="pwb-select" id="pwb-quick-preset-select" aria-label="选择人设方案">
                    ${optionsHtml}
                </select>
            </div>
            <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-action="apply-selected" ${allPresets.length ? '' : 'disabled'}>
                <i class="fa-solid fa-rotate"></i> 一键整套切换
            </button>
        </div>

        <div class="pwb-row">
            <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-action="quick-new-full">
                <i class="fa-solid fa-plus"></i> 从当前人设新建方案
            </button>
            ${
                activePreset
                    ? `
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-action="quick-new-base" title="保留当前世界书条目集，仅把当前人设框存为新常驻版本">
                    <i class="fa-solid fa-clone"></i> 只换常驻另存方案
                </button>
                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-action="quick-new-bundle" title="保留当前常驻词条，新建另一套世界书条目集">
                    <i class="fa-solid fa-code-branch"></i> 只换世界书另存方案
                </button>
            `
                    : ''
            }
        </div>

        ${specialQuickHtml}

        <div class="pwb-summary-line">
            ${
                activePreset
                    ? `当前组合：常驻「<b>${escapeHtml(activeBase?.title || '未绑定')}</b>」 + 世界书「<b>${escapeHtml(activeBundle?.title || '未绑定')}</b>」（启用 ${eff.enabledCount} / 拦截 ${eff.blockedCount}，同步至 <code>${escapeHtml(getBookNameForRole(activePreset.roleName))}</code>）${activePreset.note ? `<br>备注：${escapeHtml(activePreset.note)}` : ''}`
                    : `当前识别人设：<b>${escapeHtml(current.roleName)}</b>。把常驻外貌留在上方输入框，把阶段设定/隐藏背景放进人设世界书方案，切方案时整套切换且互不串台。`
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

async function openModal(tab = 'presets', opts = {}) {
    modalState.open = true;
    modalState.tab = tab;
    modalState.batchMode = false;
    modalState.selectedIds = new Set();
    modalState.editingPresetId = opts.editPresetId || null;
    modalState.editingBaseId = opts.editBaseId || null;
    modalState.editingBundleId = opts.editBundleId || null;
    modalState.draftPreset = null;
    modalState.draftBase = null;
    modalState.draftBundle = null;

    const store = getStore();
    if (modalState.editingPresetId && store.presets[modalState.editingPresetId]) {
        modalState.draftPreset = cloneData(store.presets[modalState.editingPresetId]);
    }
    if (modalState.editingBaseId && store.baseProfiles[modalState.editingBaseId]) {
        modalState.draftBase = cloneData(store.baseProfiles[modalState.editingBaseId]);
    }
    if (modalState.editingBundleId && store.loreBundles[modalState.editingBundleId]) {
        modalState.draftBundle = cloneData(store.loreBundles[modalState.editingBundleId]);
    }

    if (tab === 'bundles' || modalState.draftBundle) {
        await refreshAvailableWorldBooks();
    }

    renderModal();
}

function closeModal() {
    modalState.open = false;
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
                    <div><b>优先使用原生人设世界书槽位</b></div>
                    <div class="pwb-help-text">
                        ${
                            nativeSupported
                                ? '已检测到当前酒馆支持原生人设世界书绑定，开启后不会占用全局世界书列表。'
                                : '当前酒馆未检测到原生人设世界书槽位，将自动使用全局专属书（PersonaWB_*）兼容模式。'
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
                    <div><b>切原生 User 人设时自动同步专属世界书</b></div>
                    <div class="pwb-help-text">在酒馆笑脸面板或伴侣人设馆切换不同 User 人设时，自动切到该人设上次启用的世界书方案。</div>
                </div>
                <label class="pwb-checkbox-label">
                    <input type="checkbox" data-pwb-setting="autoSyncOnPersonaChange" ${store.settings.autoSyncOnPersonaChange ? 'checked' : ''}>
                    <span>开启</span>
                </label>
            </div>
            <div class="pwb-setting-row">
                <div class="pwb-setting-copy">
                    <div><b>发送前二次拦截防串台</b></div>
                    <div class="pwb-help-text">在世界书发送给 AI 前再校验一次，拦截非当前方案的 PersonaWB_* 及未勾选的特殊条目（不碰聊天记忆书和角色卡主世界书）。</div>
                </div>
                <label class="pwb-checkbox-label">
                    <input type="checkbox" data-pwb-setting="runtimeIntercept" ${store.settings.runtimeIntercept ? 'checked' : ''}>
                    <span>开启</span>
                </label>
            </div>
        </div>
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
    const roles = getAllRoleNames();

    let tabBodyHtml = '';
    if (modalState.tab === 'presets') {
        tabBodyHtml = renderPresetsTab(store, roles);
    } else if (modalState.tab === 'bases') {
        tabBodyHtml = renderBasesTab(store, roles);
    } else if (modalState.tab === 'bundles') {
        tabBodyHtml = renderBundlesTab(store, roles);
    }

    backdrop.innerHTML = `
        <div class="pwb-modal" role="dialog" aria-modal="true" aria-label="人设世界书方案管理">
            <div class="pwb-modal-header">
                <div class="pwb-modal-title">
                    <i class="fa-solid fa-book-bookmark"></i>
                    <span>人设世界书方案管理</span>
                </div>
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm ${modalState.showSettings ? 'pwb-btn-primary' : ''}" data-pwb-modal="toggle-settings" title="展开/收起扩展与拦截设置">
                        <i class="fa-solid fa-gear"></i> 选项
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="export-json" title="导出全部方案为 JSON 备份">
                        <i class="fa-solid fa-download"></i> 导出
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="import-json" title="从 JSON 导入方案并合并">
                        <i class="fa-solid fa-upload"></i> 导入
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="close" aria-label="关闭">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>

            <div class="pwb-tabs">
                <button type="button" class="pwb-tab ${modalState.tab === 'presets' ? 'pwb-tab-active' : ''}" data-pwb-tab="presets">
                    方案与切换 (${Object.keys(store.presets).length})
                </button>
                <button type="button" class="pwb-tab ${modalState.tab === 'bases' ? 'pwb-tab-active' : ''}" data-pwb-tab="bases">
                    常驻词条库 (${Object.keys(store.baseProfiles).length})
                </button>
                <button type="button" class="pwb-tab ${modalState.tab === 'bundles' ? 'pwb-tab-active' : ''}" data-pwb-tab="bundles">
                    世界书条目集 (${Object.keys(store.loreBundles).length})
                </button>
            </div>

            <div class="pwb-modal-body">
                ${modalState.showSettings ? renderSettingsPanel(store) : ''}
                ${tabBodyHtml}
            </div>
        </div>
    `;
}

function renderFilterBar(roles, placeholder) {
    const roleOptions = [
        `<option value="__ALL__" ${modalState.roleFilter === '__ALL__' ? 'selected' : ''}>全部角色</option>`,
        ...roles.map(r => `<option value="${escapeHtml(r)}" ${modalState.roleFilter === r ? 'selected' : ''}>${escapeHtml(r)}</option>`),
    ].join('');

    return `
        <div class="pwb-toolbar">
            <div style="flex: 0 1 180px; min-width: 120px;">
                <select class="pwb-select" data-pwb-filter="role">${roleOptions}</select>
            </div>
            <div class="pwb-grow">
                <input type="text" class="pwb-input" data-pwb-filter="search" value="${escapeHtml(modalState.search)}" placeholder="${escapeHtml(placeholder)}">
            </div>
            <button type="button" class="pwb-btn ${modalState.batchMode ? 'pwb-btn-danger' : ''}" data-pwb-modal="toggle-batch">
                <i class="fa-solid fa-check-double"></i> ${modalState.batchMode ? '退出批量' : '批量管理'}
            </button>
        </div>
    `;
}

function renderActiveSpecialSection(store, activePreset) {
    if (!activePreset) return '';
    const bundle = store.loreBundles[activePreset.loreBundleId];
    const specials = (bundle?.entries || []).filter(e => e.isSpecial);
    if (!specials.length) return '';

    const sq = modalState.specialSearch.trim().toLowerCase();
    const filtered = specials.filter(
        e => !sq || `${e.comment} ${e.tag} ${formatKeywords(e.key)}`.toLowerCase().includes(sq)
    );
    const enabledCnt = specials.filter(e => Boolean(activePreset.specialOverrides?.[e.id])).length;

    return `
        <div class="pwb-form-box">
            <div class="pwb-card-top">
                <div class="pwb-card-title-wrap">
                    <span class="pwb-card-title">当前方案「${escapeHtml(activePreset.name)}」特殊条目手动开关</span>
                    <span class="pwb-badge pwb-badge-special">已开 ${enabledCnt} / ${specials.length}</span>
                </div>
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="clear-active-specials" ${enabledCnt ? '' : 'disabled'}>
                        全部关闭
                    </button>
                </div>
            </div>
            ${
                specials.length > 5
                    ? `<input type="text" class="pwb-input" data-pwb-filter="special-search" value="${escapeHtml(modalState.specialSearch)}" placeholder="筛选当前方案的特殊条目...">`
                    : ''
            }
            <div class="pwb-special-pills">
                ${
                    filtered.length
                        ? filtered
                              .map(entry => {
                                  const on = Boolean(activePreset.specialOverrides?.[entry.id]);
                                  return `
                                      <label class="pwb-special-pill ${on ? 'pwb-special-on' : ''}">
                                          <input type="checkbox" data-pwb-modal-special="${escapeHtml(entry.id)}" ${on ? 'checked' : ''}>
                                          <span>${escapeHtml(entry.comment || '未命名特殊条目')}${entry.tag ? ` · ${escapeHtml(entry.tag)}` : ''}</span>
                                      </label>
                                  `;
                              })
                              .join('')
                        : '<span class="pwb-help-text">没有匹配的特殊条目。</span>'
                }
            </div>
        </div>
    `;
}

function renderPresetsTab(store, roles) {
    const activePreset = getActivePresetForCurrentPersona();
    const bases = Object.values(store.baseProfiles);
    const bundles = Object.values(store.loreBundles);

    let editorHtml = '';
    if (modalState.draftPreset) {
        const dp = modalState.draftPreset;
        const baseOpts = bases
            .map(b => `<option value="${escapeHtml(b.id)}" ${dp.baseProfileId === b.id ? 'selected' : ''}>[${escapeHtml(b.roleName)}] ${escapeHtml(b.title)}</option>`)
            .join('');
        const bundleOpts = bundles
            .map(l => `<option value="${escapeHtml(l.id)}" ${dp.loreBundleId === l.id ? 'selected' : ''}>[${escapeHtml(l.roleName)}] ${escapeHtml(l.title)} (${l.entries.length}条)</option>`)
            .join('');

        editorHtml = `
            <div class="pwb-form-box">
                <div class="pwb-card-title">${modalState.editingPresetId ? '编辑方案' : '新建组合方案'}</div>
                <div class="pwb-grid-2">
                    <div class="pwb-field">
                        <label>角色归属（同名角色不同阶段可归在一组）</label>
                        <input type="text" class="pwb-input" data-pwb-draft-preset="roleName" value="${escapeHtml(dp.roleName || '')}" placeholder="例如：远坂凛 / 爱丽丝">
                    </div>
                    <div class="pwb-field">
                        <label>方案 / 阶段名称</label>
                        <input type="text" class="pwb-input" data-pwb-draft-preset="name" value="${escapeHtml(dp.name || '')}" placeholder="例如：幼年线 / 成年线 / 现代AU">
                    </div>
                </div>
                <div class="pwb-field">
                    <label>方案备注</label>
                    <input type="text" class="pwb-input" data-pwb-draft-preset="note" value="${escapeHtml(dp.note || '')}" placeholder="例如：切到本方案时自动拦截其他阶段条目">
                </div>
                <div class="pwb-grid-2">
                    <div class="pwb-field">
                        <label>绑定常驻词条（写入原生笑脸人设框）</label>
                        <select class="pwb-select" data-pwb-draft-preset="baseProfileId">
                            <option value="">-- 不修改常驻词条 --</option>
                            ${baseOpts}
                        </select>
                    </div>
                    <div class="pwb-field">
                        <label>绑定世界书条目集（整套同步激活）</label>
                        <select class="pwb-select" data-pwb-draft-preset="loreBundleId">
                            <option value="">-- 不绑定世界书 --</option>
                            ${bundleOpts}
                        </select>
                    </div>
                </div>
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="save-preset">
                        <i class="fa-solid fa-floppy-disk"></i> 保存方案
                    </button>
                    <button type="button" class="pwb-btn" data-pwb-modal="save-and-apply-preset">
                        <i class="fa-solid fa-bolt"></i> 保存并立即整套启用
                    </button>
                    <button type="button" class="pwb-btn" data-pwb-modal="cancel-edit">取消</button>
                </div>
            </div>
        `;
    }

    const q = modalState.search.trim().toLowerCase();
    const list = Object.values(store.presets)
        .filter(p => modalState.roleFilter === '__ALL__' || p.roleName === modalState.roleFilter)
        .filter(p => !q || `${p.roleName} ${p.name} ${p.note || ''}`.toLowerCase().includes(q))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const batchBarHtml = modalState.batchMode
        ? `
            <div class="pwb-batch-bar">
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-all">全选当前列表</button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-none">取消全选</button>
                    <span>已选 <b>${modalState.selectedIds.size}</b> 项</span>
                </div>
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-modal="batch-delete-presets-only" ${modalState.selectedIds.size ? '' : 'disabled'}>
                        <i class="fa-solid fa-trash"></i> 仅删方案（保留词条素材）
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-modal="batch-delete-presets-clean" ${modalState.selectedIds.size ? '' : 'disabled'}>
                        <i class="fa-solid fa-broom"></i> 删方案并清理孤立词条
                    </button>
                </div>
            </div>
        `
        : '';

    const cardsHtml = list.length
        ? list
              .map(p => {
                  const base = store.baseProfiles[p.baseProfileId];
                  const bundle = store.loreBundles[p.loreBundleId];
                  const isActive = activePreset && activePreset.id === p.id;
                  const checked = modalState.selectedIds.has(p.id) ? 'checked' : '';
                  const eff = computeEffectiveEntries(p, bundle);

                  return `
                      <div class="pwb-card ${isActive ? 'pwb-card-active' : ''}">
                          <div class="pwb-card-top">
                              <div class="pwb-card-title-wrap">
                                  ${modalState.batchMode ? `<input type="checkbox" data-pwb-batch-id="${escapeHtml(p.id)}" ${checked}>` : ''}
                                  <span class="pwb-badge">${escapeHtml(p.roleName)}</span>
                                  <span class="pwb-card-title">${escapeHtml(p.name)}</span>
                                  ${isActive ? '<span class="pwb-badge pwb-badge-active">当前生效</span>' : ''}
                              </div>
                              <div class="pwb-row">
                                  <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-primary" data-pwb-preset-apply="${escapeHtml(p.id)}">
                                      <i class="fa-solid fa-rotate"></i> 整套启用
                                  </button>
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-preset-edit="${escapeHtml(p.id)}">编辑</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-preset-dup="${escapeHtml(p.id)}">复制</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-preset-del="${escapeHtml(p.id)}">删除</button>
                              </div>
                          </div>
                          ${p.note ? `<div class="pwb-card-note">备注：${escapeHtml(p.note)}</div>` : ''}
                          <div class="pwb-card-meta">
                              <span class="pwb-badge">常驻：${escapeHtml(base ? base.title : '未绑定')}</span>
                              <span class="pwb-badge">世界书：${escapeHtml(bundle ? `${bundle.title}（启用 ${eff.enabledCount} / 拦截 ${eff.blockedCount}）` : '未绑定')}</span>
                              ${eff.specialCount ? `<span class="pwb-badge pwb-badge-special">特殊 ${eff.enabledSpecialCount}/${eff.specialCount}</span>` : ''}
                          </div>
                      </div>
                  `;
              })
              .join('')
        : '<div class="pwb-empty">还没有匹配的方案。点击上方「新建组合方案」或「从当前原生人设框一键建套」开始。</div>';

    return `
        ${renderActiveSpecialSection(store, activePreset)}
        ${renderFilterBar(roles, '搜索方案名、角色名或备注...')}
        <div class="pwb-row">
            <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="new-preset">
                <i class="fa-solid fa-plus"></i> 新建组合方案
            </button>
            <button type="button" class="pwb-btn" data-pwb-modal="quick-capture-full">
                <i class="fa-solid fa-wand-magic-sparkles"></i> 从当前原生人设框一键建套
            </button>
        </div>
        ${editorHtml}
        ${batchBarHtml}
        <div class="pwb-card-list">${cardsHtml}</div>
    `;
}

function renderBasesTab(store, roles) {
    let editorHtml = '';
    if (modalState.draftBase) {
        const db = modalState.draftBase;
        editorHtml = `
            <div class="pwb-form-box">
                <div class="pwb-card-title">${modalState.editingBaseId ? '编辑常驻词条' : '新建常驻词条'}</div>
                <div class="pwb-grid-2">
                    <div class="pwb-field">
                        <label>角色归属</label>
                        <input type="text" class="pwb-input" data-pwb-draft-base="roleName" value="${escapeHtml(db.roleName || '')}">
                    </div>
                    <div class="pwb-field">
                        <label>常驻版本名称</label>
                        <input type="text" class="pwb-input" data-pwb-draft-base="title" value="${escapeHtml(db.title || '')}" placeholder="例如：常服版 / 十年后版">
                    </div>
                </div>
                <div class="pwb-field">
                    <label>常驻正文内容（每轮对 AI 可见，同步至原生笑脸人设描述框）</label>
                    <textarea class="pwb-textarea" rows="6" data-pwb-draft-base="content" placeholder="填写外貌、基础性格、公开身份等常驻设定...">${escapeHtml(db.content || '')}</textarea>
                </div>
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="save-base">
                        <i class="fa-solid fa-floppy-disk"></i> 保存常驻词条
                    </button>
                    <button type="button" class="pwb-btn" data-pwb-modal="fill-base-from-native">
                        <i class="fa-solid fa-file-import"></i> 读取当前原生人设框内容
                    </button>
                    <button type="button" class="pwb-btn" data-pwb-modal="cancel-edit">取消</button>
                </div>
            </div>
        `;
    }

    const q = modalState.search.trim().toLowerCase();
    const list = Object.values(store.baseProfiles)
        .filter(b => modalState.roleFilter === '__ALL__' || b.roleName === modalState.roleFilter)
        .filter(b => !q || `${b.roleName} ${b.title} ${b.content || ''}`.toLowerCase().includes(q))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const batchBarHtml = modalState.batchMode
        ? `
            <div class="pwb-batch-bar">
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-all">全选</button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-none">取消</button>
                    <span>已选 <b>${modalState.selectedIds.size}</b> 项</span>
                </div>
                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-modal="batch-delete-bases" ${modalState.selectedIds.size ? '' : 'disabled'}>
                    <i class="fa-solid fa-trash"></i> 批量删除选中常驻
                </button>
            </div>
        `
        : '';

    const cardsHtml = list.length
        ? list
              .map(b => {
                  const refs = countBaseReferences(b.id);
                  const checked = modalState.selectedIds.has(b.id) ? 'checked' : '';
                  return `
                      <div class="pwb-card">
                          <div class="pwb-card-top">
                              <div class="pwb-card-title-wrap">
                                  ${modalState.batchMode ? `<input type="checkbox" data-pwb-batch-id="${escapeHtml(b.id)}" ${checked}>` : ''}
                                  <span class="pwb-badge">${escapeHtml(b.roleName)}</span>
                                  <span class="pwb-card-title">${escapeHtml(b.title)}</span>
                                  <span class="pwb-badge">被 ${refs.length} 个方案引用</span>
                              </div>
                              <div class="pwb-row">
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-base-edit="${escapeHtml(b.id)}">编辑</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-base-dup="${escapeHtml(b.id)}">复制</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-base-del="${escapeHtml(b.id)}">删除</button>
                              </div>
                          </div>
                          <div class="pwb-preview-box">${escapeHtml(b.content || '（空内容）')}</div>
                      </div>
                  `;
              })
              .join('')
        : '<div class="pwb-empty">暂无常驻词条。</div>';

    return `
        ${renderFilterBar(roles, '搜索常驻词条标题或正文...')}
        <div class="pwb-row">
            <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="new-base">
                <i class="fa-solid fa-plus"></i> 新建常驻词条
            </button>
        </div>
        ${editorHtml}
        ${batchBarHtml}
        <div class="pwb-card-list">${cardsHtml}</div>
    `;
}

function renderTriStateOptions(val) {
    const strVal = val === true ? 'true' : val === false ? 'false' : 'null';
    return TRI_STATE_OPTIONS.map(
        opt => `<option value="${opt.value}" ${strVal === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
    ).join('');
}

function renderBundlesTab(store, roles) {
    let editorHtml = '';
    if (modalState.draftBundle) {
        const dl = modalState.draftBundle;
        const wbOpts = [
            '<option value="">-- 选择酒馆现有世界书导入条目 --</option>',
            ...modalState.availableWorldBooks.map(
                name => `<option value="${escapeHtml(name)}" ${modalState.importWorldBookName === name ? 'selected' : ''}>${escapeHtml(name)}</option>`
            ),
        ].join('');

        const entriesHtml = (dl.entries || [])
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
                                <label class="pwb-checkbox-label" title="${entry.isSpecial ? '已标记为特殊条目：由方案快捷开关手动决定是否启用' : '控制该条目在当前条目集中是否默认启用'}">
                                    <input type="checkbox" data-pwb-entry-field="enabled" data-idx="${idx}" ${entry.disable ? '' : 'checked'} ${entry.isSpecial ? 'disabled' : ''}>
                                    <span>${entry.isSpecial ? '手动控制' : '启用'}</span>
                                </label>
                                <label class="pwb-checkbox-label" title="勾选后该条目默认拦截，需在方案页手动勾选开启">
                                    <input type="checkbox" data-pwb-entry-field="isSpecial" data-idx="${idx}" ${entry.isSpecial ? 'checked' : ''}>
                                    <span>标为特殊</span>
                                </label>
                                <span class="pwb-badge ${entry.constant ? 'pwb-badge-blue' : 'pwb-badge-green'}">
                                    ${entry.constant ? '🔵 蓝灯常驻' : '🟢 绿灯触发'}
                                </span>
                                ${entry.isSpecial ? '<span class="pwb-badge pwb-badge-special">特殊/手动</span>' : ''}
                                <span class="pwb-card-title">条目 #${idx + 1}</span>
                            </div>
                            <div class="pwb-row">
                                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-entry-toggle-const="${idx}">
                                    切${entry.constant ? '绿灯' : '蓝灯'}
                                </button>
                                <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-entry-dup="${idx}">复制</button>
                                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-entry-del="${idx}">删除</button>
                            </div>
                        </div>

                        <div class="pwb-grid-3">
                            <div class="pwb-field">
                                <label>条目标题 / 备注</label>
                                <input type="text" class="pwb-input" data-pwb-entry-field="comment" data-idx="${idx}" value="${escapeHtml(entry.comment || '')}" placeholder="例如：隐藏身世 / 特殊武装">
                            </div>
                            <div class="pwb-field">
                                <label>触发关键词（逗号分隔，蓝灯可留空）</label>
                                <input type="text" class="pwb-input" data-pwb-entry-field="key" data-idx="${idx}" value="${escapeHtml(formatKeywords(entry.key))}" placeholder="例如：过去, 童年, 家族">
                            </div>
                            <div class="pwb-field">
                                <label>标签 / 分组（可选）</label>
                                <input type="text" class="pwb-input" data-pwb-entry-field="tag" data-idx="${idx}" value="${escapeHtml(entry.tag || '')}" placeholder="例如：主线 / 隐藏 / 联动">
                            </div>
                        </div>

                        <div class="pwb-field">
                            <label>条目正文</label>
                            <textarea class="pwb-textarea" rows="4" data-pwb-entry-field="content" data-idx="${idx}" placeholder="填写仅在启用/触发时才注入给 AI 的经历、秘密或阶段设定...">${escapeHtml(entry.content || '')}</textarea>
                        </div>

                        <details class="pwb-entry-advanced">
                            <summary>世界书高级参数（位置 / 深度 / 顺序 / 概率 / 扫描 / 黏性 / 递归，与原生世界书对齐）</summary>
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
                                    <label>黏性 (Sticky 轮数)</label>
                                    <input type="number" min="0" class="pwb-input" data-pwb-entry-field="sticky" data-idx="${idx}" value="${Number(entry.sticky ?? 0)}">
                                </div>
                                <div class="pwb-field">
                                    <label>冷却 (Cooldown 轮数)</label>
                                    <input type="number" min="0" class="pwb-input" data-pwb-entry-field="cooldown" data-idx="${idx}" value="${Number(entry.cooldown ?? 0)}">
                                </div>
                                <div class="pwb-field">
                                    <label>延迟 (Delay 轮数)</label>
                                    <input type="number" min="0" class="pwb-input" data-pwb-entry-field="delay" data-idx="${idx}" value="${Number(entry.delay ?? 0)}">
                                </div>
                            </div>
                            <div class="pwb-field" style="margin-top: 6px;">
                                <label>次关键词（可选，逗号分隔）</label>
                                <input type="text" class="pwb-input" data-pwb-entry-field="keysecondary" data-idx="${idx}" value="${escapeHtml(formatKeywords(entry.keysecondary))}" placeholder="留空表示不启用次关键词过滤">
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

        editorHtml = `
            <div class="pwb-form-box">
                <div class="pwb-card-title">${modalState.editingBundleId ? '编辑世界书条目集' : '新建世界书条目集'}</div>
                <div class="pwb-grid-2">
                    <div class="pwb-field">
                        <label>角色归属</label>
                        <input type="text" class="pwb-input" data-pwb-draft-bundle="roleName" value="${escapeHtml(dl.roleName || '')}">
                    </div>
                    <div class="pwb-field">
                        <label>条目集名称</label>
                        <input type="text" class="pwb-input" data-pwb-draft-bundle="title" value="${escapeHtml(dl.title || '')}" placeholder="例如：阶段一设定 / 平行世界线">
                    </div>
                </div>

                <div class="pwb-import-bar">
                    <div class="pwb-grow">
                        <select class="pwb-select" data-pwb-import-wb="select" aria-label="选择酒馆现有世界书">${wbOpts}</select>
                    </div>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="import-from-native-wb" ${modalState.importWorldBookName ? '' : 'disabled'}>
                        <i class="fa-solid fa-file-import"></i> 导入其全部条目
                    </button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="refresh-native-wbs" title="刷新酒馆世界书列表">
                        <i class="fa-solid fa-arrows-rotate"></i>
                    </button>
                </div>

                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="add-bundle-entry">
                        <i class="fa-solid fa-plus"></i> 添加世界书条目
                    </button>
                    <span class="pwb-help-text">共 ${(dl.entries || []).length} 条（默认绿灯触发 + 防递归；勾「标为特殊」则默认拦截、在方案页手动开关）</span>
                </div>

                <div class="pwb-card-list">
                    ${entriesHtml || '<div class="pwb-empty">还没有条目，点击上方「添加世界书条目」或从现有世界书导入。</div>'}
                </div>

                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="save-bundle">
                        <i class="fa-solid fa-floppy-disk"></i> 保存世界书条目集
                    </button>
                    <button type="button" class="pwb-btn" data-pwb-modal="cancel-edit">取消</button>
                </div>
            </div>
        `;
    }

    const q = modalState.search.trim().toLowerCase();
    const list = Object.values(store.loreBundles)
        .filter(l => modalState.roleFilter === '__ALL__' || l.roleName === modalState.roleFilter)
        .filter(
            l =>
                !q ||
                `${l.roleName} ${l.title} ${(l.entries || []).map(e => `${e.comment} ${e.tag || ''} ${formatKeywords(e.key)}`).join(' ')}`
                    .toLowerCase()
                    .includes(q)
        )
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const batchBarHtml = modalState.batchMode
        ? `
            <div class="pwb-batch-bar">
                <div class="pwb-row">
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-all">全选</button>
                    <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-modal="select-none">取消</button>
                    <span>已选 <b>${modalState.selectedIds.size}</b> 项</span>
                </div>
                <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-modal="batch-delete-bundles" ${modalState.selectedIds.size ? '' : 'disabled'}>
                    <i class="fa-solid fa-trash"></i> 批量删除选中条目集
                </button>
            </div>
        `
        : '';

    const cardsHtml = list.length
        ? list
              .map(l => {
                  const refs = countBundleReferences(l.id);
                  const checked = modalState.selectedIds.has(l.id) ? 'checked' : '';
                  const entries = l.entries || [];
                  const specialCnt = entries.filter(e => e.isSpecial).length;
                  const normalEnabledCnt = entries.filter(e => !e.isSpecial && !e.disable).length;
                  const tags = entries
                      .slice(0, 5)
                      .map(
                          e =>
                              `<span class="pwb-badge ${e.isSpecial ? 'pwb-badge-special' : e.constant ? 'pwb-badge-blue' : 'pwb-badge-green'}">${escapeHtml(e.comment || '未命名条目')}</span>`
                      )
                      .join('');

                  return `
                      <div class="pwb-card">
                          <div class="pwb-card-top">
                              <div class="pwb-card-title-wrap">
                                  ${modalState.batchMode ? `<input type="checkbox" data-pwb-batch-id="${escapeHtml(l.id)}" ${checked}>` : ''}
                                  <span class="pwb-badge">${escapeHtml(l.roleName)}</span>
                                  <span class="pwb-card-title">${escapeHtml(l.title)}</span>
                                  <span class="pwb-badge">常规启用 ${normalEnabledCnt} 条</span>
                                  ${specialCnt ? `<span class="pwb-badge pwb-badge-special">特殊 ${specialCnt} 条</span>` : ''}
                                  <span class="pwb-badge">被 ${refs.length} 个方案引用</span>
                              </div>
                              <div class="pwb-row">
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-bundle-edit="${escapeHtml(l.id)}">编辑条目</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm" data-pwb-bundle-dup="${escapeHtml(l.id)}">复制</button>
                                  <button type="button" class="pwb-btn pwb-btn-sm pwb-btn-danger" data-pwb-bundle-del="${escapeHtml(l.id)}">删除</button>
                              </div>
                          </div>
                          <div class="pwb-card-meta">${tags || '<span class="pwb-help-text">暂无条目</span>'}</div>
                      </div>
                  `;
              })
              .join('')
        : '<div class="pwb-empty">暂无世界书条目集。</div>';

    return `
        ${renderFilterBar(roles, '搜索条目集名称、条目标题、标签或关键词...')}
        <div class="pwb-row">
            <button type="button" class="pwb-btn pwb-btn-primary" data-pwb-modal="new-bundle">
                <i class="fa-solid fa-plus"></i> 新建世界书条目集
            </button>
        </div>
        ${editorHtml}
        ${batchBarHtml}
        <div class="pwb-card-list">${cardsHtml}</div>
    `;
}

function getVisibleIdsInCurrentTab() {
    const store = getStore();
    const q = modalState.search.trim().toLowerCase();
    if (modalState.tab === 'presets') {
        return Object.values(store.presets)
            .filter(p => modalState.roleFilter === '__ALL__' || p.roleName === modalState.roleFilter)
            .filter(p => !q || `${p.roleName} ${p.name} ${p.note || ''}`.toLowerCase().includes(q))
            .map(p => p.id);
    }
    if (modalState.tab === 'bases') {
        return Object.values(store.baseProfiles)
            .filter(b => modalState.roleFilter === '__ALL__' || b.roleName === modalState.roleFilter)
            .filter(b => !q || `${b.roleName} ${b.title} ${b.content || ''}`.toLowerCase().includes(q))
            .map(b => b.id);
    }
    return Object.values(store.loreBundles)
        .filter(l => modalState.roleFilter === '__ALL__' || l.roleName === modalState.roleFilter)
        .filter(l => !q || `${l.roleName} ${l.title}`.toLowerCase().includes(q))
        .map(l => l.id);
}

function deletePresets(ids, cleanOrphans = false) {
    const store = getStore();
    const candidateBaseIds = new Set();
    const candidateBundleIds = new Set();

    ids.forEach(id => {
        const p = store.presets[id];
        if (!p) return;
        if (p.baseProfileId) candidateBaseIds.add(p.baseProfileId);
        if (p.loreBundleId) candidateBundleIds.add(p.loreBundleId);
        delete store.presets[id];
        if (store.activePresetId === id) store.activePresetId = null;
        Object.keys(store.activePresetByPersona).forEach(k => {
            if (store.activePresetByPersona[k] === id) delete store.activePresetByPersona[k];
        });
    });

    let cleanedCount = 0;
    if (cleanOrphans) {
        candidateBaseIds.forEach(bid => {
            if (store.baseProfiles[bid] && countBaseReferences(bid).length === 0) {
                delete store.baseProfiles[bid];
                cleanedCount++;
            }
        });
        candidateBundleIds.forEach(lid => {
            if (store.loreBundles[lid] && countBundleReferences(lid).length === 0) {
                delete store.loreBundles[lid];
                cleanedCount++;
            }
        });
    }

    saveStore();
    renderInlinePanel();
    updatePersonaControlButton();
    renderModal();
    notifyPersonaUpdated();
    notify('success', `已删除 ${ids.length} 个方案${cleanOrphans ? `，并清理了 ${cleanedCount} 个未被引用的孤立词条/条目集` : ''}`);
}

function exportStoreJson() {
    const store = getStore();
    const payload = {
        exportedAt: new Date().toISOString(),
        schemaVersion: SCHEMA_VERSION,
        baseProfiles: store.baseProfiles,
        loreBundles: store.loreBundles,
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
            let added = 0;

            if (data.baseProfiles && typeof data.baseProfiles === 'object') {
                Object.entries(data.baseProfiles).forEach(([k, v]) => {
                    if (v && typeof v === 'object') {
                        store.baseProfiles[k] = v;
                        added++;
                    }
                });
            }
            if (data.loreBundles && typeof data.loreBundles === 'object') {
                Object.entries(data.loreBundles).forEach(([k, v]) => {
                    if (v && typeof v === 'object') {
                        store.loreBundles[k] = {
                            ...v,
                            entries: Array.isArray(v.entries) ? v.entries.map(e => normalizeEntry(e)) : [],
                        };
                        added++;
                    }
                });
            }
            if (data.presets && typeof data.presets === 'object') {
                Object.entries(data.presets).forEach(([k, v]) => {
                    if (v && typeof v === 'object') {
                        store.presets[k] = {
                            specialOverrides: {},
                            ...v,
                        };
                        added++;
                    }
                });
            }

            saveStore();
            renderInlinePanel();
            renderModal();
            notify('success', `导入合并成功（共写入 ${added} 项记录）`);
        } catch (err) {
            notify('error', `JSON 导入失败：${err.message}`);
        }
    });
    input.click();
}

async function importEntriesFromNativeWorldBook() {
    if (!modalState.draftBundle || !modalState.importWorldBookName) return;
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
        modalState.draftBundle.entries = [...(modalState.draftBundle.entries || []), ...imported];
        renderModal();
        notify('success', `已从「${modalState.importWorldBookName}」导入 ${imported.length} 条世界书条目（记得点击保存条目集）`);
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

    // 标签切换
    const tab = btn.dataset.pwbTab;
    if (tab) {
        modalState.tab = tab;
        modalState.batchMode = false;
        modalState.selectedIds = new Set();
        modalState.editingPresetId = null;
        modalState.editingBaseId = null;
        modalState.editingBundleId = null;
        modalState.draftPreset = null;
        modalState.draftBase = null;
        modalState.draftBundle = null;
        if (tab === 'bundles') {
            await refreshAvailableWorldBooks();
        }
        renderModal();
        return;
    }

    // 通用弹窗动作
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
            modalState.selectedIds = new Set(getVisibleIdsInCurrentTab());
            return renderModal();
        }
        if (action === 'select-none') {
            modalState.selectedIds = new Set();
            return renderModal();
        }
        if (action === 'cancel-edit') {
            modalState.editingPresetId = null;
            modalState.editingBaseId = null;
            modalState.editingBundleId = null;
            modalState.draftPreset = null;
            modalState.draftBase = null;
            modalState.draftBundle = null;
            return renderModal();
        }
        if (action === 'quick-capture-full') {
            return quickCreateFromCurrent('full');
        }
        if (action === 'clear-active-specials') {
            const active = getActivePresetForCurrentPersona();
            if (!active) return;
            active.specialOverrides = {};
            active.updatedAt = Date.now();
            saveStore();
            const bundle = store.loreBundles[active.loreBundleId];
            await syncWorldBookForPreset(active, bundle);
            renderInlinePanel();
            updatePersonaControlButton();
            renderModal();
            notifyPersonaUpdated();
            notify('info', '已关闭当前方案的全部特殊条目并同步');
            return;
        }
        if (action === 'refresh-native-wbs') {
            await refreshAvailableWorldBooks();
            return renderModal();
        }
        if (action === 'import-from-native-wb') {
            return await importEntriesFromNativeWorldBook();
        }
        if (action === 'new-preset') {
            modalState.editingPresetId = null;
            modalState.draftPreset = {
                id: uid('preset'),
                roleName: modalState.roleFilter !== '__ALL__' ? modalState.roleFilter : current.roleName,
                name: '',
                note: '',
                baseProfileId: '',
                loreBundleId: '',
                specialOverrides: {},
                boundPersonaKey: current.personaKey,
                updatedAt: Date.now(),
            };
            return renderModal();
        }
        if (action === 'save-preset' || action === 'save-and-apply-preset') {
            const dp = modalState.draftPreset;
            if (!dp) return;
            dp.roleName = (dp.roleName || current.roleName || '未命名人设').trim();
            dp.name = (dp.name || `${dp.roleName} - 未命名方案`).trim();
            dp.specialOverrides = dp.specialOverrides || {};
            dp.updatedAt = Date.now();
            store.presets[dp.id] = cloneData(dp);
            saveStore();
            const savedId = dp.id;
            modalState.editingPresetId = null;
            modalState.draftPreset = null;
            renderInlinePanel();
            renderModal();
            if (action === 'save-and-apply-preset') {
                await applyPreset(savedId);
            } else {
                notify('success', `已保存方案「${dp.name}」`);
            }
            return;
        }
        if (action === 'new-base') {
            modalState.editingBaseId = null;
            modalState.draftBase = {
                id: uid('base'),
                roleName: modalState.roleFilter !== '__ALL__' ? modalState.roleFilter : current.roleName,
                title: '',
                content: current.description || '',
                updatedAt: Date.now(),
            };
            return renderModal();
        }
        if (action === 'fill-base-from-native' && modalState.draftBase) {
            modalState.draftBase.content = getCurrentPersonaInfo().description || '';
            return renderModal();
        }
        if (action === 'save-base' && modalState.draftBase) {
            const db = modalState.draftBase;
            db.roleName = (db.roleName || current.roleName || '未命名人设').trim();
            db.title = (db.title || `${db.roleName} - 常驻版`).trim();
            db.updatedAt = Date.now();
            store.baseProfiles[db.id] = cloneData(db);
            saveStore();
            modalState.editingBaseId = null;
            modalState.draftBase = null;
            renderInlinePanel();
            renderModal();
            notify('success', `已保存常驻词条「${db.title}」`);
            return;
        }
        if (action === 'new-bundle') {
            modalState.editingBundleId = null;
            modalState.draftBundle = {
                id: uid('bundle'),
                roleName: modalState.roleFilter !== '__ALL__' ? modalState.roleFilter : current.roleName,
                title: '',
                entries: [createDefaultEntry({ comment: '过去经历 / 隐藏设定 1' })],
                updatedAt: Date.now(),
            };
            await refreshAvailableWorldBooks();
            return renderModal();
        }
        if (action === 'add-bundle-entry' && modalState.draftBundle) {
            modalState.draftBundle.entries = modalState.draftBundle.entries || [];
            modalState.draftBundle.entries.push(
                createDefaultEntry({ comment: `人设条目 ${modalState.draftBundle.entries.length + 1}` })
            );
            return renderModal();
        }
        if (action === 'save-bundle' && modalState.draftBundle) {
            const dl = modalState.draftBundle;
            dl.roleName = (dl.roleName || current.roleName || '未命名人设').trim();
            dl.title = (dl.title || `${dl.roleName} - 世界书线`).trim();
            dl.entries = (dl.entries || []).map(e => normalizeEntry(e));
            dl.updatedAt = Date.now();
            store.loreBundles[dl.id] = cloneData(dl);
            saveStore();

            const active = getActivePresetForCurrentPersona();
            const savedId = dl.id;
            modalState.editingBundleId = null;
            modalState.draftBundle = null;
            if (active && active.loreBundleId === savedId) {
                await syncWorldBookForPreset(active, store.loreBundles[savedId]);
                notifyPersonaUpdated();
                notify('success', `已保存条目集「${dl.title}」并自动同步到当前生效的世界书`);
            } else {
                notify('success', `已保存世界书条目集「${dl.title}」`);
            }
            renderInlinePanel();
            updatePersonaControlButton();
            renderModal();
            return;
        }
        if (action === 'batch-delete-presets-only' || action === 'batch-delete-presets-clean') {
            const ids = Array.from(modalState.selectedIds);
            if (!ids.length) return;
            const clean = action === 'batch-delete-presets-clean';
            const ok = window.confirm(
                clean
                    ? `确认删除选中的 ${ids.length} 个方案，并清理不再被任何其他方案引用的常驻词条与世界书条目集吗？`
                    : `确认仅删除选中的 ${ids.length} 个方案吗？（关联的常驻词条与世界书条目集将保留在库中）`
            );
            if (!ok) return;
            modalState.selectedIds = new Set();
            deletePresets(ids, clean);
            return;
        }
        if (action === 'batch-delete-bases') {
            const ids = Array.from(modalState.selectedIds);
            if (!ids.length) return;
            const ok = window.confirm(`确认批量删除选中的 ${ids.length} 条常驻词条吗？引用它们的方案将解除常驻绑定。`);
            if (!ok) return;
            ids.forEach(id => {
                delete store.baseProfiles[id];
                Object.values(store.presets).forEach(p => {
                    if (p.baseProfileId === id) p.baseProfileId = '';
                });
            });
            modalState.selectedIds = new Set();
            saveStore();
            renderInlinePanel();
            renderModal();
            notify('success', `已删除 ${ids.length} 条常驻词条`);
            return;
        }
        if (action === 'batch-delete-bundles') {
            const ids = Array.from(modalState.selectedIds);
            if (!ids.length) return;
            const ok = window.confirm(`确认批量删除选中的 ${ids.length} 个世界书条目集吗？引用它们的方案将解除世界书绑定。`);
            if (!ok) return;
            ids.forEach(id => {
                delete store.loreBundles[id];
                Object.values(store.presets).forEach(p => {
                    if (p.loreBundleId === id) p.loreBundleId = '';
                });
            });
            modalState.selectedIds = new Set();
            saveStore();
            renderInlinePanel();
            renderModal();
            notify('success', `已删除 ${ids.length} 个世界书条目集`);
            return;
        }
    }

    // 方案卡片动作
    if (btn.dataset.pwbPresetApply) {
        return await applyPreset(btn.dataset.pwbPresetApply);
    }
    if (btn.dataset.pwbPresetEdit) {
        const id = btn.dataset.pwbPresetEdit;
        if (store.presets[id]) {
            modalState.editingPresetId = id;
            modalState.draftPreset = cloneData(store.presets[id]);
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
            store.presets[copy.id] = copy;
            saveStore();
            renderInlinePanel();
            renderModal();
            notify('success', `已复制方案「${copy.name}」`);
        }
        return;
    }
    if (btn.dataset.pwbPresetDel) {
        const id = btn.dataset.pwbPresetDel;
        const p = store.presets[id];
        if (!p) return;
        const ok = window.confirm(`确认删除方案「${p.name}」吗？（不会删除共享的常驻词条和世界书条目集，如需一并清理请使用批量管理）`);
        if (ok) deletePresets([id], false);
        return;
    }

    // 常驻词条卡片动作
    if (btn.dataset.pwbBaseEdit) {
        const id = btn.dataset.pwbBaseEdit;
        if (store.baseProfiles[id]) {
            modalState.editingBaseId = id;
            modalState.draftBase = cloneData(store.baseProfiles[id]);
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbBaseDup) {
        const src = store.baseProfiles[btn.dataset.pwbBaseDup];
        if (src) {
            const copy = cloneData(src);
            copy.id = uid('base');
            copy.title = `${src.title} (副本)`;
            copy.updatedAt = Date.now();
            store.baseProfiles[copy.id] = copy;
            saveStore();
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbBaseDel) {
        const id = btn.dataset.pwbBaseDel;
        const refs = countBaseReferences(id);
        const ok = window.confirm(
            refs.length
                ? `该常驻词条正被 ${refs.length} 个方案引用，确认删除并解除引用吗？`
                : '确认删除该常驻词条吗？'
        );
        if (ok) {
            delete store.baseProfiles[id];
            refs.forEach(p => (p.baseProfileId = ''));
            saveStore();
            renderInlinePanel();
            renderModal();
        }
        return;
    }

    // 世界书条目集卡片动作
    if (btn.dataset.pwbBundleEdit) {
        const id = btn.dataset.pwbBundleEdit;
        if (store.loreBundles[id]) {
            modalState.editingBundleId = id;
            modalState.draftBundle = cloneData(store.loreBundles[id]);
            await refreshAvailableWorldBooks();
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbBundleDup) {
        const src = store.loreBundles[btn.dataset.pwbBundleDup];
        if (src) {
            const copy = cloneData(src);
            copy.id = uid('bundle');
            copy.title = `${src.title} (副本)`;
            copy.updatedAt = Date.now();
            store.loreBundles[copy.id] = copy;
            saveStore();
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbBundleDel) {
        const id = btn.dataset.pwbBundleDel;
        const refs = countBundleReferences(id);
        const ok = window.confirm(
            refs.length
                ? `该世界书条目集正被 ${refs.length} 个方案引用，确认删除并解除引用吗？`
                : '确认删除该世界书条目集吗？'
        );
        if (ok) {
            delete store.loreBundles[id];
            refs.forEach(p => (p.loreBundleId = ''));
            saveStore();
            renderInlinePanel();
            renderModal();
        }
        return;
    }

    // 条目集内部单条世界书条目操作
    if (btn.dataset.pwbEntryToggleConst !== undefined && modalState.draftBundle) {
        const idx = Number(btn.dataset.pwbEntryToggleConst);
        const entry = modalState.draftBundle.entries[idx];
        if (entry) {
            entry.constant = !entry.constant;
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbEntryDup !== undefined && modalState.draftBundle) {
        const idx = Number(btn.dataset.pwbEntryDup);
        const entry = modalState.draftBundle.entries[idx];
        if (entry) {
            const copy = cloneData(entry);
            copy.id = uid('entry');
            copy.comment = `${entry.comment || '条目'} (副本)`;
            modalState.draftBundle.entries.splice(idx + 1, 0, copy);
            renderModal();
        }
        return;
    }
    if (btn.dataset.pwbEntryDel !== undefined && modalState.draftBundle) {
        const idx = Number(btn.dataset.pwbEntryDel);
        modalState.draftBundle.entries.splice(idx, 1);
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
                await syncWorldBookForPreset(active, store.loreBundles[active.loreBundleId]);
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
    if (el.dataset.pwbFilter === 'role') {
        modalState.roleFilter = el.value;
        modalState.selectedIds = new Set();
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
    if (el.dataset.pwbDraftPreset && modalState.draftPreset) {
        modalState.draftPreset[el.dataset.pwbDraftPreset] = el.value;
        return;
    }
    if (el.dataset.pwbEntryField && modalState.draftBundle) {
        const idx = Number(el.dataset.idx);
        const entry = modalState.draftBundle.entries[idx];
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
    if (el.dataset.pwbFilter === 'special-search') {
        modalState.specialSearch = el.value;
        const pos = el.selectionStart;
        renderModal();
        const nextInput = document.querySelector(`#${MODAL_BACKDROP_ID} [data-pwb-filter="special-search"]`);
        if (nextInput) {
            nextInput.focus();
            if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
        }
        return;
    }
    if (el.dataset.pwbDraftPreset && modalState.draftPreset) {
        modalState.draftPreset[el.dataset.pwbDraftPreset] = el.value;
        return;
    }
    if (el.dataset.pwbDraftBase && modalState.draftBase) {
        modalState.draftBase[el.dataset.pwbDraftBase] = el.value;
        return;
    }
    if (el.dataset.pwbDraftBundle && modalState.draftBundle) {
        modalState.draftBundle[el.dataset.pwbDraftBundle] = el.value;
        return;
    }
    if (el.dataset.pwbEntryField && modalState.draftBundle) {
        const idx = Number(el.dataset.idx);
        const entry = modalState.draftBundle.entries[idx];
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

    const descEl = document.querySelector('#persona_description');
    const personaBlock = document.querySelector('#persona-management-block');
    const host = descEl?.parentElement || personaBlock;
    if (!host) return false;

    const panel = document.createElement('div');
    panel.id = INLINE_PANEL_ID;
    panel.className = 'pwb-root';

    if (descEl && descEl.parentElement) {
        descEl.insertAdjacentElement('afterend', panel);
    } else {
        host.appendChild(panel);
    }

    panel.addEventListener('click', async e => {
        const btn = e.target.closest('button');
        if (!btn) return;
        const action = btn.dataset.pwbAction;
        if (action === 'open-manager') {
            await openModal('presets');
        } else if (action === 'open-bundles') {
            const active = getActivePresetForCurrentPersona();
            await openModal('bundles', active?.loreBundleId ? { editBundleId: active.loreBundleId } : {});
        } else if (action === 'apply-selected') {
            const sel = document.querySelector('#pwb-quick-preset-select');
            if (sel && sel.value) {
                await applyPreset(sel.value);
            }
        } else if (action === 'quick-new-full') {
            quickCreateFromCurrent('full');
        } else if (action === 'quick-new-base') {
            quickCreateFromCurrent('new-base-reuse-bundle');
        } else if (action === 'quick-new-bundle') {
            quickCreateFromCurrent('reuse-base-new-bundle');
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
    item.title = '快速切换与管理 User 人设世界书方案';
    item.innerHTML = `
        <div class="fa-fw fa-solid fa-book-bookmark extensionsMenuExtensionButton"></div>
        <span>人设世界书方案</span>
    `;

    const triggerOpen = e => {
        e.preventDefault();
        e.stopPropagation();
        openModal('presets');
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
                        await openModal('presets');
                        return '';
                    }
                    const store = getStore();
                    const found = Object.values(store.presets).find(
                        p => p.name.toLowerCase() === targetName.toLowerCase()
                    );
                    if (!found) {
                        notify('warning', `未找到名为「${targetName}」的人设方案`);
                        return '';
                    }
                    await applyPreset(found.id);
                    return `已切换人设方案：${found.name}`;
                },
                helpString: '打开人设世界书方案管理弹窗；传入方案名可直接一键整套切换（例如 /pwb 阶段一）',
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

    // 温和重试，兼容伴侣或异步抽屉稍晚挂载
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

                const store = getStore();
                if (!store.settings.autoSyncOnPersonaChange || isApplyingPreset) return;
                const current = getCurrentPersonaInfo();
                const boundPresetId = store.activePresetByPersona[current.personaKey];
                if (boundPresetId && store.presets[boundPresetId]) {
                    await applyPreset(boundPresetId, { silent: true, skipDescriptionWrite: true });
                }
            });
        }

        if (et.PERSONA_UPDATED) {
            subscribeSTEvent(es, et.PERSONA_UPDATED, () => {
                mountInlinePanel();
                mountPersonaControlButton();
                renderInlinePanel();
                updatePersonaControlButton();
            });
        }

        ['CHAT_CHANGED', 'SETTINGS_UPDATED'].forEach(evtKey => {
            if (et[evtKey]) {
                subscribeSTEvent(es, et[evtKey], () => {
                    tryMountAll();
                    renderInlinePanel();
                    updatePersonaControlButton();
                });
            }
        });

        const wiLoadedEvent = et.WORLDINFO_ENTRIES_LOADED || 'worldinfo_entries_loaded';
        subscribeSTEvent(es, wiLoadedEvent, payload => {
            const store = getStore();
            const activePreset = getActivePresetForCurrentPersona();
            filterLoadedWorldInfoPayload(payload, store, activePreset);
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

    console.log('[PersonaWB] 人设世界书方案管理扩展 v2.0.0 已加载');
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
