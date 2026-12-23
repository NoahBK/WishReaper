'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  validAppId,
  normalizeSteamId,
  accountIdToSteamId,
  resolveSteamId,
  parseAppIds,
  indexFamily,
  classify,
  concatBytes,
  encodeVarint,
  encodeProtoUint,
  encodeProtoBool,
  encodeProtoFixed64,
  encodeProtoBytes,
  encodeProtoString,
  parseProtoFields,
  parseWishlistResponse,
  parseWishlistCountResponse,
  parseFamilyGroupForUserResponse,
  parseSharedLibraryAppsResponse,
  protoFixed64ToString
} = require('../WishReaper.user.js');

const me = '76561198000000001';
const sibling = '76561198000000002';

function wishlistMessage(...appids) {
  return concatBytes(...appids.map(appid => encodeProtoBytes(1, encodeProtoUint(1, appid))));
}

function sharedApp({ appid, owners = [], name = '', excludeReason = 0 }) {
  return concatBytes(
    encodeProtoUint(1, appid),
    ...owners.map(owner => encodeProtoFixed64(2, owner)),
    ...(name ? [encodeProtoString(6, name)] : []),
    ...(excludeReason ? [encodeProtoUint(10, excludeReason)] : [])
  );
}

function sharedLibraryMessage(...apps) {
  return concatBytes(...apps.map(app => encodeProtoBytes(1, app)));
}

test('AppIDs must be positive uint32 values', () => {
  assert.equal(validAppId('3669870'), 3669870);
  assert.equal(validAppId('0'), null);
  assert.equal(validAppId('4294967296'), null);
  assert.equal(validAppId('not-a-number'), null);
});

test('manual entries parse store links and numeric AppIDs once', () => {
  assert.deepEqual(
    parseAppIds('https://store.steampowered.com/app/3669870/CONTROL_Resonant/ 123,123'),
    [123, 3669870]
  );
});

test('Protobuf varints encode and decode multi-byte values', () => {
  const encoded = encodeProtoUint(1, 3669870);
  const decoded = parseProtoFields(encoded);
  assert.equal(decoded[0].number, 1);
  assert.equal(decoded[0].wireType, 0);
  assert.equal(Number(decoded[0].value), 3669870);
  assert.equal(encodeVarint(0n).length, 1);
});

test('fixed64 encoding preserves a full 64-bit SteamID without Number precision loss', () => {
  const fields = parseProtoFields(encodeProtoFixed64(1, me));
  assert.equal(fields[0].wireType, 1);
  assert.equal(protoFixed64ToString(fields[0].value), me);
});

test('wishlist Protobuf response returns every AppID, including offscreen games', () => {
  const wishlist = parseWishlistResponse(wishlistMessage(3669870, 123, 555));
  assert.equal(wishlist.size, 3);
  assert.equal(wishlist.has(3669870), true);
  assert.equal(wishlist.has(123), true);
});

test('empty wishlist is valid and malformed or duplicate items are rejected', () => {
  assert.equal(parseWishlistResponse(new Uint8Array()).size, 0);
  assert.throws(() => parseWishlistResponse(encodeProtoBytes(1, encodeProtoString(1, 'bad'))), /invalid AppID/);
  assert.throws(() => parseWishlistResponse(wishlistMessage(123, 123)), /duplicate/);
  assert.throws(() => parseProtoFields(Uint8Array.from([0x0a, 0x05, 0x01])), /invalid Protobuf field length/);
});

test('wishlist count Protobuf response is decoded', () => {
  assert.equal(parseWishlistCountResponse(encodeProtoUint(1, 3)), 3);
  assert.throws(() => parseWishlistCountResponse(new Uint8Array()), /invalid wishlist item count/);
});

test('family group lookup decodes the uint64 group ID and membership flag', () => {
  const response = concatBytes(
    encodeProtoUint(1, 19245997),
    encodeProtoBool(2, false)
  );
  assert.deepEqual(parseFamilyGroupForUserResponse(response), {
    familyGroupId: '19245997',
    notMember: false
  });
  assert.deepEqual(parseFamilyGroupForUserResponse(encodeProtoBool(2, true)), {
    familyGroupId: '0',
    notMember: true
  });
});

test('shared library response decodes app IDs, owner SteamIDs, names and exclusion reasons', () => {
  const response = sharedLibraryMessage(
    sharedApp({ appid: 3669870, owners: [sibling], name: 'CONTROL Resonant' }),
    sharedApp({ appid: 555, owners: [sibling], name: 'Excluded Game', excludeReason: 3 })
  );
  const apps = parseSharedLibraryAppsResponse(response);
  assert.equal(apps[0].appid, 3669870);
  assert.deepEqual(apps[0].owner_steamids, [sibling]);
  assert.equal(apps[0].name, 'CONTROL Resonant');
  assert.equal(apps[0].exclude_reason, 0);
  assert.equal(apps[1].exclude_reason, 3);
});

test('owned, family, excluded and missing matches are not confused', () => {
  const wishlist = parseWishlistResponse(wishlistMessage(3669870, 123, 555));
  const family = indexFamily([
    { appid: 3669870, name: 'CONTROL Resonant', owner_steamids: [sibling], exclude_reason: 0 },
    { appid: 123, owner_steamids: [me], exclude_reason: 2 },
    { appid: 555, owner_steamids: [sibling], exclude_reason: 3 }
  ], me);
  assert.equal(classify(3669870, wishlist, family), 'Family access');
  assert.equal(classify(123, wishlist, family), 'Owned');
  assert.match(classify(555, wishlist, family), /excluded/);
  assert.equal(classify(777, wishlist, family), 'Not on wishlist');
  assert.equal(classify(777, new Set([777]), family), 'Not returned by Steam Families');
});

test('multiple family owners preserve eligible access', () => {
  const family = indexFamily([
    { appid: 3669870, owner_steamids: [sibling], exclude_reason: 2 },
    { appid: 3669870, owner_steamids: [me, sibling], exclude_reason: 0 }
  ], me);
  assert.equal(classify(3669870, new Set([3669870]), family), 'Owned and family access');
});

test('unknown ownership cannot silently qualify a game for removal', () => {
  const family = indexFamily([{ appid: 3669870, name: 'CONTROL Resonant', exclude_reason: 0 }], me);
  assert.equal(classify(3669870, new Set([3669870]), family), 'Ownership not confirmed');
});

test('Steam UM APIs replace the obsolete webapi_token endpoint', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'WishReaper.user.js'), 'utf8');
  assert.match(script, /umGet\s*\(\s*'FamilyGroups',\s*'GetFamilyGroupForUser'/);
  assert.match(script, /umGet\s*\(\s*'FamilyGroups',\s*'GetSharedLibraryApps'/);
  assert.match(script, /umGet\s*\(\s*'Wishlist',\s*'GetWishlist'/);
  assert.match(script, /umPost\s*\(\s*'Wishlist',\s*'RemoveFromWishlist'/);
  assert.match(script, /credentials:\s*'same-origin'/);
  assert.doesNotMatch(script, /ajaxgetasyncconfig|webapi_token|GM_xmlhttpRequest|api\.steampowered\.com/);
  assert.doesNotMatch(script, /\.json\(\)/);
});
test('diagnostic field remains empty and matching is automatic', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'WishReaper.user.js'), 'utf8');
  assert.doesNotMatch(script, /TARGET_APPID|diagnosisInput\.value\s*=/);
  assert.match(script, /addMatches\(wishlist\)/);
  assert.match(script, /diagnosisInput\.placeholder\s*=\s*'AppID'/);
});

test('Gist metadata stays on the stable install and update URLs', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'WishReaper.user.js'), 'utf8');
  const gistRaw = 'https://gist.githubusercontent.com/NoahBK/555e821c91b5cdc4fa1a9b3cf5f6f1ce/raw/WishReaper.user.js';
  assert.equal(script.match(/^\/\/ @downloadURL\s+(.+)$/m)[1].trim(), gistRaw);
  assert.equal(script.match(/^\/\/ @updateURL\s+(.+)$/m)[1].trim(), gistRaw);
  assert.match(script, /^\/\/ @version\s+0\.7\.3$/m);
});


test('signed-in SteamID detection accepts a direct 64-bit ID', () => {
  assert.equal(normalizeSteamId('76561198000000001'), '76561198000000001');
  assert.equal(normalizeSteamId('123456'), '');
});

test('signed-in SteamID detection converts a 32-bit AccountID safely', () => {
  const expected = (76561197960265728n + 123456n).toString();
  assert.equal(accountIdToSteamId('123456'), expected);
  assert.equal(accountIdToSteamId(123456), expected);
  assert.equal(accountIdToSteamId('0'), '');
  assert.equal(accountIdToSteamId('4294967296'), '');
});

test('SteamID detection checks page configuration and SSR UserConfig', () => {
  assert.equal(resolveSteamId({
    userInfoSteamId: '76561198000000001'
  }), '76561198000000001');
  assert.equal(resolveSteamId({
    userConfigAccountId: '123456'
  }), (76561197960265728n + 123456n).toString());
});

test('SteamID detection extracts the account ID from steamLoginSecure when readable', () => {
  assert.equal(
    resolveSteamId({ cookie: 'foo=bar; steamLoginSecure=76561198000000001%7C%7Csession-token; other=value' }),
    '76561198000000001'
  );
});

test('SteamID detection falls back to g_steamID embedded in page markup', () => {
  assert.equal(
    resolveSteamId({ html: '<script>var g_steamID = "76561198000000001";</script>' }),
    '76561198000000001'
  );
});

test('SteamID detection does not guess when no valid account identifier exists', () => {
  assert.equal(resolveSteamId({ accountIds: ['0', '4294967296'], cookie: 'sessionid=abc' }), '');
});

test('runtime SteamID reader checks all supported Store identity sources', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'WishReaper.user.js'), 'utf8');
  assert.match(script, /#application_config, #webui_config/);
  assert.match(script, /#valve-ssr-data/);
  assert.match(script, /globalUserConfig\.steamid/);
  assert.match(script, /globalAccountId/);
  assert.match(script, /steamLoginSecure/);
  assert.match(script, /g_steamID/);
  assert.match(script, /WishReaper 0\.7\.4/);
});
