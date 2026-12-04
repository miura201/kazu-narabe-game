// 部屋の状態・手札・履歴の保存先（Firebase Realtime Database）とログイン（Firebase Authentication）。
//
// データの置き場所:
//   rooms/{部屋}/state         … 全員が見られる部屋の状態（数字は入っていない）
//   rooms/{部屋}/hands/{uid}   … その人の手札の数字。本人しか読めない
//   rooms/{部屋}/values        … 全カードの数字。答え合わせ中だけ全員が読める
//   rooms/{部屋}/tierAnswer    … Tier表で並べる人の答え。答え合わせまでは本人しか読めない
//   rooms/{部屋}/tierGuesses/{uid} … Tier表の予想。答え合わせまでは本人しか読めない
//   users/{uid}/history        … ゲーム履歴。本人（Google ログインしたホスト）しか読めない

import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js';
import {
  initializeAuth, browserLocalPersistence, browserSessionPersistence, browserPopupRedirectResolver,
  signInAnonymously, signInWithPopup, signOut, GoogleAuthProvider, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/12.4.0/firebase-auth.js';
import {
  getDatabase, ref, get, set, update as dbUpdate, push, onValue, onDisconnect, runTransaction,
} from 'https://www.gstatic.com/firebasejs/12.4.0/firebase-database.js';
import { firebaseConfig } from './firebase-config.js';

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

// ログイン状態はブラウザに保存する。タブを閉じたりスマホでページが消えたりしても、
// 同じブラウザで開き直せば同じ参加者として戻れる。
// ローカル確認（localhost）のときだけはタブごとに別の参加者にして、1台で複数人の動きを試せるようにする。
const isLocalDev = location.hostname === 'localhost';
const auth = initializeAuth(app, {
  persistence: isLocalDev ? browserSessionPersistence : browserLocalPersistence,
  popupRedirectResolver: browserPopupRedirectResolver,
});

let serverOffset = 0;
onValue(ref(db, '.info/serverTimeOffset'), (snap) => { serverOffset = snap.val() ?? 0; });

// Realtime Database は空の配列やオブジェクトを保存しないので、読み込み時に形をそろえる
function toArray(v) {
  if (Array.isArray(v)) return v.filter((x) => x != null);
  return v ? Object.values(v) : [];
}

function normalize(s) {
  if (!s) return null;
  s.players ??= {};
  s.settings ??= {};
  s.settings.perPlayer ??= 2;
  s.settings.playStyle ??= 'one'; // one: 1枚ずつ出す ／ all: 全員が書き終わったら一斉に公開
  s.style ??= 'one'; // いま遊んでいるゲームの出し方（配ったときの設定）
  s.wordsOpen ??= false;
  s.lastMove ??= null; // 列のカードを最後に動かした人 { id, by, card, kind, dir, passed, round }
  if (s.lastMove) s.lastMove.passed = toArray(s.lastMove.passed);
  // そのゲームで列のカードを動かした記録（ホストがログで見る）
  s.moveLog = toArray(s.moveLog);
  s.moveLog.forEach((m) => { m.passed = toArray(m.passed); });
  s.cards ??= {};
  s.line = toArray(s.line);
  s.staging = toArray(s.staging);
  s.topic ??= {};
  s.topic.current ??= null;
  s.topic.by ??= null;
  s.topic.step ??= 'choose';
  s.topic.genre ??= null;
  s.topic.submissions ??= {};
  s.topic.votes ??= {};
  s.topic.tally ??= null;
  s.topic.spin ??= null;
  s.topic.chooser ??= null;
  s.topic.ready ??= false;
  s.topic.browse ??= false;
  s.topic.target ??= null; // お題の 〇〇 に入る人
  s.lastChooser ??= null;
  // この部屋で遊んだお題（ゲームごと）。ルーレットで同じお題が出にくくする
  s.usedTopics ??= {};
  for (const g of Object.keys(s.usedTopics)) s.usedTopics[g] = toArray(s.usedTopics[g]);
  if (s.topic.spin) s.topic.spin.items = toArray(s.topic.spin.items);
  s.reveal ??= null;
  s.settings.tierCount ??= 5;
  s.settings.matchRounds ??= 5; // 相性診断で結果発表までの回数。0 はエンドレス
  s.tierMode ??= 'guess';
  s.match ??= null;
  if (s.match) {
    s.match.rounds ??= 0;
    s.match.pairs ??= {};
  }
  s.wins ??= {};
  // 今日のまとめ（部屋を解散するまで貯める）
  s.summary ??= {};
  s.summary.kazu ??= {};
  s.summary.kazu.games ??= 0;
  s.summary.kazu.success ??= 0;
  s.summary.kazu.round ??= null; // 記録済みのゲーム（二重に数えないため）
  s.summary.kazu.surprise ??= null; // びっくりワード大賞 { word, name, value, shift, topic }
  s.summary.tier ??= {};
  s.summary.tier.games ??= 0;
  s.summary.tier.points ??= {};
  s.summary.match ??= {};
  s.summary.match.games ??= 0;
  s.summary.match.pairs ??= {};
  s.tier ??= null;
  if (s.tier) {
    s.tier.options ??= {};
    s.tier.predictors = toArray(s.tier.predictors);
    s.tier.submitted ??= {};
    s.tier.count ??= 0;
    s.tier.result ??= null;
    if (s.tier.result) {
      s.tier.result.scores ??= {};
      s.tier.result.winners = toArray(s.tier.result.winners);
      s.tier.result.perfect = toArray(s.tier.result.perfect);
      s.tier.result.destiny = toArray(s.tier.result.destiny);
      s.tier.result.knower = toArray(s.tier.result.knower);
    }
  }
  return s;
}

// undefined を含むと保存できないので取り除く
const clean = (v) => JSON.parse(JSON.stringify(v));

const roomRef = (id, path = 'state') => ref(db, `rooms/${id}/${path}`);

export const store = {
  // サーバーの時計に合わせた現在時刻（ルーレット演出のタイミング合わせ用）
  now: () => Date.now() + serverOffset,

  async get(id) {
    const snap = await get(roomRef(id));
    return normalize(snap.val());
  },

  async create(id, state) {
    await runTransaction(roomRef(id), (current) => (current ? undefined : clean(state)));
  },

  // fn は状態のコピーを受け取り、書き換えて返す。undefined を返すと何もしない。
  // 同時に複数人が操作しても壊れないよう、トランザクションで書き込む。
  async update(id, fn) {
    const result = await runTransaction(roomRef(id), (current) => {
      // まだ手元にデータがないときは一度 null で呼ばれる。そのまま返すとサーバーの値で再実行される
      if (current === null) return null;
      const next = fn(normalize(current));
      return next === undefined ? undefined : clean(next);
    });
    return normalize(result.snapshot.val());
  },

  subscribe(id, cb) {
    return onValue(roomRef(id), (snap) => cb(normalize(snap.val())));
  },

  // 配る（ホストだけが書ける）。hands は { uid: { カードID: 数字 } }、values は { カードID: 数字 }
  async deal(id, hands, values) {
    await dbUpdate(ref(db, `rooms/${id}`), { hands, values });
  },

  async clearDeal(id) {
    await dbUpdate(ref(db, `rooms/${id}`), { hands: null, values: null });
  },

  subscribeHand(id, uid, cb) {
    return onValue(roomRef(id, `hands/${uid}`), (snap) => cb(snap.val() ?? {}), () => cb({}));
  },

  // 答え合わせ中だけ読める。それ以外のときは onError が呼ばれる
  subscribeValues(id, cb, onError) {
    return onValue(roomRef(id, 'values'), (snap) => cb(snap.val() ?? {}), onError);
  },

  // 自分がオンラインであることを知らせる。通信が切れたら Firebase が自動で消してくれる
  announcePresence(id, uid) {
    const mine = roomRef(id, `presence/${uid}`);
    return onValue(ref(db, '.info/connected'), async (snap) => {
      if (snap.val() !== true) return;
      try {
        await onDisconnect(mine).remove();
        await set(mine, true);
      } catch (err) {
        console.warn('オンライン表示を書き込めませんでした（セキュリティルールを確認）', err);
      }
    });
  },

  // 読めないとき（ルール未設定など）は null のまま＝全員オンライン扱いにする
  async leavePresence(id, uid) {
    await set(roomRef(id, `presence/${uid}`), null);
  },

  // 部屋を解散する（ホストだけ）。部屋の状態・手札・数字を消す（Tier表の答えは小さいので残る）
  async deleteRoom(id) {
    await dbUpdate(ref(db, `rooms/${id}`), { state: null, hands: null, values: null });
  },

  // Tier表の答え・予想。{ round, order: [選択肢ID…] } の形で保存する
  async setTierAnswer(id, answer) {
    await set(roomRef(id, 'tierAnswer'), answer);
  },

  async setTierGuess(id, uid, guess) {
    await set(roomRef(id, `tierGuesses/${uid}`), guess);
  },

  // 自分の答え・予想を読み直す（ページを読み直したとき用。本人は答え合わせ前でも読める）
  async getTierAnswer(id) {
    return (await get(roomRef(id, 'tierAnswer'))).val();
  },

  async getTierGuess(id, uid) {
    return (await get(roomRef(id, `tierGuesses/${uid}`))).val();
  },

  // 答え合わせ中だけ読める。それ以外のときは onError が呼ばれる
  subscribeTierAnswer(id, cb, onError) {
    return onValue(roomRef(id, 'tierAnswer'), (snap) => cb(snap.val()), onError);
  },

  subscribeTierGuesses(id, cb, onError) {
    return onValue(roomRef(id, 'tierGuesses'), (snap) => cb(snap.val() ?? {}), onError);
  },

  subscribePresence(id, cb) {
    return onValue(roomRef(id, 'presence'), (snap) => cb(snap.val() ?? {}), () => cb(null));
  },
};

export const account = {
  // ログイン状態が分かるまで待ち、誰もログインしていなければ匿名でログインする
  async ready() {
    await auth.authStateReady();
    if (!auth.currentUser) await signInAnonymously(auth);
    return auth.currentUser;
  },

  get user() {
    return auth.currentUser;
  },

  get isGoogle() {
    return !!auth.currentUser && !auth.currentUser.isAnonymous;
  },

  async loginWithGoogle() {
    await signInWithPopup(auth, new GoogleAuthProvider());
  },

  async logout() {
    await signOut(auth);
    await signInAnonymously(auth);
  },

  onChange(cb) {
    return onAuthStateChanged(auth, cb);
  },
};

// ゲーム履歴。Google でログインしたホストだけが保存・閲覧できる。
export const history = {
  async add(entry) {
    if (!account.isGoogle) return;
    await push(ref(db, `users/${auth.currentUser.uid}/history`), clean(entry));
  },

  async list() {
    if (!account.isGoogle) return [];
    const snap = await get(ref(db, `users/${auth.currentUser.uid}/history`));
    return Object.values(snap.val() ?? {}).sort((a, b) => b.at - a.at);
  },
};
