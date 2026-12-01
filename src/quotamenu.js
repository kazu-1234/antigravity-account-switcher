// 残量メニュー（ステータスバーの残量を押すと開く、モデルごとの一覧）
//
// VS Code 標準の一覧（QuickPick）に、使用中のアカウントのモデルを Gemini 系 / その他 に分けて並べる。
//   - 各モデル: 使用率・リセットまでの時間・残りを表すバー
//   - モデルを選ぶと、ステータスバーへのピン留めを切り替える（設定 agAccount.quota.pinnedModels に保存）
//   - プロンプトクレジット（残り / 月の上限）、残量の更新、アカウント画面を開く
// メールアドレスは出さない（VS Code 標準のポップアップなので、サイドバー以外には出さない方針に合わせる）。

const vscode = require('vscode');
const C = require('./config');
const { fiveHourLabel, resetDate } = require('./statusbar');

// 残りの割合を「███████░░░」の形のバーにする（使用率 pct → 残り = 100 - pct）
function bar(pct) {
  const left = Math.max(0, Math.min(C.MENU_BAR_WIDTH, Math.round((100 - pct) / 100 * C.MENU_BAR_WIDTH)));
  return '█'.repeat(left) + '░'.repeat(C.MENU_BAR_WIDTH - left);
}

// リセットまでの時間「あと 2日5時間」「あと 3時間12分」。分からなければ ''
function untilText(m) {
  const d = resetDate(m);
  if (!d) return '';
  const min = Math.floor((d.getTime() - Date.now()) / 60000);
  return min >= 1440 ? `あと ${Math.floor(min / 1440)}日${Math.floor((min % 1440) / 60)}時間` : `あと ${fiveHourLabel(m)}`;
}

// deps … { getEntry(): 使用中アカウントの表示用の値, getPinned(): ID の配列, setPinned(配列), refresh(), openSidebar() }
async function show(deps) {
  const e = deps.getEntry();
  const pinned = new Set(deps.getPinned());
  const items = [];

  const models = e?.models || [];
  if (models.length === 0) {
    items.push({ label: '$(info) モデルごとの残量はまだ取得していません', description: e?.error || '' });
  }
  for (const g of C.GROUPS) {
    const list = models.filter(m => m.group === g.key);
    if (list.length === 0) continue;
    items.push({ label: g.name, kind: vscode.QuickPickItemKind.Separator });
    for (const m of list) {
      const pin = pinned.has(m.id) ? '$(pinned)' : '$(circle-large-outline)';
      if (m.pct === null) {
        items.push({ label: `${pin} ${m.label}`, description: 'このプランでは利用不可', id: m.id });
        continue;
      }
      const est = m.estimated ? '（リセット済み・推定）' : untilText(m);
      items.push({
        label: `${pin} ${m.label}`,
        description: `使用 ${Math.round(m.pct)}%  ${est}`,
        detail: `${bar(m.pct)}  残り ${Math.round(100 - m.pct)}%`,
        id: m.id
      });
    }
  }

  items.push({ label: 'その他の情報・操作', kind: vscode.QuickPickItemKind.Separator });
  if (e?.credits) {
    // 月の上限が分からない（0）ときは残りだけを出す
    const total = e.credits.monthly ? ` / ${e.credits.monthly}` : '';
    items.push({ label: `$(credit-card) プロンプトクレジット ${e.credits.available}${total}`, action: 'none' });
  }
  items.push({ label: '$(refresh) 残量を更新', action: 'refresh' });
  items.push({ label: '$(account) アカウント画面を開く', action: 'open' });

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'モデルを選ぶとステータスバーへのピン留めを切り替えます',
    matchOnDescription: true
  });
  if (!picked) return;
  if (picked.action === 'refresh') return deps.refresh();
  if (picked.action === 'open') return deps.openSidebar();
  if (!picked.id) return;
  // ピン留めを切り替えて保存し、続けて操作できるようにメニューを開き直す
  if (pinned.has(picked.id)) pinned.delete(picked.id); else pinned.add(picked.id);
  await deps.setPinned([...pinned]);
  return show(deps);
}

module.exports = { show };
