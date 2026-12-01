// 会話の引継ぎ（アカウント切替で起動し直したあと、直前の会話をすぐ続けられるようにする）
//
// 会話の記録（~/.gemini/antigravity/conversations）はアカウントに関係なく共通で、
// どの会話を開いていたかも Antigravity 自身が保存していて、起動し直すと復元される。
// そこでこの拡張は、切替の前に「開き直す」印を覚えておき、起動し直したあとにエージェントの画面を前に出す。
// これで、これまでの内容を持ったまま新しいアカウントで会話を続けられる。

const vscode = require('vscode');
const C = require('./config');

// workspaceState（ワークスペースごとの保存領域。起動し直しても消えない）に使うキー
const STATE_KEY = 'agAccount.resume';

// 切替の直前に呼ぶ。開き直す印を覚えておく（フォルダを開いていないウィンドウでは何もしない）
function remember(context) {
  if (!vscode.workspace.workspaceFolders?.length) return Promise.resolve();
  return context.workspaceState.update(STATE_KEY, { at: Date.now() });
}

// 起動時に呼ぶ。印があればエージェントの画面を開く。
//   enabled … false なら開かずに、覚えていた印だけ消す
async function restore(context, enabled) {
  const saved = context.workspaceState.get(STATE_KEY);
  if (!saved) return;
  // 先に消しておく（開いている最中に再読み込みされても、次の起動で何度も開き直さないように）
  await context.workspaceState.update(STATE_KEY, undefined);
  if (!enabled || Date.now() - saved.at > C.RESUME_MAX_AGE_MS) return;

  // Antigravity が会話を復元し終えるのを少し待ってから開く
  await new Promise(r => setTimeout(r, C.RESUME_DELAY_MS));
  // 版によって無いコマンドがあるので、上から順に試して最初に成功したもので止める
  for (const cmd of C.RESUME_COMMANDS) {
    try { await vscode.commands.executeCommand(cmd); return; } catch { /* 次のコマンドを試す */ }
  }
}

module.exports = { remember, restore };
