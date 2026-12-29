// === ОБЛАЧНАЯ БАЗА FIREBASE ДЛЯ MIN ===
const FIREBASE_HOST = 'minsk-social-default-rtdb.asia-southeast1';
const FIREBASE_URL = 'https://' + FIREBASE_HOST + '.firebasedatabase.app';
const CLOUD_KEYS = ['min_users', 'min_posts', 'min_pm', 'min_friends', 'min_groups', 'min_feed_items'];

const enc = new TextEncoder();
const dec = new TextDecoder();
const hasSubtle = !!(window.crypto && window.crypto.subtle);

// Храним только в sessionStorage (исчезает при закрытии вкладки, localStorage остаётся чистым)
let users = JSON.parse(sessionStorage.getItem('min_users')) || {};
let posts = []; // посты и лента живут только в памяти, без лимита sessionStorage
sessionStorage.removeItem('min_posts');
sessionStorage.removeItem('min_feed_items');
let sealedEnvelopes = Object.values(JSON.parse(sessionStorage.getItem('min_pm')) || []);
let friendLinks = Object.values(JSON.parse(sessionStorage.getItem('min_friends')) || []);
let groups = JSON.parse(sessionStorage.getItem('min_groups')) || {};

let currentUser = sessionStorage.getItem('min_current_user') || null;
let sessionPrivateKey = null;

// Звук уведомления
let notificationSound = null; // файл загружается только при первом уведомлении
function playNotificationSound() {
  try {
    if (!notificationSound) notificationSound = new Audio('MinNotification.mp3');
    notificationSound.currentTime = 0;
    notificationSound.play().catch(() => {});
  } catch (e) {}
}

// --- ПОСТЫ И ЛЕНТА: каждая запись читается и пишется по отдельности ---
const records = { min_posts: new Map(), min_feed_items: new Map() }; // id -> { dbKey, item, hash }
let heavyReady = false;
let heavyPromise = null;

function heavyList(key) {
  return Array.from(records[key].values(), r => r.item).sort((a, b) => b.id - a.id);
}

function loadHeavy() {
  if (!heavyPromise) {
    heavyPromise = Promise.all(Object.keys(records).map(async key => {
      const res = await fetch(`${FIREBASE_URL}/${key}.json`);
      if (!res.ok) throw new Error('Не удалось загрузить записи');
      for (const [dbKey, item] of Object.entries((await res.json()) || {})) {
        if (item && !records[key].has(item.id)) {
          records[key].set(item.id, { dbKey, item, hash: fallbackHash(JSON.stringify(item)) });
        }
      }
    })).then(() => {
      posts = heavyList('min_posts');
      heavyReady = true;
    }).catch(e => { heavyPromise = null; throw e; });
  }
  return heavyPromise;
}

// Отправляет только новые и изменённые записи. Ничего не удаляет.
async function saveRecords(key, list) {
  for (const item of list) {
    const body = JSON.stringify(item);
    const hash = fallbackHash(body);
    const old = records[key].get(item.id);
    if (old && old.hash === hash) continue;
    const dbKey = old ? old.dbKey : String(item.id);
    const res = await fetch(`${FIREBASE_URL}/${key}/${dbKey}.json`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body
    });
    if (!res.ok) throw new Error('Сервер отклонил запись');
    records[key].set(item.id, { dbKey, item, hash });
  }
}

async function removeRecord(key, id) {
  const rec = records[key].get(id);
  if (!rec) return;
  const res = await fetch(`${FIREBASE_URL}/${key}/${rec.dbKey}.json`, { method: 'DELETE' });
  if (!res.ok) throw new Error('Сервер отклонил удаление');
  records[key].delete(id);
}

// --- СИНХРОНИЗАЦИЯ С FIREBASE ---
async function saveData(key, data) {
  if (records[key]) return saveRecords(key, data);
  if (!data || (typeof data === 'object' && Object.keys(data).length === 0)) return;

  if (CLOUD_KEYS.includes(key)) {
    const method = (key === 'min_users') ? 'PATCH' : 'PUT';
    const res = await fetch(`${FIREBASE_URL}/${key}.json`, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });

    if (!res.ok) {
      throw new Error('Сервер отклонил запись (возможно, юзернейм уже занят)');
    }
  }

  try {
    sessionStorage.setItem(key, JSON.stringify(data));
  } catch (e) {}
}

const cloudEtags = {};
let syncInFlight = null;

// Не запускаем новую синхронизацию, пока не закончилась предыдущая (иначе на медленной сети запросы копятся)
function syncFromCloud(forceFull = false) {
  if (!syncInFlight) syncInFlight = runSync(forceFull).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

async function runSync(forceFull) {
  const changed = new Set();
  const newEnvelopes = [];

  try {
    for (const key of CLOUD_KEYS) {
      if (records[key]) continue; // посты и ленту загружает loadHeavy()

      let url = `${FIREBASE_URL}/${key}.json`;
      if (key === 'min_pm') url += '?orderBy="$key"&limitToLast=20';

      const headers = { 'X-Firebase-ETag': 'true' };
      if (!forceFull && cloudEtags[key] && sessionStorage.getItem(key) !== null) {
        headers['If-None-Match'] = cloudEtags[key];
      }

      const res = await fetch(url, { headers });
      if (res.status === 304 || !res.ok) continue;

      const newEtag = res.headers.get('ETag');
      if (newEtag) cloudEtags[key] = newEtag;

      // Сравниваем как текст: если ничего не изменилось, не разбираем JSON
      const raw = await res.text();
      if (raw === 'null') continue;

      if (key === 'min_pm') {
        // Одна копия сообщений: объект { id: конверт }
        let stored = JSON.parse(sessionStorage.getItem(key)) || {};
        if (Array.isArray(stored)) stored = {};
        let added = false;
        for (const [id, env] of Object.entries(JSON.parse(raw))) {
          if (stored[id]) continue;
          stored[id] = env;
          added = true;
          // своё только что отправленное сообщение уже есть в памяти
          if (!sealedEnvelopes.some(e => e.iv === env.iv)) newEnvelopes.push(env);
        }
        if (!added) continue;
        try { sessionStorage.setItem(key, JSON.stringify(stored)); } catch (e) {}
        sealedEnvelopes = Object.values(stored);
        changed.add(key);
      } else if (sessionStorage.getItem(key) !== raw) {
        const data = JSON.parse(raw);
        try { sessionStorage.setItem(key, raw); } catch (e) {}
        // Обновляем в памяти только то, что действительно изменилось
        if (key === 'min_users') users = data;
        else if (key === 'min_friends') friendLinks = Object.values(data);
        else if (key === 'min_groups') groups = data;
        changed.add(key);
      }
    }

    if (newEnvelopes.length && currentUser && !window._justSentPm && sessionStorage.getItem('min_priv_jwk')) {
      const tags = new Set(newEnvelopes.map(env => env.tag));
      for (const uname of Object.keys(users)) {
        if (uname === currentUser) continue;
        const ch = await getSharedChannelCrypto(uname);
        if (ch && tags.has(ch.blindChannelTag)) {
          playNotificationSound();
          break;
        }
      }
    }
  } catch (e) {}

  return changed.size > 0;
}

setInterval(async () => {
  if (!currentUser || syncInFlight || !sessionStorage.getItem('min_priv_jwk')) return;
  const updated = await syncFromCloud();
  if (updated) {
    if (users[currentUser] && users[currentUser].isBanned && currentUser !== 'min') {
      alert('Ваш аккаунт заблокирован администратором @min.');
      logout();
      return;
    }
    if (typeof window.onCloudSyncUpdate === 'function') {
      window.onCloudSyncUpdate();
    }
  }
}, 3000);


// --- ПРАВА АДМИНИСТРАТОРА (@min) ---
function isAdmin() {
  return currentUser === 'min';
}

if (currentUser && users[currentUser] && users[currentUser].isBanned && currentUser !== 'min') {
  alert('Ваш аккаунт заблокирован администратором @min.');
  sessionStorage.clear();
  window.location.href = 'index.html';
}

async function adminToggleBan(targetUsername) {
  if (!isAdmin() || targetUsername === 'min' || !users[targetUsername]) return;
  users[targetUsername].isBanned = !users[targetUsername].isBanned;
  await saveData('min_users', users);
}

async function adminDeleteUser(targetUsername) {
  if (!isAdmin() || targetUsername === 'min' || !users[targetUsername]) return false;
  if (!confirm(`Точно удалить аккаунт @${targetUsername} и все его записи навсегда?`)) return false;

  await loadHeavy();
  delete users[targetUsername];
  friendLinks = friendLinks.filter(f => f.from !== targetUsername && f.to !== targetUsername);

  for (const key of Object.keys(records)) {
    for (const item of heavyList(key)) {
      if (item.author === targetUsername || item.wallOwner === targetUsername) await removeRecord(key, item.id);
    }
  }
  posts = heavyList('min_posts');

  await saveData('min_users', users);
  await saveData('min_friends', friendLinks);
  return true;
}

// --- ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ БАЙТОВ И BASE64 ---
function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function fallbackHash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(16, '0');
}

function fallbackXorStream(dataBytes, keyStr) {
  const out = new Uint8Array(dataBytes.length);
  let state = 0;
  for (let i = 0; i < keyStr.length; i++) state = (state * 31 + keyStr.charCodeAt(i)) >>> 0;
  for (let i = 0; i < dataBytes.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = dataBytes[i] ^ ((state >>> 16) & 0xff);
  }
  return out;
}

// --- КРИПТОГРАФИЯ (PBKDF2, ECDH, AES-GCM) ---
async function deriveMasterKey(password, saltB64) {
  if (!hasSubtle) {
    let stretch = password + ':' + saltB64;
    for (let i = 0; i < 5000; i++) stretch = fallbackHash(stretch + i);
    return { aesKey: stretch, authHash: fallbackHash('auth:' + stretch) };
  }
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), { name: 'PBKDF2' }, false, ['deriveKey', 'deriveBits']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: b64ToBuf(saltB64), iterations: 100000, hash: 'SHA-256' },
    keyMaterial, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
  );
  const authBits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: b64ToBuf(saltB64), iterations: 100000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return { aesKey, authHash: bufToB64(authBits) };
}

async function generateE2EEKeyPair(masterAesKey) {
  if (!hasSubtle) {
    const privSecret = bufToB64(crypto.getRandomValues(new Uint8Array(32)));
    const pubSecret = fallbackHash('pub:' + privSecret);
    const encPriv = bufToB64(fallbackXorStream(enc.encode(privSecret), masterAesKey));
    sessionStorage.setItem('min_priv_jwk', JSON.stringify({ fallbackPriv: privSecret }));
    return { publicJwk: { fallbackPub: pubSecret }, encryptedPrivateKey: { iv: 'fb', data: encPriv } };
  }
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedPriv = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, masterAesKey, enc.encode(JSON.stringify(privateJwk)));
  sessionStorage.setItem('min_priv_jwk', JSON.stringify(privateJwk));
  return { publicJwk, encryptedPrivateKey: { iv: bufToB64(iv), data: bufToB64(encryptedPriv) } };
}

async function unlockPrivateKey(encryptedPrivObj, masterAesKey) {
  if (!hasSubtle || encryptedPrivObj.iv === 'fb') {
    const decBytes = fallbackXorStream(new Uint8Array(b64ToBuf(encryptedPrivObj.data)), masterAesKey);
    sessionStorage.setItem('min_priv_jwk', JSON.stringify({ fallbackPriv: dec.decode(decBytes) }));
    return;
  }
  const decBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(encryptedPrivObj.iv) }, masterAesKey, b64ToBuf(encryptedPrivObj.data));
  sessionStorage.setItem('min_priv_jwk', dec.decode(decBuf));
}

async function loadSessionPrivateKey() {
  if (sessionPrivateKey) return sessionPrivateKey;
  const rawJwk = sessionStorage.getItem('min_priv_jwk');
  if (!rawJwk) return null;
  const parsed = JSON.parse(rawJwk);
  if (parsed.fallbackPriv) {
    sessionPrivateKey = parsed;
    return sessionPrivateKey;
  }
  sessionPrivateKey = await crypto.subtle.importKey('jwk', parsed, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey', 'deriveBits']);
  return sessionPrivateKey;
}

// Ключи каналов вычисляются один раз, а не при каждой отрисовке
const channelCache = new Map();

async function getSharedChannelCrypto(peerUsername) {
  const jwk = users[peerUsername] && users[peerUsername].publicJwk;
  if (!jwk) return null;
  const id = peerUsername + ':' + (jwk.x || jwk.fallbackPub) + ':' + (jwk.y || '');
  if (channelCache.has(id)) return channelCache.get(id);
  const channel = await createSharedChannelCrypto(peerUsername);
  if (channel) channelCache.set(id, channel);
  return channel;
}

async function createSharedChannelCrypto(peerUsername) {
  const privKey = await loadSessionPrivateKey();
  const peerUser = users[peerUsername];
  if (!privKey || !peerUser || !peerUser.publicJwk) return null;
  if (!hasSubtle || privKey.fallbackPriv || peerUser.publicJwk.fallbackPub) {
          const myPub = privKey.fallbackPriv ? fallbackHash('pub:' + privKey.fallbackPriv) : '';
    const peerPub = peerUser.publicJwk.fallbackPub || '';
    const sharedSecret = fallbackHash('shared:' + [myPub, peerPub].sort().join(':'));
    return { isFallback: true, chatAesKey: sharedSecret, blindChannelTag: fallbackHash('tag:' + sharedSecret) };
  }
  const peerPubKey = await crypto.subtle.importKey('jwk', peerUser.publicJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPubKey }, privKey, 256);
  const chatAesKey = await crypto.subtle.importKey('raw', sharedBits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const hashBuf = await crypto.subtle.digest('SHA-256', sharedBits);
  return { isFallback: false, chatAesKey, blindChannelTag: bufToB64(hashBuf).slice(0, 24) };
}

function padPayload(jsonStr) {
  const targetBlock = jsonStr.length > 1024 ? 65536 : 512;
  const padLen = Math.max(0, targetBlock - (jsonStr.length % targetBlock));
  const noise = bufToB64(crypto.getRandomValues(new Uint8Array(Math.ceil(padLen * 0.75)))).slice(0, padLen);
  return JSON.stringify({ p: jsonStr, _pad: noise });
}

// --- ЛИЧНЫЕ СООБЩЕНИЯ И СТАТУС НАБОРА ---
async function encryptAndSealMessage(toUsername, text, imageB64) {
  const channel = await getSharedChannelCrypto(toUsername);
  if (!channel) throw new Error('Ключи не инициализированы');

  const coarseTime = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const padded = padPayload(JSON.stringify({ sender: currentUser, text, image: imageB64, time: coarseTime }));
  const iv = crypto.getRandomValues(new Uint8Array(12));

  let envelope;
  if (channel.isFallback) {
    envelope = {
      tag: channel.blindChannelTag,
      iv: bufToB64(iv),
      blob: bufToB64(fallbackXorStream(enc.encode(padded), channel.chatAesKey + bufToB64(iv)))
    };
  } else {
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, channel.chatAesKey, enc.encode(padded));
    envelope = {
      tag: channel.blindChannelTag,
      iv: bufToB64(iv),
      blob: bufToB64(cipherBuf)
    };
  }

  // Добавляем локально сразу для мгновенного отображения
  sealedEnvelopes.push(envelope);

  window._justSentPm = true;
  setTimeout(() => { window._justSentPm = false; }, 4000);

  // Отправляем в Firebase только ОДИН новый конверт методом POST (занимает доли секунды)
  await fetch(`${FIREBASE_URL}/min_pm.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope)
  });
}


async function decryptDialogWith(peerUsername) {
  const channel = await getSharedChannelCrypto(peerUsername);
  if (!channel) return [];
  const matching = sealedEnvelopes.filter(env => env.tag === channel.blindChannelTag);
  const decryptedList = [];
  for (const env of matching) {
    try {
      let plainStr = '';
      if (channel.isFallback) {
        plainStr = dec.decode(fallbackXorStream(new Uint8Array(b64ToBuf(env.blob)), channel.chatAesKey + env.iv));
      } else {
        const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(env.iv) }, channel.chatAesKey, b64ToBuf(env.blob));
        plainStr = dec.decode(plainBuf);
      }
      decryptedList.push(JSON.parse(JSON.parse(plainStr).p));
    } catch (e) {}
  }
  return decryptedList;
}

async function findActivePeers() {
  const activePeers = [];
  for (const uname of Object.keys(users)) {
    if (uname === currentUser) continue;
    const channel = await getSharedChannelCrypto(uname);
    if (channel && sealedEnvelopes.some(e => e.tag === channel.blindChannelTag)) activePeers.push(uname);
  }
  return activePeers;
}

let lastTypingSentAt = 0;
async function sendTypingSignal(peerUsername) {
  const now = Date.now();
  if (now - lastTypingSentAt < 1500) return;
  lastTypingSentAt = now;
  const channel = await getSharedChannelCrypto(peerUsername);
  if (!channel) return;
  try {
    await fetch(`${FIREBASE_URL}/min_typing/${channel.blindChannelTag}/${currentUser}.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(now)
    });
  } catch (e) {}
}

async function clearTypingSignal(peerUsername) {
  const channel = await getSharedChannelCrypto(peerUsername);
  if (!channel) return;
  lastTypingSentAt = 0;
  try {
    await fetch(`${FIREBASE_URL}/min_typing/${channel.blindChannelTag}/${currentUser}.json`, { method: 'DELETE' });
  } catch (e) {}
}

async function checkPeerIsTyping(peerUsername) {
  const channel = await getSharedChannelCrypto(peerUsername);
  if (!channel) return false;
  try {
    const res = await fetch(`${FIREBASE_URL}/min_typing/${channel.blindChannelTag}/${peerUsername}.json?t=${Date.now()}`);
    if (!res.ok) return false;
    const timestamp = await res.json();
    return typeof timestamp === 'number' && (Date.now() - timestamp) < 3500;
  } catch (e) {
    return false;
  }
}

async function saveEncryptedPrivateData(storageKey, dataObj) {
  const rawMaster = sessionStorage.getItem('min_master_raw');
  if (!rawMaster || !hasSubtle) {
    localStorage.setItem(storageKey, JSON.stringify(dataObj));
    return;
  }
  const masterKey = await crypto.subtle.importKey('raw', b64ToBuf(rawMaster), { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, masterKey, enc.encode(JSON.stringify(dataObj)));
  localStorage.setItem(storageKey, JSON.stringify({ iv: bufToB64(iv), blob: bufToB64(cipher) }));
}

async function loadEncryptedPrivateData(storageKey, fallbackVal) {
  const stored = JSON.parse(localStorage.getItem(storageKey));
  if (!stored) return fallbackVal;
  if (!stored.iv || !stored.blob) return stored;
  const rawMaster = sessionStorage.getItem('min_master_raw');
  if (!rawMaster || !hasSubtle) return fallbackVal;
  try {
    const masterKey = await crypto.subtle.importKey('raw', b64ToBuf(rawMaster), { name: 'AES-GCM' }, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(stored.iv) }, masterKey, b64ToBuf(stored.blob));
    return JSON.parse(dec.decode(plain));
  } catch (e) {
    return fallbackVal;
  }
}

// --- НАВИГАЦИЯ, МЕДИА И ССЫЛКИ ---
function requireAuth() {
  if (!currentUser || !users[currentUser] || !sessionStorage.getItem('min_priv_jwk')) {
    window.location.href = 'index.html';
    return false;
  }
  return true;
}

function logout() {
  sessionStorage.clear();
  CLOUD_KEYS.forEach(key => localStorage.removeItem(key));
  window.location.href = 'index.html';
}


function normalizeUsername(raw) {
  return raw.trim().toLowerCase().replace(/^@+/, '');
}

function isValidUsername(uname) {
  return /^[a-z0-9_]{3,20}$/.test(uname);
}

function renderLayout(activePage) {
  const incomingCount = friendLinks.filter(f => f.to === currentUser && f.status === 'pending').length;
  const reqBadge = incomingCount > 0 ? ` <b>(+${incomingCount})</b>` : '';

  const headerLinks = document.getElementById('top-nav-links');
  if (headerLinks && currentUser) {
    headerLinks.innerHTML = `
      <a href="profile.html">моя страница</a>
      <a href="feed.html">лента</a>
      <a href="friends.html">друзья${reqBadge}</a>
      <a href="groups.html">группы</a>
      <a href="messages.html">сообщения 🔒</a>
      <a href="javascript:void(0)" onclick="logout()">выйти (@${escapeHTML(currentUser)})</a>
    `;
  }

  const leftMenu = document.getElementById('left-menu');
  if (leftMenu && currentUser) {
    leftMenu.innerHTML = `
      <ul>
        <li class="${activePage === 'profile' ? 'active' : ''}"><a href="profile.html">Моя Страница</a></li>
        <li class="${activePage === 'feed' ? 'active' : ''}"><a href="feed.html">Лента</a></li>
        <li class="${activePage === 'friends' ? 'active' : ''}"><a href="friends.html">Мои Друзья${reqBadge}</a></li>
        <li class="${activePage === 'groups' ? 'active' : ''}"><a href="groups.html">Мои Группы</a></li>
        <li class="${activePage === 'people' ? 'active' : ''}"><a href="people.html">Люди и поиск</a></li>
        <li class="${activePage === 'messages' ? 'active' : ''}"><a href="messages.html">Мои Сообщения 🔒</a></li>
        <li class="${activePage === 'edit' ? 'active' : ''}"><a href="edit.html">Редактировать</a></li>
        <li class="${activePage === 'settings' ? 'active' : ''}"><a href="settings.html">Настройки</a></li>
        <li class="${activePage === 'rules' ? 'active' : ''}"><a href="rules.html">Правила и защита</a></li>
        <div class="menu-divider"></div>
        <li><a href="javascript:void(0)" onclick="logout()">Выйти</a></li>
      </ul>
    `;
  }

  if (typeof applyAppSettings === 'function') {
    applyAppSettings();
  }
}

function getAvatarHTML(username, isLarge = false) {
  const u = users[username];
  if (!u) return '?';
  if (u.avatar) return `<img src="${u.avatar}" alt="${escapeHTML(username)}">`;
  const letter = (u.fullName || username)[0].toUpperCase();
  return isLarge
    ? `${escapeHTML(letter)}<small style="font-size:10px;font-weight:normal;color:#666;margin-top:4px;">нет фото</small>`
    : escapeHTML(letter);
}

function processImage(fileInput, maxW, callback) {
  const file = fileInput.files[0];
  if (!file) return callback(null);

  if (file.type === 'image/gif') {
    const reader = new FileReader();
    reader.onload = e => callback(e.target.result);
    reader.readAsDataURL(file);
    return;
  }

  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = function() {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, maxW / img.width);
    canvas.width = img.width * scale;
    canvas.height = img.height * scale;
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const result = canvas.toDataURL('image/jpeg', 0.75);
    canvas.width = canvas.height = 0; // сразу освобождаем память холста
    URL.revokeObjectURL(url);
    callback(result);
  };
  img.onerror = () => URL.revokeObjectURL(url);
  img.src = url;
}

function escapeHTML(str) {
  if (!str) return '';
  return String(str).replace(/[&<>'"]/g, tag => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  }[tag]));
}
function formatTextWithLinks(str) {
  const escaped = escapeHTML(str);
  return escaped.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer" class="chat-auto-link">$1</a>'
  );
}

// === НАСТРОЙКИ, ТЕМЫ, АВТОВЫХОД И ПЕРЕВОДЧИК ===
var appSettings = JSON.parse(localStorage.getItem('min_settings')) || {
  theme: 'classic',
  lang: 'ru',
  hideOnline: false,
  autoLogoutMin: 0
};

var DICT_EN = {
  'Моя Страница': 'My Profile', 'моя страница': 'my profile',
  'Лента': 'News Feed', 'лента': 'feed',
  'Мои Друзья': 'My Friends', 'друзья': 'friends',
  'Мои Группы': 'My Groups', 'группы': 'groups',
  'Люди и поиск': 'People & Search', 'люди': 'people',
  'Мои Сообщения': 'My Messages', 'сообщения': 'messages',
  'Редактировать': 'Edit Profile',
  'Правила и защита': 'Rules & Security', 'правила и безопасность': 'rules & security',
  'Настройки': 'Settings',
  'Выйти': 'Log Out', 'выйти': 'log out',
  'на главную': 'home',
  'Вход и регистрация': 'Login & Sign Up',
  'минималистичная сеть': 'minimalist network',
  'Вход в min': 'Sign in to min',
  'Юзернейм (@username):': 'Username (@username):',
  'Пароль:': 'Password:',
  'Войти': 'Log In',
  'Регистрация нового аккаунта': 'Create New Account',
  'Имя и Фамилия:': 'Full Name:',
  'Занять юзернейм и зарегистрироваться': 'Claim username & Sign Up',
  'Пользователь': 'User',
  'Юзернейм:': 'Username:',
  'День рождения:': 'Birthday:',
  'Родной город:': 'Hometown:',
  'О себе:': 'About me:',
  'Не указан': 'Not specified',
  'Информация не заполнена': 'No information provided',
  'Редактировать страницу': 'Edit Page',
  'Написать сообщение': 'Send Message',
  'Добавить в друзья': 'Add Friend',
  'У Вас в друзьях': 'In your friends',
  'Заявка отправлена': 'Request sent',
  'Принять в друзья': 'Accept Request',
  'Стена': 'Wall',
  'Написать на стене...': 'Write on the wall...',
  'Прикрепить фотографию': 'Attach photo',
  'Отправить': 'Send',
  'На стене пока нет записей.': 'No posts on the wall yet.',
  'удалить': 'delete',
  'отменить': 'cancel',
  'Репост от': 'Reposted from',
  'Поделиться': 'Share',
  'Лента новостей': 'News Feed',
  'Умная лента min': 'min Smart Feed',
  'Рекомендации (Для Вас)': 'For You (Recommended)',
  'Свежее': 'Recent',
  'сбросить интересы': 'reset interests',
  'Поделитесь приколом, историей или вопросом...': 'Share a joke, story, or question...',
  'Фото / GIF': 'Photo / GIF',
  'Прикрепить опрос': 'Attach Poll',
  'Убрать опрос': 'Remove Poll',
  'Опубликовать': 'Publish',
  'Написать комментарий...': 'Write a comment...',
  'Найти новых друзей »': 'Find new friends »',
  'Все друзья': 'All Friends',
  'Заявки в друзья': 'Friend Requests',
  'убрать из друзей': 'unfriend',
  'Новых заявок в друзья нет.': 'No new friend requests.',
  'У Вас пока нет друзей. Перейдите в раздел ': 'You have no friends yet. Go to ',
  '«Люди и поиск»': '"People & Search"',
  ', чтобы добавить знакомых.': ' to add people.',
  'Сообщества': 'Communities',
  'Создать группу': 'Create Group',
  'Люди в сети min': 'People on min',
  'Открыть страницу': 'Open Profile',
  'Это Вы': 'This is You',
  'Забанить': 'Ban User',
  'Разбанить': 'Unban User',
  'удалить аккаунт': 'delete account',
  'Мои Настройки': 'My Settings',
  'Локальная конфигурация': 'Local Configuration',
  'Общие (Тема и Язык)': 'General (Theme & Language)',
  'Приватность и Данные': 'Privacy & Data',
  'Тема оформления:': 'Color Theme:',
  'Классическая синяя (ВК 2010)': 'Classic Blue (VK 2010)',
  'Оливковая ретро (2007)': 'Olive Retro (2007)',
  'Винно-бордовая (Рубин)': 'Wine Ruby Theme',
  'Язык интерфейса:': 'Interface Language:',
  'Сохранить настройки': 'Save Settings',
  'Автовыход при бездействии:': 'Auto-logout on inactivity:',
  'Никогда': 'Never',
  'Через 5 минут': 'After 5 minutes',
  'Через 15 минут': 'After 15 minutes',
  'Через 30 минут': 'After 30 minutes',
  'Скрывать статус «Online» на странице': 'Hide "Online" badge on profile',
  'Сохранить параметры': 'Save Parameters',
  'Стереть все данные и выйти': 'Wipe All Data & Exit'
};

var SORTED_DICT = null; // регулярки создаются один раз и только для английского языка

function buildDictionary() {
  return Object.entries(DICT_EN)
    .sort((a, b) => b[0].length - a[0].length)
    .map(([ru, en]) => {
      const escaped = ru.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return [new RegExp(`(?<![а-яёА-ЯЁ])${escaped}(?![а-яёА-ЯЁ])`, 'g'), en];
    });
}

function translateText(str) {
  if (!str || appSettings.lang !== 'en') return str;
  if (!SORTED_DICT) SORTED_DICT = buildDictionary();
  let res = str;
  for (const [regex, en] of SORTED_DICT) res = res.replace(regex, en);
  return res;
}

function runTranslator(root) {
  if (appSettings.lang !== 'en' || !root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement && ['SCRIPT', 'STYLE', 'TEXTAREA'].includes(node.parentElement.tagName)) continue;
    const tr = translateText(node.nodeValue);
    if (tr !== node.nodeValue) node.nodeValue = tr;
  }
  if (root.querySelectorAll) {
    root.querySelectorAll('[placeholder], [title]').forEach(el => {
      if (el.placeholder) el.placeholder = translateText(el.placeholder);
      if (el.title) el.title = translateText(el.title);
    });
  }
}

var minDomObserver = null;

function applyAppSettings() {
  appSettings = JSON.parse(localStorage.getItem('min_settings')) || {
    theme: 'classic',
    lang: 'ru',
    hideOnline: false,
    autoLogoutMin: 0
  };

  document.body.classList.remove('theme-olive', 'theme-ruby');
  if (appSettings.theme === 'olive') document.body.classList.add('theme-olive');
  if (appSettings.theme === 'ruby') document.body.classList.add('theme-ruby');

  if (appSettings.hideOnline) {
    document.querySelectorAll('.online-badge, .profile-name span:last-child').forEach(el => {
      if (el.textContent.trim() === 'Online') el.style.display = 'none';
    });
  }

  if (appSettings.lang === 'en') {
    runTranslator(document.body);
    if (!minDomObserver) {
      minDomObserver = new MutationObserver((mutations) => {
        mutations.forEach(m => {
          m.addedNodes.forEach(n => {
            if (n.nodeType === 1) runTranslator(n);
          });
        });
      });
      minDomObserver.observe(document.body, { childList: true, subtree: true });
    }
  }
}

if (currentUser && appSettings && appSettings.autoLogoutMin > 0) {
  let idleTimer;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      alert(appSettings.lang === 'en' ? 'Session locked due to inactivity.' : 'Сессия завершена по таймеру безопасности.');
      logout();
    }, appSettings.autoLogoutMin * 60 * 1000);
  };
  ['mousemove', 'keydown', 'click'].forEach(evt => document.addEventListener(evt, resetIdle));
  resetIdle();
}

window.addEventListener('DOMContentLoaded', async () => {
  applyAppSettings();
  let updated = await syncFromCloud();
  // Посты нужны только в ленте и на странице профиля
  if (currentUser && (document.getElementById('feed-container') || document.getElementById('feed-list'))) {
    try { await loadHeavy(); updated = true; } catch (e) { alert(e.message); }
  }
  if (updated && typeof window.onCloudSyncUpdate === 'function') {
    window.onCloudSyncUpdate();
  }
});







