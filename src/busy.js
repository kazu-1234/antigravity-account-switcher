// Antigravity が「処理中」かどうかの判定
//
// Antigravity は会話の記録を ~/.gemini/antigravity/ の conversations（会話本体）と brain（会話ごとの作業メモ）へ
// 逐次書き込む。応答の生成中・ツール実行中はこれらが数秒おきに更新されるので、
// 「どれかのファイルが直近 N 秒以内に更新されたか」で処理中を判定する。
// どのウィンドウで動いていても同じ場所に書くので、全ウィンドウ分をまとめて見られる。

const fs = require('fs');
const path = require('path');
const C = require('./config');

// dir 配下のファイルのうち、最も新しい更新時刻（ミリ秒）を返す
function lastActivityIn(dir, depth) {
  let latest = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      // brain は会話ごとのサブフォルダに書かれるので数階層だけ潜る
      if (depth > 1) latest = Math.max(latest, lastActivityIn(p, depth - 1));
    } else {
      try { latest = Math.max(latest, fs.statSync(p).mtimeMs); } catch { /* 途中で消えたファイル */ }
    }
  }
  return latest;
}

function lastActivityMs() {
  return Math.max(0, ...C.ACTIVITY_DIRS.map(d => lastActivityIn(d, C.SCAN_DEPTH)));
}

function isBusy() {
  return Date.now() - lastActivityMs() < C.BUSY_SECONDS * 1000;
}

// 記録の更新が IDLE_SECONDS 秒止まるまで待つ。
// isCancelled() が true を返したら中断して false を返す。終わるのを確認できたら true。
function waitUntilIdle(isCancelled) {
  return new Promise(resolve => {
    const timer = setInterval(() => {
      if (isCancelled()) { clearInterval(timer); resolve(false); return; }
      if (Date.now() - lastActivityMs() >= C.IDLE_SECONDS * 1000) { clearInterval(timer); resolve(true); }
    }, C.WAIT_POLL_MS);
  });
}

module.exports = { isBusy, waitUntilIdle };
