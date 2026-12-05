import { store, history, account } from './store.js';
import {
  MAX_PLAYERS, MIN_PLAYERS, markTopicUsed, randomRoomId, randomId, shuffle, deal,
  revealOrder, liveWrong, positionShifts, shiftLabel, isSuccess, misplaced,
} from './logic.js';
import { TOPIC_MODES, FREE_ID, NAME_MARK, topicsFor } from './topics.js';
import { setupDrag } from './drag.js';
import { sound, confetti } from './effects.js';
import { PALETTE, randomColor, isColor, isLight, DEFAULT_COLOR } from './colors.js';
import { createTier, startTier, tierRemovePlayer } from './tier.js';
import { tierTitlesFor } from './tier-topics.js';

const GAME_TITLE = '価値観共有ゲーム';
const SPIN_FRESH_MS = 4000; // これより古いルーレットは、あとから入った人には演出せず結果だけ見せる

const app = document.getElementById('app');
const params = new URLSearchParams(location.search);
let roomId = params.get('room')?.toUpperCase() ?? null;

// プレイヤーID＝Firebase のログインID（起動時に決まる）
let pid = null;

let state = null;
let unsubscribe = null;
let myHand = {}; // 自分の手札の数字 { カードID: 数字 }
let unsubHand = null;
let values = {}; // 答え合わせ中に読める全カードの数字
let unsubValues = null;
let online = null; // いまオンラインの人 { uid: true }。読み込み前は null
let unsubPresence = null;
let unsubAnnounce = null;
let dragging = false;
let composingEl = null; // 日本語入力で変換中の入力欄
let renderQueued = false;
let spinAnim = null; // { id, text }
let lastSpinId = null;
let lastRevealCount = 0;
let historyOpen = false;
let settingsOpen = false;
let summaryOpen = false;
let moveLogOpen = false;

// ---------- 共通 ----------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function playersOf(s) {
  return Object.entries(s.players)
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => a.joinedAt - b.joinedAt);
}

function nameOf(s, id) {
  return s.players[id]?.name ?? '（退出した人）';
}

const valueOf = (id) => values[id] ?? myHand[id] ?? null;
const valuesReady = () => state.line.every((id) => values[id] != null);
const isHost = () => state?.hostId === pid;
const update = (fn) => store.update(roomId, fn);
// openExternalBrowser=1 は、LINE で開いたときに LINE 内ではなく普段のブラウザで開かせる指定
const inviteUrl = () => `${location.origin}${location.pathname}?room=${roomId}&openExternalBrowser=1`;

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2000);
}

// 中身が変わったときだけ書き換える。入力中の文字とカーソル位置は保持する。
function patch(el, html) {
  if (!el || el._html === html) return;
  const kept = {};
  el.querySelectorAll('[data-keep]').forEach((input) => {
    kept[input.dataset.keep] = { value: input.value, start: input.selectionStart, end: input.selectionEnd };
  });
  const focusKey = el.contains(document.activeElement) ? document.activeElement.dataset?.keep : null;
  el.innerHTML = html;
  el._html = html;
  el.querySelectorAll('[data-keep]').forEach((input) => {
    const k = kept[input.dataset.keep];
    if (k && input.tagName !== 'SELECT') input.value = k.value;
    if (input.dataset.keep === focusKey) {
      input.focus();
      if (k && input.setSelectionRange) input.setSelectionRange(k.start, k.end);
    }
  });
}

// ---------- 入室 ----------

// 入室画面で選んでいるカードの色。前回の色を覚えておく
let entryColor = null;
let entryTaken = {}; // 参加しようとしている部屋で、ほかの人が使っている色 { 色: 名前 }

function renderEntry({ mode, error = '' }) {
  const saved = safeStorage.get('knr:lastName') ?? '';
  const nameNow = document.getElementById('name-input')?.value;
  entryColor ??= isColor(safeStorage.get('knr:lastColor')) ? safeStorage.get('knr:lastColor') : randomColor();
  if (mode === 'create') entryTaken = {};
  app.innerHTML = `
    <main class="entry">
      <h1 class="logo">${GAME_TITLE}</h1>
      <p class="tagline">お題を通して、みんなの価値観をのぞいてみよう</p>
      <form class="entry-card" id="entry-form">
        ${mode === 'join' ? `<p class="entry-room">部屋 <b>${esc(roomId)}</b> に参加します</p>` : ''}
        <label class="field">
          <span>ユーザー名</span>
          <input id="name-input" maxlength="12" autocomplete="off" required value="${esc(nameNow ?? saved)}" placeholder="例：たろう">
        </label>
        <div class="field">
          <span>カードの色</span>
          <div class="color-row">
            <span class="color-preview" id="color-preview">${previewCardHtml(entryColor)}</span>
            ${colorPickerHtml(entryColor, entryTaken)}
          </div>
        </div>
        <button class="btn primary big" type="submit">${mode === 'join' ? '参加する' : '部屋を作る'}</button>
        <p class="error">${esc(error)}</p>
      </form>
      ${mode === 'create' ? googleBoxHtml() : ''}
    </main>`;
  const input = document.getElementById('name-input');
  input.focus();
  if (mode === 'join') loadEntryTaken();
  document.getElementById('google-login')?.addEventListener('click', async () => {
    try {
      await account.loginWithGoogle();
      pid = account.user.uid;
      renderEntry({ mode });
    } catch (err) {
      renderEntry({ mode, error: err.code === 'auth/popup-closed-by-user' ? '' : `ログインできませんでした（${err.code ?? err.message}）` });
    }
  });
  document.getElementById('google-logout')?.addEventListener('click', async () => {
    await account.logout();
    pid = account.user.uid;
    renderEntry({ mode });
  });
  document.getElementById('entry-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    safeStorage.set('knr:lastName', name);
    safeStorage.set('knr:lastColor', entryColor);
    const button = e.target.querySelector('button[type=submit]');
    button.disabled = true;
    button.textContent = '接続中…';
    // 失敗しても「押しても何も起きない」にならないよう、理由を画面に出す
    try {
      await withTimeout(mode === 'join' ? joinRoom(name) : createRoom(name), 15000);
    } catch (err) {
      const reason = err.message === 'timeout'
        ? '接続に時間がかかっています。通信環境を確認して、もう一度押してください'
        : `うまくいきませんでした（${err.code ?? err.message}）`;
      renderEntry({ mode, error: reason });
    }
  });
}

// ほかの人が使っている色 { 色: 名前 }。好きな色（カスタム）は重なっても気にしない
function takenColors(s, me) {
  const taken = {};
  Object.entries(s?.players ?? {}).forEach(([id, p]) => {
    if (id !== me && PALETTE.some((c) => c.hex === p.color)) taken[p.color] = p.name;
  });
  return taken;
}

function freeColor(taken) {
  const free = PALETTE.filter((c) => !taken[c.hex]);
  return (free.length ? free[Math.floor(Math.random() * free.length)] : PALETTE[0]).hex;
}

// 参加する部屋の使用中の色を読み込み、色の選択肢に×を付ける
async function loadEntryTaken() {
  const room = await store.get(roomId).catch(() => null);
  const form = document.getElementById('entry-form');
  if (!room || !form) return;
  entryTaken = takenColors(room, pid);
  if (entryTaken[entryColor]) entryColor = freeColor(entryTaken);
  form.querySelector('.color-picker').outerHTML = colorPickerHtml(entryColor, entryTaken);
  document.getElementById('color-preview').innerHTML = previewCardHtml(entryColor);
}

// カードの色の選択肢（20色＋自分で作る色）。taken の色は×を付けて選べなくする
function colorPickerHtml(selected, taken = {}) {
  const custom = !PALETTE.some((c) => c.hex === selected);
  return `
    <div class="color-picker">
      ${PALETTE.map((c) => (taken[c.hex] ? `
        <span class="swatch taken" style="--pc:${c.hex}" title="${esc(taken[c.hex])} さんが使っています"></span>` : `
        <button type="button" class="swatch ${c.hex === selected ? 'selected' : ''}" style="--pc:${c.hex}"
          data-action="pick-color" data-color="${c.hex}" title="${c.name}" aria-label="${c.name}"></button>`)).join('')}
      <label class="swatch custom ${custom ? 'selected' : ''}" style="${custom ? `--pc:${selected}` : ''}" title="好きな色を作る">
        <input type="color" data-change="custom-color" value="${selected}" aria-label="好きな色を作る">
      </label>
    </div>`;
}

function previewCardHtml(color) {
  return `<span class="card back mini-card ${isLight(color) ? 'light' : ''}" style="--pc:${color}"><span class="card-mark">?</span></span>`;
}

// 入室画面では選んだ色を覚えるだけ。部屋の中（設定）では自分の色を書き換える
function pickColor(hex) {
  if (!isColor(hex)) return;
  safeStorage.set('knr:lastColor', hex);
  if (state?.players[pid]) {
    update((s) => {
      if (!s.players[pid] || takenColors(s, pid)[hex]) return undefined;
      s.players[pid].color = hex;
      return s;
    });
    return;
  }
  if (entryTaken[hex]) return;
  entryColor = hex;
  const form = document.getElementById('entry-form');
  if (!form) return;
  form.querySelector('.color-picker').outerHTML = colorPickerHtml(hex, entryTaken);
  document.getElementById('color-preview').innerHTML = previewCardHtml(hex);
}

const colorOf = (s, id) => (isColor(s.players[id]?.color) ? s.players[id].color : DEFAULT_COLOR);

// カードや名前の横に付ける、その人の色の指定
function colorAttrs(s, id) {
  const c = colorOf(s, id);
  return { style: `--pc:${c}`, light: isLight(c) ? 'light' : '' };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

// プライベートモードなどで保存が禁止されていても止まらないようにする
const safeStorage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // 保存できなくても続ける
    }
  },
};

function googleBoxHtml() {
  if (account.isGoogle) {
    const u = account.user;
    return `
      <div class="google-box">
        <span>Google でログイン中：<b>${esc(u.displayName ?? u.email ?? '')}</b><br><span class="hint">この部屋のゲーム履歴が保存されます</span></span>
        <button class="btn ghost" id="google-logout" type="button">ログアウト</button>
      </div>`;
  }
  return `
    <div class="google-box">
      <span class="hint">ホストとして履歴を残したい場合は、部屋を作る前に Google でログインしてください（参加者はログイン不要）</span>
      <button class="btn" id="google-login" type="button">Google でログイン</button>
    </div>`;
}

function renderMessage(title, body, button) {
  app.innerHTML = `
    <main class="entry">
      <h1 class="logo">${GAME_TITLE}</h1>
      <div class="entry-card">
        <h2>${esc(title)}</h2>
        <p>${esc(body)}</p>
        ${button ? `<button class="btn primary" id="msg-btn">${esc(button.label)}</button>` : ''}
      </div>
    </main>`;
  if (button) document.getElementById('msg-btn').addEventListener('click', button.onClick);
}

async function createRoom(name) {
  let id = randomRoomId();
  while (await store.get(id)) id = randomRoomId();
  await store.create(id, {
    id,
    hostId: pid,
    createdAt: store.now(),
    players: { [pid]: { name, color: entryColor, joinedAt: store.now() } },
    phase: 'lobby', // lobby → topic → playing → reveal → lobby …
    settings: { perPlayer: 2, playStyle: 'one' },
    topic: newTopic(),
    cards: {},
    line: [],
    staging: [],
    reveal: null, // { direction: 'asc' | 'desc', count }
    round: 0,
    savedRound: 0,
  });
  roomId = id;
  window.history.replaceState(null, '', `?room=${id}`);
  enterRoom();
}

async function joinRoom(name) {
  let error = '';
  const result = await update((s) => {
    error = '';
    if (s.players[pid]) return s;
    if (Object.keys(s.players).length >= MAX_PLAYERS) {
      error = `この部屋は満員です（最大${MAX_PLAYERS}人）`;
      return undefined;
    }
    // 選んでいる間にほかの人が同じ色で入ったとき
    const taken = takenColors(s, pid);
    if (taken[entryColor]) {
      entryTaken = taken;
      error = `その色は ${taken[entryColor]} さんが使っています。別の色を選んでください`;
      return undefined;
    }
    s.players[pid] = { name, color: entryColor, joinedAt: store.now() };
    return s;
  });
  if (!result) error = 'この部屋は見つかりませんでした';
  if (error) renderEntry({ mode: 'join', error });
  else enterRoom();
}

// ---------- 部屋 ----------

function enterRoom() {
  app.innerHTML = `
    <div class="room">
      <header class="topbar">
        <div class="logo small">${GAME_TITLE}</div>
        <div class="topbar-right">
          <span class="room-code">部屋 <b>${esc(roomId)}</b></span>
          <button class="btn ghost" data-action="copy-invite">招待リンクをコピー</button>
          <button class="btn ghost gear" data-action="open-settings" title="設定" aria-label="設定">⚙</button>
        </div>
      </header>
      <section id="players" class="players"></section>
      <section id="notice"></section>
      <section id="topic" class="topic-bar"></section>
      <section id="stage" class="stage"></section>
      <section id="controls" class="controls"></section>
    </div>
    <div id="settings"></div>
    <div id="summary"></div>
    <div id="movelog"></div>
    <div id="modal"></div>`;
  unsubscribe?.();
  unsubscribe = store.subscribe(roomId, (s) => {
    state = s;
    requestRender();
  });
  unsubHand?.();
  unsubHand = store.subscribeHand(roomId, pid, (hand) => {
    myHand = hand;
    if (state) requestRender();
  });
  unsubAnnounce?.();
  unsubAnnounce = store.announcePresence(roomId, pid);
  unsubPresence?.();
  unsubPresence = store.subscribePresence(roomId, (p) => {
    online = p;
    if (state) requestRender();
  });
}

const isOnline = (id) => online === null || !!online[id];

// 答え合わせ中だけ全カードの数字を読み込む
function syncValues() {
  if (state.phase === 'reveal') {
    if (unsubValues) return;
    unsubValues = store.subscribeValues(roomId, (v) => {
      values = v;
      requestRender();
    }, () => {
      // まだ答え合わせ中になっていない（読む許可がない）ときは、少し待ってやり直す
      unsubValues = null;
      setTimeout(requestRender, 1000);
    });
  } else if (unsubValues || Object.keys(values).length) {
    unsubValues?.();
    unsubValues = null;
    values = {};
  }
}

// 変換中かどうか。スマホやLINEのブラウザでは、変換の終わり（compositionend）が来ないまま
// 入力欄が消えたりフォーカスが外れたりすることがある。そのときに画面が止まらないよう、
// 「その入力欄がまだ画面にあって、選ばれている」ときだけ変換中とみなす
function isComposing() {
  return !!composingEl && composingEl.isConnected && document.activeElement === composingEl;
}

function requestRender() {
  if (dragging || isComposing()) {
    renderQueued = true;
    return;
  }
  renderQueued = false;
  render();
}

function render() {
  if (!state) {
    stopRoomListeners();
    if (roomId) store.leavePresence(roomId, pid).catch(() => {});
    renderMessage('部屋が解散されました', 'ホストが部屋を解散したか、部屋がなくなりました。', { label: 'トップへ', onClick: goHome });
    return;
  }
  if (!state.players[pid]) {
    renderMessage('部屋から外れました', 'もう一度参加できます。', {
      label: '参加し直す',
      onClick: () => renderEntry({ mode: 'join' }),
    });
    unsubscribe?.();
    return;
  }
  if (!document.getElementById('stage')) enterRoom();

  syncValues();
  tier.onRender();
  startSpinIfNew();
  patch(document.getElementById('players'), playersHtml());
  patch(document.getElementById('notice'), noticeHtml());
  const topicEl = document.getElementById('topic');
  topicEl.hidden = state.phase === 'lobby';
  patch(topicEl, state.phase === 'lobby' ? '' : topicHtml());
  patch(document.getElementById('stage'), stageHtml());
  patch(document.getElementById('controls'), controlsHtml());
  if (historyOpen && !isHost()) actions['close-history']();
  renderSettings();
  renderSummary();
  renderMoveLog();
  saveHistoryIfDone();
  recordKazuSummary();
  // お題番が「このお題で始める」を押したら、ホストの画面が数字を配る
  if (isHost() && state.phase === 'topic' && state.topic.ready) dealAndStart();
  runEffects();
  if (state.phase !== 'reveal') lastRevealCount = 0;
  else lastRevealCount = state.reveal?.count ?? 0;
}

// 状態の変化に合わせて効果音・演出を出す。開いた直後（途中参加や再読み込み）は鳴らさない
let fx = null;
const freshCards = new Map(); // 出されたばかりのカード { カードID: 光らせ終わる時刻 }
const FRESH_MS = 4000;
const movedCards = new Map(); // 入れ替えで動かされたカード { カードID: { until, by } }
const MOVE_MS = 6000;

function runEffects() {
  const s = state;
  const played = Object.values(s.cards).filter((c) => c.played).map((c) => c.id);
  const count = s.reveal?.count ?? 0;
  const done = s.phase === 'reveal' && s.reveal?.direction && count >= s.line.length && valuesReady();
  if (fx && fx.round === s.round) {
    const newly = played.filter((id) => !fx.played.has(id));
    if (s.phase === 'playing' && newly.length) announcePlayed(newly);
    if (s.phase === 'playing' && s.style === 'all' && s.wordsOpen && !fx.wordsOpen) announceOpen();
    if (s.phase === 'playing' && fx.style && s.style !== fx.style) {
      sound.decide();
      banner(`⚙ 出し方が「${s.style === 'all' ? '一斉に公開' : '1枚ずつ出す'}」に変わりました`);
    }
    const m = s.lastMove;
    if (s.phase === 'playing' && m && m.round === s.round && m.id !== fx.moveId) announceMove(m);
    if (s.phase === 'reveal' && count > fx.count) {
      sound.flip();
      const nums = s.line.map(valueOf);
      const idx = revealOrder(s.line.length, s.reveal.direction)[count - 1];
      if (valuesReady() && liveWrong(nums, s.reveal.direction, count).has(idx)) setTimeout(() => sound.wrong(), 160);
    }
    if (done && fx.doneRound !== s.round) {
      const ok = isSuccess(s.line.map(valueOf));
      setTimeout(() => {
        if (ok) {
          sound.success();
          confetti();
        } else {
          sound.fail();
        }
      }, 500);
    }
  }
  fx = {
    round: s.round,
    played: new Set(played),
    count,
    wordsOpen: s.phase === 'playing' && s.wordsOpen,
    moveId: s.lastMove?.id ?? null,
    style: s.phase === 'playing' ? s.style : null,
    doneRound: done ? s.round : fx?.round === s.round ? fx.doneRound : 0,
  };
}

// 誰かがカードを出したら、画面上部に大きく知らせて、そのカードをしばらく光らせる
function announcePlayed(ids) {
  sound.pop();
  const owners = [...new Set(ids.map((id) => state.cards[id]?.owner))];
  const who = owners.map((o) => (o === pid ? 'あなた' : `${nameOf(state, o)} さん`)).join('、');
  // 一斉公開で全員がそろった瞬間は、公開の知らせを優先する
  if (state.style === 'all' && state.wordsOpen) return;
  banner(state.style === 'all' ? `✍️ ${who}が書き終わりました` : `🃏 ${who}がカードを出しました！`);
  const until = Date.now() + FRESH_MS;
  ids.forEach((id) => freshCards.set(id, until));
  setTimeout(requestRender, 0);
  setTimeout(requestRender, FRESH_MS + 50);
}

// 誰かが列のカードを動かしたら「〇〇が入れ替えた！」と知らせ、動いたカードと飛び越えたカードを光らせる
// 動かした内容の文（知らせとログで共通）
function moveText(m, who) {
  const word = (id) => `「${state.cards[id]?.word ?? '？'}」`;
  if (m.kind === 'out') return `↩️ ${who}が${word(m.card)}を列から外した`;
  if (m.passed.length === 1) return `🔀 ${who}が入れ替えた ${word(m.card)} ⇄ ${word(m.passed[0])}`;
  return `🔀 ${who}が${word(m.card)}を${m.passed.map(word).join('')}の${m.dir === 'right' ? '右' : '左'}へ動かした`;
}

function announceMove(m) {
  const who = m.by === pid ? 'あなた' : `${nameOf(state, m.by)} さん`;
  const until = Date.now() + MOVE_MS;
  movedCards.set(m.card, { until, by: m.by });
  setTimeout(requestRender, 0);
  setTimeout(requestRender, MOVE_MS + 50);
  if (m.by === pid) return; // 自分で動かしたときは知らせない（光るだけ）
  sound.pop();
  // 知らせは誰が動かしたかだけ。どれを動かしたかは光っているカードで分かる
  banner(m.kind === 'out' ? `↩️ ${who}がカードを列から外した！` : `🔀 ${who}が入れ替えた！`);
}

const movedBy = (id) => {
  const m = movedCards.get(id);
  return m && m.until > Date.now() ? m.by : null;
};

// 一斉公開：全員が書き終わったら、すべてのカードを光らせて知らせる
function announceOpen() {
  sound.decide();
  banner('🎉 全員そろいました！ひとことオープン');
  const until = Date.now() + FRESH_MS;
  Object.keys(state.cards).forEach((id) => freshCards.set(id, until));
  setTimeout(requestRender, 0);
  setTimeout(requestRender, FRESH_MS + 50);
}

function banner(text) {
  document.querySelector('.play-banner')?.remove();
  const el = document.createElement('div');
  el.className = 'play-banner';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2800);
}

const isFresh = (id) => (freshCards.get(id) ?? 0) > Date.now();

function stopRoomListeners() {
  unsubscribe?.();
  unsubHand?.();
  unsubAnnounce?.();
  unsubPresence?.();
  unsubValues?.();
  unsubscribe = unsubHand = unsubAnnounce = unsubPresence = unsubValues = null;
  state = null;
  fx = null;
}

function goHome() {
  stopRoomListeners();
  roomId = null;
  window.history.replaceState(null, '', location.pathname);
  renderEntry({ mode: 'create' });
}

// ---------- 参加者 ----------

function playersHtml() {
  const s = state;
  const inGame = s.phase === 'playing' || s.phase === 'reveal';
  return playersOf(s).map((p) => {
    const hand = Object.values(s.cards).filter((c) => c.owner === p.id);
    const left = hand.filter((c) => !c.played).length;
    const status = !inGame ? '' : hand.length === 0 ? '<span class="chip-sub">観戦</span>'
      : left > 0 ? `<span class="chip-sub">手札${left}枚</span>` : '<span class="chip-sub done">出しきり</span>';
    // ゲーム中に外せるのはオフラインの人だけ（答え合わせ中は外せない）
    const canRemove = s.phase === 'lobby' || s.phase === 'topic' || ((s.phase === 'playing' || s.phase === 'tier') && !isOnline(p.id));
    const remove = isHost() && canRemove && p.id !== pid
      ? `<button class="chip-x" data-action="remove-player" data-id="${p.id}" title="部屋から外す">×</button>` : '';
    return `<span class="chip ${p.id === pid ? 'me' : ''} ${isOnline(p.id) ? '' : 'offline'}" style="${colorAttrs(s, p.id).style}">
      <span class="dot" title="${isOnline(p.id) ? 'オンライン' : 'オフライン'}"></span>
      ${p.id === s.hostId ? '<span class="crown" title="ホスト">👑</span>' : ''}
      ${esc(p.name)}${p.id === pid ? '<span class="chip-sub">あなた</span>' : ''}${status}
      ${s.phase === 'topic' && s.topic.chooser === p.id ? '<span class="chip-sub chooser">🎲お題番</span>' : ''}${tier.chipStatus(p.id)}
      ${s.wins[p.id] ? `<span class="chip-sub wins" title="Tier表の勝ち数">🏆${s.wins[p.id]}</span>` : ''}${remove}
    </span>`;
  }).join('') + `<span class="players-count">${Object.keys(s.players).length}/${MAX_PLAYERS}人</span>`;
}

// ホストの通信が切れたときに、他の人が引き継げるようにする
function noticeHtml() {
  const s = state;
  if (isHost() || isOnline(s.hostId)) return '';
  return `
    <div class="notice">
      <span>ホストの <b>${esc(nameOf(s, s.hostId))}</b> さんの接続が切れています</span>
      <button class="btn small" data-action="take-host">ホストを引き継ぐ</button>
    </div>`;
}

// ---------- お題 ----------

function topicHtml() {
  const t = state.topic;
  if (spinAnim) {
    return `<div class="topic-label">お題</div><div class="topic-text reel"><span id="reel-text">${esc(spinAnim.text)}</span></div>`;
  }
  if (!t.current) {
    const waiting = t.step === 'input' ? 'みんなでお題を考えています…'
      : t.step === 'vote' ? 'やりたいお題に投票してください'
      : isChooser() ? 'ジャンルを選んでルーレットを回してください' : `${esc(nameOf(state, t.chooser))} さんがお題を選んでいます…`;
    return `<div class="topic-label">お題</div><div class="topic-text empty">${waiting}</div>`;
  }
  const by = t.by ? `<div class="topic-by">${esc(nameOf(state, t.by))} さんの案</div>` : '';
  return `<div class="topic-label">お題</div><div class="topic-text">${esc(topicText(state))}</div>${by}`;
}

function startSpinIfNew() {
  const spin = state.topic.spin;
  if (!spin || spin.id === lastSpinId) return;
  lastSpinId = spin.id;
  if (store.now() - spin.at > SPIN_FRESH_MS) return;
  // だんだん遅くなりながらお題が切り替わり、最後に結果で止まる。
  // 〇〇 入りのお題なら、続けて名前のルーレットを回す
  const stages = [];
  if (!spin.skipTopic) stages.push({ items: spin.items.length ? spin.items : [spin.result], result: spin.result });
  const names = toArr(spin.names);
  if (names.length) stages.push({ items: names, result: spin.final });
  if (!stages.length) return;
  runSpin(spin.id, stages);
}

function runSpin(id, stages) {
  const [{ items, result }, ...rest] = stages;
  const steps = 18;
  spinAnim = { id, text: items[0] };
  let i = 0;
  const tick = () => {
    if (spinAnim?.id !== id) return;
    i++;
    if (i >= steps) {
      sound.decide();
      if (rest.length) {
        setTimeout(() => runSpin(id, rest), 500);
        return;
      }
      spinAnim = null;
      requestRender();
      return;
    }
    sound.tick();
    spinAnim.text = i === steps - 1 ? result : items[i % items.length];
    const el = document.getElementById('reel-text');
    if (el) {
      el.textContent = spinAnim.text;
      el.classList.remove('tick');
      void el.offsetWidth;
      el.classList.add('tick');
    }
    setTimeout(tick, 40 + i * i * 1.2);
  };
  setTimeout(tick, 45);
}

function spinTopic(list, pick) {
  const items = shuffle(list).slice(0, 14);
  return { id: randomId(), at: store.now(), items, result: pick };
}

const toArr = (v) => (Array.isArray(v) ? v : v ? Object.values(v) : []);

// お題の 〇〇 を、選ばれた人の名前にした文
function topicText(s, text = s.topic.current) {
  if (!text || !s.topic.target || !text.includes(NAME_MARK)) return text;
  return text.split(NAME_MARK).join(nameOf(s, s.topic.target));
}

// お題が決まったら 〇〇 に入る人を決める。
// Tier表の当てるモードは並べる人（お題番）本人。それ以外は全員（お題番も含む）からルーレット。
// r はトランザクションの外で引いた乱数（やり直しのたびに別の人にならないように）
function assignTarget(s, r = Math.random()) {
  s.topic.target = null;
  const text = s.topic.current;
  if (!text || !text.includes(NAME_MARK)) return s;
  if (s.game === 'tier' && s.tierMode !== 'match') {
    s.topic.target = s.topic.chooser ?? s.hostId;
    return s;
  }
  const ids = playersOf(s).map((p) => p.id);
  if (!ids.length) return s;
  s.topic.target = ids[Math.floor(r * ids.length)];
  const names = shuffle(ids).map((id) => text.split(NAME_MARK).join(nameOf(s, id)));
  s.topic.spin ??= { id: randomId(), at: store.now(), items: [], result: text, skipTopic: true };
  s.topic.spin.names = names;
  s.topic.spin.final = topicText(s);
  return s;
}

// chooser はお題番（そのゲームでジャンルを選んでルーレットを回す人）。やり直しても同じ人のまま
function newTopic(chooser = null) {
  return { current: null, by: null, step: 'choose', genre: null, submissions: {}, votes: {}, tally: null, spin: null, chooser, ready: false, browse: false, target: null };
}

// そのゲームで使うお題の一覧（ルーレット・自分で選ぶの両方で使う）
const titlesFor = (game, genre) => (game === 'tier' ? tierTitlesFor(genre) : topicsFor(genre));

// お題番が決まっていない（古い部屋など）ときは、ホストがお題番の代わりをする
const isChooser = () => state?.topic.chooser === pid || (!state?.topic.chooser && state?.hostId === pid);

// お題番は参加した順に1ゲームずつ回る
function nextChooser(s, after) {
  const ids = playersOf(s).map((p) => p.id);
  if (ids.length === 0) return null;
  return ids[(ids.indexOf(after) + 1) % ids.length];
}

// 自由入力で出されたお題（おまかせを除く）
function candidatesOf(s) {
  return Object.entries(s.topic.submissions)
    .filter(([, text]) => text)
    .map(([owner, text]) => ({ owner, text }));
}

// 投票を集計してお題を決める。同票ならその中からランダム（ルーレット演出つき）
function decideByVote(s) {
  const cands = candidatesOf(s);
  if (cands.length === 0) return s;
  const tally = Object.fromEntries(cands.map((c) => [c.owner, 0]));
  Object.values(s.topic.votes).forEach((owner) => {
    if (owner in tally) tally[owner] += 1;
  });
  const max = Math.max(...Object.values(tally));
  const top = cands.filter((c) => tally[c.owner] === max);
  const win = top[Math.floor(Math.random() * top.length)];
  s.topic.current = win.text;
  s.topic.by = win.owner;
  s.topic.tally = tally;
  s.topic.spin = top.length > 1 ? spinTopic(top.map((c) => c.text), win.text) : null;
  return assignTarget(s);
}

// ---------- メインエリア ----------

function stageHtml() {
  const s = state;
  if (s.phase === 'lobby') return lobbyStageHtml();
  if (s.phase === 'tier') return tier.stageHtml();
  if (s.phase === 'matchResult') return tier.matchResultHtml();
  if (s.phase === 'topic') {
    if (s.topic.step === 'input') return inputStageHtml();
    if (s.topic.step === 'vote') return voteStageHtml();
    return genreStageHtml();
  }
  return `${lineHtml()}${s.phase === 'playing' ? stagingHtml() : resultHtml() + reviewHtml()}`;
}

// 遊ぶゲームを選ぶ。選べるのはホスト
const GAMES = [
  { id: 'kazu', icon: '🔢', name: '数並べ', desc: '配られた数字（1〜100）をお題に沿ったひとことで表して、みんなで小さい順に並べる協力ゲーム' },
  {
    id: 'tier',
    icon: '🏆',
    name: 'Tier表作成',
    desc: 'お題の選択肢から上位を選んで順位をつける',
    modes: [
      { id: 'guess', name: '🎯 当てる', desc: '1人が並べた順位を、ほかの人が予想する' },
      { id: 'match', name: '🤝 相性診断', desc: '全員が並べて、誰と誰の価値観が近いかを診断する' },
    ],
  },
];

function lobbyStageHtml() {
  const s = state;
  const few = Object.keys(s.players).length < MIN_PLAYERS;
  const host = isHost();
  return `
    <div class="panel">
      <h3>遊ぶゲームを選ぶ <span class="hint">${host ? (few ? `${MIN_PLAYERS}人以上で始められます` : '押すとお題選びに進みます') : 'ホストが選びます'}</span></h3>
      <div class="game-grid">
        ${GAMES.map((g) => (g.modes ? `
          <div class="game-box with-modes">
            <span class="game-icon">${g.icon}</span>
            <span class="game-name">${g.name}</span>
            <span class="game-desc">${g.desc}</span>
            <div class="mode-buttons">
              ${g.modes.map((m) => `
                <button class="mode-btn" data-action="start" data-game="${g.id}" data-mode="${m.id}" ${host && !few ? '' : 'disabled'}>
                  <b>${m.name}</b><span>${m.desc}</span>
                </button>`).join('')}
            </div>
          </div>` : `
          <button class="game-box" data-action="start" data-game="${g.id}" ${host && !few ? '' : 'disabled'}>
            <span class="game-icon">${g.icon}</span>
            <span class="game-name">${g.name}</span>
            <span class="game-desc">${g.desc}</span>
          </button>`)).join('')}
      </div>
      ${few ? `<p class="hint">「招待リンクをコピー」で友達を呼びましょう（${MIN_PLAYERS}人から遊べます）</p>` : ''}
      ${s.summary.kazu.games || s.summary.tier.games || s.summary.match.games ? '<div class="lobby-summary"><button class="btn" data-action="open-summary">📒 今日のまとめを見る</button></div>' : ''}
    </div>`;
}

function genreStageHtml() {
  const s = state;
  const me = isChooser();
  const browse = s.topic.browse;
  // 自分で選ぶときは、選んだジャンルのお題を一覧で出す
  const list = browse && s.topic.genre && s.topic.genre !== FREE_ID ? titlesFor(s.game, s.topic.genre) : [];
  const usedSet = new Set(s.usedTopics[s.game] ?? []);
  const listHtml = list.length ? `
      <div class="topic-list">
        ${list.map((x, i) => `<button class="topic-item ${x === s.topic.current ? 'selected' : ''} ${usedSet.has(x) ? 'used' : ''}" data-action="pick-topic" data-i="${i}" ${me ? '' : 'disabled'}>${esc(x)}${usedSet.has(x) ? '<span class="used-mark">遊んだ</span>' : ''}</button>`).join('')}
      </div>` : '';
  return `
    <div class="panel">
      <div class="chooser-banner ${me ? 'me' : ''}">
        🎲 今回のお題番${s.game === 'tier' && s.tierMode !== 'match' ? '（並べる人）' : ''}：<b>${me ? 'あなた' : `${esc(nameOf(s, s.topic.chooser))} さん`}</b>
      </div>
      <h3>ジャンルを選ぶ <span class="hint">${!me ? 'お題番の人が選びます' : browse ? 'ジャンルを押すと、お題が一覧で出ます' : '押すとルーレットが回ります。もう一度押すと回し直せます'}</span></h3>
      <div class="genre-grid">
        ${TOPIC_MODES.map((m) => `
          <button class="genre-box ${s.topic.genre === m.id ? 'selected' : ''} ${m.id === FREE_ID ? 'free' : ''}"
            data-action="${browse && m.id !== FREE_ID ? 'browse-genre' : 'choose-genre'}" data-id="${m.id}" ${me ? '' : 'disabled'}>
            <span class="genre-icon">${m.icon}</span>
            <span class="genre-name">${m.name}</span>
            ${m.id === FREE_ID ? '<span class="genre-sub">みんなで出し合う</span>' : ''}
          </button>`).join('')}
      </div>
      ${listHtml}
    </div>`;
}

function inputStageHtml() {
  const s = state;
  const subs = s.topic.submissions;
  const players = playersOf(s);
  const doneCount = players.filter((p) => p.id in subs).length;
  const mine = subs[pid];
  const form = mine === undefined ? `
      <form class="topic-input" data-form="submit-topic">
        <input data-keep="topic-input" maxlength="40" placeholder="やってみたいお題を入力" autocomplete="off">
        <div class="topic-input-buttons">
          <button class="btn primary" type="submit">決定</button>
          <button class="btn" type="button" data-action="omakase">おまかせ</button>
        </div>
      </form>` : `
      <div class="topic-submitted">
        <p>${mine ? `「<b>${esc(mine)}</b>」を出しました` : '<b>おまかせ</b>にしました'}</p>
        <button class="btn ghost" data-action="redo-topic">入力し直す</button>
      </div>`;
  return `
    <div class="panel input-panel">
      <h3>お題を考えよう <span class="hint">全員が入力するまで、誰が何を書いたかは見えません</span></h3>
      ${form}
      <div class="progress">
        <div class="progress-label">入力済み ${doneCount}/${players.length}人</div>
        <div class="progress-row">
          ${players.map((p) => `<span class="progress-chip ${p.id in subs ? 'done' : ''}">${p.id in subs ? '✓' : '…'} ${esc(p.name)}</span>`).join('')}
        </div>
      </div>
    </div>`;
}

function voteStageHtml() {
  const s = state;
  const t = s.topic;
  const cands = candidatesOf(s);
  const omakase = Object.entries(t.submissions).filter(([, text]) => !text).map(([id]) => nameOf(s, id));
  const decided = !!t.current;
  if (cands.length === 0) {
    return `<div class="panel waiting">お題が1つも出ませんでした（全員おまかせ）。${isHost() ? 'ジャンル選びに戻ってください。' : 'ホストがやり直します。'}</div>`;
  }
  const players = playersOf(s);
  const voted = players.filter((p) => p.id in t.votes).length;
  return `
    <div class="panel">
      <h3>${decided ? '投票結果' : 'やりたいお題に投票'} ${decided ? '' : `<span class="hint">投票済み ${voted}/${players.length}人。全員が投票すると決まります（同票ならランダム）</span>`}</h3>
      <ul class="vote-list">
        ${cands.map((c) => {
          const mineVote = t.votes[pid] === c.owner;
          const win = decided && t.by === c.owner;
          return `
            <li class="${mineVote ? 'voted' : ''} ${win && !spinAnim ? 'winner' : ''}">
              <span class="cand-text">${esc(c.text)}</span>
              <span class="cand-by">${esc(nameOf(s, c.owner))}</span>
              ${decided ? `<span class="vote-count">${t.tally?.[c.owner] ?? 0}票</span>`
                : `<button class="btn small ${mineVote ? 'primary' : ''}" data-action="vote" data-id="${c.owner}">${mineVote ? '投票中' : '投票する'}</button>`}
            </li>`;
        }).join('')}
      </ul>
      ${omakase.length ? `<p class="hint">おまかせ：${omakase.map(esc).join('、')}</p>` : ''}
    </div>`;
}

function shiftBadge(shift) {
  if (shift === null || shift === undefined) return '';
  const size = Math.abs(shift) >= 3 ? 'big' : '';
  return `<span class="shift ${shift === 0 ? 'ok' : size}">${shiftLabel(shift)}</span>`;
}

function cardHtml(card, { faceUp = false, draggable = false, classes = '', shift = null, tag = '' } = {}) {
  const color = colorAttrs(state, card.owner);
  const hidden = wordHidden(card);
  const word = hidden ? '？' : card.word;
  return `
    <div class="card ${faceUp ? 'face' : 'back'} ${color.light} ${hidden ? 'hidden-word' : ''} ${classes}" style="${color.style}" data-card="${card.id}" ${draggable ? `data-drag="${card.id}"` : ''} title="${esc(nameOf(state, card.owner))}：${esc(word)}">
      ${shiftBadge(shift)}${tag}
      <div class="card-owner">${esc(nameOf(state, card.owner))}</div>
      ${faceUp ? `<div class="card-num">${valueOf(card.id) ?? '…'}</div>` : '<div class="card-mark">?</div>'}
      <div class="card-word">${esc(word)}</div>
    </div>`;
}

function lineHtml() {
  const s = state;
  const playing = s.phase === 'playing';
  let inner;
  if (playing) {
    inner = s.line.map((id) => {
      const by = movedBy(id);
      const classes = [isFresh(id) ? 'fresh' : '', by ? 'moved' : ''].join(' ');
      const tag = by ? `<span class="move-tag">🔀 ${esc(by === pid ? 'あなた' : nameOf(s, by))}</span>` : '';
      return cardHtml(s.cards[id], { draggable: canArrange(), classes, tag });
    }).join('');
  } else {
    const { direction, count } = s.reveal;
    const ready = valuesReady();
    const nums = s.line.map(valueOf);
    const order = direction ? revealOrder(s.line.length, direction) : [];
    const revealed = new Set(order.slice(0, count));
    const wrong = direction && ready ? liveWrong(nums, direction, count) : new Set();
    const done = direction && count >= s.line.length;
    const shifts = done && ready ? positionShifts(nums) : null;
    const next = direction && !done ? order[count] : -1;
    inner = s.line.map((id, i) => {
      const cls = [
        wrong.has(i) ? 'wrong' : '',
        i === next && isHost() ? 'next' : '',
        revealed.has(i) && i === order[count - 1] && count > lastRevealCount ? 'flip-in' : '',
      ].join(' ');
      const card = cardHtml(s.cards[id], { faceUp: revealed.has(i), classes: cls, shift: shifts?.[i] ?? null });
      return i === next && isHost() ? `<div class="flip-target" data-action="flip">${card}</div>` : card;
    }).join('');
  }
  return `
    <div class="zone line-zone ${playing ? '' : 'locked'}" ${playing ? 'data-zone="line" data-axis="x"' : ''}>
      <div class="zone-head">
        <span class="axis">1 小さい</span>
        <span class="zone-title">並べる列</span>
        <span class="axis">大きい 100</span>
      </div>
      <div class="card-row">${inner || '<p class="zone-empty">ここにカードを小さい順に並べます</p>'}</div>
    </div>`;
}

function stagingHtml() {
  const s = state;
  const cards = s.staging.map((id) => {
    const by = movedBy(id);
    const tag = by ? `<span class="move-tag">↩️ ${esc(by === pid ? 'あなた' : nameOf(s, by))}</span>` : '';
    return cardHtml(s.cards[id], { draggable: canArrange(), classes: [isFresh(id) ? 'fresh' : '', by ? 'moved' : ''].join(' '), tag });
  }).join('');
  let hint = 'ドラッグして列に入れてください。カードをタップするとひとことを大きく表示します';
  if (!canArrange()) {
    const waiting = playersOf(s).filter((p) => Object.values(s.cards).some((c) => c.owner === p.id && !c.played));
    hint = `全員が書き終わると、ひとことが一斉に表示されます（まだの人：${waiting.map((p) => esc(p.name)).join('、')}）`;
  }
  return `
    <div class="zone staging-zone" data-zone="staging">
      <div class="zone-head"><span class="zone-title">待機エリア</span><span class="hint">${hint}</span></div>
      <div class="card-row">${cards || '<p class="zone-empty">まだカードはありません</p>'}</div>
    </div>`;
}

function resultHtml() {
  const s = state;
  const { direction, count } = s.reveal;
  if (!direction || count < s.line.length || !valuesReady()) return '';
  const nums = s.line.map(valueOf);
  const ok = isSuccess(nums);
  // ずれはカードの矢印で伝わるので、結果は見出しだけにする
  return `
    <div class="panel result ${ok ? 'success' : 'fail'}">
      <div class="result-title">${ok ? '🎉 成功！' : '😵 失敗…'}</div>
    </div>`;
}

// 全部めくったあとのワード振り返り。本当の数字の順に並べ、
// 順番を崩したカードだけに、ずれた向きで「強すぎた（大きく見えた）」「弱すぎた（小さく見えた）」を付ける
function reviewHtml() {
  const s = state;
  const { direction, count } = s.reveal;
  if (!direction || count < s.line.length || !valuesReady() || s.line.length < 2) return '';
  const nums = s.line.map(valueOf);
  const shifts = positionShifts(nums);
  const off = misplaced(nums);
  const rows = s.line
    .map((id, i) => ({ card: s.cards[id], value: nums[i], shift: off.has(i) ? shifts[i] : 0 }))
    .sort((a, b) => a.value - b.value);
  const maxAbs = Math.max(...rows.map((r) => Math.abs(r.shift)));
  const tag = (shift) => {
    if (shift === 0) return '<span class="rv-tag ok">順番どおり</span>';
    return shift < 0
      ? `<span class="rv-tag strong">強すぎた<small>（${-shift}つ大きく見えた）</small></span>`
      : `<span class="rv-tag weak">弱すぎた<small>（${shift}つ小さく見えた）</small></span>`;
  };
  return `
    <div class="panel review">
      <h3>📝 ワード振り返り <span class="hint">本当の数字の順に並べています</span></h3>
      <ul class="rv-list">
        ${rows.map((r) => {
          const color = colorAttrs(s, r.card.owner);
          const award = maxAbs > 0 && Math.abs(r.shift) === maxAbs ? '<span class="rv-award">😲 びっくりワード</span>' : '';
          return `
          <li class="rv-row">
            <span class="rv-num" style="${color.style}">${r.value}</span>
            <span class="rv-word">「${esc(r.card.word)}」<small>${esc(nameOf(s, r.card.owner))}</small></span>
            <span class="rv-tags">${tag(r.shift)}${award}</span>
          </li>`;
        }).join('')}
      </ul>
    </div>`;
}

// 数並べの結果を今日のまとめに記録する（ホスト、ホストがいないときは誰かの画面が1回だけ）
function recordKazuSummary() {
  const s = state;
  if (s.phase !== 'reveal' || !(isHost() || !isOnline(s.hostId))) return;
  const { direction, count } = s.reveal;
  if (!direction || count < s.line.length || !valuesReady() || s.summary.kazu.round === s.round) return;
  const nums = s.line.map(valueOf);
  const shifts = positionShifts(nums);
  const off = misplaced(nums);
  let best = null;
  s.line.forEach((id, i) => {
    if (off.has(i) && shifts[i] !== 0 && (!best || Math.abs(shifts[i]) > Math.abs(best.shift))) {
      const c = s.cards[id];
      best = { word: c.word, name: nameOf(s, c.owner), value: nums[i], shift: shifts[i], topic: topicText(s) };
    }
  });
  const ok = isSuccess(nums);
  const round = s.round;
  update((st) => {
    if (st.phase !== 'reveal' || st.round !== round || st.summary.kazu.round === round) return undefined;
    const k = st.summary.kazu;
    k.round = round;
    k.games += 1;
    if (ok) k.success += 1;
    if (best && (!k.surprise || Math.abs(best.shift) > Math.abs(k.surprise.shift))) k.surprise = best;
    return st;
  });
}

// ---------- 入れ替えログ（ホストだけ） ----------

function moveLogButton() {
  const n = state.moveLog.length;
  return n ? `<button class="btn ghost" data-action="open-movelog">📜 入れ替えログ（${n}）</button>` : '';
}

function renderMoveLog() {
  const open = moveLogOpen && state && isHost() && (state.phase === 'playing' || state.phase === 'reveal');
  patch(document.getElementById('movelog'), open ? moveLogHtml() : '');
}

function moveLogHtml() {
  const s = state;
  const time = (at) => new Date(at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const rows = [...s.moveLog].reverse().map((m) => {
    const color = colorAttrs(s, m.by);
    return `
      <li class="ml-row">
        <span class="ml-time">${time(m.at)}</span>
        <span class="ml-who" style="${color.style}"></span>
        <span class="ml-text">${esc(moveText(m, `${nameOf(s, m.by)} さん`))}</span>
      </li>`;
  }).join('');
  // 人ごとの回数
  const counts = {};
  s.moveLog.forEach((m) => { counts[m.by] = (counts[m.by] ?? 0) + 1; });
  const ranking = Object.entries(counts).sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `<span class="ml-count"><span class="pair-name" style="${colorAttrs(s, id).style}">${esc(nameOf(s, id))}</span> ${n}回</span>`).join('');
  return `
    <div class="modal-back" data-action="close-movelog">
      <div class="modal movelog-modal">
        <div class="modal-head">
          <h3>📜 入れ替えログ</h3>
          <button class="btn ghost" data-action="close-movelog">閉じる</button>
        </div>
        <p class="hint">このゲームで、列にあるカードを誰が動かしたかの記録です（新しい順）。ホストだけが見られます。</p>
        ${rows ? `<div class="ml-counts">${ranking}</div><ol class="ml-list">${rows}</ol>` : '<p class="hint">まだ誰も列のカードを動かしていません</p>'}
      </div>
    </div>`;
}

// ---------- 今日のまとめ ----------

function renderSummary() {
  patch(document.getElementById('summary'), summaryOpen && state ? summaryHtml() : '');
}

function summaryHtml() {
  const s = state;
  const sm = s.summary;
  const present = new Set(Object.keys(s.players));
  const nameChip = (id) => `<span class="pair-name" style="${colorAttrs(s, id).style}">${esc(nameOf(s, id))}</span>`;
  const counts = [];
  if (sm.kazu.games) counts.push(`<li>🔢 数並べ <b>${sm.kazu.games}</b>回 <span class="hint">（成功 ${sm.kazu.success}回）</span></li>`);
  if (sm.tier.games) counts.push(`<li>🎯 Tier表・当てる <b>${sm.tier.games}</b>回</li>`);
  if (sm.match.games) counts.push(`<li>🤝 相性診断 <b>${sm.match.games}</b>回</li>`);
  const cards = [];
  const sp = sm.kazu.surprise;
  if (sp) {
    cards.push(`
      <div class="sum-card">
        <div class="sum-label">😲 びっくりワード大賞</div>
        <div class="sum-big">「${esc(sp.word)}」</div>
        <div class="hint">${esc(sp.name)} さん・本当は <b>${sp.value}</b>（${sp.shift < 0 ? 'みんなにはもっと大きく見えた' : 'みんなにはもっと小さく見えた'}）</div>
        <div class="hint">お題：${esc(sp.topic ?? '')}</div>
      </div>`);
  }
  const points = Object.entries(sm.tier.points).filter(([id]) => present.has(id)).sort((a, b) => b[1] - a[1]);
  if (points.length && points[0][1] > 0) {
    const medals = ['🥇', '🥈', '🥉'];
    cards.push(`
      <div class="sum-card">
        <div class="sum-label">🎯 予想王</div>
        <ol class="sum-rank">${points.slice(0, 3).map(([id, p], i) => `<li>${medals[i]} ${nameChip(id)} <b>${p}点</b>${s.wins[id] ? ` <span class="hint">🏆${s.wins[id]}</span>` : ''}</li>`).join('')}</ol>
      </div>`);
  }
  const pairs = Object.entries(sm.match.pairs)
    .map(([k, p]) => { const [a, b] = k.split('_'); return { a, b, pct: p.max ? Math.round((p.sum / p.max) * 100) : 0 }; })
    .filter((p) => present.has(p.a) && present.has(p.b))
    .sort((x, y) => y.pct - x.pct);
  if (pairs.length) {
    cards.push(`
      <div class="sum-card">
        <div class="sum-label">💞 今日のベストコンビ</div>
        <div class="sum-big">${nameChip(pairs[0].a)} × ${nameChip(pairs[0].b)}</div>
        <div class="hint">相性 <b>${pairs[0].pct}%</b></div>
      </div>`);
  }
  const topics = [...(s.usedTopics.kazu ?? []), ...(s.usedTopics.tier ?? [])];
  const body = counts.length ? `
      <ul class="sum-counts">${counts.join('')}</ul>
      ${cards.length ? `<div class="sum-cards">${cards.join('')}</div>` : ''}
      ${topics.length ? `<h4>遊んだお題</h4><div class="sum-topics">${topics.map((t) => `<span>${esc(t.split(NAME_MARK).join('〇〇'))}</span>`).join('')}</div>` : ''}`
    : '<p class="hint">まだ何も遊んでいません。遊ぶと、ここに今日の思い出がたまっていきます。</p>';
  return `
    <div class="modal-back" data-action="close-summary">
      <div class="modal summary-modal">
        <div class="modal-head">
          <h3>📒 今日のまとめ</h3>
          <button class="btn ghost" data-action="close-summary">閉じる</button>
        </div>
        <p class="hint">部屋を解散するまでの記録です。スクリーンショットで残せます。</p>
        ${body}
      </div>
    </div>`;
}

// ---------- 操作エリア ----------

function controlsHtml() {
  const s = state;
  if (s.phase === 'lobby') return '';
  if (s.phase === 'tier') return tier.controlsHtml();
  if (s.phase === 'matchResult') return tier.matchResultControlsHtml();
  if (s.phase === 'topic') return isChooser() || isHost() ? topicControlsHtml() : topicWaitingHtml();
  if (s.phase === 'playing') return `${handHtml()}${isHost() ? hostPlayingHtml() : ''}`;
  return isHost() ? hostRevealHtml() : `<div class="panel waiting">${revealStatus()}</div>`;
}

// お題選びの操作。お題番が中心に操作し、ホストは困ったときのために同じ操作と「とばす」ができる
// 一度ルーレットを回したら、お題を一覧から自分で選べるようにする
function browseToggle(t) {
  return t.browse
    ? '<button class="btn ghost" data-action="browse-off">🎲 ルーレットに戻す</button>'
    : '<button class="btn ghost" data-action="browse-on">📋 自分で選ぶ</button><span class="hint">ジャンルを押すと回し直せます</span>';
}

function topicControlsHtml() {
  const t = state.topic;
  const back = '<button class="btn ghost" data-action="back-to-genre">ジャンル選びに戻る</button>';
  const hostExtras = isHost()
    ? `<button class="btn ghost" data-action="skip-chooser">お題番をとばす</button>
       <button class="btn ghost" data-action="abort">ロビーに戻る</button>` : '';
  let main;
  if (t.current && t.ready) {
    main = '<span class="hint">数字を配っています…</span>';
  } else if (t.current) {
    // 枚数はお題を見てから決める。変えた枚数は次のゲームにも引き継ぐ
    main = `
      ${state.game === 'tier' ? '' : `<label class="per-player">1人
        <select data-change="per-player">
          ${[1, 2, 3].map((k) => `<option value="${k}" ${state.settings.perPlayer === k ? 'selected' : ''}>${k}枚</option>`).join('')}
        </select>
      </label>`}
      <button class="btn primary big" data-action="begin-play" ${spinAnim ? 'disabled' : ''}>このお題で始める</button>
      ${t.step === 'choose' ? (isChooser() ? browseToggle(t) : '') : back}`;
  } else if (t.step === 'input') {
    main = `
      <button class="btn" data-action="close-input">締め切って投票へ</button>
      <span class="hint">全員が入力すると自動で投票に進みます</span>
      ${back}`;
  } else if (t.step === 'vote') {
    main = `
      ${candidatesOf(state).length ? '<button class="btn" data-action="close-vote">締め切って決める</button>' : ''}
      ${back}`;
  } else {
    main = isChooser()
      ? '<span class="hint">あなたがお題番です。ジャンルを選んでください</span>'
      : `<span class="hint">${esc(nameOf(state, t.chooser))} さんがお題を選んでいます</span>`;
  }
  return `<div class="panel host-panel row">${main}${hostExtras}</div>`;
}

function topicWaitingHtml() {
  const t = state.topic;
  const who = esc(nameOf(state, t.chooser));
  if (t.current) return `<div class="panel waiting">${who} さんがゲームを始めるのを待っています…${state.game === 'tier' ? '' : `（1人${state.settings.perPlayer}枚）`}</div>`;
  if (t.step === 'choose') return `<div class="panel waiting">お題番の ${who} さんがお題を選んでいます…</div>`;
  return '';
}

function handHtml() {
  const s = state;
  const mine = Object.values(s.cards).filter((c) => c.owner === pid);
  if (mine.length === 0) return '<div class="panel waiting">観戦中です。次のゲームから参加できます。</div>';
  const unplayed = mine.filter((c) => !c.played).sort((a, b) => (valueOf(a.id) ?? 0) - (valueOf(b.id) ?? 0));
  if (unplayed.length === 0) return '<div class="panel waiting">手札をすべて出しました。みんなで並べ方を相談しましょう。</div>';
  return `
    <div class="panel hand">
      <h3>あなたの手札 <span class="hint">数字は自分にしか見えません。出したカードは戻せず、ひとことも変えられません${s.style === 'all' ? '。全員が書き終わるまで、ほかの人にはひとことは「？」に見えます' : ''}</span></h3>
      <div class="hand-row">
        ${unplayed.map((c) => `
          <form class="hand-card" data-form="play" data-id="${c.id}">
            <div class="card face mine" style="${colorAttrs(s, pid).style}"><div class="card-num">${valueOf(c.id) ?? '…'}</div></div>
            <input data-keep="word-${c.id}" maxlength="40" placeholder="ひとこと" autocomplete="off" required>
            <button class="btn primary" type="submit">出す</button>
          </form>`).join('')}
      </div>
    </div>`;
}

function hostPlayingHtml() {
  const s = state;
  const allPlayed = Object.values(s.cards).every((c) => c.played);
  const ready = allPlayed && s.staging.length === 0 && s.line.length > 0;
  const reason = !allPlayed ? '全員がカードを出すと押せます' : s.staging.length > 0 ? '待機エリアのカードを列に入れると押せます' : '';
  return `
    <div class="panel host-panel row">
      <button class="btn primary big" data-action="to-reveal" ${ready ? '' : 'disabled'}>答え合わせへ</button>
      ${reason ? `<span class="hint">${reason}</span>` : '<span class="hint">押すと並びが確定し、動かせなくなります</span>'}
      ${moveLogButton()}
      <button class="btn ghost" data-action="abort">ゲームをやめてロビーへ</button>
    </div>`;
}

function hostRevealHtml() {
  const s = state;
  const { direction, count } = s.reveal;
  if (!direction) {
    return `
      <div class="panel host-panel row">
        <span>どちらからめくりますか？</span>
        <button class="btn primary" data-action="direction" data-dir="asc">下から（小さい方から）</button>
        <button class="btn primary" data-action="direction" data-dir="desc">上から（大きい方から）</button>
        ${moveLogButton()}
      </div>`;
  }
  if (count < s.line.length) {
    return `
      <div class="panel host-panel row">
        <button class="btn primary big" data-action="flip">めくる（${count}/${s.line.length}）</button>
        <span class="hint">光っているカードをクリックしてもめくれます</span>
        ${moveLogButton()}
      </div>`;
  }
  return `
    <div class="panel host-panel row">
      <button class="btn primary big" data-action="next-game">続ける</button>
      <span class="hint">次の人がお題を選びます</span>
      ${moveLogButton()}
    </div>`;
}

function revealStatus() {
  const { direction, count } = state.reveal;
  if (!direction) return 'ホストが答え合わせの準備をしています…';
  if (count < state.line.length) return `${direction === 'asc' ? '下' : '上'}からめくっています（${count}/${state.line.length}）`;
  return 'ホストが次のゲームを準備しています…';
}

// ---------- 設定（右上の歯車） ----------

const PLAY_STYLES = [
  { id: 'one', name: '1枚ずつ出す', desc: '書けた人から順にカードを出し、出たカードからどんどん並べていく' },
  { id: 'all', name: '一斉に公開', desc: '全員がひとことを書き終わるまで「？」で隠し、そろったら一気に表示して並べる' },
];

// 数並べの最中に出し方を変えられるか。まだ誰もカードを出していなければどちらへも、
// 出したあとでも「1枚ずつ」へは変えられる（隠していたワードが見えるようになるだけなので）
function canChangeStyleNow(s, style) {
  if (s.phase !== 'playing' || s.style === style) return false;
  const anyPlayed = Object.values(s.cards).some((c) => c.played);
  return !anyPlayed || style === 'one';
}

function styleHint(s) {
  if (s.phase !== 'playing' && s.phase !== 'reveal') return '';
  if (s.phase === 'reveal') return '。いまのゲームには次のゲームから反映されます';
  const anyPlayed = Object.values(s.cards).some((c) => c.played);
  return anyPlayed
    ? '。カードが出たあとは「1枚ずつ出す」にだけ、いまのゲームでも切り替えられます'
    : '。まだ誰もカードを出していないので、いまのゲームにもすぐ反映されます';
}

const volumeIcon = (v) => (v === 0 ? '🔇' : v < 0.5 ? '🔉' : '🔊');

function renderSettings() {
  patch(document.getElementById('settings'), settingsOpen && state ? settingsHtml() : '');
}

function settingsHtml() {
  const s = state;
  const host = isHost();
  const mine = colorOf(s, pid);
  return `
    <div class="modal-back" data-action="close-settings">
      <div class="modal settings-modal">
        <div class="modal-head">
          <h3>⚙ 設定</h3>
          <button class="btn ghost" data-action="close-settings">閉じる</button>
        </div>
        <section class="set-sec">
          <h4>効果音の音量</h4>
          <label class="volume">
            <span id="volume-icon">${volumeIcon(sound.volume)}</span>
            <input type="range" min="0" max="100" step="5" value="${Math.round(sound.volume * 100)}" data-keep="volume" data-input="volume" data-change="volume" aria-label="効果音の音量">
            <span id="volume-text">${Math.round(sound.volume * 100)}%</span>
          </label>
        </section>
        <section class="set-sec">
          <h4>今日のまとめ</h4>
          <button class="btn" data-action="open-summary">📒 今日のまとめを見る</button>
        </section>
        <section class="set-sec">
          <h4>カードの色</h4>
          <div class="color-row">${previewCardHtml(mine)}${colorPickerHtml(mine, takenColors(s, pid))}</div>
        </section>
        ${host ? `
        <section class="set-sec">
          <h4>数並べの出し方 <span class="hint">ホストだけが変えられます${styleHint(s)}</span></h4>
          <div class="style-options">
            ${PLAY_STYLES.map((o) => `
              <button class="style-option ${s.settings.playStyle === o.id ? 'selected' : ''}" data-action="play-style" data-id="${o.id}">
                <b>${o.name}</b><span>${o.desc}</span>
              </button>`).join('')}
          </div>
        </section>
        <section class="set-sec">
          <h4>Tier表で並べる数 <span class="hint">次のゲームから反映されます</span></h4>
          <select data-change="tier-count">
            ${[3, 4, 5, 6, 7].map((k) => `<option value="${k}" ${s.settings.tierCount === k ? 'selected' : ''}>上位${k}つ</option>`).join('')}
          </select>
          ${Object.keys(s.wins).length ? '<button class="btn ghost" data-action="reset-wins">勝ち数をリセット</button>' : ''}
        </section>
        <section class="set-sec">
          <h4>相性診断の結果発表 <span class="hint">いつでもホストが「ここで結果発表」できます</span></h4>
          <select data-change="match-rounds">
            ${[3, 4, 5, 6, 7, 8, 9, 10].map((k) => `<option value="${k}" ${s.settings.matchRounds === k ? 'selected' : ''}>${k}回遊んだら</option>`).join('')}
            <option value="0" ${s.settings.matchRounds === 0 ? 'selected' : ''}>エンドレス</option>
          </select>
        </section>
        <section class="set-sec">
          <h4>ゲーム履歴</h4>
          <button class="btn" data-action="open-history">履歴を見る</button>
        </section>` : ''}
        <section class="set-sec">
          <h4>部屋</h4>
          ${host
            ? '<button class="btn danger-btn" data-action="dissolve">部屋を解散する</button> <span class="hint">全員がトップ画面に戻ります</span>'
            : '<button class="btn danger-btn" data-action="leave">部屋から退出する</button>'}
        </section>
      </div>
    </div>`;
}

// ---------- 履歴（ホストだけ） ----------

async function saveHistoryIfDone() {
  const s = state;
  if (!isHost() || s.phase !== 'reveal') return;
  const { direction, count } = s.reveal;
  if (!direction || count < s.line.length || s.savedRound === s.round || !valuesReady()) return;
  if (!account.isGoogle) return;
  const nums = s.line.map(valueOf);
  const wrong = liveWrong(nums, direction, count);
  await update((st) => (st.savedRound === st.round ? undefined : { ...st, savedRound: st.round }));
  await history.add({
    id: randomId(),
    at: Date.now(),
    topic: topicText(s),
    direction,
    success: isSuccess(nums),
    cards: s.line.map((id, i) => ({
      name: nameOf(s, s.cards[id].owner),
      word: s.cards[id].word,
      value: valueOf(id),
      wrong: wrong.has(i),
    })),
  });
}

async function renderHistoryModal() {
  const el = document.getElementById('modal');
  if (!historyOpen || !isHost()) {
    el.innerHTML = '';
    return;
  }
  if (!account.isGoogle) {
    el.innerHTML = `
      <div class="modal-back" data-action="close-history">
        <div class="modal">
          <div class="modal-head">
            <h3>ゲーム履歴</h3>
            <button class="btn ghost" data-action="close-history">閉じる</button>
          </div>
          <p>履歴を残すには、<b>部屋を作る前に</b>トップ画面で「Google でログイン」してください。</p>
          <p class="hint">部屋の途中でログインするとホストが入れ替わってしまうため、トップ画面でのみログインできます。</p>
        </div>
      </div>`;
    return;
  }
  const list = await history.list();
  const fmt = (t) => new Date(t).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  el.innerHTML = `
    <div class="modal-back" data-action="close-history">
      <div class="modal">
        <div class="modal-head">
          <h3>ゲーム履歴</h3>
          <button class="btn ghost" data-action="close-history">閉じる</button>
        </div>
        <p class="hint">この履歴は Google でログインしたあなただけが見られます</p>
        ${list.length === 0 ? '<p>まだ履歴はありません</p>' : list.map((h) => {
          // ずれは保存した数字から計算する（古い履歴にも矢印が付く）
          const shifts = positionShifts(h.cards.map((c) => c.value));
          return `
          <div class="hist ${h.success ? 'success' : 'fail'}">
            <div class="hist-head">
              <span class="hist-result">${h.success ? '成功' : '失敗'}</span>
              <span class="hist-topic">${esc(h.topic)}</span>
              <span class="hist-date">${fmt(h.at)}・${h.direction === 'asc' ? '下から' : '上から'}</span>
            </div>
            <div class="hist-cards">${h.cards.map((c, i) => `
              <span class="mini ${c.wrong ? 'wrong' : ''}">
                ${shiftBadge(shifts[i])}
                <b>${c.value}</b>${esc(c.name)}<i>${esc(c.word)}</i>
              </span>`).join('')}</div>
          </div>`;
        }).join('')}
      </div>
    </div>`;
}

// ---------- 操作 ----------

const tier = createTier({
  state: () => state,
  pid: () => pid,
  roomId: () => roomId,
  update,
  store,
  esc,
  nameOf,
  playersOf,
  isHost,
  isOnline,
  colorAttrs,
  banner,
  toast,
  sound,
  confetti,
  requestRender,
});

const actions = {
  'reset-wins'() {
    if (!window.confirm('Tier表の勝ち数を全員0に戻しますか？')) return;
    update((s) => {
      s.wins = {};
      return s;
    });
  },

  async 'copy-invite'() {
    try {
      await navigator.clipboard.writeText(inviteUrl());
      toast('招待リンクをコピーしました');
    } catch {
      window.prompt('このリンクを友達に送ってください', inviteUrl());
    }
  },

  'remove-player'(el) {
    const id = el.dataset.id;
    if (state.phase === 'playing'
        && !window.confirm(`${nameOf(state, id)} さんを外しますか？（その人のカードは場から取り除かれます）`)) return;
    update((s) => (s.phase === 'reveal' ? undefined : removePlayer(s, id)));
  },

  async dissolve() {
    if (!window.confirm('部屋を解散しますか？（全員がトップ画面に戻り、今日のまとめも消えます）')) return;
    settingsOpen = false;
    const id = roomId;
    stopRoomListeners();
    await store.leavePresence(id, pid);
    await store.deleteRoom(id);
    goHome();
    toast('部屋を解散しました');
  },

  async leave() {
    if (!window.confirm('この部屋から退出しますか？')) return;
    settingsOpen = false;
    const id = roomId;
    stopRoomListeners();
    await store.update(id, (s) => removePlayer(s, pid));
    await store.leavePresence(id, pid);
    goHome();
    toast('部屋から退出しました');
  },

  'open-movelog'() {
    moveLogOpen = true;
    renderMoveLog();
  },

  'close-movelog'() {
    moveLogOpen = false;
    renderMoveLog();
  },

  'open-summary'() {
    settingsOpen = false;
    summaryOpen = true;
    renderSettings();
    renderSummary();
  },

  'close-summary'() {
    summaryOpen = false;
    renderSummary();
  },

  'open-settings'() {
    settingsOpen = true;
    renderSettings();
  },

  'close-settings'() {
    settingsOpen = false;
    renderSettings();
  },

  'pick-color'(el) {
    pickColor(el.dataset.color);
  },

  'play-style'(el) {
    update((s) => {
      const style = el.dataset.id === 'all' ? 'all' : 'one';
      s.settings.playStyle = style;
      if (canChangeStyleNow(s, style)) {
        s.style = style;
        s.wordsOpen = false;
      }
      return s;
    });
  },

  'take-host'() {
    update((s) => {
      if (s.hostId === pid || !s.players[pid]) return undefined;
      s.hostId = pid;
      return s;
    });
  },

  start(el) {
    const game = el.dataset.game;
    if (game !== 'kazu' && game !== 'tier') return;
    const mode = el.dataset.mode === 'match' ? 'match' : 'guess';
    update((s) => {
      if (s.phase !== 'lobby' || Object.keys(s.players).length < MIN_PLAYERS) return undefined;
      s.game = game;
      if (game === 'tier') {
        s.tierMode = mode;
        // 相性診断は、ロビーから始めるたびに相性を0から貯め直す
        if (mode === 'match') s.match = { rounds: 0, pairs: {} };
      }
      return toTopic(s);
    });
  },

  'match-result'() {
    update((s) => {
      if (s.phase !== 'tier' || s.tier?.mode !== 'match' || s.tier.step !== 'reveal') return undefined;
      s.phase = 'matchResult';
      return s;
    });
  },

  'match-again'() {
    update((s) => {
      if (s.phase !== 'matchResult') return undefined;
      s.match = { rounds: 0, pairs: {} };
      return toTopic(backToLobby(s));
    });
  },

  'browse-on'() {
    update((s) => {
      if (s.phase !== 'topic') return undefined;
      s.topic.browse = true;
      return s;
    });
  },

  'browse-off'() {
    update((s) => {
      if (s.phase !== 'topic') return undefined;
      s.topic.browse = false;
      return s;
    });
  },

  'browse-genre'(el) {
    const genre = el.dataset.id;
    update((s) => {
      if (s.phase !== 'topic' || s.topic.step !== 'choose') return undefined;
      s.topic.genre = genre;
      return s;
    });
  },

  'pick-topic'(el) {
    const text = titlesFor(state.game, state.topic.genre)[Number(el.dataset.i)];
    if (!text) return;
    const r = Math.random();
    update((s) => {
      if (s.phase !== 'topic' || s.topic.step !== 'choose') return undefined;
      s.topic = { ...newTopic(s.topic.chooser), genre: s.topic.genre, current: text, browse: true };
      return assignTarget(s, r);
    });
  },

  'skip-chooser'() {
    update((s) => {
      if (s.phase !== 'topic') return undefined;
      const chooser = nextChooser(s, s.topic.chooser);
      s.topic = newTopic(chooser);
      s.lastChooser = chooser;
      return s;
    });
  },

  // ジャンルのボックスを押す。自由入力なら入力画面へ、それ以外はルーレットを回す
  'choose-genre'(el) {
    const genre = el.dataset.id;
    if (genre === FREE_ID) {
      update((s) => {
        s.topic = { ...newTopic(s.topic.chooser), step: 'input', genre };
        return s;
      });
      return;
    }
    const list = titlesFor(state.game, genre);
    if (list.length === 0) return;
    const used = new Set(state.usedTopics[state.game] ?? []);
    const fresh = list.filter((t) => !used.has(t) && t !== state.topic.current);
    const options = fresh.length ? fresh : list.length > 1 ? list.filter((t) => t !== state.topic.current) : list;
    const pick = options[Math.floor(Math.random() * options.length)];
    const r = Math.random();
    const spin = spinTopic(list, pick);
    update((s) => {
      s.topic = { ...newTopic(s.topic.chooser), genre, current: pick, spin: { ...spin } };
      return assignTarget(s, r);
    });
  },

  omakase() {
    submitTopic('');
  },

  'redo-topic'() {
    update((s) => {
      if (s.topic.step !== 'input') return undefined;
      delete s.topic.submissions[pid];
      return s;
    });
  },

  'close-input'() {
    update((s) => {
      if (s.topic.step !== 'input') return undefined;
      s.topic.step = 'vote';
      return s;
    });
  },

  vote(el) {
    update((s) => {
      if (s.topic.step !== 'vote' || s.topic.current) return undefined;
      s.topic.votes[pid] = el.dataset.id;
      return advanceTopic(s);
    });
  },

  'close-vote'() {
    update((s) => {
      if (s.topic.step !== 'vote' || s.topic.current) return undefined;
      return decideByVote(s);
    });
  },

  'back-to-genre'() {
    update((s) => {
      s.topic = newTopic(s.topic.chooser);
      return s;
    });
  },

  // 数字を配れるのはホストだけ（セキュリティルール）。お題番が押したら合図を出し、ホストの画面が配る
  'begin-play'() {
    if (state.game === 'tier') {
      update((s) => (s.phase === 'topic' && s.topic.current ? startTier(s) : undefined));
      return;
    }
    if (isHost()) {
      dealAndStart();
      return;
    }
    update((s) => {
      if (s.phase !== 'topic' || !s.topic.current) return undefined;
      s.topic.ready = true;
      return s;
    });
  },

  'to-reveal'() {
    update((s) => {
      const allPlayed = Object.values(s.cards).every((c) => c.played);
      if (s.phase !== 'playing' || !allPlayed || s.staging.length > 0 || s.line.length === 0) return undefined;
      s.phase = 'reveal';
      s.reveal = { direction: null, count: 0 };
      return s;
    });
  },

  direction(el) {
    update((s) => {
      if (s.phase !== 'reveal' || s.reveal.direction) return undefined;
      s.reveal.direction = el.dataset.dir;
      return s;
    });
  },

  flip() {
    update((s) => {
      if (s.phase !== 'reveal' || !s.reveal.direction || s.reveal.count >= s.line.length) return undefined;
      s.reveal.count += 1;
      return s;
    });
  },

  async 'next-game'() {
    await update((s) => toTopic(backToLobby(s)));
    // 配った数字を消せるのはホストだけ（Tier表では並べる人も次へ進める）
    if (isHost()) store.clearDeal(roomId);
  },

  async abort() {
    if (state.phase !== 'topic' && !window.confirm('ゲームをやめてロビーに戻りますか？')) return;
    await update(backToLobby);
    store.clearDeal(roomId);
  },

  'open-history'() {
    settingsOpen = false;
    renderSettings();
    historyOpen = true;
    renderHistoryModal();
  },

  'close-history'() {
    historyOpen = false;
    renderHistoryModal();
  },
};

Object.assign(actions, tier.actions);

// 数字を配ってゲームを始める（ホストの画面だけが実行する）
let dealing = false;
async function dealAndStart() {
  if (dealing || !isHost()) return;
  dealing = true;
  try {
    const ids = playersOf(state).map((p) => p.id);
    if (ids.length < MIN_PLAYERS || !state.topic.current) return;
    // 数字（本人しか読めない場所）を先に書いてから、ゲームを始める
    const { cards, hands, values: allValues } = deal(ids, state.settings.perPlayer);
    await store.deal(roomId, hands, allValues);
    await update((s) => {
      if (s.phase !== 'topic' || !s.topic.current) return undefined;
      markTopicUsed(s);
      s.cards = cards;
      s.line = [];
      s.staging = [];
      s.reveal = null;
      s.round += 1;
      s.style = s.settings.playStyle;
      s.wordsOpen = false;
      s.moveLog = [];
      s.lastMove = null;
      s.phase = 'playing';
      return s;
    });
  } finally {
    dealing = false;
  }
}

// 次のお題番でお題選びを始める。人数が足りなければロビーのまま
function toTopic(s) {
  if (Object.keys(s.players).length < MIN_PLAYERS) return s;
  const chooser = nextChooser(s, s.lastChooser);
  s.phase = 'topic';
  s.topic = newTopic(chooser);
  s.lastChooser = chooser;
  return s;
}

function backToLobby(s) {
  s.phase = 'lobby';
  s.cards = {};
  s.line = [];
  s.staging = [];
  s.reveal = null;
  s.tier = null;
  s.topic = newTopic();
  s.moveLog = [];
  s.lastMove = null;
  return s;
}

// 部屋から1人抜ける（ホストが外す・本人が退出する）。
// 答え合わせ中はカードを場に残して名前だけ抜け、それ以外はその人のカードも取り除く
function removePlayer(s, id) {
  if (!s.players[id]) return undefined;
  // お題番の人が抜けたら、次の人にお題番を回す
  if (s.topic.chooser === id) {
    const next = nextChooser(s, id);
    s.topic.chooser = next === id ? null : next;
    s.lastChooser = s.topic.chooser;
  }
  delete s.players[id];
  if (!tierRemovePlayer(s, id)) backToLobby(s); // 並べる人が抜けたら、そのゲームは終わり
  delete s.topic.submissions[id];
  delete s.topic.votes[id];
  if (s.phase !== 'reveal') {
    const removed = new Set(Object.values(s.cards).filter((c) => c.owner === id).map((c) => c.id));
    removed.forEach((cid) => delete s.cards[cid]);
    s.line = s.line.filter((cid) => !removed.has(cid));
    s.staging = s.staging.filter((cid) => !removed.has(cid));
  }
  return advanceTopic(openWordsIfReady(s));
}

// 一斉公開のゲームでは、全員のカードが出そろった時点でひとことを表示する
function openWordsIfReady(s) {
  const cards = Object.values(s.cards);
  if (s.phase === 'playing' && s.style === 'all' && cards.length && cards.every((c) => c.played)) s.wordsOpen = true;
  return s;
}

// ひとことを「？」で隠しておくか（自分のカードは自分には見える）
const wordHidden = (card) => state.phase === 'playing' && state.style === 'all' && !state.wordsOpen && card.owner !== pid;
const canArrange = () => state.phase === 'playing' && (state.style !== 'all' || state.wordsOpen);

// 全員がお題を入力したら投票へ、全員が投票したら集計へ自動で進む
function advanceTopic(s) {
  if (s.phase !== 'topic') return s;
  const ids = Object.keys(s.players);
  if (s.topic.step === 'input' && ids.every((id) => id in s.topic.submissions)) {
    s.topic.step = 'vote';
  }
  if (s.topic.step === 'vote' && !s.topic.current && candidatesOf(s).length > 0
      && ids.every((id) => id in s.topic.votes)) {
    decideByVote(s);
  }
  return s;
}

function submitTopic(text) {
  update((s) => {
    if (s.phase !== 'topic' || s.topic.step !== 'input') return undefined;
    s.topic.submissions[pid] = text;
    return advanceTopic(s);
  });
}

const forms = {
  ...tier.forms,

  'submit-topic'(form) {
    const input = form.querySelector('input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    submitTopic(text);
  },

  play(form) {
    const id = form.dataset.id;
    const input = form.querySelector('input');
    const word = input.value.trim();
    if (!word) return;
    update((s) => {
      const card = s.cards[id];
      if (s.phase !== 'playing' || !card || card.owner !== pid || card.played) return undefined;
      card.played = true;
      card.word = word;
      s.staging.push(id);
      return openWordsIfReady(s);
    });
  },
};

// バーを動かしている間は画面を描き直さず、数字とアイコンだけ書き換える
const inputs = {
  volume(el) {
    const v = Number(el.value) / 100;
    sound.setVolume(v);
    document.getElementById('volume-icon').textContent = volumeIcon(v);
    document.getElementById('volume-text').textContent = `${el.value}%`;
  },
};

const changes = {
  'match-rounds'(el) {
    update((s) => {
      const n = Number(el.value);
      s.settings.matchRounds = n === 0 ? 0 : Math.min(10, Math.max(3, n || 5));
      return s;
    });
  },

  'tier-count'(el) {
    update((s) => {
      s.settings.tierCount = Math.min(7, Math.max(3, Number(el.value) || 5));
      return s;
    });
  },

  // 手を離したら、その音量で試しに鳴らす
  volume() {
    sound.pop();
  },

  'custom-color'(el) {
    pickColor(el.value);
  },

  'per-player'(el) {
    update((s) => {
      if (s.phase !== 'topic' || s.topic.ready) return undefined;
      s.settings.perPlayer = Number(el.value);
      return s;
    });
  },
};

// 場のカードをタップすると、名前とひとことの全文を大きく表示する
let lastDragEnd = 0;
function showCardDetail(cardEl) {
  const card = state?.cards[cardEl.dataset.card];
  if (!card) return;
  const faceUp = cardEl.classList.contains('face');
  const word = wordHidden(card) ? '？（全員が書き終わると表示されます）' : card.word;
  const el = document.createElement('div');
  el.className = 'card-detail-back';
  el.innerHTML = `
    <div class="card-detail">
      <div class="detail-owner">${esc(nameOf(state, card.owner))} さんのカード</div>
      ${faceUp ? `<div class="detail-num">${valueOf(card.id) ?? '…'}</div>` : ''}
      <div class="detail-word">${esc(word)}</div>
      <button class="btn">閉じる</button>
    </div>`;
  el.addEventListener('click', () => el.remove());
  document.body.appendChild(el);
}

app.addEventListener('click', (e) => {
  const cardEl = e.target.closest('.card[data-card]');
  if (cardEl && !e.target.closest('[data-action]')) {
    if (Date.now() - lastDragEnd > 300) showCardDetail(cardEl);
    return;
  }
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  if (el.closest('.tier-picker') && Date.now() - lastDragEnd < 300) return;
  // モーダルの外側（暗い部分）をクリックしたときだけ閉じる
  if (el.classList.contains('modal-back') && e.target !== el) return;
  actions[el.dataset.action]?.(el);
});

app.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  forms[form.dataset.form]?.(form);
});

app.addEventListener('input', (e) => {
  const el = e.target.closest('[data-input]');
  if (el) inputs[el.dataset.input]?.(el);
});

app.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (el) changes[el.dataset.change]?.(el);
});

// 日本語入力の変換中に画面を書き換えると入力が途切れるので、変換が終わるまで待つ
const flushRender = () => {
  if (renderQueued && !dragging && !isComposing()) requestRender();
};
document.addEventListener('compositionstart', (e) => { composingEl = e.target; });
document.addEventListener('compositionend', () => {
  composingEl = null;
  flushRender();
});
// 変換の途中でボタンを押したときなど、compositionend が来ないことがある
document.addEventListener('focusout', (e) => {
  if (e.target !== composingEl) return;
  composingEl = null;
  setTimeout(flushRender, 0);
});
// 変換していない入力が来たとき・フォームを送ったときも、変換は終わっている
document.addEventListener('input', (e) => {
  if (e.target === composingEl && e.isComposing === false) {
    composingEl = null;
    flushRender();
  }
});
document.addEventListener('submit', () => {
  composingEl = null;
  setTimeout(flushRender, 0);
}, true);
// 念のため：待たせている書き換えが残っていたら、1秒ごとに確かめて反映する
setInterval(flushRender, 1000);

setupDrag({
  onDragChange(on) {
    dragging = on;
    if (!on) lastDragEnd = Date.now();
    if (!on && renderQueued) requestRender();
  },
  onDrop(id, zone, index) {
    if (zone.startsWith('tier-')) {
      tier.onDrop(id, zone, index);
      return;
    }
    const moveId = randomId();
    update((s) => {
      if (s.phase !== 'playing' || !s.cards[id]?.played || (s.style === 'all' && !s.wordsOpen)) return undefined;
      const before = s.line.indexOf(id);
      s.line = s.line.filter((x) => x !== id);
      s.staging = s.staging.filter((x) => x !== id);
      if (zone === 'line') s.line.splice(Math.min(index, s.line.length), 0, id);
      else s.staging.push(id);
      // すでに列にあったカードを動かしたら、誰が何を動かしたかを全員に知らせる
      if (before >= 0) {
        const after = s.line.indexOf(id);
        let move = null;
        if (after < 0) {
          move = { kind: 'out', dir: null, passed: [] };
        } else if (after > before) {
          move = { kind: 'swap', dir: 'right', passed: s.line.slice(before, after) };
        } else if (after < before) {
          move = { kind: 'swap', dir: 'left', passed: s.line.slice(after + 1, before + 1) };
        }
        if (move) {
          s.lastMove = { id: moveId, by: pid, card: id, round: s.round, ...move };
          s.moveLog.push({ ...s.lastMove, at: store.now() });
          if (s.moveLog.length > 200) s.moveLog = s.moveLog.slice(-200);
        }
      }
      return s;
    });
  },
});

// ---------- 起動 ----------

(async function init() {
  app.innerHTML = '<main class="entry"><p class="hint">接続しています…</p></main>';
  try {
    pid = (await account.ready()).uid;
  } catch (err) {
    renderMessage('接続できませんでした', `通信状態を確認して、ページを再読み込みしてください（${err.code ?? err.message}）`);
    return;
  }
  if (!roomId) {
    renderEntry({ mode: 'create' });
    return;
  }
  const room = await store.get(roomId);
  if (!room) {
    renderMessage('部屋が見つかりません', `部屋 ${roomId} は存在しないか、なくなったようです。`, { label: '新しく部屋を作る', onClick: goHome });
    return;
  }
  if (room.players[pid]) enterRoom();
  else renderEntry({ mode: 'join' });
})();
