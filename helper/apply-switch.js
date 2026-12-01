// 切替の補助プロセス（Antigravity の終了を待って DB を書き換え、Antigravity を起動し直す）
//
// 拡張（src/switcher.js）が Antigravity 本体の exe を ELECTRON_RUN_AS_NODE=1 で起動して、このファイルを実行させる
// （Antigravity 内蔵の Node で動くので、Node を別に入れていない PC でも動く）。
// 引数: 指示書（switch-job.json）のパス
// 指示書: { slot, from, set: { DB のキー: 値 or null }, cred: 資格情報 or null, dbFile, mainPid, hubPids, exe }
//
// 流れ:
//   1. Antigravity のメインプロセス（mainPid）が終わるのを待つ。指示書が消えたら（終了が取り消された）何もせず終わる
//   2. 資格情報マネージャ（gemini:antigravity）と state.vscdb の値を書き換え、current.txt を新しいスロットにする
//   3. Antigravity を起動し直す（引数なしで起動すると、前回開いていたウィンドウが復元される）

const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const C = require('../src/config');
const D = require('../src/db');
const A = require('../src/accounts');
const K = require('../src/cred');

const jobFile = process.argv[2];

// 動作記録。トークンなどの秘密は書かない
function log(msg) {
  try {
    fs.mkdirSync(C.DATA_DIR, { recursive: true }); // 初回はフォルダがまだ無いことがある
    fs.appendFileSync(C.HELPER_LOG_FILE, `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch { /* 記録できなくても続行 */ }
}

// プロセスが生きているか。signal 0 は「送らずに存在だけ確かめる」意味
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } // EPERM = 存在するが権限が無い
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function readJob() {
  try { return JSON.parse(fs.readFileSync(jobFile, 'utf8')); } catch { return null; }
}

function removeJob() {
  try { fs.unlinkSync(jobFile); } catch { /* 既に無ければそのまま */ }
}

// 起動し直す。この補助プロセス用の ELECTRON_RUN_AS_NODE や、元の拡張ホストから受け継いだ VSCODE_* が残っていると
// 通常の起動にならないので取り除いてから起動する
function relaunch(exe) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(ELECTRON_|VSCODE_)/i.test(k)) env[k] = v;
  }
  const child = spawn(exe, [], { detached: true, stdio: 'ignore', env, cwd: os.homedir(), windowsHide: false });
  child.unref();
}

// 今のログイン情報が切替元のスロットと同じアカウント（メールが同じで、サインインし直していない = リフレッシュトークンが同じ）
// なら、切替元のスロットへ保存する。別のアカウントの値を誤って保存しないよう、どちらかが違えば何もしない
function saveFrom(job) {
  if (!job.from) return;
  const savedEmail = A.slotEmail(job.from);
  const savedRefresh = A.slotRefresh(job.from);
  A.setDbFile(job.dbFile);
  const now = A.readActive(true);
  if (!savedEmail || now.email !== savedEmail) return;
  if (savedRefresh && now.refresh !== savedRefresh) return;
  if (now.cred && now.cred !== A.readText(A.credPath(job.from))) { A.writeText(A.credPath(job.from), now.cred); log('切替元の資格情報を保存した'); }
  // DB の値は、DB のメールも同じアカウントで、DB のリフレッシュトークンも保存済みと同じ（サインインし直していない）
  // ときだけ保存する（DB の行だけ先に別のアカウントに変わっていることがあるため）
  const savedToken = A.readText(A.tokenPath(job.from));
  const sameDb = now.token && now.user && now.userEmail === savedEmail &&
    (!savedToken || D.refreshOf(now.token) === D.refreshOf(savedToken));
  if (!sameDb) return;
  if (now.token !== savedToken) { A.writeText(A.tokenPath(job.from), now.token); log('切替元のトークンを保存した'); }
  if (now.user !== A.readText(A.userPath(job.from))) A.writeText(A.userPath(job.from), now.user);
}

async function main() {
  const job = readJob();
  if (!job) { log('指示書が読めないので終了'); return; }
  log(`開始: スロット ${job.slot} へ（メインプロセス ${job.mainPid} の終了待ち）`);

  // 1. 終了待ち
  const start = Date.now();
  while (alive(job.mainPid)) {
    if (!fs.existsSync(jobFile)) { log('指示書が消された（終了が取り消された）ので中止'); return; }
    if (Date.now() - start > C.HELPER_WAIT_MAX_MS) { log('終了しないので中止'); removeJob(); return; }
    await sleep(C.HELPER_POLL_MS);
  }
  // 終了直前に取り消された場合もあるので、もう一度指示書を確かめる
  if (!fs.existsSync(jobFile)) { log('指示書が消された（終了が取り消された）ので中止'); return; }
  // 言語サーバー（agy.exe）も終わるのを待つ（動いている間に資格情報を書くと、上書きされうるため）。
  // 拡張ホストの子なので普通はすぐ終わる。待っても終わらなければそのまま進める
  const hubStart = Date.now();
  while ((job.hubPids || []).some(alive) && Date.now() - hubStart < C.HUB_EXIT_WAIT_MS) await sleep(C.HELPER_POLL_MS);
  await sleep(C.HELPER_SETTLE_MS);

  // 2. 書き換え
  // その前に、終了の直前に Antigravity が更新した切替元のトークンを、切替元のスロットへ保存しておく
  // （拡張が最後に保存したあとに更新されていると、ここで書き換えると失われるため）
  try { saveFrom(job); } catch (e) { log(`切替元の保存に失敗: ${e.message}`); }
  // 先に資格情報（言語サーバーが起動時に読む本体）、次に DB。両方できたときだけ current.txt を切替先にする。
  // DB の書き換えに失敗したら資格情報を元に戻す（片方だけ別のアカウントになった状態を残さないため）
  let oldCred;
  try { oldCred = K.read(); } catch (e) { log(`資格情報を読めないので中止: ${e.message}`); oldCred = undefined; }
  if (oldCred !== undefined) {
    let credWritten = false;
    try {
      K.write(job.cred ?? null);
      credWritten = true;
      log(job.cred ? '資格情報を書き換えた' : '資格情報を消した');
      D.writeKeys(job.dbFile, job.set);
      log('DB を書き換えた');
      A.setCurrent(job.slot);
    } catch (e) {
      log(`書き換えに失敗: ${e.message}`);
      if (credWritten) {
        try { K.write(oldCred); log('資格情報を元に戻した'); } catch (e2) { log(`資格情報を元に戻せなかった: ${e2.message}`); }
      }
    }
  }
  removeJob();

  // 3. 起動し直す（書き換えに失敗しても、元のアカウントのまま起動できるように必ず起動する）
  try { relaunch(job.exe); log('起動し直した'); } catch (e) { log(`起動に失敗: ${e.message}`); }
}

main().catch(e => log(`想定外のエラー: ${e.message}`));
