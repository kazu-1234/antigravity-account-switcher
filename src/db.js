// Antigravity の保存 DB（state.vscdb）の読み書きと、ログイン情報の中身の読み取り
//
// state.vscdb は VS Code 系エディタ共通の SQLite ファイルで、ItemTable(key, value) の 1 表だけを持つ。
// SQLite は Antigravity に内蔵の Node（22 系）の標準モジュール node:sqlite で扱う（追加のパッケージ不要）。
// 補助プロセス（helper/apply-switch.js）からも使うので、このファイルでは vscode モジュールを使わない。

const C = require('./config');

// node:sqlite は Node の「試験的な機能」で、読み込むと警告が 1 回出るだけで動作には影響しない。
// 使うときに初めて読み込む（古い Node で起動されても、拡張全体が読み込めなくならないように）
function openDb(file, readOnly) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly });
  // 他のプロセスが書き込み中でロックされていたら、すぐ失敗せず少し待つ
  db.exec(`PRAGMA busy_timeout = ${C.DB_BUSY_TIMEOUT_MS}`);
  return db;
}

// 値は文字列で入っているが、BLOB で入っていても文字列として扱えるようにする
function asText(v) {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : Buffer.from(v).toString('utf8');
}

// 指定したキーの値をまとめて読む。{ key: 値の文字列 or null }。DB が読めなければ例外
function readKeys(file, keys) {
  const db = openDb(file, true);
  try {
    const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
    const out = {};
    for (const k of keys) out[k] = asText(stmt.get(k)?.value);
    return out;
  } finally { db.close(); }
}

// 値を書き換える。set … { key: 値 }（null なら行を削除）。途中で失敗したら全部取り消す（トランザクション）
function writeKeys(file, set) {
  const db = openDb(file, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const put = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
      const del = db.prepare('DELETE FROM ItemTable WHERE key = ?');
      for (const [k, v] of Object.entries(set)) {
        if (v === null) del.run(k); else put.run(k, v);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally { db.close(); }
}

// ---------- protobuf の最小限の読み取り ----------
// 値は protobuf（Google のバイナリ形式）を base64 にしたもの。必要なのは
// 「項目番号 → 中身のバイト列」だけなので、定義ファイルを使わずに最小限の読み取りを自前で書く。
// 形式: [タグ（項目番号 × 8 + 型）][中身] の繰り返し。型 0 = 可変長整数、2 = 長さ付きバイト列、1 / 5 = 固定 8 / 4 バイト

function readVarint(buf, pos) {
  let result = 0, shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('protobuf が途中で切れています');
    const b = buf[pos++];
    result += (b & 0x7f) * 2 ** shift; // 2 ** shift で掛けるのは、32 ビットを超える値でも桁あふれさせないため
    shift += 7;
    if (b < 0x80) return [result, pos];
  }
}

// バイト列を { 項目番号: [Buffer か 数値, …] } に分ける（同じ番号が繰り返し出てくることがあるので配列）
function parseFields(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Math.floor(tag / 8), type = tag % 8;
    let value;
    if (type === 0) [value, pos] = readVarint(buf, pos);
    else if (type === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      value = buf.subarray(pos, pos + len);
      pos += len;
    } else if (type === 1) { value = null; pos += 8; }
    else if (type === 5) { value = null; pos += 4; }
    else throw new Error(`protobuf の未対応の型 ${type}`);
    (out[field] = out[field] || []).push(value);
  }
  return out;
}

// state.vscdb の値（base64）から、名前 entryName の項目の中身（さらに base64 の文字列）を取り出す。
// 値の形: 項目1（繰り返し）= { 1: 名前, 2: { 1: 中身の base64 文字列 } }。見つからなければ null
function entryOf(value, entryName) {
  if (!value) return null;
  try {
    const top = parseFields(Buffer.from(value, 'base64'));
    for (const e of top[1] || []) {
      const f = parseFields(e);
      if (f[1]?.[0]?.toString('utf8') !== entryName) continue;
      const inner = f[2]?.[0] ? parseFields(f[2][0]) : null;
      return inner?.[1]?.[0] ? inner[1][0].toString('utf8') : null;
    }
  } catch { /* 形が想定と違う → 見つからない扱い */ }
  return null;
}

// トークンが入っているか（= ログイン済みか）
function hasToken(oauthValue) {
  return !!entryOf(oauthValue, C.OAUTH_ENTRY_NAME);
}

// トークンの値からリフレッシュトークンを取り出す（読めなければ ''）。
// アクセストークンは 1 時間ごとに入れ替わるが、リフレッシュトークンはサインインし直さない限り変わらないので、
// 「別のサインインが起きたか」の判定に使う
function refreshOf(oauthValue) {
  const inner = entryOf(oauthValue, C.OAUTH_ENTRY_NAME);
  if (!inner) return '';
  try {
    const f = parseFields(Buffer.from(inner, 'base64'));
    const v = f[C.OAUTH_FIELD_REFRESH]?.[0];
    return Buffer.isBuffer(v) ? v.toString('utf8') : '';
  } catch { return ''; }
}

// ユーザー情報の値から { email, name } を取り出す。読めなければ空文字
function userOf(userStatusValue) {
  const empty = { email: '', name: '' };
  const inner = entryOf(userStatusValue, C.USER_STATUS_ENTRY_NAME);
  if (!inner) return empty;
  try {
    const f = parseFields(Buffer.from(inner, 'base64'));
    const str = n => (Buffer.isBuffer(f[n]?.[0]) ? f[n][0].toString('utf8') : '');
    return { email: str(C.USER_STATUS_FIELD_EMAIL), name: str(C.USER_STATUS_FIELD_NAME) };
  } catch { return empty; }
}

module.exports = { readKeys, writeKeys, hasToken, refreshOf, userOf };
