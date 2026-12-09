// 調整値まとめ
//
// 後から変えそうな値（間隔・しきい値・パス・URL・キー名など）はすべてここに置き、
// 各処理ファイルでは直書きしない。ユーザー設定（settings.json）で上書きできるものは
// extension.js 側で読み取って、ここの値を既定値として使う。

const path = require('path');
const os = require('os');

const HOME = os.homedir();

// ===== Antigravity 本体のログイン情報の置き場所 =====
// Antigravity IDE は、ログイン情報を VS Code 共通の保存 DB（User\globalStorage\state.vscdb、SQLite）の
// 次の 2 行に持つ。どちらも値は「base64 にした protobuf」の文字列。
//   OAUTH_KEY       … OAuth トークン本体（アクセストークン・リフレッシュトークン・期限）
//   USER_STATUS_KEY … メールアドレス・名前・プランなどの表示用情報
// DB のパスは拡張の実行場所（context.globalStorageUri）から求める（accounts.init を参照）。
const OAUTH_KEY = 'antigravityUnifiedStateSync.oauthToken';
const USER_STATUS_KEY = 'antigravityUnifiedStateSync.userStatus';
// OAUTH_KEY の中で、トークンが入っている項目の名前（ログアウト状態ではこの項目が無い）
const OAUTH_ENTRY_NAME = 'oauthTokenInfoSentinelKey';
// USER_STATUS_KEY の中で、ユーザー情報が入っている項目の名前
const USER_STATUS_ENTRY_NAME = 'userStatusSentinelKey';
// ユーザー情報（UserStatus）の protobuf の項目番号。実機の DB を調べて確かめた値
const USER_STATUS_FIELD_NAME = 3;
const USER_STATUS_FIELD_EMAIL = 7;
// トークン（OAuthTokenInfo）の protobuf の項目番号。1 = アクセストークン、3 = リフレッシュトークン
const OAUTH_FIELD_REFRESH = 3;
// トークンとメールは DB の別々の行で、サインインの直後は書かれる時刻がずれることがある。
// リフレッシュトークンが変わった（= サインインし直した）のにメールが前のままのときは、
// 別アカウントのトークンを前の登録へ上書きしないよう、この時間だけ保存を待ってメールの更新を待つ
const SIGNIN_SETTLE_MS = 30 * 1000;
// 言語サーバー（agy.exe）は、ログイン情報を Windows の資格情報マネージャにも持ち、起動時はこちらを読む
// （DB の値だけを差し替えても、ここに前のアカウントが残っていると前のアカウントでログインし直してしまう）
const CRED_TARGET = 'gemini:antigravity';
const CRED_USER = 'antigravity';
const CRED_TIMEOUT_MS = 30 * 1000;   // 資格情報の読み書き（PowerShell の起動を含む）を待つ最大時間
// 補助プロセスが、言語サーバーの終了を待つ時間。過ぎても残っていれば終了させる
// （IDE を閉じても言語サーバーはしばらく残ることがあり、長く待つと起動し直すまでが遅くなるため短めにする）
const HUB_EXIT_WAIT_MS = 3 * 1000;
// 言語サーバーのプロセス名（終了させる前に、控えておいた番号のプロセスが本当に言語サーバーか確かめる）
const HUB_PROCESS_NAME = 'agy.exe';
// DB が書き込み中でロックされていたときに待つ時間
const DB_BUSY_TIMEOUT_MS = 5000;

// ===== 保存先（この拡張が作るフォルダ） =====
const DATA_DIR = path.join(HOME, '.antigravity-account-switcher');
const ACCOUNTS_DIR = path.join(DATA_DIR, 'accounts');
const CURRENT_FILE = path.join(ACCOUNTS_DIR, 'current.txt');
// 残量の取得結果を全ウィンドウで共有するキャッシュ（同じ API を何度も叩かないため）
const USAGE_CACHE_FILE = path.join(ACCOUNTS_DIR, 'usage-cache.json');
// 切替の指示書。拡張が書き、補助プロセス（helper/apply-switch.js）が読んで DB を書き換える
const JOB_FILE = path.join(DATA_DIR, 'switch-job.json');
// 補助プロセスの動作記録（トークンなどの秘密は書かない）
const HELPER_LOG_FILE = path.join(DATA_DIR, 'helper.log');

// ===== 切替（Antigravity の終了 → DB 書き換え → 再起動） =====
// ログイン情報は Antigravity のメインプロセスがメモリに持ち、終了時に DB へ書き戻すので、
// 起動中に DB を書き換えても上書きされてしまう。そこで「終了してから書き換えて起動し直す」。
// 終了の操作のあと、この時間たってもこの拡張が生きていれば「終了が取り消された」（未保存の確認で
// キャンセルされた等）とみなし、切替を中止する。
// 確認のダイアログをこれより長く開いたまま終了を選ぶと、切替されずに Antigravity が閉じるだけになる
// （DB は変わらないので、手動で起動すれば元のアカウントのまま使える）。短すぎると起こりやすいので長めにする
const QUIT_CANCEL_DETECT_MS = 60 * 1000;
// 補助プロセスが Antigravity の終了を待つ最大時間。これを過ぎたら何もせずに終わる
const HELPER_WAIT_MAX_MS = 5 * 60 * 1000;
const HELPER_POLL_MS = 500;
// 終了を確認してから DB を書き換えるまでの余裕（残りのプロセスが DB を閉じるのを待つ）
const HELPER_SETTLE_MS = 1500;

// ===== 表示 =====
const LABEL_PREFIX = '登録';          // スロット "1" → 「登録1」
const STATUS_PRIORITY = 1000;         // ステータスバー右側での並び順（大きいほど左寄り）
const WARN_PERCENT = 80;              // この使用率以上で警告色
const ERROR_PERCENT = 95;             // この使用率以上でエラー色
// 残り時間は時間とともに減るので、ステータスバーをこの間隔で描き直す（キャッシュを読むだけで API は叩かない）
const STATUS_TICK_MS = 60 * 1000;
// 週枠のリセット曜日の表記（Date.getDay() の 0=日 … 6=土 に対応）
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

// ===== 残量 API（非公式。Antigravity の言語サーバーがローカルで提供しているもの） =====
// 言語サーバー（agy.exe --hub）は起動時に ~/.gemini/antigravity/daemon/hub_<ポート>.json へ
// { pid, httpPort, csrfToken } を書く。そのポートへ CSRF トークン付きで問い合わせる。
// 言語サーバーは「いまログイン中のアカウント」の値しか返さないので、取得できるのは使用中のアカウントだけ。
const HUB_DIR = path.join(HOME, '.gemini', 'antigravity', 'daemon');
const HUB_FILE_PATTERN = /^hub_\d+\.json$/;
const LS_SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/';
const LS_QUOTA_METHOD = 'RetrieveUserQuotaSummary'; // 残量（グループ → 枠 bucket）の一覧
const LS_STATUS_METHOD = 'GetUserStatus';           // ログイン中のメール（別アカウントの値を取り違えないための確認）
// 枠（bucket）の window の値で 5時間枠・週枠を振り分ける。これに一致すれば週枠、それ以外は短い枠（5時間枠）として扱う
const WEEKLY_WINDOW_PATTERN = /week/i;
// グループ名・モデル名がこれに一致すれば Gemini 系、それ以外（Claude・GPT など）は「その他」として分けて表示する
const GEMINI_PATTERN = /gemini/i;
// 表示するグループの順番と名前（サイドバーとメニュー用 / ステータスバー用の短い名前）
const GROUPS = [
  { key: 'gemini', name: 'Gemini', short: 'Gemini' },
  { key: 'other', name: 'その他（Claude など）', short: '他' }
];
// 残量メニューのバーの長さ（文字数）
const MENU_BAR_WIDTH = 10;
const HTTP_TIMEOUT_MS = 15000;
// 接続そのものの失敗（再起動直後で言語サーバーがまだ起動していない等）のときだけ、
// この時間待って 1 回だけ再試行する。サーバーが応答を返した失敗は再試行しない
const HTTP_RETRY_DELAY_MS = 3000;
// 取得タイミング: 起動中は「毎時、分がこの値の倍数になる時刻」（既定 10 → :00, :10, :20 …）に取得する。
// きっちり同じ秒に揃うと機械的なアクセスに見えるので、毎回 ±JITTER 秒の範囲でランダムにずらす。
const USAGE_INTERVAL_MIN_DEFAULT = 10;
const USAGE_INTERVAL_MIN_FLOOR = 2;   // これより短くはしない（負荷対策）
const SCHEDULE_JITTER_SEC = 20;       // 定時からのずらし幅（±秒）
// 他のウィンドウがこの秒数以内に取得済みなら、定時になっても取得しない（複数ウィンドウでの重複防止）
const SHARED_FRESH_SEC = 120;
const BACKOFF_MAX_MIN = 60;           // 失敗が続いたときの最大待ち（分）

// ===== 別 PC との残量の共有（VS Code の「設定の同期」を使う） =====
// globalState に「アカウントごと」のキーで残量を置き、setKeysForSync で同期対象にする。
// 登録番号は PC ごとに違うことがあるので、どの PC でも同じになるメールアドレスから作った ID をキーにする。
// メールアドレスそのものを同期に載せないよう、SHA-256 のハッシュ（先頭 SHARE_ID_LENGTH 文字）にする
const SHARE_KEY_PREFIX = 'agAccount.sharedUsage.';
const SHARE_ID_LENGTH = 32;

// ===== 自動更新（GitHub Releases） =====
const UPDATE_API_URL = 'https://api.github.com/repos/kazu-1234/antigravity-account-switcher/releases/latest';
// GitHub API は User-Agent ヘッダが無いと拒否するので、拡張名を名乗る
const UPDATE_USER_AGENT = 'antigravity-account-switcher';
// 起動時の自動確認はこの時間に 1 回まで（複数ウィンドウでの重複と、無認証 API の 60 回/時 制限対策）
const UPDATE_CHECK_INTERVAL_HOURS = 6;

// ===== 処理中判定 =====
// Antigravity は会話の記録を ~/.gemini/antigravity/ の conversations（会話本体）と brain（作業メモ）へ逐次書く。
// どれかが直近 BUSY_SECONDS 秒以内に書き込まれていれば「処理中」とみなす
const ACTIVITY_DIRS = [
  path.join(HOME, '.gemini', 'antigravity', 'conversations'),
  path.join(HOME, '.gemini', 'antigravity', 'brain')
];
const BUSY_SECONDS = 8;
// 「処理が終わってから」を選んだとき、記録の更新が IDLE_SECONDS 秒止まったら終わったとみなす
// （ツール実行中は数秒止まることがあるので BUSY より長め）
const IDLE_SECONDS = 15;
const WAIT_POLL_MS = 1000;            // 待機中の確認間隔
const SCAN_DEPTH = 2;                 // brain は会話ごとのサブフォルダに書かれるので 1 階層だけ潜る

// ===== 会話の引継ぎ（再起動後にエージェントの画面を開き直す） =====
// 会話の中身とどの会話を開いていたかは Antigravity 自身が保存していて、再起動後に復元される。
// この拡張はエージェントの画面を前に出して、その会話をすぐ続けられるようにする。
// 上から順に試し、最初に成功したコマンドで止める（版によって無いコマンドがあるため）
const RESUME_COMMANDS = ['antigravity.agentPanel.focus', 'antigravity.panel.focus', 'workbench.action.focusAuxiliaryBar'];
// 再起動後、画面を開くまで待つ時間（起動直後の混雑を避ける）
const RESUME_DELAY_MS = 4000;
// 切替前に保存した「開き直す」印の有効期限。これより古い印では開かない（関係ない起動で勝手に開かないため）。
// 終了 → 再起動の分だけ Claude 版より長めにする
const RESUME_MAX_AGE_MS = 5 * 60 * 1000;

// ===== 監視 =====
const WATCH_INTERVAL_MS = 1500;       // ファイル変化の確認間隔（fs.watchFile のポーリング）

module.exports = {
  OAUTH_KEY, USER_STATUS_KEY, OAUTH_ENTRY_NAME, USER_STATUS_ENTRY_NAME,
  USER_STATUS_FIELD_NAME, USER_STATUS_FIELD_EMAIL, OAUTH_FIELD_REFRESH, SIGNIN_SETTLE_MS, DB_BUSY_TIMEOUT_MS,
  CRED_TARGET, CRED_USER, CRED_TIMEOUT_MS, HUB_EXIT_WAIT_MS, HUB_PROCESS_NAME,
  DATA_DIR, ACCOUNTS_DIR, CURRENT_FILE, USAGE_CACHE_FILE, JOB_FILE, HELPER_LOG_FILE,
  QUIT_CANCEL_DETECT_MS, HELPER_WAIT_MAX_MS, HELPER_POLL_MS, HELPER_SETTLE_MS,
  LABEL_PREFIX, STATUS_PRIORITY, WARN_PERCENT, ERROR_PERCENT, STATUS_TICK_MS, WEEKDAYS,
  HUB_DIR, HUB_FILE_PATTERN, LS_SERVICE_PATH, LS_QUOTA_METHOD, LS_STATUS_METHOD, WEEKLY_WINDOW_PATTERN,
  GEMINI_PATTERN, GROUPS, MENU_BAR_WIDTH,
  HTTP_TIMEOUT_MS, HTTP_RETRY_DELAY_MS,
  USAGE_INTERVAL_MIN_DEFAULT, USAGE_INTERVAL_MIN_FLOOR, SCHEDULE_JITTER_SEC, SHARED_FRESH_SEC, BACKOFF_MAX_MIN,
  SHARE_KEY_PREFIX, SHARE_ID_LENGTH,
  UPDATE_API_URL, UPDATE_USER_AGENT, UPDATE_CHECK_INTERVAL_HOURS,
  ACTIVITY_DIRS, BUSY_SECONDS, IDLE_SECONDS, WAIT_POLL_MS, SCAN_DEPTH,
  RESUME_COMMANDS, RESUME_DELAY_MS, RESUME_MAX_AGE_MS,
  WATCH_INTERVAL_MS
};
