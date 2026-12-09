/**
 * 캐릭터·페르소나 추가 아바타 관리.
 * 목록은 기본 이미지, 채팅은 방별 선택을 우선한다.
 */

import { user_avatar } from '../../../personas.js';
import { isGenerating, saveSettings } from '../../../../script.js';
import { deleteExtension, extensionTypes } from '../../../extensions.js';
import { isAdmin } from '../../../user.js';

const KEY = 'multiAvatar';
const EXTENSION_NAME = decodeURIComponent(new URL(import.meta.url).pathname.split('/').at(-2));
const IMG_ROOT = 'user/images';
// 본체 기본 아바타 저장 크기(src/constants.js AVATAR_WIDTH/HEIGHT)와 같게 맞춘다.
const AVATAR_WIDTH = 512;
const AVATAR_HEIGHT = 768;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 32_000_000;
const TOO_LARGE = '파일 용량이 너무 큽니다.';
const safeDecode = value => { try { return decodeURIComponent(value); } catch { return value; } };
// 업로드 응답 경로는 #과 ?만 인코딩되고 서버는 이미지 경로를 두 번 디코딩하므로 폴더·파일명에 # % ?를 쓰지 않는다.
const safeName = value => value.replace(/[#%?]/g, '_');
// 1.3.0까지는 # 이 든 폴더명을 인코딩된 채로 저장했으므로 디코딩한 값으로 비교한다.
const sameDir = (a, b) => typeof a === 'string' && typeof b === 'string' && safeDecode(a) === safeDecode(b);
const PERSONA_PREFIX = 'persona:';
const isPersona = key => key.startsWith(PERSONA_PREFIX);
const avatarFile = key => isPersona(key) ? key.slice(PERSONA_PREFIX.length) : key;
const personaKey = file => `${PERSONA_PREFIX}${file}`;
// 다른 확장이 다시 그릴 수 있게 설정이 바뀐 키를 알린다.
const CHANGED_EVENT = 'multi_avatar_changed';
const notifyChanged = (key, extra) => {
    Promise.resolve(SillyTavern.getContext().eventSource.emit(CHANGED_EVENT, { key, ...extra }))
        .catch(error => console.error('[Multi Avatar] 변경 알림 실패', error));
};
// 서버는 기존 카드에 덮어 합치므로 빠진 키가 남는다. random은 끌 때 false로 보낸다.
const cardPayload = data => ({ ...data, random: data.random === true });

// getContext()는 호출마다 큰 객체를 새로 만들어, 동기 스캔 동안에는 한 번 받은 값을 재사용한다.
let scanCtx = null;
const ctx = () => scanCtx ?? SillyTavern.getContext();
const withScanContext = fn => {
    if (scanCtx) return fn();
    scanCtx = SillyTavern.getContext();
    try { return fn(); } finally { scanCtx = null; }
};

const charIndex = (key) => ctx().characters.findIndex(c => c?.avatar === key);
let mutationTail = Promise.resolve();
const mutate = action => {
    const result = mutationTail.then(action);
    mutationTail = result.catch(() => {});
    return result;
};
const handleAction = action => action().catch(error => {
    console.error('[Multi Avatar]', error);
    toastr.error(error.message || '이미지 설정을 저장하지 못했습니다.', 'Multi Avatar');
    refresh(); renderStrip();
});
// shallow 카드에서 받아 둔 추가 이미지 정보. 본체는 목록을 새로 불러올 때마다 캐릭터 객체를 새로 만들므로
// 아바타 파일명으로 기억하고, 카드가 바뀌는 경로(저장·불러오기·편집·이름 변경·삭제)에서 직접 지운다.
const libraries = new Map();
const libraryLoads = new Map();
const libraryFailures = new Map();

function cacheLibrary(key, data) {
    data = sanitizeCard(data);
    libraries.set(key, { data });
    const settings = ctx().extensionSettings[KEY] ??= {};
    if (data) {
        if (JSON.stringify(settings.index?.[key]) === JSON.stringify(data)) return;
        settings.index = { ...settings.index, [key]: data };
    } else if (settings.index && Object.hasOwn(settings.index, key)) {
        delete settings.index[key];
    }
    if (settings.index && !Object.keys(settings.index).length) delete settings.index;
    if (!Object.keys(settings).length) delete ctx().extensionSettings[KEY];
    ctx().saveSettingsDebounced();
}

function pruneLibraries() {
    const alive = new Set(ctx().characters.map(ch => ch.avatar));
    for (const key of libraries.keys()) if (!alive.has(key)) libraries.delete(key);
    for (const key of libraryFailures.keys()) if (!alive.has(key)) libraryFailures.delete(key);
    const index = ctx().extensionSettings[KEY]?.index;
    if (index) {
        let changed = false;
        for (const key of Object.keys(index)) if (!alive.has(key)) { delete index[key]; changed = true; }
        if (changed) ctx().saveSettingsDebounced();
    }
    const renamed = ctx().extensionSettings[KEY]?.renamed;
    if (renamed) {
        let changed = false;
        for (const [oldAvatar, newAvatar] of Object.entries(renamed)) {
            // 이전 이름으로 새 캐릭터가 생기면 그 캐릭터의 선택과 섞이지 않도록 연결을 끊는다.
            if (!alive.has(newAvatar) || alive.has(oldAvatar)) { delete renamed[oldAvatar]; changed = true; }
        }
        if (!Object.keys(renamed).length) delete ctx().extensionSettings[KEY].renamed;
        if (changed) ctx().saveSettingsDebounced();
    }
    const settings = ctx().extensionSettings[KEY];
    if (settings?.index && !Object.keys(settings.index).length) {
        delete settings.index;
        ctx().saveSettingsDebounced();
    }
    if (settings && !Object.keys(settings).length) {
        delete ctx().extensionSettings[KEY];
        ctx().saveSettingsDebounced();
    }
}

async function loadLibrary(key, force = false) {
    if (isPersona(key)) return cardData(key);
    const character = ctx().characters.find(ch => ch?.avatar === key);
    if (!character) return null;
    if (!character.shallow) return cardData(key);
    if (!force && libraries.has(key)) return libraries.get(key).data;
    if (libraryLoads.has(key)) return libraryLoads.get(key);
    const loading = cleanupRequest('/api/characters/get', { avatar_url: key }).then(full => {
        if (!full || full.shallow || full.avatar !== key) throw new Error('캐릭터 데이터를 불러오지 못했습니다.');
        const data = sanitizeCard(full.data?.extensions?.[KEY]);
        if (ctx().characters.some(ch => ch?.avatar === key) && !deletedCharacters.has(character)) cacheLibrary(key, data);
        return data;
    }).catch(error => { libraryFailures.set(key, Date.now() + 30_000); throw error; })
        .finally(() => libraryLoads.delete(key));
    libraryLoads.set(key, loading);
    return loading;
}

async function saveLocalSettings() {
    const expected = JSON.stringify(ctx().extensionSettings[KEY] ?? null);
    // 본체 saveSettings는 응답 생성 중 등에는 저장하지 않고 돌아오므로 한 번 더 시도한다.
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 1000));
        await saveSettings();
        const result = await cleanupRequest('/api/settings/get', {});
        const saved = JSON.parse(result?.settings ?? 'null');
        if (JSON.stringify(saved?.extension_settings?.[KEY] ?? null) === expected) return;
    }
    throw new Error('추가 이미지 설정을 서버에 저장하지 못했습니다. 이미지 파일은 보존했습니다.');
}

const escapeHtml = value => String(value).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const validPathPart = value => {
    try { assertPathPart(value); return true; } catch { return false; }
};

function sanitizeCard(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const files = [...new Set(Array.isArray(data.files) ? data.files.filter(validPathPart) : [])];
    return { files, list: files.includes(data.list) ? data.list : null,
        ...(validPathPart(data.dir) ? { dir: data.dir } : {}),
        ...(data.random === true && files.length ? { random: true } : {}) };
}

function ownedImages() {
    const owned = ctx().extensionSettings[KEY]?.owned;
    return Array.isArray(owned) ? owned.filter(record => validPathPart(record?.dir) && Array.isArray(record.files))
        .map(record => ({ dir: record.dir, files: record.files.filter(validPathPart),
            ...(record.kind === 'persona' || record.kind === 'character' ? { kind: record.kind } : {}) })) : [];
}

function isOwnedImage(dir, file) {
    const owned = ctx().extensionSettings[KEY]?.owned;
    return Array.isArray(owned) && owned.some(record => sameDir(record?.dir, dir) && Array.isArray(record.files) && record.files.includes(file));
}

function rememberOwned(dir, files, key) {
    const kind = key ? (isPersona(key) ? 'persona' : 'character') : undefined;
    const settings = ctx().extensionSettings[KEY] ??= {};
    const existing = ownedImages().find(item => sameDir(item.dir, dir) && item.kind === kind);
    if (existing && files.every(file => existing.files.includes(file))) return;
    const owned = settings.owned = ownedImages().map(record => ({ ...record, files: [...record.files] }));
    const record = owned.find(item => sameDir(item.dir, dir) && item.kind === kind);
    if (record) record.files = [...new Set([...record.files, ...files])];
    else owned.push({ dir, files: [...new Set(files)], ...(kind ? { kind } : {}) });
}

// 구버전은 현재 카드에서 파생된 폴더와 생성 파일명이 함께 일치할 때만 소유권을 이관한다.
function adoptLegacyImages(key, data) {
    if (!data?.files.length) return;
    const dir = imageDir(key, data);
    const known = data.files.filter(file => isOwnedImage(dir, file));
    if (known.length) rememberOwned(dir, known, key);
    const base = avatarFile(key).replace(/\.[^.]+$/, '');
    const expected = [avatarFile(key), `${isPersona(key) ? 'persona_' : ''}${base}_avatar`];
    if (!expected.includes(dir)) return;
    const prefixes = [dir.replace(/\./g, '_'), base];
    const files = data.files.filter(file => prefixes.some(prefix => {
        if (!file.startsWith(`${prefix}_add`)) return false;
        return /^\d+(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.png$/i.test(file.slice(prefix.length + 4));
    }) && !isOwnedImage(dir, file));
    if (files.length) { rememberOwned(dir, files, key); ctx().saveSettingsDebounced(); }
}

function cardData(key) {
    if (isPersona(key)) return sanitizeCard(ctx().extensionSettings[KEY]?.personas?.[avatarFile(key)]);
    const c = ctx().characters.find(x => x?.avatar === key);
    if (c?.shallow) {
        if (libraries.has(key)) return libraries.get(key).data;
        const index = ctx().extensionSettings[KEY]?.index;
        return sanitizeCard(index && Object.hasOwn(index, key) ? index[key] : null);
    }
    return sanitizeCard(c?.data?.extensions?.[KEY]);
}

async function writeCard(key, data) {
    if (data !== undefined) data = sanitizeCard(data);
    if (isPersona(key)) {
        const c = ctx();
        const previous = structuredClone(c.extensionSettings[KEY] ?? null);
        const settings = c.extensionSettings[KEY] ??= {};
        const personas = settings.personas ??= {};
        if (data === undefined) delete personas[avatarFile(key)];
        else personas[avatarFile(key)] = data;
        if (!Object.keys(personas).length) delete settings.personas;
        if (!Object.keys(settings).length) delete c.extensionSettings[KEY];
        try { await saveLocalSettings(); } catch (error) {
            if (previous === null) delete c.extensionSettings[KEY];
            else c.extensionSettings[KEY] = previous;
            throw error;
        }
        notifyChanged(key);
        return;
    }
    if (charIndex(key) < 0) throw new Error('캐릭터가 삭제되었거나 변경되었습니다.');
    const payload = data === undefined ? ctx().constants.unset : cardPayload(data);
    const result = await ctx().writeExtensionFieldBulk([key], KEY, payload);
    if (!result || result.failed?.length || !(data === undefined
        ? [...(result.updated ?? []), ...(result.skipped ?? [])] : result.updated ?? []).includes(key)) {
        throw new Error('캐릭터 이미지 설정을 저장하지 못했습니다. 이미지 파일은 보존했습니다.');
    }
    cacheLibrary(key, data);
    notifyChanged(key);
}

let importGuardCleanup = null;
let originalFetchForCleanup = null;
const deletedLibraries = new WeakMap();
let chatWriteTail = Promise.resolve();

function withChatLock(action) {
    const result = chatWriteTail.then(() => globalThis.navigator?.locks
        ? navigator.locks.request('multi-avatar-chat-writes', action) : action());
    chatWriteTail = result.catch(() => {});
    return result;
}

function currentChatId() {
    const c = ctx();
    return c.chatId ?? c.getCurrentChatId?.();
}

function currentChatTarget() {
    const c = ctx();
    const id = currentChatId();
    if (!id) return null;
    return c.groupId ? { group: true, id } : { group: false, avatar: c.characters[c.characterId]?.avatar, id };
}

const sameChat = (a, b) => !!a && !!b && a.group === b.group && a.id === b.id && a.avatar === b.avatar;
const chatGet = target => target.group ? '/api/chats/group/get' : '/api/chats/get';
const chatBody = target => target.group ? { id: target.id } : { avatar_url: target.avatar, file_name: target.id };

async function saveCurrentMetadata(target) {
    if (!target) return;
    if (!sameChat(target, currentChatTarget())) throw new Error('채팅이 변경되었습니다. 다시 시도해 주세요.');
    const expected = JSON.stringify(ctx().chatMetadata?.[KEY] ?? null);
    await ctx().saveMetadata();
    const chat = await cleanupRequest(chatGet(target), chatBody(target));
    if (JSON.stringify(chat?.[0]?.chat_metadata?.[KEY] ?? null) !== expected) {
        throw new Error('채팅 이미지 선택을 저장하지 못했습니다.');
    }
}

function installImportGuard() {
    if (importGuardCleanup) return;
    const originalFetch = window.fetch;
    originalFetchForCleanup = originalFetch;
    let active = true;
    // 현재 실리태번에는 카드 불러오기 이벤트가 없어 목록 갱신 전에 새 카드의 설정만 분리한다.
    const guardedFetch = async function (input, options) {
        let url;
        try { url = new URL(input instanceof Request ? input.url : input, location.origin); }
        catch { return originalFetch.call(this, input, options); }
        if (active && url.origin === location.origin && ['/api/chats/save', '/api/chats/group/save'].includes(url.pathname)) {
            return withChatLock(() => originalFetch.call(this, input, options));
        }
        if (active && url.origin === location.origin && ['/api/characters/delete', '/api/characters/rename'].includes(url.pathname)
            && typeof options?.body === 'string') {
            let avatar;
            try { avatar = JSON.parse(options.body).avatar_url; } catch { /* 본체 형식이 아니면 사전 로드만 건너뛴다. */ }
            // 진행 중인 저장을 기다리되, 큐가 막혀도 본체의 삭제·이름 변경은 멈추지 않게 한다.
            await Promise.race([mutationTail, new Promise(resolve => setTimeout(resolve, 10_000))]);
            const character = avatar && ctx().characters.find(ch => ch?.avatar === avatar);
            if (character) {
                try { deletedLibraries.set(character, await loadLibrary(avatar, true)); }
                catch (error) { toastr.warning('추가 이미지 정보를 읽지 못해 이미지 파일은 보존합니다.', 'Multi Avatar'); }
            }
        }
        const isImport = active && options?.body instanceof FormData
            && url.origin === location.origin && url.pathname === '/api/characters/import';
        const preservedName = isImport && options.body.get('preserved_name');
        // Assets의 신규 설치에도 preserved_name이 전달되므로 요청 전에 기존 카드 여부를 확인한다.
        const replacing = typeof preservedName === 'string' && preservedName
            && charIndex(`${preservedName.replace(/\.[^.]*$/, '')}.png`) >= 0;
        const previous = replacing ? await loadLibrary(`${preservedName.replace(/\.[^.]*$/, '')}.png`) : null;
        const response = await originalFetch.call(this, input, options);
        if (!active || !isImport || !response.ok) return response;
        const imported = await response.clone().json().catch(() => null);
        if (!imported) return response;
        if (imported.error || !imported.file_name) return response;

        const avatar = `${imported.file_name}.png`;
        let separationError;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (!active) return response;
            try {
                const c = ctx();
                // 새 PNG에 남은 값(random, 폴더)이 섞이지 않게 지금 설정을 빠짐없이 보낸다.
                const kept = replacing && previous
                    ? cardPayload({ ...previous, ...(previous.files.length ? { dir: imageDir(avatar, previous) } : {}) }) : null;
                const result = await c.writeExtensionFieldBulk([avatar], KEY, kept ?? c.constants.unset);
                if (!result || result.failed?.length
                    || ![...(result.updated ?? []), ...(result.skipped ?? [])].includes(avatar)) {
                    throw new Error('불러온 캐릭터의 추가 이미지 설정을 분리하지 못했습니다.');
                }
                libraries.delete(avatar);
                if (c.extensionSettings[KEY]?.index) delete c.extensionSettings[KEY].index[avatar];
                if (kept) notifyChanged(avatar);
                return response;
            } catch (error) {
                separationError = error;
            }
        }
        // 카드는 이미 생성되었으므로 성공 응답을 유지해 본체의 손상 오류와 중복 불러오기를 막는다.
        console.error('[Multi Avatar] 카드 생성 후 설정 분리 실패', avatar, separationError);
        try {
            await ctx().getCharacters();
        } catch (error) {
            console.error('[Multi Avatar] 생성된 캐릭터 목록 동기화 실패', error);
        }
        toastr.warning('캐릭터 생성은 성공했지만 추가 이미지 설정 분리에 실패했습니다. 다시 불러오지 말고 해당 카드의 추가 이미지 설정을 확인해 주세요.', 'Multi Avatar', { timeOut: 10000 });
        return response;
    };
    window.fetch = guardedFetch;
    importGuardCleanup = () => {
        active = false;
        if (window.fetch === guardedFetch) window.fetch = originalFetch;
        originalFetchForCleanup = null;
        importGuardCleanup = null;
    };
}

/** 채팅별 선택값. undefined는 미설정, 빈 문자열은 원본 고정. */
const chatKeys = key => [key, ...Object.entries(ctx().extensionSettings[KEY]?.renamed ?? {})
    .filter(([, newAvatar]) => newAvatar === key).map(([oldAvatar]) => oldAvatar)];
const chatOverride = key => {
    const map = ctx().chatMetadata?.[KEY];
    const storedKey = chatKeys(key).find(candidate => map && Object.hasOwn(map, candidate));
    return storedKey === undefined ? undefined : map[storedKey];
};

/*
 * 새 채팅 랜덤 상태. 아래 함수들만 바꾼다.
 * 본체는 첫 메시지를 그린 뒤에야 CHAT_CREATED를 보내므로, 첫 렌더에서 미리 뽑아 화면에만 쓰고
 * 저장은 CHAT_CREATED 뒤 rollNewChat이 맡는다. 이벤트가 안 오고 불러오기가 끝나면 버린다.
 */
let firstRenderPicks = null; // { chatId, files: Map<key, file>, created }
const settledChats = new Set(); // 이번 세션에서 렌더가 끝난 채팅. 다시 열 때는 새로 뽑지 않는다.
let freshGroupChatId = null;

/** 랜덤 후보는 원본('')과 추가 이미지 전부. */
function pickRandom(files) {
    const pool = ['', ...files];
    return pool[Math.floor(Math.random() * pool.length)];
}

/** 현재 채팅의 캐릭터(그룹이면 멤버 전원)와 페르소나 키. */
function currentChatKeys() {
    const c = ctx();
    const members = c.groupId ? c.groups?.find(g => g.id === c.groupId)?.members ?? [] : [c.characters[c.characterId]?.avatar];
    return [...members.filter(Boolean), ...(user_avatar ? [personaKey(user_avatar)] : [])];
}

/** 방금 만든 채팅인지. 그룹은 첫 메시지 이벤트로, 1:1은 첫 메시지 시각으로 판단한다. */
function isFreshChat(id) {
    const c = ctx();
    if (c.groupId) return freshGroupChatId === id;
    const chat = c.chat;
    if (chat?.length !== 1 || chat[0]?.is_user) return false;
    const t = Date.parse(chat[0].send_date);
    return Number.isFinite(t) && Math.abs(Date.now() - t) < 60_000;
}

function firstRenderPick(key) {
    const id = currentChatId();
    if (!id) return undefined;
    if (firstRenderPicks?.chatId === id && firstRenderPicks.files.has(key)) return firstRenderPicks.files.get(key);
    if (settledChats.has(id) || !isFreshChat(id)) return undefined;
    const d = cardData(key);
    if (!d?.random || !d.files.length) return undefined;
    if (firstRenderPicks?.chatId !== id) firstRenderPicks = { chatId: id, files: new Map(), created: false };
    const file = pickRandom(d.files);
    firstRenderPicks.files.set(key, file);
    return file;
}

/** 새 그룹 채팅은 첫 메시지 이벤트가 렌더보다 먼저 온다. 기존 채팅을 불러올 때는 오지 않는다. */
function markFreshGroupChat(messageId, type) {
    if (type !== 'first_message' || !ctx().groupId) return;
    if (document.querySelector(`#chat .mes[mesid="${Number(messageId)}"]`)) return;
    freshGroupChatId = currentChatId() ?? null;
}

function onRandomChatChanged() {
    const id = currentChatId();
    if (id) settledChats.add(id);
    preloadRandom();
    // 첫 메시지가 없는 캐릭터는 CHAT_CREATED가 오지 않는다. 본체에서 빈 채팅은 새 채팅과 구분되지 않아 열 때 뽑는다.
    if (ctx().chat?.length === 0) void handleAction(rollNewChat);
}

function onRandomChatCreated() {
    if (firstRenderPicks?.chatId === currentChatId()) firstRenderPicks.created = true;
    return handleAction(rollNewChat);
}

/** CHAT_CREATED 없이 불러오기가 끝났으면 새 채팅이 아니므로 미리 뽑은 이미지를 버린다. */
function onRandomChatLoaded() {
    if (firstRenderPicks?.chatId !== currentChatId() || firstRenderPicks.created) return;
    firstRenderPicks = null;
    refresh();
}

async function setChatOverride(key, value) {
    const target = currentChatTarget();
    return mutate(async () => {
        if (target && !sameChat(target, currentChatTarget())) throw new Error('채팅이 변경되었습니다. 다시 선택해 주세요.');
        const c = ctx();
        const previous = { ...(c.chatMetadata?.[KEY] ?? {}) };
        const map = { ...(c.chatMetadata?.[KEY] ?? {}) };
        for (const previousKey of chatKeys(key)) delete map[previousKey];
        if (value === undefined) delete map[key];
        else map[key] = value;
        // 같은 값이면 저장·알림을 하지 않는다. 이전 이름 키가 새 이름으로 옮겨지는 경우는 달라진 것으로 본다.
        const keys = Object.keys(map);
        if (keys.length === Object.keys(previous).length && keys.every(k => Object.hasOwn(previous, k) && previous[k] === map[k])) return;
        replaceChatMap(map);
        try { await saveCurrentMetadata(target); } catch (error) {
            if (!target || sameChat(target, currentChatTarget())) replaceChatMap(previous);
            throw error;
        }
        refresh();
        notifyChanged(key);
    });
}

function replaceChatMap(map) {
    const c = ctx();
    const metadata = { ...c.chatMetadata };
    if (Object.keys(map).length) metadata[KEY] = map;
    else delete metadata[KEY];
    c.updateChatMetadata(metadata, true);
}

/** 표시할 파일명. 삭제된 파일과 null은 원본으로 처리한다. */
function resolve(key, mode) {
    const card = cardData(key);
    const alive = (f) => !!f && !!card?.files?.includes(f);

    if (mode === 'chat') {
        const ov = chatOverride(key);
        if (ov === '') return null;
        if (alive(ov)) return ov;
        if (ov === undefined) {
            const pick = firstRenderPick(key);
            if (pick === '') return null;
            if (alive(pick)) return pick;
        }
    }
    return alive(card?.list) ? card.list : null;
}

/** 이미지 폴더명. 구버전 데이터는 파일명에서 기존 폴더를 추론한다. */
function dirOf(key) {
    const d = cardData(key);
    return imageDir(key, d);
}

function imageDir(key, d) {
    if (d?.dir) return d.dir;
    const m = /^(.*)_add\d+\.[^.]+$/.exec(d?.files?.[0] ?? '');
    if (m) return `${m[1]}.png`;
    // dir 없는 기존 데이터는 기존 폴더를 유지하고, 새 라이브러리만 새 이름을 쓴다.
    if (d?.files?.length) return key;
    const base = avatarFile(key).replace(/\.[^.]+$/, '');
    return `${isPersona(key) ? 'persona_' : ''}${base}_avatar`;
}

// 테마가 경로 표기를 바꿔도 반복 교체되지 않도록 절대 경로를 사용한다.
// 본체의 채팅 태그 표시(tags.js)는 아바타 주소의 file 값으로 캐릭터를 찾으므로 원본 파일명을 남긴다.
const imgUrl = (key, file) => `/${IMG_ROOT}/${encodeURIComponent(dirOf(key))}/${encodeURIComponent(file)}`
    + `?file=${encodeURIComponent(avatarFile(key))}`;

/** 같은 리소스를 가리키는 URL인지 경로와 검색 문자열만 비교한다. */
function sameUrl(a, b) {
    if (!a || !b) return false;
    const norm = (u) => {
        try { return new URL(u, location.origin).pathname + new URL(u, location.origin).search; }
        catch { return u; }
    };
    return norm(a) === norm(b);
}

/** 실리태번 원본 아바타 썸네일 경로. */
const originalThumbUrl = (key) => `/thumbnail?type=${isPersona(key) ? 'persona' : 'avatar'}&file=${encodeURIComponent(avatarFile(key))}`;
const originalUrl = key => `/${isPersona(key) ? 'User%20Avatars' : 'characters'}/${encodeURIComponent(avatarFile(key))}`;

/** 파일이 사라진 썸네일은 깨진 아이콘 대신 경고 표시로 바꾼다 */
function markMissing(img) {
    img.onerror = () => {
        img.onerror = null;
        const box = img.parentElement;
        img.remove();
        const warn = document.createElement('div');
        warn.className = 'ma-missing fa-solid fa-triangle-exclamation';
        warn.title = '이미지 파일을 찾을 수 없습니다';
        box?.prepend(warn);
    };
}

/** 아바타 URL에서 캐릭터 또는 페르소나 키를 추출한다. */
function avatarKeyOf(src) {
    if (!src) return null;
    try {
        const url = new URL(src, location.origin);
        if (url.origin !== location.origin) return null;
        if (url.pathname === '/thumbnail') {
            const file = url.searchParams.get('file');
            const type = url.searchParams.get('type');
            if (!file) return null;
            if (type === 'avatar') return file;
            if (type === 'persona') return personaKey(file);
        }
        const m = /^\/(characters|User Avatars)\/([^/]+)$/.exec(decodeURIComponent(url.pathname));
        return m ? (m[1] === 'characters' ? m[2] : personaKey(m[2])) : null;
    } catch { return null; }
}

/** 불러오지 못한 추가 이미지. 렌더마다 재요청하지 않고 30초 뒤 다음 렌더에서 재확인한다. */
const brokenImages = new Map();
const isBroken = url => (brokenImages.get(url) ?? 0) > Date.now();

// 본체의 채팅 아바타 오류 처리는 이미지를 '아바타 없음' 아이콘으로 바꿔 버리므로, 캡처 단계에서 먼저 받아 원본으로 되돌린다.
const errorGuarded = new WeakSet();
function onAppliedError(event) {
    const img = event.currentTarget;
    const applied = img.dataset.maApplied;
    if (!applied || !sameUrl(img.getAttribute('src'), applied)) return;
    event.stopImmediatePropagation();
    brokenImages.set(applied, Date.now() + 30_000);
    img.src = img.dataset.maOrig;
    delete img.dataset.maApplied;
    syncThemeVars(img, img.dataset.maOrig, originalUrl(img.dataset.maKey));
}

/** Moonlit Echoes 테마의 메시지 아바타 CSS 변수를 함께 갱신한다. */
function syncThemeVars(img, thumb, original = thumb) {
    const mes = img.closest('.mes');
    if (!mes || mes.dataset.avatar === undefined) return;

    const abs = (u) => new URL(u, location.origin).href;
    const t = abs(thumb);
    const o = abs(original);

    mes.dataset.avatarThumb = t;
    mes.dataset.avatarOriginal = o;
    mes.dataset.avatar = t;
    const cssUrl = url => `url(${JSON.stringify(url)})`;
    mes.style.setProperty('--mes-avatar-thumb-url', cssUrl(t));
    mes.style.setProperty('--mes-avatar-original-url', cssUrl(o));
    mes.style.setProperty('--mes-avatar-url', cssUrl(t));
}

let refreshFrame = null;
function scheduleRefresh() {
    if (refreshFrame !== null) return;
    refreshFrame = requestAnimationFrame(() => { refreshFrame = null; refresh(); renderStrip(); });
}

function hydrateVisible(key) {
    const character = ctx().characters.find(ch => ch?.avatar === key);
    if (!character?.shallow || libraries.has(key) || libraryLoads.has(key)
        || libraryFailures.get(key) > Date.now()) return;
    loadLibrary(key).then(scheduleRefresh).catch(error => console.error('[Multi Avatar] 이미지 정보 로드 실패', error));
}

/** 목록 또는 채팅 규칙에 맞춰 아바타를 교체한다. */
const swap = (root, mode) => withScanContext(() => swapNow(root, mode));
function swapNow(root, mode) {
    if (!root) return;
    for (const img of root.querySelectorAll('.avatar img, #avatar_load_preview')) {
        // 원본 URL이 있으면 이름 변경에도 맞는 최신 키를 읽는다.
        const fromSrc = avatarKeyOf(img.getAttribute('src'));
        // 재사용된 메시지는 현재 추가 이미지일 때만 저장된 키를 사용한다.
        const cachedKey = img.dataset.maKey;
        const cachedFile = cachedKey && resolve(cachedKey, mode);
        const src = img.getAttribute('src');
        const isReplacement = cachedKey && (sameUrl(src, img.dataset.maApplied)
            || (cachedFile && sameUrl(src, imgUrl(cachedKey, cachedFile))));
        const key = fromSrc ?? (isReplacement ? cachedKey : null);
        if (!key) {
            delete img.dataset.maKey;
            delete img.dataset.maOrig;
            delete img.dataset.maApplied;
            continue;
        }

        const mes = img.closest('.mes');
        if (mes && (mes.getAttribute('is_user') === 'true') !== isPersona(key)) {
            delete img.dataset.maKey;
            delete img.dataset.maOrig;
            delete img.dataset.maApplied;
            continue;
        }

        if (fromSrc) {
            img.dataset.maKey = fromSrc;
            img.dataset.maOrig = img.getAttribute('src');
        }

        if (!isPersona(key)) hydrateVisible(key);

        const file = resolve(key, mode);
        const wantUrl = file ? imgUrl(key, file) : img.dataset.maOrig;
        if (sameUrl(img.getAttribute('src'), wantUrl)) continue;

        if (!file) {
            img.src = img.dataset.maOrig;
            delete img.dataset.maApplied;
            syncThemeVars(img, img.dataset.maOrig, originalUrl(key));
            continue;
        }

        if (isBroken(wantUrl)) {
            if (!sameUrl(img.getAttribute('src'), img.dataset.maOrig)) img.src = img.dataset.maOrig;
            delete img.dataset.maApplied;
            syncThemeVars(img, img.dataset.maOrig, originalUrl(key));
            continue;
        }

        // 원본이 그려지기 전에 바로 교체하고, 불러오지 못하면 원본으로 되돌린다.
        img.dataset.maApplied = wantUrl;
        if (!errorGuarded.has(img)) {
            errorGuarded.add(img);
            img.addEventListener('error', onAppliedError, true);
        }
        img.src = wantUrl;
        syncThemeVars(img, wantUrl);
    }
}

// 다음 렌더에서 원본 URL로 키를 다시 읽도록 표시를 지운다.
function resetMarks() {
    for (const img of document.querySelectorAll('img[data-ma-key]')) {
        if (img.dataset.maOrig) img.src = img.dataset.maOrig;
        delete img.dataset.maKey;
        delete img.dataset.maOrig;
        delete img.dataset.maApplied;
    }
}

// 목록·채팅·편집창의 아바타와 채팅 버튼을 갱신한다.
function refresh() {
    withScanContext(refreshNow);
}

function refreshNow() {
    swap(document.getElementById('rm_print_characters_block'), 'list');
    swap(document.getElementById('avatar_div'), 'list');
    swap(document.getElementById('user_avatar_block'), 'list');
    const chat = document.getElementById('chat');
    swap(chat, 'chat');
    syncMesButtons(chat);
}

/** 추가 이미지가 있는 메시지에만 선택 버튼을 표시한다. */
const syncMesButtons = root => withScanContext(() => syncMesButtonsNow(root));
function syncMesButtonsNow(root) {
    if (!root) return;
    const list = root.matches?.('.mes') ? [root] : root.querySelectorAll('.mes');
    for (const mes of list) {
        const key = mes.querySelector('.avatar img')?.dataset.maKey;
        const wanted = !!key
            && (mes.getAttribute('is_user') === 'true') === isPersona(key)
            && !!cardData(key)?.files?.length;
        const btn = mes.querySelector('.ma-btn');

        if (!wanted) {
            btn?.remove();
            continue;
        }
        if (btn) {
            btn.dataset.maKey = key;
            continue;
        }
        const el = document.createElement('div');
        el.className = 'mes_button ma-btn fa-solid fa-images';
        el.title = '이 채팅의 이미지 변경';
        el.dataset.maKey = key;
        mes.querySelector('.extraMesButtons')?.prepend(el);
    }
}

let picker = null;
const closePicker = () => { picker?.remove(); picker = null; };

/** 채팅 이미지 선택창을 연다. */
function openPicker(anchor, key) {
    closePicker();
    const files = cardData(key)?.files ?? [];
    const def = resolve(key, 'list');

    picker = document.createElement('div');
    picker.className = 'ma-picker';

    const shown = resolve(key, 'chat');

    const add = (f, label) => {
        const isDefault = (def ?? null) === f;
        const item = document.createElement('div');
        item.className = 'ma-picker-item' + (shown === f ? ' active' : '');
        item.innerHTML = '<div class="ma-thumb">'
            + `<img src="${f ? imgUrl(key, f) : originalThumbUrl(key)}" alt="">`
            + '<div class="ma-check fa-solid fa-check"></div>'
            + (isDefault ? '<div class="ma-badge">기본</div>' : '')
            + '</div>';
        item.append(Object.assign(document.createElement('span'), { textContent: label }));
        item.title = isDefault ? `${label}\n기본 이미지입니다` : label;

        const thumb = item.querySelector('img');
        if (thumb) markMissing(thumb);

        item.onclick = async () => {
            closePicker();
            await handleAction(() => setChatOverride(key, isDefault ? undefined : (f ?? '')));
        };
        picker.append(item);
    };

    add(null, '원본');
    for (const f of files) add(f, f);

    document.body.append(picker);
    const r = anchor.getBoundingClientRect();
    picker.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - picker.offsetWidth - 4))}px`;
    picker.style.top = `${Math.max(4, Math.min(r.bottom + 4, window.innerHeight - picker.offsetHeight - 4))}px`;
}

/** 현재 캐릭터 편집창의 아바타 키. 신규 생성 중이면 null. */
function panelKey() {
    const c = ctx();
    if (c.menuType !== 'character_edit') return null;
    const id = c.characterId;
    return id !== undefined && id !== null ? c.characters[id]?.avatar ?? null : null;
}

/** 터치 기기에서만 길게 누르는 삭제 동작을 사용한다. 기기마다 hover/pointer 보고가 달라 조건을 넓게 잡는다. */
const COMPACT_QUERY = '(hover: none), (pointer: coarse), (max-width: 1000px)';
const isCompact = () => matchMedia(COMPACT_QUERY).matches;
const isTouch = event => event.pointerType === 'touch' || event.pointerType === 'pen';

/** 길게 눌렀을 때 뒤따르는 클릭을 막고 콜백을 실행한다. */
function bindLongPress(el, onLongPress, { enabled = () => true, threshold = 500 } = {}) {
    let timer = null;
    let fired = false;
    let origin;
    const start = event => {
        if (event.button !== 0) return;
        if (!isTouch(event) && !enabled()) return;
        clearTimeout(timer);
        fired = false;
        origin = [event.clientX, event.clientY];
        el.classList.add('ma-pressing');
        timer = setTimeout(() => {
            if (!el.isConnected) return cancel();
            fired = true; el.classList.remove('ma-pressing'); onLongPress();
        }, threshold);
    };
    const cancel = () => { clearTimeout(timer); timer = null; el.classList.remove('ma-pressing'); };
    el.addEventListener('pointerdown', start);
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointerleave', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('pointermove', event => {
        if (timer && origin && Math.hypot(event.clientX - origin[0], event.clientY - origin[1]) > 10) cancel();
    });
    el.addEventListener('click', (e) => {
        if (!fired) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        fired = false;
    }, true);
}

/** 터치로 꾹 눌렀을 때 뜨는 이미지 공유·다운로드 메뉴와 드래그를 막는다. 마우스 우클릭 메뉴는 그대로 둔다. */
function blockTouchMenu(strip) {
    if (strip.dataset.maTouchMenu) return;
    strip.dataset.maTouchMenu = '1';
    let lastTouch = false;
    strip.addEventListener('pointerdown', event => { lastTouch = isTouch(event); }, true);
    strip.addEventListener('contextmenu', event => {
        if (lastTouch || isTouch(event)) event.preventDefault();
    });
    strip.addEventListener('dragstart', event => { if (event.target instanceof HTMLImageElement) event.preventDefault(); });
}

function renderStrip() {
    renderPanelStrip('ma', panelKey());
    renderPanelStrip('ma_persona', user_avatar ? personaKey(user_avatar) : null);
}

function renderPanelStrip(prefix, key) {
    const strip = document.getElementById(`${prefix}_strip`);
    const drawer = document.getElementById(`${prefix}_drawer`);
    const count = document.getElementById(`${prefix}_count`);
    if (!strip) return;

    if (drawer) drawer.style.display = key ? '' : 'none';
    if (!key) { strip.innerHTML = ''; return; }
    blockTouchMenu(strip);

    const { files = [], list = null, random = false } = cardData(key) ?? {};
    if (count) count.textContent = files.length ? ` (${files.length})` : '';
    strip.innerHTML = '';

    // 원본 타일로 기본 이미지 선택을 해제할 수 있다.
    const orig = document.createElement('div');
    orig.className = 'ma-tile' + (list === null ? ' selected' : '');
    orig.title = list === null
        ? '원본\n기본 이미지로 쓰는 중.'
        : '원본\n클릭하면 기본 이미지를 원래대로 되돌립니다.';
    orig.innerHTML = `<img src="${originalThumbUrl(key)}">`
        + '<div class="ma-check fa-solid fa-check"></div>';
    orig.querySelector('img').onclick = () => handleAction(() => setListImage(key, null));
    markMissing(orig.querySelector('img'));
    strip.append(orig);

    for (const f of files) {
        const tile = document.createElement('div');
        tile.className = 'ma-tile' + (f === list ? ' selected' : '');
        tile.title = f === list
            ? `${f}\n기본 이미지로 쓰는 중.`
            : `${f}\n클릭하면 기본 이미지로 지정합니다.`;
        if (isCompact()) tile.title += '\n길게 누르면 삭제합니다.';

        // 터치 화면에서는 × 대신 길게 눌러 삭제한다.
        tile.innerHTML = `<img src="${imgUrl(key, f)}">`
            + '<div class="ma-check fa-solid fa-check"></div>'
            + '<div class="ma-del fa-solid fa-xmark" title="삭제"></div>';

        markMissing(tile.querySelector('img'));
        tile.querySelector('img').onclick = () => handleAction(() => setListImage(key, f));
        tile.querySelector('.ma-del').onclick = (e) => { e.stopPropagation(); handleAction(() => deleteImage(key, f)); };
        bindLongPress(tile, () => handleAction(() => deleteImage(key, f)), { enabled: isCompact });
        strip.append(tile);
    }

    if (files.length) {
        const dice = document.createElement('div');
        dice.className = 'ma-tile ma-random fa-solid fa-dice' + (random ? ' on' : '');
        dice.title = random
            ? '랜덤 켜짐\n새 채팅마다 원본을 포함한 이미지 중 하나를 골라 그 채팅에 고정합니다.\n클릭하면 끕니다.'
            : '랜덤 꺼짐\n클릭하면 새 채팅마다 원본을 포함한 이미지 중 하나를 골라 그 채팅에 고정합니다.';
        dice.onclick = () => handleAction(() => setRandom(key, !random));
        strip.append(dice);
    }

    const plus = document.createElement('div');
    plus.className = 'ma-tile ma-add fa-solid fa-plus';
    plus.title = '이미지 추가';
    plus.onclick = () => addImage(key);
    strip.append(plus);
}

async function setListImage(key, file) {
    return mutate(async () => {
        await loadLibrary(key);
        const existing = cardData(key);
        if (file !== null && !existing?.files.includes(file)) throw new Error('선택한 이미지가 삭제되었습니다.');
        if ((!existing && file === null) || existing?.list === file) return;
        const d = existing ?? { files: [] };
        await writeCard(key, { ...d, list: file });
        renderStrip();
        refresh();
    });
}

async function setRandom(key, on) {
    return mutate(async () => {
        await loadLibrary(key);
        const d = cardData(key);
        if (!d?.files.length) throw new Error('추가 이미지가 없습니다.');
        if (!!d.random === on) return;
        const { random, ...rest } = d;
        await writeCard(key, on ? { ...rest, random: true } : rest);
        renderStrip();
    });
}

/** 새 채팅을 만들 때 랜덤을 켠 캐릭터·페르소나마다 원본을 포함해 한 장을 뽑아 그 채팅에 고정한다. */
async function rollNewChat() {
    const target = currentChatTarget();
    if (!target) return;
    const keys = currentChatKeys();
    return mutate(async () => {
        if (!sameChat(target, currentChatTarget())) return;
        const previous = { ...(ctx().chatMetadata?.[KEY] ?? {}) };
        const map = { ...previous };
        const rolled = [];
        for (const key of keys) {
            if (chatKeys(key).some(candidate => Object.hasOwn(map, candidate))) continue;
            await loadLibrary(key).catch(() => {});
            const d = cardData(key);
            if (!d?.random || !d.files.length) continue;
            // 첫 렌더에서 이미 보여준 이미지가 있으면 그대로 저장해 바뀌지 않게 한다.
            const shown = firstRenderPicks?.chatId === target.id ? firstRenderPicks.files.get(key) : undefined;
            map[key] = shown === '' || d.files.includes(shown) ? shown : pickRandom(d.files);
            rolled.push(key);
        }
        if (firstRenderPicks?.chatId === target.id) firstRenderPicks = null;
        if (!rolled.length || !sameChat(target, currentChatTarget())) return;
        replaceChatMap(map);
        // 첫 메시지가 기본 이미지로 보이는 시간을 줄이려고 저장 왕복보다 먼저 표시한다.
        refresh();
        try { await saveCurrentMetadata(target); } catch (error) {
            if (sameChat(target, currentChatTarget())) { replaceChatMap(previous); refresh(); }
            throw error;
        }
        rolled.forEach(notifyChanged);
    });
}

// 랜덤 후보를 미리 받아 두어 새 채팅에서 뽑힌 이미지가 바로 보이게 한다.
const preloaded = new Map();
function preloadRandom() {
    for (const key of currentChatKeys()) {
        const d = cardData(key);
        if (!d?.random) continue;
        for (const file of d.files) {
            const url = imgUrl(key, file);
            if (preloaded.has(url) || isBroken(url)) continue;
            if (preloaded.size >= 100) preloaded.delete(preloaded.keys().next().value);
            const img = new Image();
            img.decoding = 'async';
            img.src = url;
            preloaded.set(url, img);
        }
    }
}

const readAsDataUrl = (file) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = rej;
    r.readAsDataURL(file);
});

const loadImage = (src) => new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = src;
});

function drawStep(source, sx, sy, sw, sh, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
    return canvas;
}

/**
 * 크롭 영역을 투명도를 보존한 PNG Base64로 만든다.
 * 본체 기본 아바타처럼 크기 조정을 켠 경우 512×768을 채우도록 가운데 기준으로 맞춰 줄인다.
 */
function encodeImage(img, crop, resize) {
    let x = crop?.x || 0;
    let y = crop?.y || 0;
    let w = crop?.width || img.naturalWidth;
    let h = crop?.height || img.naturalHeight;
    let targetW = Math.round(w);
    let targetH = Math.round(h);
    if (resize) {
        const scale = Math.max(AVATAR_WIDTH / w, AVATAR_HEIGHT / h);
        x += (w - AVATAR_WIDTH / scale) / 2;
        y += (h - AVATAR_HEIGHT / scale) / 2;
        w = AVATAR_WIDTH / scale;
        h = AVATAR_HEIGHT / scale;
        targetW = AVATAR_WIDTH;
        targetH = AVATAR_HEIGHT;
    }
    // 한 번에 크게 줄이면 픽셀을 건너뛰어 테두리가 거칠어지므로 절반씩 나눠 줄인다.
    let source = img;
    while (w / 2 >= targetW && h / 2 >= targetH) {
        const nextW = Math.round(w / 2);
        const nextH = Math.round(h / 2);
        source = drawStep(source, x, y, w, h, nextW, nextH);
        x = 0;
        y = 0;
        w = nextW;
        h = nextH;
    }
    return drawStep(source, x, y, w, h, targetW, targetH).toDataURL('image/png').split(',')[1];
}

let picking = null;

function pickFile() {
    return new Promise((res) => {
        const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
        const state = { focused: false, cancel: () => finish(null) };
        const onFocus = () => { state.focused = true; };
        const finish = file => {
            if (picking !== state) return;
            picking = null;
            window.removeEventListener('focus', onFocus);
            input.remove();
            res(file);
        };
        picking = state;
        input.hidden = true;
        input.onchange = () => finish(input.files?.[0] ?? null);
        input.oncancel = () => finish(null);
        document.body.append(input);
        window.addEventListener('focus', onFocus);
        input.click();
    });
}

/** 업로드할 PNG Base64를 만든다. 크롭 창이 사용자 입력을 기다리므로 저장 큐 밖에서 실행한다. */
async function prepareImage(file) {
    if (file.size > MAX_FILE_BYTES) throw new Error(TOO_LARGE);
    const dataUrl = await readAsDataUrl(file);
    const img = await loadImage(dataUrl).catch(() => { throw new Error('이미지를 읽을 수 없습니다.'); });
    const resize = !ctx().powerUserSettings.never_resize_avatars;
    if (!resize && img.naturalWidth * img.naturalHeight > MAX_PIXELS) throw new Error(TOO_LARGE);

    let crop;
    if (resize) {
        const { Popup, POPUP_TYPE } = ctx();
        const dlg = new Popup('이미지 자르기', POPUP_TYPE.CROP, '', { cropImage: dataUrl });
        if (!await dlg.show()) return null;
        crop = dlg.cropData;
    }
    return encodeImage(img, crop, resize);
}

let uploading = false;

/** 파일 선택창을 연다. 이미 열린 선택창이 남아 있으면 null. */
function pickImageFile() {
    if (picking) {
        // 취소 이벤트를 보내지 않는 브라우저는 선택창이 닫혀도 대기가 남으므로, 포커스가 돌아온 뒤 다시 누르면 새로 연다.
        if (!picking.focused) return Promise.resolve(null);
        picking.cancel();
    }
    // 파일 선택은 클릭 처리 안에서 바로 열어야 브라우저가 막지 않는다.
    return pickFile();
}

/** 크롭 후 저장한다. 저장한 파일명, 크롭을 취소하면 null을 돌려주고 실패하면 throw. */
async function uploadImage(key, file) {
    if (uploading) throw new Error('다른 이미지를 올리는 중입니다.');
    uploading = true;
    try {
        const image = await prepareImage(file);
        return image ? await mutate(() => saveImage(key, image)) : null;
    } finally {
        uploading = false;
    }
}

async function addImage(key) {
    if (uploading) return;
    try {
        const file = await pickImageFile();
        if (file) await uploadImage(key, file);
    } catch (error) {
        console.error('[Multi Avatar] 업로드 실패', error);
        toastr.error(error.message || '이미지 업로드에 실패했습니다.');
    }
}

async function saveImage(key, image) {
    await loadLibrary(key);
    if (!isPersona(key) && charIndex(key) < 0) throw new Error('캐릭터가 삭제되었습니다.');
    const d = cardData(key) ?? { files: [], list: null };
    const dir = d.files.length ? safeDecode(dirOf(key))
        : `multi-avatar_${isPersona(key) ? 'persona_' : ''}${safeName(avatarFile(key).replace(/\.[^.]+$/, ''))}`;
    assertPathPart(dir);
    const base = safeName(dir).replace(/\./g, '_');

    const res = await fetch('/api/images/upload', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({
            image,
            format: 'png',
            // 삭제 후 같은 경로를 재사용하면 브라우저가 이전 크롭 이미지를 보여줄 수 있다.
            filename: `${base}_add1_${ctx().uuidv4()}`,
            ch_name: dir,
        }),
    });
    if (!res.ok) throw new Error('이미지 업로드에 실패했습니다.');

    const uploadedPath = (await res.json()).path;
    const path = typeof uploadedPath === 'string'
        ? uploadedPath.replace(/^\/(?=user\/images\/)/, '').split('/').map(safeDecode) : null;
    if (path?.length !== 4 || path[0] !== 'user' || path[1] !== 'images'
        || !validPathPart(path[2]) || !validPathPart(path[3])) throw new Error('업로드 경로가 올바르지 않습니다.');
    const saved = path[3];
    rememberOwned(path[2], [saved], key);
    await saveLocalSettings();
    const latest = cardData(key) ?? { files: [], list: null };
    if (latest.files.length && safeDecode(imageDir(key, latest)) !== path[2]) throw new Error('이미지 폴더가 변경되었습니다. 다시 시도해 주세요.');
    await writeCard(key, { ...latest, dir: path[2], files: [...latest.files, saved] });
    renderStrip();
    refresh();
    return saved;
}

/** 삭제했으면 true, 취소했거나 없는 파일이면 false. */
async function deleteImage(key, file, { confirm = true } = {}) {
    if (confirm && !await ctx().Popup.show.confirm('이미지 삭제', `${escapeHtml(file)} 을(를) 삭제할까요?`)) return false;

    return mutate(async () => {
        await loadLibrary(key);
        const d = cardData(key);
        if (!d?.files.includes(file)) return false;
        const dir = imageDir(key, d);
        adoptLegacyImages(key, d);

        const files = (d.files ?? []).filter(f => f !== file);
        await writeCard(key, files.length ? {
            ...d,
            files,
            list: d.list === file ? null : d.list,
        } : undefined);

        if (chatOverride(key) === file) {
            const map = { ...ctx().chatMetadata[KEY] };
            for (const previousKey of chatKeys(key)) delete map[previousKey];
            replaceChatMap(map);
            await saveCurrentMetadata(currentChatTarget());
        }
        await saveLocalSettings();
        await deleteUnreferencedImages(dir, [file], new Set([key]));
        brokenImages.clear();

        renderStrip();
        refresh();
        return true;
    });
}

/** 폴더의 지정한 파일만 삭제한다. */
async function deleteFolder(dir, files) {
    assertPathPart(dir);
    for (const file of files ?? []) assertPathPart(file);
    const allowed = new Set(ownedImages().filter(record => sameDir(record.dir, dir)).flatMap(record => record.files));
    const deleted = new Set();
    let preserved = 0;
    try {
        for (const f of files ?? []) {
            if (!allowed.has(f)) { preserved++; continue; }
            const response = await fetch('/api/images/delete', {
                method: 'POST',
                headers: ctx().getRequestHeaders(),
                body: JSON.stringify({ path: `${IMG_ROOT}/${dir}/${f}` }),
            });
            if (!response.ok && response.status !== 404) throw new Error(`이미지 삭제 실패: ${f}`);
            deleted.add(f);
        }
    } finally {
        const settings = ctx().extensionSettings[KEY];
        if (deleted.size && settings?.owned) {
            settings.owned = ownedImages().map(record => sameDir(record.dir, dir)
                ? { ...record, files: record.files.filter(file => !deleted.has(file)) } : record).filter(record => record.files.length);
            if (!settings.owned.length) delete settings.owned;
            if (!Object.keys(settings).length) delete ctx().extensionSettings[KEY];
            ctx().saveSettingsDebounced();
        }
        if (preserved) toastr.warning(`생성 기록을 확인할 수 없는 이미지 ${preserved}개는 보존했습니다.`, 'Multi Avatar');
    }
    return preserved;
}

function assertPathPart(value) {
    if (typeof value !== 'string' || !value || value === '.' || value === '..'
        || /[\\/\u0000-\u001f<>:"|?*]/.test(value) || /[. ]$/.test(value)) {
        throw new Error('추가 이미지 경로가 올바르지 않습니다.');
    }
}

const deletedCharacters = new WeakSet();

/**
 * PNG 재불러오기로 공유된 파일은 다른 카드나 페르소나가 사용하는 동안 보존한다.
 * shallow 카드를 모두 받는 것은 전체 정리에서만 한다. 단건 삭제는 저장된 index로 충분하다.
 */
async function referenceIndex(excludedKeys, { loadShallow = false } = {}) {
    if (loadShallow) {
        const pending = ctx().characters.filter(ch => ch?.shallow && !deletedCharacters.has(ch) && !excludedKeys.has(ch.avatar));
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
            while (next < pending.length) await loadLibrary(pending[next++].avatar);
        }));
    }
    const referenced = new Map();
    const collect = (key, data) => {
        if (excludedKeys.has(key) || !data?.files?.length) return;
        const dir = safeDecode(imageDir(key, data));
        if (!referenced.has(dir)) referenced.set(dir, new Set());
        for (const file of data.files) referenced.get(dir).add(file);
    };
    for (const ch of ctx().characters) {
        if (ch?.avatar && !deletedCharacters.has(ch)) collect(ch.avatar, cardData(ch.avatar));
    }
    for (const [file, data] of Object.entries(ctx().extensionSettings[KEY]?.personas ?? {})) collect(personaKey(file), sanitizeCard(data));
    return referenced;
}

async function deleteUnreferencedImages(dir, files, excludedKeys, references) {
    if (!files?.length) return;
    references ??= await referenceIndex(excludedKeys);
    return deleteFolder(dir, files.filter(file => !references.get(safeDecode(dir))?.has(file)));
}

/** 캐릭터 카드에 등록된 추가 이미지를 삭제한다. */
function deleteCardImages(char, excludedKeys = new Set([char.avatar])) {
    const d = deletedLibraries.get(char) ?? cardData(char.avatar) ?? sanitizeCard(char?.data?.extensions?.[KEY]);
    if (!d?.files?.length) return Promise.resolve();
    adoptLegacyImages(char.avatar, d);
    return deleteUnreferencedImages(imageDir(char.avatar, d), d.files, excludedKeys);
}

async function deletePersonaImages(file, excludedKeys = new Set([personaKey(file)])) {
    const key = personaKey(file);
    const data = cardData(key);
    const dir = imageDir(key, data);
    adoptLegacyImages(key, data);
    await writeCard(key, undefined);
    if (data?.files?.length) await deleteUnreferencedImages(dir, data.files, excludedKeys);
}

async function purgeCards() {
    const c = ctx();
    if (typeof c.constants?.unset !== 'string') throw new Error('카드 데이터 삭제 API를 사용할 수 없습니다.');
    const expected = c.characters.filter(ch => cardData(ch.avatar) !== null).map(ch => ch.avatar);
    const result = await c.writeExtensionFieldBulk([], KEY, c.constants.unset);
    if (!result || result.failed?.length || expected.some(avatar => !result.updated?.includes(avatar))) {
        throw new Error('일부 캐릭터 카드 데이터를 삭제하지 못했습니다.');
    }
}

/** 채팅 헤더에서 선택한 종류의 이미지 설정만 제거한다. */
function stripMeta(chat, scope = 'all') {
    const meta = Array.isArray(chat) && chat[0]?.chat_metadata;
    if (!meta || !(KEY in meta)) return false;
    if (scope === 'all') {
        delete meta[KEY];
        return true;
    }
    let changed = false;
    for (const key of Object.keys(meta[KEY] ?? {})) {
        if (isPersona(key) !== (scope === 'persona')) continue;
        delete meta[KEY][key];
        changed = true;
    }
    if (changed && !Object.keys(meta[KEY]).length) delete meta[KEY];
    return changed;
}

// 정리 중 요청 실패를 호출자에게 전달한다.
async function cleanupRequest(url, body, fetcher = fetch) {
    const response = await fetcher(url, {
        method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`정리 요청 실패: ${url} (${response.status})`);
    return response.json().catch(() => null);
}

/** 선택한 종류의 이미지, 설정, 채팅 선택 정보를 정리한다. */
async function purgeAll(log, scope = 'all') {
    return mutate(async () => {
        const c = ctx();
        if (isGenerating()) throw new Error('응답 생성이 끝난 뒤 정리해 주세요.');
        if (scope !== 'persona' && typeof c.constants?.unset !== 'string') {
            throw new Error('카드 데이터 삭제 API를 사용할 수 없습니다.');
        }
        const dialog = document.createElement?.('dialog');
        if (dialog) {
            dialog.className = 'ma-progress';
            dialog.setAttribute('aria-label', '추가 이미지 정리');
            dialog.setAttribute('aria-live', 'polite');
            dialog.addEventListener('cancel', event => event.preventDefault());
            document.body.append(dialog);
            dialog.showModal();
        }
        const report = message => { log(message); if (dialog) dialog.textContent = message; };
        try {
            if (scope !== 'persona') await referenceIndex(new Set(), { loadShallow: true });
            const chars = ctx().characters ?? [];
            const excludedKeys = new Set([
                ...(scope !== 'persona' ? chars.map(ch => ch.avatar) : []),
                ...(scope !== 'character' ? Object.keys(c.extensionSettings[KEY]?.personas ?? {}).map(personaKey) : []),
            ]);

            const plans = new Map();
            const changed = new Set();
            const plan = (key, data) => {
                if (!data?.files.length) return;
                changed.add(key);
                adoptLegacyImages(key, data);
                const dir = safeDecode(imageDir(key, data));
                plans.set(dir, new Set([...(plans.get(dir) ?? []), ...data.files]));
            };
            if (scope !== 'persona') for (const ch of chars) plan(ch.avatar, cardData(ch.avatar));
            if (scope !== 'character') for (const [file, data] of Object.entries(c.extensionSettings[KEY]?.personas ?? {})) plan(personaKey(file), sanitizeCard(data));
            for (const record of ownedImages()) {
                if (scope !== 'all' && record.kind !== scope) continue;
                const dir = safeDecode(record.dir);
                plans.set(dir, new Set([...(plans.get(dir) ?? []), ...record.files]));
            }
            const references = await referenceIndex(excludedKeys, { loadShallow: true });
            report('이미지 설정 저장 중...');
            if (scope !== 'persona') {
                await purgeCards();
                for (const ch of chars) libraries.delete(ch.avatar);
            }
            const settings = c.extensionSettings[KEY];
            const previousPersonas = structuredClone(settings?.personas ?? null);
            if (settings) {
                if (scope !== 'character') delete settings.personas;
                if (scope !== 'persona') delete settings.renamed;
                if (settings.index) {
                    for (const key of Object.keys(settings.index)) if (excludedKeys.has(key)) delete settings.index[key];
                    if (!Object.keys(settings.index).length) delete settings.index;
                }
                if (!Object.keys(settings).length) delete c.extensionSettings[KEY];
            }
            try { await saveLocalSettings(); } catch (error) {
                if (scope !== 'character' && previousPersonas) {
                    (c.extensionSettings[KEY] ??= {}).personas = previousPersonas;
                }
                throw error;
            }

            // 본체 정리 훅은 5초 뒤 새로고침하므로, 채팅 수에 비례해 오래 걸리는 채팅 정리보다 파일 삭제를 먼저 끝낸다.
            report('이미지 파일 삭제 중...');
            let preserved = 0;
            for (const [dir, files] of plans) preserved += await deleteUnreferencedImages(dir, [...files], excludedKeys, references) ?? 0;
            await saveLocalSettings();
            brokenImages.clear();

            let done = 0;
            for (const ch of chars) {
                report(`채팅 정리 중... (${++done}/${chars.length})`);
                const list = await cleanupRequest('/api/characters/chats', { avatar_url: ch.avatar, simple: true });
                if (!Array.isArray(list)) continue;

                for (const { file_id } of list) {
                    await cleanStoredChat({ group: false, avatar: ch.avatar, id: file_id }, scope);
                }
            }

            report('그룹 채팅 정리 중...');
            const groups = await cleanupRequest('/api/groups/all', {}) ?? [];
            for (const g of groups) {
                for (const id of g?.chats ?? []) {
                    await cleanStoredChat({ group: true, id }, scope);
                }
            }

            const current = { chat_metadata: { [KEY]: { ...(ctx().chatMetadata?.[KEY] ?? {}) } } };
            const chatKeysBefore = Object.keys(current.chat_metadata[KEY]);
            if (stripMeta([current], scope)) {
                for (const key of chatKeysBefore) if (!Object.hasOwn(current.chat_metadata[KEY] ?? {}, key)) changed.add(key);
                replaceChatMap(current.chat_metadata[KEY] ?? {});
                await saveCurrentMetadata(currentChatTarget());
            }
            closePicker();
            changed.forEach(key => notifyChanged(key));

            const completed = scope === 'all' ? '모든 데이터 정리가 완료되었습니다.'
                : `${scope === 'persona' ? '페르소나' : '캐릭터'} 추가 이미지와 관련 설정 정리가 완료되었습니다.`;
            report(completed + (preserved ? ` 생성 기록을 확인할 수 없는 파일 ${preserved}개는 보존했습니다.` : ''));
        } finally { dialog?.close(); dialog?.remove(); }
    });
}

async function cleanStoredChat(target, scope) {
    return withChatLock(async () => {
        // 열린 채팅은 디스크 사본 대신 현재 메시지를 사용하는 본체 저장 경로로 처리한다.
        if (sameChat(target, currentChatTarget())) return;
        const fetcher = originalFetchForCleanup ?? fetch;
        const body = chatBody(target);
        const chat = await cleanupRequest(chatGet(target), body, fetcher);
        const snapshot = JSON.stringify(chat);
        if (!stripMeta(chat, scope)) return;
        const latest = await cleanupRequest(chatGet(target), body, fetcher);
        if (sameChat(target, currentChatTarget()) || JSON.stringify(latest) !== snapshot) {
            throw new Error('정리 중 채팅 내용이 변경되었습니다. 다시 시도해 주세요.');
        }
        const url = target.group ? '/api/chats/group/save' : '/api/chats/save';
        await cleanupRequest(url, { ...body, chat }, fetcher);
    });
}

/** 확장 삭제 시에도 채팅 선택 정보를 포함해 동일하게 정리한다. */
export async function cleanUp() {
    await purgeAll(() => {});
    importGuardCleanup?.();
}

async function runExtensionAction(button) {
    const buttons = button.closest('.extension_block').querySelectorAll('.btn_clean, .btn_delete');
    buttons.forEach(item => item.disabled = true);
    try {
        const c = ctx();
        const deleting = button.classList.contains('btn_delete');
        let cleanup = true;
        if (deleting) {
            const popup = new c.Popup('멀티 아바타 확장을 삭제하시겠습니까?', c.POPUP_TYPE.CONFIRM, '', {
                customInputs: [{ id: 'extension_delete_cleanup', label: '확장 데이터도 정리', defaultState: false }],
            });
            if (await popup.show() !== c.POPUP_RESULT.AFFIRMATIVE) return;
            cleanup = Boolean(popup.inputResults.get('extension_delete_cleanup'));
        } else if (!await c.Popup.show.confirm('확장 데이터 정리', '멀티 아바타의 추가 이미지와 설정을 영구 삭제합니다. 계속하시겠습니까?')) {
            return;
        }

        // 본체의 정리 훅은 5초 뒤 대기를 끝내므로 UI에서는 정리가 끝난 다음 삭제·새로고침한다.
        if (cleanup) await cleanUp();
        if (deleting) await deleteExtension(button.dataset.name, false);
        else location.reload();
    } catch (error) {
        console.error('[Multi Avatar] 확장 정리 실패', error);
        toastr.error('정리를 완료하지 못했습니다. 확장 삭제와 새로고침을 중단했습니다. 다시 시도해 주세요.', 'Multi Avatar');
        refresh(); renderStrip();
    } finally {
        buttons.forEach(item => item.disabled = false);
    }
}

/** purgeAll이 지울 대상과 같은 기준으로 센다. shallow 카드는 저장된 index를 쓴다. */
function countImages(scope) {
    const files = new Set();
    const add = (dir, list) => { for (const file of list) files.add(`${safeDecode(dir)}/${file}`); };
    if (scope !== 'persona') {
        for (const ch of ctx().characters ?? []) {
            const data = ch?.avatar && cardData(ch.avatar);
            if (data?.files.length) add(imageDir(ch.avatar, data), data.files);
        }
    }
    if (scope !== 'character') {
        for (const [file, raw] of Object.entries(ctx().extensionSettings[KEY]?.personas ?? {})) {
            const data = sanitizeCard(raw);
            if (data?.files.length) add(imageDir(personaKey(file), data), data.files);
        }
    }
    for (const record of ownedImages()) if (scope === 'all' || record.kind === scope) add(record.dir, record.files);
    return files.size;
}

function addSettings() {
    const html = `
    <div class="multi-avatar-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Multi Avatar</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <small><strong>추가 이미지를 제거</strong>합니다. 되돌릴 수 없습니다.</small>
                <div class="flex-container">
                    <button type="button" class="menu_button menu_button_icon" id="ma_purge">
                        <i class="fa-solid fa-broom"></i><span>모든 데이터</span>
                    </button>
                    <button type="button" class="menu_button menu_button_icon" id="ma_purge_persona">
                        <i class="fa-solid fa-user"></i><span>페르소나</span>
                    </button>
                    <button type="button" class="menu_button menu_button_icon" id="ma_purge_character">
                        <i class="fa-solid fa-address-card"></i><span>캐릭터</span>
                    </button>
                </div>
                <div id="ma_purge_status" class="ma-status"></div>
            </div>
        </div>
    </div>`;
    document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', html);

    const actions = [
        ['ma_purge', 'all', '모든 데이터 정리', '전체'],
        ['ma_purge_persona', 'persona', '페르소나 이미지 정리', '모든 페르소나의'],
        ['ma_purge_character', 'character', '캐릭터 이미지 정리', '모든 캐릭터의'],
    ];
    for (const [id, scope, title, target] of actions) document.getElementById(id).onclick = async () => {
        const total = countImages(scope);
        const buttons = actions.map(([buttonId]) => document.getElementById(buttonId));
        const status = document.getElementById('ma_purge_status');
        buttons.forEach(button => button.disabled = true);
        try {
            const ok = await ctx().Popup.show.confirm(title,
                `${target} 추가 이미지 [${total}장]과 설정이 <b>영구 삭제</b>됩니다.`
                + '<br>원본 프로필 이미지는 유지됩니다.'
                + (scope === 'all' ? '' : `<br>${scope === 'persona' ? '캐릭터' : '페르소나'}는 삭제되지 않습니다.`)
                + '<br>되돌릴 수 없습니다.');
            if (!ok) return;
            await purgeAll(msg => status.textContent = msg, scope);
        } catch (e) {
            console.error('[Multi Avatar] 정리 실패', e);
            status.textContent = '정리 중 오류가 발생했습니다. 일부 항목만 정리되었을 수 있습니다. 콘솔을 확인하세요.';
        } finally {
            brokenImages.clear();
            refresh();
            renderStrip();
            buttons.forEach(button => button.disabled = false);
        }
    };
}

function addImageDrawer(anchor, prefix) {
    anchor?.insertAdjacentHTML('afterend', `
        <div id="${prefix}_drawer" class="inline-drawer flex-container flexFlowColumn flexNoGap" style="display:none">
            <div class="inline-drawer-toggle inline-drawer-header padding0 gap5px standoutHeader">
                <div class="title_restorable flexGap5 wide100p">
                    <span class="flex1">추가 이미지<span id="${prefix}_count" class="ma-count"></span></span>
                </div>
                <div class="flex-container widthFitContent">
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down interactable"></div>
                </div>
            </div>
            <div class="inline-drawer-content">
                <div id="${prefix}_strip" class="ma-strip"></div>
            </div>
        </div>`);
}

/*
 * 다른 확장용 공개 함수. key는 캐릭터 아바타 파일명, 페르소나는 personaKey(파일명).
 * 저장은 UI와 같은 함수를 거치므로 화면 갱신·정리 기록·저장 순서가 그대로 지켜진다.
 */
function assertKey(key) {
    if (typeof key !== 'string' || !key) throw new Error('key가 올바르지 않습니다.');
    if (isPersona(key)) {
        if (!Object.hasOwn(ctx().powerUserSettings.personas ?? {}, avatarFile(key))) throw new Error('없는 페르소나입니다.');
    } else if (charIndex(key) < 0) throw new Error('없는 캐릭터입니다.');
}

async function apiImages(key) {
    assertKey(key);
    await loadLibrary(key);
    return cardData(key);
}

function exposeApi() {
    globalThis.MultiAvatar = Object.freeze({
        version: 1,
        events: Object.freeze({ CHANGED: CHANGED_EVENT }),
        personaKey,
        async getImages(key) {
            const d = await apiImages(key);
            return {
                original: originalUrl(key),
                list: d?.list ?? null,
                random: !!d?.random,
                files: (d?.files ?? []).map(file => ({ file, url: imgUrl(key, file) })),
            };
        },
        async getCurrentImage(key, mode = 'chat') {
            if (mode !== 'chat' && mode !== 'list') throw new Error("mode는 'chat' 또는 'list'입니다.");
            await apiImages(key);
            const file = resolve(key, mode);
            return file ? imgUrl(key, file) : originalUrl(key);
        },
        async pickAndAdd(key) {
            assertKey(key);
            if (uploading) throw new Error('다른 이미지를 올리는 중입니다.');
            const file = await pickImageFile();
            return file ? uploadImage(key, file) : null;
        },
        async addImage(key, file) {
            assertKey(key);
            if (!(file instanceof Blob)) throw new Error('File 또는 Blob을 넘겨 주세요.');
            return uploadImage(key, file);
        },
        async deleteImage(key, file, options) {
            assertKey(key);
            return deleteImage(key, file, options ?? {});
        },
        async setListImage(key, file) {
            assertKey(key);
            return setListImage(key, file || null);
        },
        async setChatImage(key, file) {
            const d = await apiImages(key);
            if (!currentChatTarget()) throw new Error('열린 채팅이 없습니다.');
            // 페르소나는 한 채팅에서 여러 개를 쓸 수 있어 멤버 확인은 캐릭터만 한다.
            if (!isPersona(key) && !currentChatKeys().includes(key)) throw new Error('현재 채팅에 없는 캐릭터입니다.');
            if (file && !d?.files.includes(file)) throw new Error('없는 이미지입니다.');
            return setChatOverride(key, file ?? undefined);
        },
        async setRandom(key, on) {
            assertKey(key);
            return setRandom(key, !!on);
        },
    });
}

jQuery(async () => {
    const { eventSource, event_types } = ctx();

    // 꺼진 확장도 본체 정리 훅이 모듈을 불러오면 이 코드가 실행되므로 UI와 감시를 설치하지 않는다.
    if (ctx().extensionSettings.disabledExtensions?.includes(`third-party/${EXTENSION_NAME}`)) return;

    if (typeof ctx().writeExtensionFieldBulk !== 'function' || typeof ctx().updateChatMetadata !== 'function'
        || typeof ctx().constants?.unset !== 'string') {
        toastr.error('Multi Avatar에 필요한 API가 없습니다. SillyTavern을 업데이트해 주세요.');
        return;
    }

    installImportGuard();
    document.addEventListener('click', e => {
        const button = e.target.closest?.('.extensions_info .extension_block .btn_clean, .extensions_info .extension_block .btn_delete');
        if (!button || button.dataset.name?.split('/').at(-1) !== EXTENSION_NAME) return;
        // 관리자가 아니면 전역 확장 삭제는 본체가 막고 안내하므로 가로채지 않는다.
        const isGlobal = Object.entries(extensionTypes).some(([id, type]) => id.endsWith(`/${EXTENSION_NAME}`) && type === 'global');
        if (button.classList.contains('btn_delete') && isGlobal && !isAdmin()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!button.disabled) void runExtensionAction(button);
    }, true);
    if (ctx().characters.length) pruneLibraries();
    addSettings();
    addImageDrawer(document.getElementById('avatar_div'), 'ma');
    addImageDrawer(document.querySelector('.persona_management_global_settings'), 'ma_persona');

    // 미리보기 src 변경으로 캐릭터 전환을 감지한다.
    const preview = document.getElementById('avatar_load_preview');
    if (preview) {
        new MutationObserver(() => {
            renderStrip();
            swap(document.getElementById('avatar_div'), 'list');
        }).observe(preview, { attributes: true, attributeFilter: ['src'] });
    }

    eventSource.on(event_types.CHARACTER_PAGE_LOADED, () => {
        pruneLibraries();
        swap(document.getElementById('rm_print_characters_block'), 'list');
    });
    for (const e of [event_types.CHAT_CHANGED, event_types.CHARACTER_MESSAGE_RENDERED,
        event_types.USER_MESSAGE_RENDERED, event_types.MESSAGE_SWIPED, event_types.MESSAGE_UPDATED]) {
        eventSource.on(e, (messageId) => {
            if (e === event_types.CHAT_CHANGED) {
                closePicker();
                onRandomChatChanged();
            }
            const chat = document.getElementById('chat');
            // 메시지 단위 이벤트는 해당 메시지만 갱신해 긴 채팅에서 전체를 다시 훑지 않는다.
            const id = Number(messageId);
            const mes = e !== event_types.CHAT_CHANGED && messageId !== null && messageId !== '' && Number.isInteger(id)
                ? chat?.querySelector(`.mes[mesid="${id}"]`) : null;
            withScanContext(() => {
                swap(mes ?? chat, 'chat');
                syncMesButtons(mes ?? chat);
            });
        });
    }
    for (const event of [event_types.CHAT_CREATED, event_types.GROUP_CHAT_CREATED]) {
        if (event) eventSource.on(event, onRandomChatCreated);
    }
    eventSource.on(event_types.MESSAGE_RECEIVED, markFreshGroupChat);
    eventSource.on(event_types.CHAT_LOADED, onRandomChatLoaded);
    eventSource.on(event_types.CHARACTER_EDITED, () => {
        const key = panelKey();
        if (key) libraries.delete(key);
        refresh(); renderStrip();
    });
    for (const event of [event_types.PERSONA_CHANGED, event_types.PERSONA_CREATED,
        event_types.PERSONA_UPDATED, event_types.PERSONA_RENAMED]) {
        if (event) eventSource.on(event, () => { closePicker(); refresh(); renderStrip(); });
    }
    if (event_types.PERSONA_DELETED) eventSource.on(event_types.PERSONA_DELETED, async ({ avatarId }) => {
        await handleAction(() => mutate(() => deletePersonaImages(avatarId)));
        if (chatOverride(personaKey(avatarId)) !== undefined) await handleAction(() => setChatOverride(personaKey(avatarId), undefined));
        brokenImages.clear();
        closePicker();
        refresh();
        renderStrip();
    });

    eventSource.on(event_types.CHARACTER_DELETED, async ({ character }) => {
        // 본체는 일괄 삭제가 끝날 때 배열을 갱신하므로 이미 삭제된 객체는 참조 검사에서 제외한다.
        deletedCharacters.add(character);
        await handleAction(() => mutate(async () => {
            await deleteCardImages(character);
            libraries.delete(character.avatar);
            const index = ctx().extensionSettings[KEY]?.index;
            if (index) delete index[character.avatar];
            ctx().saveSettingsDebounced();
        }));
    });

    eventSource.on(event_types.CHARACTER_DUPLICATED, async ({ newAvatar }) => {
        await handleAction(() => mutate(async () => {
            await ctx().getCharacters();
            await writeCard(newAvatar, undefined);
        }));
    });

    // 구버전 데이터는 이름 변경 전 키를 폴더명으로 보존한다.
    eventSource.on(event_types.CHARACTER_RENAMED, async (oldAvatar, newAvatar) => {
        await handleAction(() => mutate(async () => {
            resetMarks();
            const d = await loadLibrary(oldAvatar);
            if (d?.files?.length) {
                adoptLegacyImages(oldAvatar, d);
                const data = cardPayload({ ...d, dir: imageDir(oldAvatar, d) });
                const result = await ctx().writeExtensionFieldBulk([newAvatar], KEY, data);
                if (!result?.updated?.includes(newAvatar)) throw new Error('이름 변경 후 이미지 설정을 저장하지 못했습니다.');
                cacheLibrary(newAvatar, data);
            }
            libraries.delete(oldAvatar);
            const settings = ctx().extensionSettings[KEY] ??= {};
            if (settings?.index) delete settings.index[oldAvatar];
            // 추가 이미지가 없어도 과거 채팅의 원본 고정 선택을 이전 이름으로 읽는다.
            const renamed = settings.renamed ??= {};
            for (const key of Object.keys(renamed)) if (renamed[key] === oldAvatar) renamed[key] = newAvatar;
            delete renamed[newAvatar];
            renamed[oldAvatar] = newAvatar;
            await saveLocalSettings();
            notifyChanged(newAvatar, { previousKey: oldAvatar });
        }));
    });

    // 이벤트를 놓치는 렌더 경로를 보완한다.
    for (const [id, mode] of [['rm_print_characters_block', 'list'], ['user_avatar_block', 'list'], ['chat', 'chat']]) {
        const el = document.getElementById(id);
        if (!el) continue;
        new MutationObserver((records) => {
            for (const r of records) {
                for (const node of r.addedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE) continue;
                    swap(node, mode);
                    if (mode === 'chat') syncMesButtons(node);
                }
            }
            if (id === 'user_avatar_block') renderStrip();
        }).observe(el, { childList: true, subtree: id === 'user_avatar_block' });
    }

    // 스와이프는 기존 메시지를 제자리에서 다시 그려 아바타 src만 원본으로 되돌리므로, 생성이 끝나기 전에 바로 교체한다.
    const chatEl = document.getElementById('chat');
    if (chatEl) {
        new MutationObserver((records) => {
            const targets = new Set();
            for (const r of records) {
                // 확장이 직접 적용한 추가 이미지는 다시 훑지 않는다.
                if (sameUrl(r.target.getAttribute?.('src'), r.target.dataset?.maApplied)) continue;
                const mes = r.target.matches?.('.avatar img') && r.target.closest('.mes');
                if (mes) targets.add(mes);
            }
            if (!targets.size) return;
            withScanContext(() => {
                for (const mes of targets) {
                    swap(mes, 'chat');
                    syncMesButtons(mes);
                }
            });
        }).observe(chatEl, { subtree: true, attributes: true, attributeFilter: ['src'] });
    }

    document.addEventListener('click', (e) => {
        const btn = e.target.closest?.('.ma-btn');
        if (btn) return openPicker(btn, btn.dataset.maKey);
        if (!e.target.closest?.('.ma-picker')) closePicker();
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closePicker(); });
    document.addEventListener('scroll', e => { if (picker && !picker.contains(e.target)) closePicker(); }, true);
    window.addEventListener('resize', () => closePicker());

    // 실리태번이 만든 확대창의 추가 이미지 경로를 바로잡는다.
    document.addEventListener('click', (e) => {
        const img = e.target.closest?.('#chat .mes .avatar')?.querySelector('img');
        const src = img?.getAttribute('src');
        if (!src || !img.dataset.maKey || sameUrl(src, img.dataset.maOrig)) return;

        const charname = src.substring(src.lastIndexOf('=') + 1).replace('.png', '');
        for (const z of document.querySelectorAll('body > .zoomed_avatar')) {
            if (z.getAttribute('forChar') !== charname) continue;
            const zi = z.querySelector('img');
            if (!zi) continue;
            zi.src = src;
            zi.dataset.izoomifyUrl = src;
            const container = z.querySelector('.zoomed_avatar_container');
            if (container?.classList.contains('izoomify-in')) {
                // 확대 플러그인은 초기화 시 주소를 저장하므로 기존 리스너를 해제한 뒤 다시 초기화한다.
                jQuery(container).off('.izoomify izoomify.destroy').izoomify();
            }
        }
    });

    exposeApi();
    refresh();
    renderStrip();
});
