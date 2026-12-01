// Antigravity アカウント切替（Antigravity IDE 拡張）のエントリポイント
//
// 役割の分担:
//   src/db.js        … Antigravity の保存 DB（state.vscdb）の読み書き
//   src/accounts.js  … ログイン情報の保存・同期・切替の準備
//   src/switcher.js  … 切替の実行（補助プロセス helper/apply-switch.js を起動して Antigravity を終了）
//   src/usage.js     … 残量（5h / 1w）の取得
//   src/busy.js      … Antigravity が処理中かどうかの判定
//   src/statusbar.js … 右下のステータスバー表示
//   src/quotamenu.js … 残量メニュー（モデルごとの一覧・ピン留め・クレジット）
//   src/sidebar.js   … サイドバーのパネル
//   src/update.js    … GitHub Releases からの自動更新
//   src/resume.js    … 切替後に直前の会話を開き直す（会話の引継ぎ）
//   src/share.js     … 別 PC との残量の共有（VS Code の「設定の同期」を利用）
// このファイルはそれらを結線し、「切替 → 必要なら3択 → 終了して起動し直す」の流れを担当する。

const vscode = require('vscode');
const fs = require('fs');
const C = require('./src/config');
const A = require('./src/accounts');
const U = require('./src/usage');
const B = require('./src/busy');
const S = require('./src/switcher');
const statusbar = require('./src/statusbar');
const update = require('./src/update');
const resume = require('./src/resume');
const share = require('./src/share');
const quotaMenu = require('./src/quotamenu');
const { SidebarProvider } = require('./src/sidebar');

// ===== 調整値 =====
const VIEW_CONTAINER_COMMAND = 'workbench.view.extension.agAccount'; // サイドバーを開く組み込みコマンド
const BUSY_TICK_MS = 3000;         // サイドバー表示中に「処理中」表示を更新する間隔
// ==================

let sidebar;
let switching = false;   // 切替処理中（ボタン連打防止）
let refreshing = false;  // 残量取得中
let extVersion = '';     // この拡張の版（package.json の version）。サイドバーの設定の枠に表示する
let extContext = null;   // activate で受け取る context

// ---------- 設定（settings.json で上書き可能） ----------

function usageEnabled() {
  return vscode.workspace.getConfiguration('agAccount').get('usage.enabled', true);
}
function autoUpdateEnabled() {
  return vscode.workspace.getConfiguration('agAccount').get('update.autoCheck', true);
}
// サイドバーのチェックボックスから「起動時に更新を自動確認」を切り替える。
// Global（ユーザー設定）に書くので全ウィンドウ・全ワークスペース共通になる。
// 書き込むと onDidChangeConfiguration が発火し、サイドバーが描き直される
function setAutoUpdate(value) {
  return vscode.workspace.getConfiguration('agAccount').update('update.autoCheck', !!value, vscode.ConfigurationTarget.Global);
}
function resumeEnabled() {
  return vscode.workspace.getConfiguration('agAccount').get('resume.enabled', true);
}
// サイドバーのチェックボックスから「切替後に直前の会話を引き継ぐ」を切り替える（setAutoUpdate と同じく Global）
function setResume(value) {
  return vscode.workspace.getConfiguration('agAccount').update('resume.enabled', !!value, vscode.ConfigurationTarget.Global);
}
function usageIntervalMin() {
  const v = vscode.workspace.getConfiguration('agAccount').get('usage.intervalMinutes', C.USAGE_INTERVAL_MIN_DEFAULT);
  return Math.max(C.USAGE_INTERVAL_MIN_FLOOR, Number(v) || C.USAGE_INTERVAL_MIN_DEFAULT);
}
// ステータスバーにピン留めするモデル（残量メニューで選んだもの）。モデル ID の配列
function pinnedModels() {
  const v = vscode.workspace.getConfiguration('agAccount').get('quota.pinnedModels', []);
  return Array.isArray(v) ? v : [];
}
function setPinnedModels(list) {
  return vscode.workspace.getConfiguration('agAccount').update('quota.pinnedModels', list, vscode.ConfigurationTarget.Global);
}
// ステータスバーの表示の付け足し（ピン留めしたモデル・クレジット）
function statusOpts() {
  return {
    pinned: pinnedModels(),
    showCredits: vscode.workspace.getConfiguration('agAccount').get('quota.showPromptCredits', false)
  };
}

// ---------- 表示更新 ----------

// 表示に使う残量。ローカルの取得結果に別 PC から届いた値を合わせ、リセット時刻を過ぎた枠は 0% にする
function viewCache() {
  return U.applyView(U.loadCache(), share.bySlot());
}

function getState() {
  const cache = viewCache();
  const slots = A.listForView().map(s => ({ ...s, usage: cache[s.slot] || null }));
  const times = slots.map(s => s.usage?.fetchedAt || 0);
  return {
    slots,
    usageEnabled: usageEnabled(),
    busy: B.isBusy(),
    switching,
    refreshing,
    updatedAt: times.length ? Math.max(...times) : 0,
    autoUpdate: autoUpdateEnabled(),
    resume: resumeEnabled(),
    version: extVersion
  };
}

function refreshUI() {
  try { statusbar.update(viewCache(), usageEnabled(), statusOpts()); } catch { /* 表示だけなので無視 */ }
  sidebar?.post();
}

// 残量を取得する。
//   force   … true なら手動更新（キャッシュ・バックオフを無視）
//   freshMs … 前回取得からこの時間以内なら取得しない。既定は間隔 1 回分
//             （起動直後などは「前回から間隔（既定 10 分）以上経っていれば 1 回だけ」取得する）
async function refreshUsage(force, freshMs = usageIntervalMin() * 60000) {
  if (!usageEnabled() || refreshing) return;
  refreshing = true;
  sidebar?.post();
  try {
    const cache = await U.refreshAll(usageIntervalMin(), freshMs, force);
    // 取得できた値を別 PC へ渡す（「設定の同期」で届く）
    await share.publish(cache);
  } catch { /* 失敗はキャッシュに記録済み */ }
  refreshing = false;
  refreshUI();
}

// ---------- 定時更新 ----------
// setInterval で「起動から 10 分ごと」にすると取得時刻がバラバラかつ機械的に等間隔になるので、
// 毎回「次の 10 の倍数分（間隔の設定値）± ランダム秒」を計算して setTimeout を 1 回ずつ予約し直す。

let usageTimer = null;
let lastSlotAt = 0; // 最後に実行した定時（ずらす前の時刻）。同じ定時を 2 回実行しないために覚えておく

// 次の定時と、そこまでの待ち時間（ミリ秒）を求める
function nextSlot(intervalMin) {
  const now = Date.now();
  // 今の「分」の 0 秒から 1 分ずつ進め、間隔（既定 10）の倍数分かつ前回実行した定時より後のものを探す。
  // 10:09:50 なら 10:10 が選ばれる（定時の直前でも飛ばさない）。
  // 10:10:12 に 10:10 分を実行した直後なら、10:10 は実行済みなので 10:20 になる。
  const t = new Date(now);
  t.setSeconds(0, 0);
  while (t.getMinutes() % intervalMin !== 0 || t.getTime() <= lastSlotAt) t.setMinutes(t.getMinutes() + 1);
  const jitter = Math.round((Math.random() * 2 - 1) * C.SCHEDULE_JITTER_SEC * 1000); // -20〜+20 秒
  // ずらした結果が過去になる場合（定時の直前に計算して -20 秒を引いた等）は 1 秒後に実行する
  return { slotAt: t.getTime(), delay: Math.max(1000, t.getTime() + jitter - now) };
}

function scheduleUsage() {
  clearTimeout(usageTimer);
  const { slotAt, delay } = nextSlot(usageIntervalMin());
  usageTimer = setTimeout(async () => {
    lastSlotAt = slotAt;
    // 定時の取得。他ウィンドウが直前（SHARED_FRESH_SEC 秒以内）に取得済みならそれを使う
    await refreshUsage(false, C.SHARED_FRESH_SEC * 1000);
    scheduleUsage(); // 次の定時を予約
  }, delay);
}

// ---------- 切替の流れ ----------

// Antigravity が処理中なら3択を出す。続行してよければ true。
//   強制再起動 … すぐに進む（処理中の応答は中断される）
//   処理が終わってから再起動 … 記録の更新が止まるまで待ってから進む
//   キャンセル … モーダルの標準ボタン（何もしない）
async function confirmIfBusy(actionText) {
  if (!B.isBusy()) return true;
  const FORCE = '強制再起動';
  const WAIT = '処理が終わってから再起動';
  const choice = await vscode.window.showWarningMessage(
    'Antigravity が処理中です',
    { modal: true, detail: `${actionText}には Antigravity の再起動（全ウィンドウを閉じて開き直す）が必要で、処理中のエージェントは中断されます。` },
    FORCE, WAIT);
  if (choice === FORCE) return true;
  if (choice !== WAIT) return false;

  // 通知に進行中表示を出し、×（キャンセル）で待機をやめられるようにする
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Antigravity の処理が終わるのを待っています…', cancellable: true },
    (_progress, token) => B.waitUntilIdle(() => token.isCancellationRequested));
}

// 切替前に、このウィンドウで会話を開き直す印を覚えておく（設定オフなら何もしない）。
// 再起動後の activate で resume.restore がエージェントの画面を開くので、前の内容を持ったまま続けられる
async function rememberSession() {
  if (!resumeEnabled() || !extContext) return;
  try { await resume.remember(extContext); } catch { /* 覚えられなくても切替は続ける */ }
}

// 補助プロセスに切替を任せて Antigravity を終了する。
// 終了が取り消された（未保存ファイルの確認でキャンセル等）ときは切替をやめて元の状態に戻す
async function runPlan(plan) {
  S.start(plan, extContext.extensionPath);
  await rememberSession();
  await S.quitApp(); // 終了すればここには戻らない
  S.cancel();
  switching = false;
  refreshUI();
  vscode.window.showWarningMessage('Antigravity の終了が取り消されたため、切替を中止しました。');
}

async function doSwitch(slot) {
  if (switching || slot === A.getCurrent()) return;
  if (!(await confirmIfBusy(`${A.labelOf(slot)} への切替`))) return;
  switching = true;
  sidebar?.post();
  let plan;
  try {
    plan = A.planSwitch(slot);
  } catch (e) {
    switching = false;
    refreshUI();
    vscode.window.showErrorMessage(`切替に失敗しました: ${e.message}`);
    return;
  }
  await runPlan(plan);
}

async function doAdd() {
  if (switching) return;
  const ok = await vscode.window.showWarningMessage(
    'アカウントを追加します',
    { modal: true, detail: '今のアカウントを保存してから、ログアウトした状態で Antigravity を再起動します（全ウィンドウが閉じて開き直します）。再起動後、追加するアカウントでサインインしてください（サインインすると自動で登録されます）。' },
    '追加する');
  if (ok !== '追加する') return;
  if (!(await confirmIfBusy('アカウントの追加'))) return;
  switching = true;
  sidebar?.post();
  let plan;
  try {
    plan = A.planAdd();
  } catch (e) {
    switching = false;
    refreshUI();
    vscode.window.showErrorMessage(`追加の準備に失敗しました: ${e.message}`);
    return;
  }
  await runPlan(plan);
}

function doRegister() {
  let active;
  try { active = A.readActive(true); } catch (e) {
    vscode.window.showErrorMessage(`ログイン情報を読めませんでした: ${e.message}`);
    return;
  }
  if (!active.token && !active.cred) {
    vscode.window.showErrorMessage('Antigravity にサインインしていません。先にサインインしてください。');
    return;
  }
  onCredentialChange(); // 保存（メールの更新待ちなら、待ち終わる頃にもう一度確かめる予約もする）
  if (A.waitingMs() > 0) {
    vscode.window.showInformationMessage('サインインの直後のため、メールアドレスの更新を待ってから保存します');
    return;
  }
  vscode.window.showInformationMessage(`${A.labelOf(A.getCurrent())} として保存しました`);
  refreshUsage(true);
}

// コマンドパレット用の一覧（サイドバーを使わない場合）。VS Code 標準のポップアップなのでメールは出さない
async function doPick() {
  const cache = viewCache();
  const pct = u => (u ? `${Math.round(u.pct)}%` : '--');
  const items = A.listForView().map(s => ({
    label: `${s.current ? '$(check)' : '$(account)'} ${s.label}`,
    description: s.pending ? '未ログイン' : `5時間 ${pct(cache[s.slot]?.fiveHour)} · 1週間 ${pct(cache[s.slot]?.weekly)}`,
    slot: s.slot,
    disabled: s.current || s.pending
  })).filter(i => !i.disabled);
  if (items.length === 0) { vscode.window.showInformationMessage('切り替え先の登録がありません'); return; }
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '切り替える Antigravity アカウント' });
  if (picked) doSwitch(picked.slot);
}

// ステータスバーのアカウント表示を押したとき。
// 切り替え先が 1 つ（登録が 2 つ）なら押すだけで切替、2 つ以上（登録 3 つ以上）なら一覧から選ぶ。
// 切り替え先が無い（登録 1 つだけ）ならアカウント追加ができるサイドバーを開く。
function doQuickSwitch() {
  const targets = A.listForView().filter(s => !s.current && !s.pending);
  if (targets.length === 0) return vscode.commands.executeCommand(VIEW_CONTAINER_COMMAND);
  if (targets.length === 1) return doSwitch(targets[0].slot);
  return doPick();
}

// ---------- ファイル監視 ----------
// fs.watch は Windows でイベントが重複・欠落しやすいので、一定間隔で更新時刻を見る fs.watchFile を使う

function watch(context, file, onChange) {
  const listener = (cur, prev) => { if (cur.mtimeMs !== prev.mtimeMs) onChange(); };
  fs.watchFile(file, { interval: C.WATCH_INTERVAL_MS }, listener);
  context.subscriptions.push({ dispose: () => fs.unwatchFile(file, listener) });
}

// 保存 DB が変わった（Antigravity のトークン自動更新・新規サインインなど）→ スロットへ保存
let settleTimer = null;
function onCredentialChange() {
  if (switching) return; // 切替中（終了待ち）は保存しない
  try { if (A.sync()) refreshUsage(false); } catch { /* 書き込み途中の読み取りなどは次回に任せる */ }
  // サインインし直した直後でメールの更新を待っているときは、待ち終わる頃にもう一度確かめる
  // （その間に DB が変わらないと、変化の監視だけでは呼ばれないため）
  clearTimeout(settleTimer);
  const wait = A.waitingMs();
  if (wait > 0) settleTimer = setTimeout(onCredentialChange, wait + 100);
  refreshUI();
}

// ---------- 起動・終了 ----------

function activate(context) {
  extVersion = context.extension.packageJSON.version;
  extContext = context;
  A.init(context.globalStorageUri.fsPath); // 保存 DB（state.vscdb）の場所を決める
  // 起動時に一度同期（初回は今のアカウントを「登録1」として自動登録）
  try { A.sync(true); } catch { /* ログイン情報が無い・読めない場合は未登録表示のまま */ }
  // サインインの直後でメールの更新を待っているときは、待ち終わる頃にもう一度確かめる
  if (A.waitingMs() > 0) settleTimer = setTimeout(onCredentialChange, A.waitingMs() + 100);
  share.init(context); // 別 PC との残量の共有（同期するキーを VS Code に登録）

  statusbar.create(context, 'agAccount.quickSwitch', 'agAccount.showQuota');

  sidebar = new SidebarProvider(context.extensionUri, {
    getState,
    onMessage: msg => {
      if (msg.type === 'ready') sidebar.post();
      else if (msg.type === 'switch') doSwitch(String(msg.slot));
      else if (msg.type === 'add') doAdd();
      else if (msg.type === 'register') doRegister();
      else if (msg.type === 'refresh') refreshUsage(true);
      else if (msg.type === 'checkUpdate') update.check(context, true);
      else if (msg.type === 'setAutoUpdate') setAutoUpdate(msg.value);
      else if (msg.type === 'setResume') setResume(msg.value);
    }
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('agAccount.view', sidebar),
    vscode.commands.registerCommand('agAccount.open', () => vscode.commands.executeCommand(VIEW_CONTAINER_COMMAND)),
    vscode.commands.registerCommand('agAccount.pick', doPick),
    vscode.commands.registerCommand('agAccount.quickSwitch', doQuickSwitch),
    vscode.commands.registerCommand('agAccount.add', doAdd),
    vscode.commands.registerCommand('agAccount.register', doRegister),
    vscode.commands.registerCommand('agAccount.refreshUsage', () => refreshUsage(true)),
    // 残量メニュー（ステータスバーの残量を押したとき）。使用中アカウントのモデルごとの一覧を出す
    vscode.commands.registerCommand('agAccount.showQuota', () => quotaMenu.show({
      getEntry: () => viewCache()[A.getCurrent()],
      getPinned: pinnedModels,
      setPinned: setPinnedModels,
      refresh: () => refreshUsage(true),
      openSidebar: () => vscode.commands.executeCommand(VIEW_CONTAINER_COMMAND)
    })),
    // 手動の更新確認（コマンドパレット・設定画面のリンクから呼ばれる）
    vscode.commands.registerCommand('agAccount.checkUpdate', () => update.check(context, true)),
    vscode.workspace.onDidChangeConfiguration(e => {
      // 間隔が変わったら次の定時を計算し直す
      if (e.affectsConfiguration('agAccount')) { refreshUI(); refreshUsage(false); scheduleUsage(); }
    }),
    // 他ウィンドウで登録が増えた等にも追従できるよう、フォーカスが戻ったら描き直す
    vscode.window.onDidChangeWindowState(s => { if (s.focused) refreshUI(); })
  );

  watch(context, A.getDbFile(), onCredentialChange);
  watch(context, C.CURRENT_FILE, refreshUI);
  watch(context, C.USAGE_CACHE_FILE, refreshUI); // 他ウィンドウが取得した残量を反映

  // サイドバーが見えている間だけ「処理中」表示を更新する（見えていないときはファイル走査しない）
  const busyTimer = setInterval(() => { if (sidebar.view?.visible) sidebar.post(); }, BUSY_TICK_MS);
  // ステータスバーの「残り 3時間52分」は時間とともに減るので、定期的に描き直す（キャッシュを読むだけ）。
  // 別 PC の値は「設定の同期」で globalState に届くだけで通知が無いが、この描き直し（サイドバーは上の busyTimer）で反映される
  const statusTimer = setInterval(() => {
    try { statusbar.update(viewCache(), usageEnabled(), statusOpts()); } catch { /* 表示だけなので無視 */ }
  }, C.STATUS_TICK_MS);
  context.subscriptions.push({ dispose: () => { clearTimeout(usageTimer); clearTimeout(settleTimer); clearInterval(busyTimer); clearInterval(statusTimer); } });

  refreshUI();
  refreshUsage(false); // 起動直後: 前回の取得から間隔以上経っていれば 1 回だけ取得
  scheduleUsage();     // 以降は起動中だけ、毎時 10 の倍数分（間隔の設定値）±20 秒に取得
  update.check(context, false); // 起動時の更新確認（設定オフ・前回確認から間もない場合は何もしない）
  // 切替による再起動の直後なら、エージェントの画面を開き直す（設定オフなら覚えていた印を消すだけ）
  resume.restore(context, resumeEnabled());
}

function deactivate() {}

module.exports = { activate, deactivate };
