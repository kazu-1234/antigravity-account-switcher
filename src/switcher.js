// 切替の実行（補助プロセスを起動 → Antigravity を終了）
//
// Antigravity のログイン情報はメインプロセスがメモリに持ち、終了時に state.vscdb へ書き戻す。
// そのため起動中に DB を書き換えても上書きされてしまうので、次の順で行う:
//   1. 指示書（どの値を書くか）を JOB_FILE に書く
//   2. 補助プロセス（helper/apply-switch.js）を、Antigravity から切り離して起動する
//   3. Antigravity 全体を終了する（全ウィンドウが閉じる）
//   4. 補助プロセスが終了を確かめてから DB を書き換え、Antigravity を起動し直す
// 終了が取り消された（未保存ファイルの確認でキャンセル等）ときは、指示書を消して補助プロセスを止める。

const vscode = require('vscode');
const path = require('path');
const { spawn } = require('child_process');
const C = require('./config');
const A = require('./accounts');
const U = require('./usage');

// plan … accounts.planSwitch / planAdd の戻り値 { slot, from, set, cred }
// extensionPath … この拡張のフォルダ（補助プロセスのファイルの場所）
function start(plan, extensionPath) {
  const job = {
    slot: plan.slot,
    from: plan.from, // 切替元のスロット。終了の直前に更新されたトークンを、補助プロセスがここへ保存する
    set: plan.set,
    cred: plan.cred ?? null, // 資格情報マネージャへ書く値（null なら消す）
    dbFile: A.getDbFile(),
    // 言語サーバー（agy.exe）のプロセス。補助プロセスはこれの終了も待ってから資格情報を書く
    hubPids: U.liveHubPids(),
    // 拡張ホストは Antigravity のメインプロセスの子なので、親のプロセス ID がメインプロセス
    mainPid: process.ppid,
    // 拡張ホストは Antigravity 本体の exe で動いているので、その exe を起動し直せばよい
    exe: process.execPath
  };
  A.writeText(C.JOB_FILE, JSON.stringify(job));

  // ELECTRON_RUN_AS_NODE=1 … Electron のアプリを「ただの Node」として動かす指定。
  // detached … Antigravity が終了しても補助プロセスが道連れにならないよう、別のプロセスグループで起動する
  const child = spawn(process.execPath, [path.join(extensionPath, 'helper', 'apply-switch.js'), C.JOB_FILE], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  });
  child.unref();
}

// 指示書を消す（補助プロセスはこれを見て、何もせずに終わる）
function cancel() {
  try { require('fs').unlinkSync(C.JOB_FILE); } catch { /* 既に無ければそのまま */ }
}

// Antigravity 全体を終了する。終了が取り消されたら false を返す（終了するならこの拡張ごと止まるので戻らない）
async function quitApp() {
  await vscode.commands.executeCommand('workbench.action.quit');
  // 終了の処理には少し時間がかかるので、一定時間たっても生きていれば「取り消された」とみなす
  await new Promise(r => setTimeout(r, C.QUIT_CANCEL_DETECT_MS));
  return false;
}

module.exports = { start, cancel, quitApp };
