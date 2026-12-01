// 残量（5時間枠・週枠の使用率）の取得
//
// Antigravity の言語サーバー（agy.exe --hub）がローカルで提供している非公式 API を呼ぶ。
// 言語サーバーは起動時に ~/.gemini/antigravity/daemon/hub_<ポート>.json へ { pid, httpPort, csrfToken } を書くので、
// 生きているものを選び、http://127.0.0.1:<httpPort> へ CSRF トークン付きで問い合わせる。
// 方針:
//   - 読み取り専用の API だけを使い、通信先は自分の PC の中（127.0.0.1）だけ。トークンを外へ送らない
//   - 言語サーバーは「いまログイン中のアカウント」の値しか返さないので、取得するのは使用中のアカウントだけ。
//     使っていないアカウントは前回の値・別 PC の値・リセット時刻からの推定で表示する（applyView を参照）
//   - 取得結果は全ウィンドウ共通のキャッシュファイルに保存し、間隔内は再取得しない
//   - 失敗が続いたら待ち時間を倍々に延ばす（指数バックオフ）

const fs = require('fs');
const path = require('path');
const C = require('./config');
const A = require('./accounts');

// ---------- キャッシュ ----------
// 形: { "<slot>": { fetchedAt, okAt, fiveHour:{pct,resetsAt}, weekly:{pct,resetsAt}, error, failCount, nextTryAt } }

function loadCache() {
  try { return JSON.parse(A.readText(C.USAGE_CACHE_FILE) || '{}'); } catch { return {}; }
}
function saveCache(cache) {
  try { A.writeText(C.USAGE_CACHE_FILE, JSON.stringify(cache, null, 2)); } catch { /* 表示用なので失敗しても続行 */ }
}

// ---------- 言語サーバーへの接続 ----------

// プロセスが生きているか。signal 0 = 送らずに存在だけ確かめる（EPERM = 存在するが権限が無い）
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 生きている言語サーバーのプロセス ID の一覧（切替のとき、補助プロセスがこれらの終了を待つ）
function liveHubPids() {
  let files;
  try { files = fs.readdirSync(C.HUB_DIR).filter(f => C.HUB_FILE_PATTERN.test(f)); } catch { return []; }
  const pids = [];
  for (const f of files) {
    try {
      const pid = JSON.parse(fs.readFileSync(path.join(C.HUB_DIR, f), 'utf8')).pid;
      if (pid && pidAlive(pid)) pids.push(pid);
    } catch { /* 読めないファイルは飛ばす */ }
  }
  return pids;
}

// 生きている言語サーバーの { httpPort, csrfToken }。見つからなければ null。
// 前に起動したときの hub ファイルが残っていることがあるので、pid が生きているものだけを選び、新しいものを優先する
function findHub() {
  let files;
  try { files = fs.readdirSync(C.HUB_DIR).filter(f => C.HUB_FILE_PATTERN.test(f)); } catch { return null; }
  const hubs = files.map(f => {
    const p = path.join(C.HUB_DIR, f);
    try { return { ...JSON.parse(fs.readFileSync(p, 'utf8')), mtime: fs.statSync(p).mtimeMs }; } catch { return null; }
  }).filter(h => h && h.httpPort && h.csrfToken && h.pid).sort((a, b) => b.mtime - a.mtime);
  for (const h of hubs) {
    try { process.kill(h.pid, 0); return h; } catch (e) { if (e.code === 'EPERM') return h; } // signal 0 = 存在の確認だけ
  }
  return null;
}

// fetch を 1 回呼ぶ。接続できなかったときの Node の英語メッセージ（"fetch failed" 等）は日本語に置き換える
async function fetchOnce(url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(C.HTTP_TIMEOUT_MS) });
  } catch (e) {
    const err = new Error(e?.name === 'TimeoutError' ? '通信タイムアウト' : '通信エラー');
    err.network = true; // サーバーまで届かなかった印（再試行してよい失敗）
    throw err;
  }
}

// 言語サーバーのメソッドを呼んで JSON を返す。応答が 200 以外なら例外
async function callLs(hub, method) {
  const url = `http://127.0.0.1:${hub.httpPort}${C.LS_SERVICE_PATH}${method}`;
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'X-Codeium-Csrf-Token': hub.csrfToken },
    body: '{}'
  };
  let res;
  try {
    res = await fetchOnce(url, options);
  } catch (e) {
    if (!e.network) throw e;
    // 起動直後などの一時的な失敗のことが多いので、少し待って 1 回だけやり直す（それでも駄目なら呼び出し側でバックオフ）
    await new Promise(r => setTimeout(r, C.HTTP_RETRY_DELAY_MS));
    res = await fetchOnce(url, options);
  }
  const text = await res.text();
  if (res.status !== 200) throw new Error(`取得不可 (${res.status})`);
  try { return JSON.parse(text); } catch { throw new Error('応答を読めません'); }
}

// ---------- 応答の読み取り ----------

// 枠（bucket）の残りの割合（0〜1）。protobuf の仕様で 0 の値は応答から省かれることがあるので、
// remainingFraction が無いときは「リセット時刻があれば使い切り（0）、無ければ満タン（1）」とみなす
function remainingOf(b) {
  const r = b.remainingFraction ?? b.remaining_fraction;
  if (typeof r === 'number') return r;
  const t = Date.parse(b.resetTime ?? b.reset_time ?? '');
  return t > 0 ? 0 : 1;
}

// グループ名・モデル名から、Gemini 系（'gemini'）かそれ以外（'other'。Claude・GPT など）かを決める
function groupKeyOf(name) {
  return C.GEMINI_PATTERN.test(String(name || '')) ? 'gemini' : 'other';
}

// a と b のうち「一番使っている（残りが少ない）」方。どちらかが null ならもう片方
function worse(a, b) {
  if (!a) return b;
  if (!b) return a;
  return b.pct > a.pct ? b : a;
}

// RetrieveUserQuotaSummary の応答から、グループ（Gemini 系 / その他）ごとの 5h / 1w を取り出す。
// 応答: response.groups[]（モデルのグループ。displayName が "Gemini Models" など）
//        → buckets[]（枠。window が "weekly" など、remainingFraction、resetTime）。
// 同じ種類のグループ・枠が複数あるときは「一番使っている（残りが少ない）」ものを表示に使う。
// 使用率は Claude 版と同じ向き（使った割合 %）にそろえる。
// 戻り値: { fiveHour, weekly（全グループで一番使っているもの。ステータスバーの色や一覧に使う）, groups: { gemini, other } }
function parseQuota(body) {
  const groups = {};
  let fiveHour = null, weekly = null;
  for (const g of body?.response?.groups || []) {
    const key = groupKeyOf(`${g.displayName ?? g.display_name ?? ''} ${g.description ?? ''}`);
    const dst = groups[key] = groups[key] || { fiveHour: null, weekly: null };
    for (const b of g.buckets || []) {
      const kind = C.WEEKLY_WINDOW_PATTERN.test(String(b.window || '')) ? 'weekly' : 'fiveHour';
      const v = { pct: (1 - remainingOf(b)) * 100, resetsAt: b.resetTime ?? b.reset_time ?? null };
      dst[kind] = worse(dst[kind], v);
      if (kind === 'weekly') weekly = worse(weekly, v); else fiveHour = worse(fiveHour, v);
    }
  }
  return { fiveHour, weekly, groups };
}

// GetUserStatus の応答から、モデルごとの残量とプロンプトクレジットを取り出す。
// models[]: { id, label, group, pct（使った割合 %。使えないモデルは null）, resetsAt, disabled }
// quotaInfo が空で disabled のモデルは、このプランでは使えないモデル
function parseStatus(status) {
  const us = status?.userStatus || {};
  const models = (us.cascadeModelConfigData?.clientModelConfigs || []).map(c => {
    const q = c.quotaInfo ?? c.quota_info;
    const disabled = !!c.disabled || !q;
    const resetsAt = q?.resetTime ?? q?.reset_time ?? null;
    return {
      id: c.modelOrAlias?.model || c.modelId || c.label,
      label: c.label || '',
      group: groupKeyOf(c.label),
      pct: disabled ? null : (1 - remainingOf(q)) * 100,
      resetsAt: disabled ? null : resetsAt,
      disabled
    };
  });
  const plan = us.planStatus;
  // protobuf の仕様で 0 の値は応答から省かれるので、planStatus があるのに項目が無いときは 0（使い切り）とみなす。
  // monthly が分からないときは 0 にし、表示側で「残りだけ」を出す
  const credits = plan
    ? { available: Number(plan.availablePromptCredits) || 0, monthly: Number(plan.planInfo?.monthlyPromptCredits) || 0 }
    : null;
  return { models, credits };
}

// 使用中のアカウントの残量を取得する
async function fetchActive(slot) {
  const hub = findHub();
  if (!hub) throw new Error('言語サーバー未起動');
  // 切替の直後などで、言語サーバーが別のアカウントの値を返すことがないよう、メールで本人確認する
  const status = await callLs(hub, C.LS_STATUS_METHOD);
  const email = String(status?.userStatus?.email || '').toLowerCase();
  const want = A.slotEmail(slot);
  if (want && email && email !== want) throw new Error('アカウント確認中');
  return { ...parseQuota(await callLs(hub, C.LS_QUOTA_METHOD)), ...parseStatus(status) };
}

// 使用中のスロットの残量を更新してキャッシュを返す。
//   intervalMin … 定時更新の間隔（分）。失敗時の待ち時間の基準に使う
//   freshMs     … 前回取得からこの時間以内ならキャッシュをそのまま使う（他ウィンドウが取得済みなど）
//   force       … true なら上の判定とバックオフを無視して取得（手動更新ボタン）
let running = null; // 同じウィンドウ内で二重に走らせない
function refreshAll(intervalMin, freshMs, force) {
  if (running) return running;
  running = (async () => {
    const cache = loadCache();
    const cur = A.getCurrent();
    const now = Date.now();
    // 使っていないアカウントは取得しない（言語サーバーが値を持っていないため）。前回の値はそのまま残す
    if (!cur || !A.listSavedSlots().includes(cur)) return cache;
    const prev = cache[cur] || {};
    // 他ウィンドウが取得したばかり／バックオフ中ならスキップ
    if (!force && prev.fetchedAt && now - prev.fetchedAt < freshMs) return cache;
    if (!force && prev.nextTryAt && now < prev.nextTryAt) return cache;
    try {
      const u = await fetchActive(cur);
      // okAt … 実際に取得できた時刻。fetchedAt は失敗時も更新されるので、値の新しさの比較には okAt を使う
      const at = Date.now();
      cache[cur] = {
        fetchedAt: at, okAt: at, fiveHour: u.fiveHour, weekly: u.weekly,
        groups: u.groups, models: u.models, credits: u.credits, error: null, failCount: 0
      };
    } catch (e) {
      const failCount = (prev.failCount || 0) + 1;
      // 失敗するたびに間隔を 2 倍（上限あり）。古い数値は残して「取得不可」と併記する
      const waitMin = Math.min(intervalMin * 2 ** (failCount - 1), C.BACKOFF_MAX_MIN);
      cache[cur] = { ...prev, error: e.message || '取得不可', failCount, fetchedAt: Date.now(), nextTryAt: Date.now() + waitMin * 60000 };
    }
    saveCache(cache);
    return cache;
  })().finally(() => { running = null; });
  return running;
}

// ---------- 表示用の値 ----------

// 1 つの枠（5時間 / 週）について、リセット時刻を過ぎていれば 0% とみなす。
// 使っていない間は使用量が増えないので、前回の値のあとにリセットが来たなら今は 0% のはず（estimated = 推定の印）
function afterReset(u) {
  if (!u || !u.resetsAt) return u;
  const t = new Date(u.resetsAt).getTime();
  return t > Date.now() ? u : { pct: 0, resetsAt: null, estimated: true };
}

// ローカルのキャッシュと別 PC から届いた値（shared … { "<slot>": { okAt, fiveHour, weekly } }）を合わせ、
// スロットごとに「新しく取得できた方」を採用してからリセットを反映した、表示用のキャッシュを返す。
// remoteAt … 別 PC の値を使ったときの取得時刻（画面で「別の PC の値」と示すため）
function applyView(cache, shared) {
  const out = {};
  const slots = new Set([...Object.keys(cache), ...Object.keys(shared || {})]);
  for (const slot of slots) {
    let e = cache[slot] ? { ...cache[slot] } : {};
    const r = shared && shared[slot];
    if (r && r.okAt && r.okAt > (e.okAt || 0)) {
      // モデルごとの値とクレジットは共有しない（量が多く、使用中の PC で見られれば足りるため）。
      // 別 PC の値の方が新しいときは、古くなったローカルのモデル一覧は使わない
      e = { ...e, fiveHour: r.fiveHour, weekly: r.weekly, groups: r.groups || null, models: null, credits: null,
        okAt: r.okAt, remoteAt: r.okAt, error: null };
    }
    e.fiveHour = afterReset(e.fiveHour);
    e.weekly = afterReset(e.weekly);
    if (e.groups) {
      const g = {};
      for (const [k, v] of Object.entries(e.groups)) g[k] = { fiveHour: afterReset(v?.fiveHour), weekly: afterReset(v?.weekly) };
      e.groups = g;
    }
    if (Array.isArray(e.models)) {
      // モデルも同じく、リセット時刻を過ぎていれば 0%（推定）とみなす
      e.models = e.models.map(m => (m.pct === null ? m : { ...m, ...afterReset({ pct: m.pct, resetsAt: m.resetsAt }) }));
    }
    out[slot] = e;
  }
  return out;
}

module.exports = { loadCache, refreshAll, applyView, parseQuota, parseStatus, liveHubPids };
