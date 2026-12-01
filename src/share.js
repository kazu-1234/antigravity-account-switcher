// 別 PC との残量の共有（VS Code の「設定の同期」を利用）
//
// 各 PC は自分が実際に取得できた残量だけを globalState に書き、setKeysForSync で同期対象にする。
// 別の PC でそのアカウントを使っていれば、その PC が取得した値が「設定の同期」で届くので、
// この PC で使っていないアカウントの残量も正しく表示できる。
//
// 注意:
//   - 「設定の同期」がオフ、または同期の対象から「UI の状態」を外していると届かない（その場合はローカルの値だけで表示）
//   - 同期は数分おきなので、別 PC の値は少し遅れて届く
//   - 置くのは使用率・リセット時刻・取得時刻（全体と、Gemini 系 / その他のグループ別）だけ。トークン・メールアドレスは置かない
//     （キーもメールアドレスそのものではなく、そのハッシュにする）

const crypto = require('crypto');
const C = require('./config');
const A = require('./accounts');

let ctx = null; // activate で受け取る ExtensionContext（globalState を使うため）

// メールアドレスから、どの PC でも同じになる ID を作る（SHA-256 の先頭だけ。元のメールには戻せない）
function idOf(email) {
  return crypto.createHash('sha256').update(email).digest('hex').slice(0, C.SHARE_ID_LENGTH);
}

function keyOf(email) { return `${C.SHARE_KEY_PREFIX}${idOf(email)}`; }

// この PC に登録されているスロットと、そのメールアドレスの組。メールが読めないスロットは共有しない
function slotEmails() {
  return A.listSavedSlots().map(slot => ({ slot, email: A.slotEmail(slot) })).filter(x => x.email);
}

// 同期するキーを VS Code に伝える。登録が増えたときにも呼び直す必要があるので、書き込みのたびに呼ぶ
function updateSyncKeys() {
  if (!ctx) return;
  ctx.globalState.setKeysForSync(slotEmails().map(x => keyOf(x.email)));
}

function init(context) {
  ctx = context;
  updateSyncKeys();
}

// ローカルのキャッシュのうち、共有済みの値より新しく取得できたものを globalState に書く。
// 古い値で新しい値を上書きしないよう、okAt（実際に取得できた時刻）を比べる
async function publish(cache) {
  if (!ctx) return;
  updateSyncKeys();
  for (const { slot, email } of slotEmails()) {
    const e = cache[slot];
    if (!e || !e.okAt) continue;
    const old = ctx.globalState.get(keyOf(email));
    if (old && old.okAt >= e.okAt) continue;
    try {
      await ctx.globalState.update(keyOf(email), {
        okAt: e.okAt, fiveHour: e.fiveHour || null, weekly: e.weekly || null, groups: e.groups || null
      });
    } catch { /* 表示用なので書けなくても続行 */ }
  }
}

// 共有されている値を、この PC のスロット番号で引ける形 { "<slot>": { okAt, fiveHour, weekly } } で返す
function bySlot() {
  const out = {};
  if (!ctx) return out;
  for (const { slot, email } of slotEmails()) {
    const v = ctx.globalState.get(keyOf(email));
    if (v && v.okAt) out[slot] = v;
  }
  return out;
}

module.exports = { init, publish, bySlot };
