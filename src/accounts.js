// アカウントの保存・同期・切替の準備
//
// 仕組み:
//   ログイン情報 = Windows の資格情報マネージャの gemini:antigravity（言語サーバーが起動時に読む本体。cred.js）
//                ＋ state.vscdb の OAUTH_KEY（トークン）＋ USER_STATUS_KEY（メールなどの表示用情報）の 2 行。
//   これらの値をスロット（"1", "2", …）ごとに accounts\ へ文字列のまま保存し、切替時に書き戻す。
//   設定・拡張・会話の記録などは触らないので全アカウント共通のまま。
// 実際の書き戻しは Antigravity の終了後に補助プロセスが行う（switcher.js・helper/apply-switch.js）。
// ここでは「どの値を書くか」を決めるところまでを担当する。

const fs = require('fs');
const path = require('path');
const C = require('./config');
const D = require('./db');
const K = require('./cred');

let dbFile = ''; // state.vscdb のパス。activate で init から設定する

// context.globalStorageUri は「…\User\globalStorage\<この拡張の ID>」なので、その親フォルダに state.vscdb がある
function init(globalStoragePath) {
  dbFile = path.join(path.dirname(globalStoragePath), 'state.vscdb');
}
function getDbFile() { return dbFile; }
// DB のパスを直接決める（拡張の外で動く補助プロセスは context を持たないので、指示書のパスを使う）
function setDbFile(file) { dbFile = file; }

// ---------- ファイル読み書きの小道具 ----------

// 読めなければ null。先頭の BOM は邪魔になるので外す
function readText(p) {
  try { return fs.readFileSync(p, 'utf8').replace(/^﻿/, ''); } catch { return null; }
}

// BOM なし UTF-8 で書く
function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, { encoding: 'utf8' });
}

function tokenPath(slot) { return path.join(C.ACCOUNTS_DIR, `${slot}.token.txt`); }
function userPath(slot) { return path.join(C.ACCOUNTS_DIR, `${slot}.user.txt`); }
function credPath(slot) { return path.join(C.ACCOUNTS_DIR, `${slot}.cred.txt`); }

function labelOf(slot) { return `${C.LABEL_PREFIX}${slot}`; }

// ---------- 今のログイン状態（資格情報と DB から読む） ----------

// 資格情報の読み取りは PowerShell の起動を伴い約 1 秒かかるので、毎回は読まない。
// 資格情報が変わるのはサインイン・サインアウトのときだけで、そのときは DB の「ログインの有無・リフレッシュトークン・
// メール」のどれかも必ず変わる。そこで、これらをまとめた印（signature）が前回読んだときから変わったときだけ読み直す
// （アクセストークンは 1 時間ごとに入れ替わるので印には入れない）
let credCache = null; // { text, sig }
function dbSignature(token, user) {
  return `${token ? 1 : 0}|${D.refreshOf(token)}|${D.userOf(user).email.toLowerCase()}`;
}
function readCred(force, sig) {
  if (!force && credCache && credCache.sig === sig) return credCache.text;
  let text;
  try { text = K.read(); } catch { text = credCache ? credCache.text : null; } // 読めなければ前回の値のまま
  credCache = { text, sig };
  return text;
}

// { token, user, cred, email, userEmail, refresh }。
//   token / user … DB の値そのまま（無ければ null）、cred … 資格情報の JSON（無ければ null）
//   email     … このアカウントのメール（小文字）。資格情報を優先し、無ければ DB のユーザー情報から
//   userEmail … DB のユーザー情報のメール（DB の値がどのアカウントのものかを確かめるため）
//   refresh   … リフレッシュトークン（サインインし直したかの判定用。資格情報を優先）
//   forceCred … true なら資格情報を必ず読み直す（起動時・切替の直前など）
function readActive(forceCred) {
  const v = D.readKeys(dbFile, [C.OAUTH_KEY, C.USER_STATUS_KEY]);
  const token = D.hasToken(v[C.OAUTH_KEY]) ? v[C.OAUTH_KEY] : null;
  const user = v[C.USER_STATUS_KEY] || null;
  const cred = readCred(forceCred, dbSignature(token, user));
  const ci = cred ? K.infoOf(cred) : { email: '', refresh: '' };
  const userEmail = D.userOf(user).email.toLowerCase();
  return { token, user, cred, userEmail, email: ci.email || userEmail, refresh: ci.refresh || D.refreshOf(token) };
}

// ---------- スロット一覧・現在値 ----------

function getCurrent() { return (readText(C.CURRENT_FILE) || '').trim(); }
function setCurrent(slot) { writeText(C.CURRENT_FILE, slot); }

// 保存済みスロット（accounts\<名前>.cred.txt か <名前>.token.txt があるもの）。数字順に並べる
function listSavedSlots() {
  const names = new Set();
  try {
    for (const f of fs.readdirSync(C.ACCOUNTS_DIR)) {
      const m = f.match(/^(.+)\.(cred|token)\.txt$/);
      if (m) names.add(m[1]);
    }
  } catch { /* フォルダ未作成ならまだ 0 件 */ }
  return [...names].sort((a, b) => (Number(a) - Number(b)) || a.localeCompare(b));
}

// ログイン情報が保存されているか（資格情報か DB のトークンのどちらかがあればよい）
function hasLogin(slot) { return fs.existsSync(credPath(slot)) || fs.existsSync(tokenPath(slot)); }

// スロットのアカウントを一意に表す ID（メールアドレス。同一アカウント判定に使う）。資格情報のメールを優先する
function slotEmail(slot) {
  return K.infoOf(readText(credPath(slot)) || '').email || D.userOf(readText(userPath(slot))).email.toLowerCase();
}

// スロットに保存されているリフレッシュトークン（サインインし直したかの判定用）。資格情報を優先する
function slotRefresh(slot) {
  return K.infoOf(readText(credPath(slot)) || '').refresh || D.refreshOf(readText(tokenPath(slot)));
}

// 次に使う番号。「追加」の途中（current.txt だけ先に新番号になっている）ならその番号を使い回す
function nextSlot() {
  const saved = listSavedSlots();
  const cur = getCurrent();
  if (cur && !saved.includes(cur)) return cur;
  const nums = saved.map(Number).filter(n => Number.isInteger(n));
  return String(nums.length ? Math.max(...nums) + 1 : 1);
}

// 画面表示用の一覧。メールアドレスはサイドバーでだけ使う（ステータスバー等には渡さない）
function listForView() {
  const cur = getCurrent();
  const slots = listSavedSlots();
  if (cur && !slots.includes(cur)) slots.push(cur); // 追加途中でまだ未ログインのスロット
  return slots.map(slot => ({
    slot,
    label: labelOf(slot),
    email: slotEmail(slot),
    current: slot === cur,
    pending: !hasLogin(slot)
  }));
}

// ---------- 同期（いまのログイン情報 → スロットへ保存） ----------
// Antigravity は使用中にトークンを自動更新するので、保存済みスロットの中身はすぐ古くなる。
// 起動時・DB の変化時・切替直前にこれを呼んで、現在スロットへ最新を書き戻す。
// 戻り値: 何かを書き換えたら true

// サインインし直しを見つけて保存を待っている間の情報 { refresh: 新しいリフレッシュトークン, since: 見つけた時刻 }。
// 待っている間は waitingMs() が残り時間を返すので、呼び出し側はその時間後に sync をもう一度呼ぶ
let settle = null;
function waitingMs() {
  return settle ? Math.max(0, settle.since + C.SIGNIN_SETTLE_MS - Date.now()) : 0;
}

// スロットのファイルを消す（「追加」でできた、メールの無い重複スロットの片付け用）
function removeSlot(slot) {
  for (const p of [tokenPath(slot), userPath(slot), credPath(slot)]) {
    try { fs.unlinkSync(p); } catch { /* 無ければそのまま */ }
  }
}

//   forceCred … true なら資格情報を読み直す（起動時・切替の直前・手動の登録など）
function sync(forceCred) {
  const { token, user, cred, email, userEmail, refresh } = readActive(forceCred);
  if (!token && !cred) { settle = null; return false; } // ログアウト状態（追加の途中など）なら何もしない
  const saved = listSavedSlots();
  let cur = getCurrent();
  let changed = false;

  // トークンとメールは別々の行で、サインインの直後は書かれる時刻がずれる（資格情報が読めないときに起こりうる）。
  // リフレッシュトークンが保存済みと違う（= サインインし直した）のにメールが前の登録のままなら、
  // 別のアカウントのトークンかもしれないので、しばらく保存を待ってメールが更新されるのを待つ。
  // 待っても同じメールなら、同じアカウントでサインインし直しただけとみなして保存する
  // 資格情報と DB はそれぞれ別のリフレッシュトークンを持つ（値が違うので比べられない）ので、どちらか一方でも
  // 保存済みから変わっていれば「サインインし直した直後」とみなす。DB の行だけ先に別アカウントに変わり、
  // メールと資格情報がまだ前のアカウントのまま、という瞬間に保存してしまわないため
  const newRefresh = refresh;
  const curEmail = cur ? slotEmail(cur) : '';
  const savedRefresh = cur ? slotRefresh(cur) : '';
  const dbRefresh = D.refreshOf(token);
  const savedDbRefresh = cur ? D.refreshOf(readText(tokenPath(cur))) : '';
  const credChanged = savedRefresh && newRefresh && newRefresh !== savedRefresh;
  const dbChanged = savedDbRefresh && dbRefresh && dbRefresh !== savedDbRefresh;
  if (curEmail && email === curEmail && (credChanged || dbChanged)) {
    const mark = `${newRefresh}|${dbRefresh}`; // 待ちの対象。どちらかがさらに変わったら待ち直す
    if (!settle || settle.refresh !== mark) settle = { refresh: mark, since: Date.now() };
    if (waitingMs() > 0) return false;
  }
  settle = null;

  if (!cur) {
    // 初回起動: 今のアカウントを自動で登録する（既に同じアカウントがあればそれを現在にする）
    cur = (email && saved.find(s => slotEmail(s) === email)) || nextSlot();
    setCurrent(cur);
    changed = true;
  } else if (email) {
    const known = saved.find(s => slotEmail(s) === email);
    if (curEmail && curEmail !== email) {
      // この拡張の外（Antigravity の画面でのサインアウト → 別アカウントでサインイン）で変わった → 該当スロットへ付け替える
      cur = known || nextSlot();
      setCurrent(cur);
      changed = true;
    } else if (!curEmail && known && known !== cur) {
      // 「追加」で既に登録済みのアカウントにログインした → 重複させず既存スロットを現在にする。
      // メールが届く前にトークンだけ保存していた新しいスロットは、重複したカードにならないよう消す。
      // 消すのは、そのスロットのトークンが今のサインインと同じ（= 同じアカウントの重複）か、トークンが無いときだけ。
      // 別のアカウントのトークンが入っているスロットは消さない（そのアカウントのログイン情報を失わないため）
      const curRefresh = slotRefresh(cur);
      if (!curRefresh || curRefresh === newRefresh) removeSlot(cur);
      cur = known;
      setCurrent(cur);
      changed = true;
    }
  } else if (slotEmail(cur)) {
    // ログイン直後でまだメールが書かれていない。別アカウントのトークンで上書きしないよう待つ
    return changed;
  }

  if (cred && readText(credPath(cur)) !== cred) {
    writeText(credPath(cur), cred);
    changed = true;
  }
  // DB のトークンとユーザー情報は、DB のメールがこのアカウントと一致するときだけ保存する。
  // サインインの直後は 2 行が書かれる時刻がずれ、別のアカウントの値が混ざっていることがあるため
  // （メールがまだ無い・違うときは、前に保存した値を残して次の機会に保存する）
  if (token && user && userEmail && userEmail === email) {
    if (readText(tokenPath(cur)) !== token) { writeText(tokenPath(cur), token); changed = true; }
    if (readText(userPath(cur)) !== user) { writeText(userPath(cur), user); changed = true; }
  }
  return changed;
}

// ---------- 切替・追加の準備 ----------
// どちらも「終了後に DB・資格情報へ書く値」を返すだけで、ここでは DB も current.txt も変えない
// （終了が取り消されたときに、何も変わっていない状態のままにするため）。

// target スロットへの切替で書く値
function planSwitch(target) {
  if (!hasLogin(target)) throw new Error(`${labelOf(target)} はまだログインしていません`);
  sync(true); // 切替前に、今のアカウントの最新のログイン情報を元のスロットへ書き戻す
  // 保存していない値（古い版で登録した資格情報など）は null = 消す。前のアカウントの情報を残さないため
  // （残っていると、言語サーバーが前のアカウントでログインし直してしまう）
  return {
    slot: target, from: getCurrent(),
    set: { [C.OAUTH_KEY]: readText(tokenPath(target)), [C.USER_STATUS_KEY]: readText(userPath(target)) },
    cred: readText(credPath(target))
  };
}

// 新しいアカウントを追加するため、ローカルのログイン情報だけを外す値。
// Antigravity のサインアウトはサーバー側でトークンを失効させる可能性があるので使わない
function planAdd() {
  sync(true);
  return { slot: nextSlot(), from: getCurrent(), set: { [C.OAUTH_KEY]: null, [C.USER_STATUS_KEY]: null }, cred: null };
}

module.exports = {
  init, getDbFile, setDbFile, readText, writeText, labelOf, tokenPath, userPath, credPath,
  getCurrent, setCurrent, listSavedSlots, listForView, slotEmail, slotRefresh, readActive,
  sync, waitingMs, planSwitch, planAdd
};
