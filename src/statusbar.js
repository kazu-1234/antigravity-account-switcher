// ステータスバー（VS Code 右下）の表示
//
// 項目 1: 現在のアカウント（例「登録1」）… クリックで切替（登録 2 つなら即切替、3 つ以上なら一覧）
// 項目 2: 現在アカウントの残量。Gemini 系とその他（Claude など）を分けて表示する
//         （例「Gemini 1週間(火曜) 100% | 他 3時間52分 32%」）。ピン留めしたモデル・クレジットも並べられる。
//         … クリックで残量メニュー（モデルごとの一覧）、ツールチップに全登録の残量
// メールアドレスはここには一切出さない（拡張のサイドバー内だけで表示する方針）。

const vscode = require('vscode');
const C = require('./config');
const A = require('./accounts');

let accountItem, usageItem;

// switchCommand … アカウント表示を押したとき（切替）、menuCommand … 残量表示を押したとき（残量メニュー）
function create(context, switchCommand, menuCommand) {
  // 同じ優先度だと並びが不定になるので、アカウント → 残量 の順になるよう 1 ずらす
  accountItem = vscode.window.createStatusBarItem('agAccount.account', vscode.StatusBarAlignment.Right, C.STATUS_PRIORITY + 1);
  usageItem = vscode.window.createStatusBarItem('agAccount.usage', vscode.StatusBarAlignment.Right, C.STATUS_PRIORITY);
  accountItem.name = 'Antigravity アカウント';
  usageItem.name = 'Antigravity 残量';
  accountItem.command = switchCommand;
  usageItem.command = menuCommand;
  context.subscriptions.push(accountItem, usageItem);
  accountItem.show();
}

function pctText(u) { return u ? `${Math.round(u.pct)}%` : '--'; }

// リセット時刻（ISO 文字列）を Date に。無い・読めない・過去なら null（表示を従来の固定ラベルに戻すため）
function resetDate(u) {
  if (!u || !u.resetsAt) return null;
  const d = new Date(u.resetsAt);
  return d.getTime() > Date.now() ? d : null;
}

// 5時間枠のラベル: リセットまでの残り時間「3時間52分」「45分」。分からなければ「5時間」
function fiveHourLabel(u) {
  const d = resetDate(u);
  if (!d) return '5時間';
  const min = Math.floor((d.getTime() - Date.now()) / 60000);
  const h = Math.floor(min / 60), m = min % 60;
  return h > 0 ? `${h}時間${m}分` : `${m}分`;
}

// 週枠のラベル: リセットされる曜日を付けて「1週間(金曜)」。分からなければ「1週間」
function weeklyLabel(u) {
  const d = resetDate(u);
  return d ? `1週間(${C.WEEKDAYS[d.getDay()]}曜)` : '1週間';
}

// 使用率の高い方に合わせて背景色を変える（ステータスバーで使えるのは warning / error の 2 色だけ）
function colorFor(entry) {
  const max = Math.max(entry?.fiveHour?.pct ?? 0, entry?.weekly?.pct ?? 0);
  if (max >= C.ERROR_PERCENT) return new vscode.ThemeColor('statusBarItem.errorBackground');
  if (max >= C.WARN_PERCENT) return new vscode.ThemeColor('statusBarItem.warningBackground');
  return undefined;
}

// 枠を表示するか。値がある枠は表示し、もう片方にだけ値があるときは表示しない（そのプランに無い枠なので）。
// どちらも値が無い（まだ取得していない）ときは、両方「--」で表示する
function showFiveHour(e) { return !!e?.fiveHour || !e?.weekly; }
function showWeekly(e) { return !!e?.weekly || !e?.fiveHour; }

// 1 つの枠の組（全体 or グループ）を「3時間52分 32% · 1週間(金曜) 18%」の形にする
function windowsText(e) {
  const parts = [];
  if (showFiveHour(e)) parts.push(`${fiveHourLabel(e?.fiveHour)} ${pctText(e?.fiveHour)}`);
  if (showWeekly(e)) parts.push(`${weeklyLabel(e?.weekly)} ${pctText(e?.weekly)}`);
  return parts.join(' · ');
}

// ツールチップ用の短い形「5時間 32% / 1週間 18%」
function windowsShort(e) {
  const vals = [];
  if (showFiveHour(e)) vals.push(`5時間 ${pctText(e?.fiveHour)}`);
  if (showWeekly(e)) vals.push(`1週間 ${pctText(e?.weekly)}`);
  return vals.join(' / ');
}

// グループ（Gemini 系 / その他）があれば「Gemini …| 他 …」、無い（古いキャッシュ等）なら全体の値で表示する。
//   forTooltip … true ならツールチップ用（グループは正式名、値は短い形）。
//                false ならステータスバー用（グループは短い名前、値は残り時間・曜日付きの形）
function groupsText(e, forTooltip) {
  const present = C.GROUPS.filter(g => e?.groups?.[g.key]);
  const values = forTooltip ? windowsShort : windowsText;
  if (present.length === 0) return values(e);
  return present.map(g => `${forTooltip ? g.name : g.short} ${values(e.groups[g.key])}`)
    .join(forTooltip ? '、' : ' | ');
}

// opts … { pinned: ピン留めしたモデル ID の配列, showCredits: クレジットも表示するか }
function update(cache, usageEnabled, opts = {}) {
  const cur = A.getCurrent();
  accountItem.text = `$(account) ${cur ? A.labelOf(cur) : 'Antigravity: 未登録'}`;
  accountItem.tooltip = 'Antigravity アカウント（クリックで切替）';

  if (!usageEnabled) { usageItem.hide(); return; }
  const e = cache[cur];
  const parts = [groupsText(e, false)];
  // ピン留めしたモデル（残量メニューで選んだもの）を後ろに並べる。例「Gemini 4 Hydrogen (High) 100%」
  for (const id of opts.pinned || []) {
    const m = (e?.models || []).find(x => x.id === id);
    // リセット時刻を過ぎて 0% とみなした値には「(推定)」を付ける
    if (m) parts.push(`${m.label} ${m.pct === null ? '利用不可' : `${Math.round(m.pct)}%${m.estimated ? '(推定)' : ''}`}`);
  }
  if (opts.showCredits && e?.credits) parts.push(`クレジット ${e.credits.available}`);
  usageItem.text = `$(pulse) ${parts.join(' | ')}`;
  usageItem.backgroundColor = colorFor(e);

  // ツールチップ: 全登録の残量を一覧で（登録N だけで表示）
  const md = new vscode.MarkdownString();
  md.appendMarkdown('**Antigravity 残量**（5時間枠 / 1週間枠。クリックでモデルごとの一覧）\n\n');
  for (const s of A.listSavedSlots()) {
    const x = cache[s];
    const mark = s === cur ? '▶ ' : '';
    const err = x?.error ? `（${x.error}）` : '';
    // 別 PC の値・リセット後の推定値なら、その旨を添える
    const note = x?.remoteAt ? '（別の PC の値）' : (x?.fiveHour?.estimated || x?.weekly?.estimated ? '（推定）' : '');
    md.appendMarkdown(`${mark}${A.labelOf(s)}: ${groupsText(x, true)}${note}${err}\n\n`);
  }
  usageItem.tooltip = md;
  usageItem.show();
}

module.exports = { create, update, fiveHourLabel, resetDate };
