// ==UserScript==
// @name         WishReaper - Steam Wishlist Cleaner
// @namespace    local.wishreaper
// @version      0.7.4
// @downloadURL  https://gist.githubusercontent.com/NoahBK/555e821c91b5cdc4fa1a9b3cf5f6f1ce/raw/WishReaper.user.js
// @updateURL    https://gist.githubusercontent.com/NoahBK/555e821c91b5cdc4fa1a9b3cf5f6f1ce/raw/WishReaper.user.js
// @description  Audit the complete Steam wishlist against your owned and playable Steam Families games before removing selected entries.
// @match        https://store.steampowered.com/wishlist/id/Noah_BK*
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const PROFILE_PATH = '/wishlist/id/Noah_BK';
  const PANEL_ID = 'wishreaper-panel';
  const LIMIT = 50000;

  function validAppId(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 && n <= 4294967295 ? n : null;
  }


  const STEAM_ID64_BASE = 76561197960265728n;

  function normalizeSteamId(value) {
    const text = String(value ?? '').trim();
    return /^\\d{17}$/.test(text) ? text : '';
  }

  function accountIdToSteamId(value) {
    const text = String(value ?? '').trim();
    if (!/^\\d{1,10}$/.test(text)) return '';
    const accountId = BigInt(text);
    if (accountId <= 0n || accountId > 0xffffffffn) return '';
    return (STEAM_ID64_BASE + accountId).toString();
  }

  function resolveSteamId(sources = {}) {
    const directIds = [
      ...(Array.isArray(sources.directIds) ? sources.directIds : []),
      sources.steamId,
      sources.globalSteamId,
      sources.userInfoSteamId,
      sources.userConfigSteamId
    ];
    for (const value of directIds) {
      const steamId = normalizeSteamId(value);
      if (steamId) return steamId;
    }

    const accountIds = [
      ...(Array.isArray(sources.accountIds) ? sources.accountIds : []),
      sources.accountId,
      sources.globalAccountId,
      sources.userInfoAccountId,
      sources.userConfigAccountId
    ];
    for (const value of accountIds) {
      const steamId = accountIdToSteamId(value);
      if (steamId) return steamId;
    }

    const cookie = String(sources.cookie || '');
    const cookieMatch = cookie.match(/(?:^|;\\s*)steamLoginSecure=([^;]+)/i);
    if (cookieMatch) {
      try {
        const value = decodeURIComponent(cookieMatch[1]).split('||')[0];
        const steamId = normalizeSteamId(value);
        if (steamId) return steamId;
      } catch (_) {
        // Malformed cookie values are ignored; no cookie is modified or stored.
      }
    }

    const html = String(sources.html || '');
    const htmlMatch = html.match(/g_steamID\\s*=\\s*["']?(\\d{17})["']?/i);
    if (htmlMatch) return normalizeSteamId(htmlMatch[1]);

    return '';
  }

  function concatBytes(...parts) {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    const output = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
    }
    return output;
  }

  function utf8Encode(value) {
    const escaped = encodeURIComponent(String(value));
    const output = [];
    for (let i = 0; i < escaped.length; i++) {
      if (escaped[i] === '%') {
        output.push(parseInt(escaped.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        output.push(escaped.charCodeAt(i));
      }
    }
    return Uint8Array.from(output);
  }

  function utf8Decode(bytes) {
    let escaped = '';
    for (const byte of bytes) escaped += '%' + byte.toString(16).padStart(2, '0');
    return decodeURIComponent(escaped);
  }

  function encodeVarint(value) {
    let n = BigInt(value);
    if (n < 0n) n = BigInt.asUintN(64, n);
    const output = [];
    while (n > 0x7fn) {
      output.push(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    output.push(Number(n));
    return Uint8Array.from(output);
  }

  function encodeProtoUint(fieldNumber, value) {
    return concatBytes(encodeVarint((BigInt(fieldNumber) << 3n) | 0n), encodeVarint(value));
  }

  function encodeProtoBool(fieldNumber, value) {
    return encodeProtoUint(fieldNumber, value ? 1 : 0);
  }

  function encodeProtoFixed64(fieldNumber, value) {
    let n = BigInt(value);
    if (n < 0n || n > 0xffffffffffffffffn) throw new Error('Invalid fixed64 value.');
    const raw = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      raw[i] = Number(n & 0xffn);
      n >>= 8n;
    }
    return concatBytes(encodeVarint((BigInt(fieldNumber) << 3n) | 1n), raw);
  }

  function encodeProtoBytes(fieldNumber, value) {
    return concatBytes(
      encodeVarint((BigInt(fieldNumber) << 3n) | 2n),
      encodeVarint(value.length),
      value
    );
  }

  function encodeProtoString(fieldNumber, value) {
    return encodeProtoBytes(fieldNumber, utf8Encode(value));
  }

  function readProtoVarint(bytes, state) {
    let value = 0n;
    for (let index = 0; index < 10; index++) {
      if (state.offset >= bytes.length) throw new Error('Steam returned a truncated Protobuf message.');
      const byte = bytes[state.offset++];
      value |= BigInt(byte & 0x7f) << BigInt(index * 7);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error('Steam returned an invalid Protobuf varint.');
  }

  function parseProtoFields(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    const state = { offset: 0 };
    const fields = [];
    while (state.offset < bytes.length) {
      const tag = readProtoVarint(bytes, state);
      const number = Number(tag >> 3n);
      const wireType = Number(tag & 7n);
      if (!number) throw new Error('Steam returned an invalid Protobuf field number.');
      if (wireType === 0) {
        fields.push({ number, wireType, value: readProtoVarint(bytes, state) });
      } else if (wireType === 1 || wireType === 5) {
        const size = wireType === 1 ? 8 : 4;
        if (state.offset + size > bytes.length) throw new Error('Steam returned a truncated Protobuf field.');
        fields.push({ number, wireType, value: bytes.slice(state.offset, state.offset + size) });
        state.offset += size;
      } else if (wireType === 2) {
        const length = Number(readProtoVarint(bytes, state));
        if (!Number.isSafeInteger(length) || length < 0 || state.offset + length > bytes.length) {
          throw new Error('Steam returned an invalid Protobuf field length.');
        }
        fields.push({ number, wireType, value: bytes.slice(state.offset, state.offset + length) });
        state.offset += length;
      } else {
        throw new Error('Steam returned an unsupported Protobuf wire type.');
      }
    }
    return fields;
  }

  function firstProtoVarint(fields, number) {
    return fields.find(field => field.number === number && field.wireType === 0)?.value;
  }

  function protoFixed64ToString(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length !== 8) {
      throw new Error('Steam returned an invalid fixed64 SteamID.');
    }
    let value = 0n;
    for (let index = 7; index >= 0; index--) value = (value << 8n) | BigInt(bytes[index]);
    return value.toString();
  }

  function parseWishlistResponse(bytes) {
    const fields = parseProtoFields(bytes);
    const ids = new Set();
    for (const item of fields.filter(field => field.number === 1 && field.wireType === 2)) {
      const appid = validAppId(Number(firstProtoVarint(parseProtoFields(item.value), 1)));
      if (!appid) throw new Error('Steam returned a wishlist item with an invalid AppID.');
      if (ids.has(appid)) throw new Error('Steam returned duplicate wishlist AppIDs.');
      ids.add(appid);
    }
    return ids;
  }

  function parseWishlistCountResponse(bytes) {
    const count = firstProtoVarint(parseProtoFields(bytes), 1);
    if (count === undefined || count > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Steam returned an invalid wishlist item count.');
    }
    return Number(count);
  }

  function parseFamilyGroupForUserResponse(bytes) {
    const fields = parseProtoFields(bytes);
    const familyGroupId = firstProtoVarint(fields, 1) || 0n;
    const notMember = Boolean(firstProtoVarint(fields, 2) || 0n);
    return { familyGroupId: familyGroupId.toString(), notMember };
  }

  function parseSharedLibraryAppsResponse(bytes) {
    const fields = parseProtoFields(bytes);
    return fields
      .filter(field => field.number === 1 && field.wireType === 2)
      .map(field => {
        const appFields = parseProtoFields(field.value);
        const appid = Number(firstProtoVarint(appFields, 1) || 0n);
        const owners = appFields
          .filter(item => item.number === 2 && item.wireType === 1)
          .map(item => protoFixed64ToString(item.value));
        const nameBytes = appFields.find(item => item.number === 6 && item.wireType === 2)?.value;
        const reason = firstProtoVarint(appFields, 10) || 0n;
        if (!validAppId(appid)) throw new Error('Steam Families returned an invalid AppID.');
        return {
          appid,
          owner_steamids: owners,
          name: nameBytes ? utf8Decode(nameBytes) : '',
          exclude_reason: Number(BigInt.asIntN(32, reason))
        };
      });
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  function parseAppIds(value) {
    const text = Array.isArray(value) ? value.join('\n') : String(value || '');
    const ids = new Set();
    const tokens = text.match(/https?:\/\/[^\s,;]+|(?:^|[\s,;])\d+(?=$|[\s,;])/g) || [];
    for (const token of tokens) {
      const urlId = token.match(/\/app\/(\d+)(?:[/?#]|$)/i)?.[1];
      const rawId = urlId || (/^\d+$/.test(token.trim()) ? token.trim() : null);
      const id = validAppId(rawId);
      if (id) ids.add(id);
    }
    return [...ids].sort((a, b) => a - b);
  }

  function parseWishlist(data) {
    if (!data || !data.response || !Array.isArray(data.response.items)) {
      throw new Error('Steam returned an unexpected wishlist response. No removals are allowed.');
    }
    const ids = data.response.items.map(item => validAppId(item && item.appid));
    if (ids.some(id => !id)) throw new Error('A wishlist entry had an invalid AppID.');
    if (new Set(ids).size !== ids.length) throw new Error('Wishlist response contained duplicate AppIDs.');
    return new Set(ids);
  }

  function indexFamily(apps, steamId) {
    if (!Array.isArray(apps)) throw new Error('Steam returned an unexpected Steam Families response.');
    const map = new Map();
    for (const app of apps) {
      const id = validAppId(app && app.appid);
      if (!id) throw new Error('The Steam Families response contained an invalid AppID.');
      const owners = Array.isArray(app.owner_steamids) ? app.owner_steamids.map(String) : [];
      const existing = map.get(id) || { appId: id, name: '', owned: false, family: false, excluded: [], unknownOwner: false };
      existing.name = String(app.name || existing.name || '');
      const reason = Number(app.exclude_reason || 0);
      if (owners.includes(String(steamId))) existing.owned = true;
      if (owners.some(owner => owner !== String(steamId)) && reason === 0) existing.family = true;
      if (owners.length === 0 && reason === 0) existing.unknownOwner = true;
      if (reason !== 0) existing.excluded.push(reason);
      map.set(id, existing);
    }
    return map;
  }

  function classify(appId, wishlist, family) {
    if (!wishlist.has(appId)) return 'Not on wishlist';
    const app = family.get(appId);
    if (!app) return 'Not returned by Steam Families';
    if (app.owned && app.family) return 'Owned and family access';
    if (app.owned) return 'Owned';
    if (app.family) return 'Family access';
    if (app.excluded.length) return 'Family copy excluded (reason ' + [...new Set(app.excluded)].join(', ') + ')';
    return 'Ownership not confirmed';
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { validAppId, normalizeSteamId, accountIdToSteamId, resolveSteamId, parseAppIds, indexFamily, classify, concatBytes, utf8Encode, utf8Decode, encodeVarint, encodeProtoUint, encodeProtoBool, encodeProtoFixed64, encodeProtoBytes, encodeProtoString, parseProtoFields, parseWishlistResponse, parseWishlistCountResponse, parseFamilyGroupForUserResponse, parseSharedLibraryAppsResponse, protoFixed64ToString, bytesToBase64 };
    return;
  }

  if (location.pathname.replace(/\/$/, '') !== PROFILE_PATH || !document.body || document.getElementById(PANEL_ID)) return;

  const steamPage = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  let current = null;
  let busy = false;
  const selected = new Set();

  function parseConfigObject(raw) {
    try {
      const value = JSON.parse(raw || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch (_) {
      return {};
    }
  }

  function getSteamId() {
    const configElements = [
      ...document.querySelectorAll('#application_config, #webui_config')
    ];
    const userInfoObjects = [];
    const storeConfigObjects = [];

    for (const element of configElements) {
      userInfoObjects.push(parseConfigObject(element.getAttribute('data-userinfo')));
      storeConfigObjects.push(parseConfigObject(element.getAttribute('data-store_user_config')));
    }

    const ssr = parseConfigObject(document.querySelector('#valve-ssr-data')?.textContent);
    const globalUserConfig = steamPage.UserConfig || steamPage.g_UserConfig || {};
    const ssrUserConfig = ssr.UserConfig || ssr.userConfig || {};

    let globalSteamId = '';
    let globalAccountId = '';
    try {
      globalSteamId = steamPage.g_steamID || '';
      globalAccountId = steamPage.g_AccountID || '';
    } catch (_) {
      // Page globals may be unavailable in an isolated userscript context.
    }

    const directIds = [
      globalSteamId,
      globalUserConfig.steamid,
      ssrUserConfig.steamid,
      ...userInfoObjects.map(value => value.steamid),
      ...storeConfigObjects.map(value => value.steamid)
    ];
    const accountIds = [
      globalAccountId,
      globalUserConfig.accountid,
      ssrUserConfig.accountid,
      ...userInfoObjects.map(value => value.accountid),
      ...storeConfigObjects.map(value => value.accountid)
    ];

    const steamId = resolveSteamId({
      directIds,
      accountIds,
      cookie: document.cookie,
      html: document.documentElement?.innerHTML || ''
    });

    if (!steamId) {
      throw new Error(
        'WishReaper could not identify the signed-in Steam account. Steam did not expose a usable SteamID64 or AccountID in its page configuration, page globals, or readable login cookie. ' +
        'Make sure this Firefox tab is signed in at store.steampowered.com, then reload the wishlist. No Steam API request or wishlist change was made.'
      );
    }
    return steamId;
  }

  function safeResponsePath(value) {
    const match = String(value || '').match(/^(https?:\/\/[^/?#]+)(\/[^?#]*)?/i);
    return match ? match[1] + (match[2] || '/') : '';
  }

  async function readUmResponse(response, endpoint, label) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const result = response.headers.get('x-eresult');
    const errorMessage = response.headers.get('x-error_message') || '';
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const finalPath = safeResponsePath(response.url);
    const expectedPath = safeResponsePath(endpoint);
    const preview = String.fromCharCode(...bytes.subarray(0, Math.min(bytes.length, 96))).trimStart();
    const html = contentType.includes('text/html') || /^<(?:!doctype\s+html|html|head|body)\b/i.test(preview);

    if (!response.ok) {
      throw new Error(label + ' failed with HTTP ' + response.status + '. Reload Steam while signed in and try again.');
    }
    if (response.redirected || (finalPath && expectedPath && finalPath !== expectedPath) || html) {
      throw new Error(label + ' returned an HTML page or redirect instead of Steam Protobuf data. Steam may have ended the Store session. Reload the Steam Store page while signed in, then scan again.');
    }
    if (!result) {
      throw new Error(label + ' did not include Steam’s X-EResult response header. The endpoint may have changed or the response was intercepted. No wishlist changes were made.');
    }
    if (result !== '1') {
      throw new Error(label + ' was rejected by Steam (EResult ' + result + (errorMessage ? ': ' + errorMessage : '') + '). No wishlist changes were made.');
    }
    return bytes;
  }

  async function umGet(service, method, requestBytes, label) {
    const url = new URL('/um/' + service + '/' + method + '/', location.origin);
    url.searchParams.set('input_protobuf_encoded', bytesToBase64(requestBytes));
    const response = await fetch(url.href, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/octet-stream' }
    });
    return readUmResponse(response, url.href, label);
  }

  async function umPost(service, method, requestBytes, label) {
    const url = new URL('/um/' + service + '/' + method + '/', location.origin);
    const response = await fetch(url.href, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        Accept: 'application/octet-stream',
        'Content-Type': 'application/octet-stream'
      },
      body: requestBytes
    });
    return readUmResponse(response, url.href, label);
  }

  function loadedTitles() {
    const titles = new Map();
    const rows = document.querySelectorAll('#wishlist_ctn .wishlist_row, #wishlist_ctn [id^="game_"]');
    for (const row of rows) {
      const anchor = row.querySelector('a[href*="/app/"]');
      const id = validAppId(anchor?.href.match(/\/app\/(\d+)/)?.[1] || row.id.match(/^game_(\d+)/)?.[1]);
      if (!id) continue;
      titles.set(id, row.querySelector('.title')?.textContent?.trim() || anchor?.textContent?.trim() || '');
    }
    return titles;
  }

  async function getWishlist(steamId) {
    const request = encodeProtoFixed64(1, steamId);
    const wishlistBytes = await umGet('Wishlist', 'GetWishlist', request, 'Steam wishlist lookup');
    const ids = parseWishlistResponse(wishlistBytes);

    const countBytes = await umGet('Wishlist', 'GetWishlistItemCount', request, 'Steam wishlist count check');
    const expected = parseWishlistCountResponse(countBytes);
    if (ids.size !== expected) {
      throw new Error('Wishlist incomplete: Steam returned ' + ids.size + ' items but reported ' + expected + '. No removals are allowed.');
    }
    return ids;
  }

  async function getFamily(steamId) {
    const membershipRequest = concatBytes(
      encodeProtoUint(1, BigInt(steamId)),
      encodeProtoBool(2, true)
    );
    const membershipBytes = await umGet(
      'FamilyGroups', 'GetFamilyGroupForUser', membershipRequest, 'Steam Family membership lookup'
    );
    const membership = parseFamilyGroupForUserResponse(membershipBytes);
    if (membership.notMember || !/^[1-9]\d*$/.test(membership.familyGroupId)) {
      throw new Error('Steam did not return an active Steam Family for this account.');
    }

    const sharedLibraryRequest = concatBytes(
      encodeProtoFixed64(1, membership.familyGroupId),
      encodeProtoBool(2, true),
      encodeProtoBool(3, true),
      encodeProtoString(5, 'english'),
      encodeProtoUint(6, LIMIT),
      encodeProtoBool(7, true),
      encodeProtoFixed64(8, steamId)
    );
    const appsBytes = await umGet(
      'FamilyGroups', 'GetSharedLibraryApps', sharedLibraryRequest, 'Steam Families shared-library lookup'
    );
    const apps = parseSharedLibraryAppsResponse(appsBytes);
    if (apps.length >= LIMIT) {
      throw new Error('Steam Families reached the requested app limit. The result may be incomplete, so no removals are allowed.');
    }
    return apps;
  }

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = String(text);
    return el;
  }

  const style = element('style');
  style.textContent = '#wishreaper-panel{position:fixed;right:18px;bottom:18px;z-index:2147483647;width:min(560px,calc(100vw - 36px));max-height:85vh;overflow:auto;background:#172737;color:#dfeaf3;font:13px/1.45 Arial,sans-serif;border:1px solid #47718c;border-radius:12px;box-shadow:0 12px 45px #0009;padding:14px;box-sizing:border-box}#wishreaper-panel *{box-sizing:border-box}#wishreaper-panel h3{font-size:18px;margin:0 0 6px;color:#fff}#wishreaper-panel p{margin:7px 0}#wishreaper-panel button{background:#305978;color:white;border:1px solid #6086a4;border-radius:6px;padding:7px 10px;cursor:pointer;margin:3px 4px 3px 0}#wishreaper-panel button:disabled{opacity:.4;cursor:not-allowed}#wishreaper-panel input,#wishreaper-panel textarea{background:#0c1b29;color:white;border:1px solid #668097;border-radius:5px;padding:5px}#wishreaper-panel textarea{width:100%;min-height:46px}#wishreaper-panel .wr-row{display:flex;align-items:center;gap:8px;padding:7px 0;border-top:1px solid #344e63}#wishreaper-panel .wr-row label{flex:1}#wishreaper-panel a{color:#89ccfa}#wishreaper-panel .wr-muted{color:#a7bdca}#wishreaper-panel .wr-error{color:#ffa7a7;white-space:pre-wrap}';
  document.head.appendChild(style);

  const panel = element('section');
  panel.id = PANEL_ID;
  const title = element('h3', '', 'WishReaper 0.7.4');
  const summary = element('p', 'wr-muted', 'Nothing is removed without your selection and confirmation.');
  const actions = element('div');
  const scanButton = element('button', '', 'Scan complete wishlist');
  const closeButton = element('button', '', 'Hide');
  actions.append(scanButton, closeButton);
  const status = element('p', 'wr-muted', 'Ready.');
  const diagnostics = element('div');
  const diagnosisLabel = element('p', '', 'Diagnose an AppID (optional):');
  const diagnosisInput = element('input');
  diagnosisInput.placeholder = 'AppID';
  diagnosisInput.setAttribute('aria-label', 'Diagnose Steam AppID');
  const diagnoseButton = element('button', '', 'Diagnose');
  const diagnosisResult = element('p', 'wr-muted', 'Scan first to enable diagnostics.');
  diagnostics.append(diagnosisLabel, diagnosisInput, diagnoseButton, diagnosisResult);
  const manualLabel = element('p', '', 'Optional manual AppIDs or Steam app links (unverified matches):');
  const manualInput = element('textarea');
  manualInput.placeholder = 'One AppID or Steam store link per line';
  const manualButton = element('button', '', 'Add manual entries to preview');
  const list = element('div');
  const selectionActions = element('div');
  const chooseOwned = element('button', '', 'Select owned');
  const chooseFamily = element('button', '', 'Select family');
  const clearButton = element('button', '', 'Clear selection');
  const removeButton = element('button', '', 'Remove selected (0)');
  removeButton.disabled = true;
  selectionActions.append(chooseOwned, chooseFamily, clearButton, removeButton);
  selectionActions.hidden = true;
  panel.append(title, summary, actions, status, diagnostics, manualLabel, manualInput, manualButton, selectionActions, list);
  document.body.appendChild(panel);

  function message(value, error) {
    status.textContent = value;
    status.className = error ? 'wr-error' : 'wr-muted';
  }

  function nameFor(id) {
    return current?.titles.get(id) || current?.family.get(id)?.name || 'AppID ' + id;
  }

  function diagnostic(id) {
    if (!current) return 'Run a scan first.';
    if (!id) return 'Enter an AppID to inspect an individual game.';
    const result = classify(id, current.wishlist, current.family);
    const owners = current.family.get(id);
    return nameFor(id) + ' (' + id + '): ' + result +
      (owners ? ' | Owners reported: ' + (owners.owned ? 'you' : 'not you') +
        ', family available: ' + (owners.family ? 'yes' : 'no') : '') + '.';
  }

  function draw() {
    list.replaceChildren();
    if (!current) return;
    const candidates = [...current.items.values()].sort((a, b) => a.title.localeCompare(b.title));
    summary.textContent = current.wishlist.size + ' wishlist items, ' + current.family.size +
      ' family-library AppIDs, ' + candidates.length + ' matches or manual entries. Only explicitly selected items can be removed.';
    selectionActions.hidden = candidates.length === 0;
    removeButton.disabled = busy || selected.size === 0;
    removeButton.textContent = 'Remove selected (' + selected.size + ')';
    for (const item of candidates) {
      const row = element('div', 'wr-row');
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(item.appId);
      checkbox.disabled = busy;
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(item.appId); else selected.delete(item.appId);
        removeButton.disabled = busy || !selected.size;
        removeButton.textContent = 'Remove selected (' + selected.size + ')';
      });
      const label = element('label');
      const link = element('a', '', item.title);
      link.href = 'https://store.steampowered.com/app/' + item.appId + '/';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      label.append(link, element('div', 'wr-muted', 'AppID ' + item.appId + ' | ' + item.reason));
      row.append(checkbox, label);
      list.appendChild(row);
    }
  }

  function addMatches(ids) {
    for (const id of ids) {
      if (!current.wishlist.has(id)) continue;
      const reason = classify(id, current.wishlist, current.family);
      if (reason !== 'Owned' && reason !== 'Family access' && reason !== 'Owned and family access') continue;
      current.items.set(id, { appId: id, title: nameFor(id), reason });
    }
  }

  async function scan() {
    if (busy) return;
    busy = true;
    current = null;
    selected.clear();
    list.replaceChildren();
    selectionActions.hidden = true;
    scanButton.disabled = true;
    manualButton.disabled = true;
    message('Loading account, entire wishlist, and Steam Families library...');
    try {
      const steamId = getSteamId();
      const wishlist = await getWishlist(steamId);
      const titles = loadedTitles();
      // A mismatch may indicate a different wishlist owner or stale page state.
      if ([...titles.keys()].some(id => !wishlist.has(id))) {
        throw new Error('Visible wishlist entries do not match the signed-in account. No removals allowed.');
      }
      // Page rows are labels only; Steam's API is the authoritative complete list.
      const apps = await getFamily(steamId);
      const family = indexFamily(apps, steamId);
      current = { steamId, wishlist, titles, family, items: new Map() };
      addMatches(wishlist);
      draw();
      diagnosisResult.textContent = diagnostic(validAppId(diagnosisInput.value));
      message('Scan complete. Review results before selecting any removals.');
    } catch (error) {
      message(error.message || 'Scan failed. No removals are allowed.', true);
      summary.textContent = 'Scan incomplete. No changes made.';
    } finally {
      busy = false;
      scanButton.disabled = false;
      manualButton.disabled = false;
      draw();
    }
  }

  function addManual() {
    if (!current || busy) return message('Complete a scan before adding manual entries.', true);
    for (const id of parseAppIds(manualInput.value)) {
      if (current.wishlist.has(id) && !current.items.has(id)) {
        current.items.set(id, { appId: id, title: nameFor(id), reason: 'Manual selection: access NOT verified' });
      }
    }
    draw();
  }

  async function removeFromWishlist(id) {
    const request = encodeProtoUint(1, id);
    await umPost('Wishlist', 'RemoveFromWishlist', request, 'Steam wishlist removal for AppID ' + id);
  }

  async function removeSelected() {
    if (!current || busy || !selected.size) return;
    const items = [...selected].map(id => current.items.get(id)).filter(Boolean);
    const sample = items.slice(0, 20).map(item => item.title + ' (' + item.appId + ')').join('\n');
    if (!confirm('Remove ' + items.length + ' selected wishlist entries?\n\n' + sample +
      (items.length > 20 ? '\n...and ' + (items.length - 20) + ' more.' : '') +
      '\n\nFamily sharing can end. Unverified manual entries were not checked against library ownership.')) return;
    busy = true;
    scanButton.disabled = true;
    manualButton.disabled = true;
    removeButton.disabled = true;
    const accepted = [];
    const failed = [];
    try {
      const activeSteamId = getSteamId();
      if (activeSteamId !== current.steamId) throw new Error('Steam account changed since scan.');
      const before = await getWishlist(current.steamId);
      if (items.some(item => !before.has(item.appId))) throw new Error('Wishlist changed since scan. Scan again.');
      for (const item of items) {
        try {
          await removeFromWishlist(item.appId);
          accepted.push(item.appId);
        } catch (error) {
          failed.push(item.appId + ': ' + error.message);
        }
        message('Removal requests processed: ' + (accepted.length + failed.length) + ' of ' + items.length + '.');
      }
      const remaining = await getWishlist(current.steamId);
      const verified = accepted.filter(id => !remaining.has(id));
      const stillPresent = accepted.filter(id => remaining.has(id));
      if (stillPresent.length) failed.push('Steam still lists these AppIDs: ' + stillPresent.join(', '));
      message(verified.length + ' confirmed removed, ' + failed.length + ' issue(s).' +
        (failed.length ? '\n' + failed.join('\n') : ''), Boolean(failed.length));
    } catch (error) {
      message('Stopped: ' + error.message + '. No further removal requests will be sent.', true);
    } finally {
      // A new scan is mandatory after any removal attempt.
      busy = false;
      current = null;
      selected.clear();
      scanButton.disabled = false;
      manualButton.disabled = false;
      selectionActions.hidden = true;
      list.replaceChildren();
      summary.textContent = 'Scan again to refresh Steam data before another removal.';
    }
  }

  scanButton.addEventListener('click', scan);
  diagnoseButton.addEventListener('click', () => { diagnosisResult.textContent = diagnostic(validAppId(diagnosisInput.value)); });
  manualButton.addEventListener('click', addManual);
  chooseOwned.addEventListener('click', () => { if (!current || busy) return; for (const item of current.items.values()) if (item.reason.includes('Owned')) selected.add(item.appId); draw(); });
  chooseFamily.addEventListener('click', () => { if (!current || busy) return; for (const item of current.items.values()) if (item.reason.includes('Family') || item.reason.includes('family access')) selected.add(item.appId); draw(); });
  clearButton.addEventListener('click', () => { if (busy) return; selected.clear(); draw(); });
  removeButton.addEventListener('click', removeSelected);
  closeButton.addEventListener('click', () => { panel.hidden = !panel.hidden; if (panel.hidden) { panel.hidden = false; panel.style.display = 'none'; const reopen = element('button', '', 'WishReaper'); reopen.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483647;padding:10px 15px;background:#305978;color:#fff;border-radius:8px;border:1px solid #6086a4;cursor:pointer'; reopen.addEventListener('click', () => { reopen.remove(); panel.style.display = ''; }); document.body.appendChild(reopen); } });
})();
