// Windows の資格情報マネージャにある Antigravity のログイン情報の読み書き
//
// Antigravity の言語サーバー（agy.exe）は、ログイン情報（トークン・メール）を state.vscdb とは別に
// 資格情報マネージャの「汎用資格情報」CRED_TARGET（gemini:antigravity）にも JSON で持ち、起動時はこちらから読む。
// そのため切替では、DB の値に加えてこれも差し替える必要がある。
// Node から Windows の API（CredRead / CredWrite / CredDelete）を直接呼べないので、PowerShell の中で C# の
// 小さな部品を組み立てて呼ぶ。値は標準入力・標準出力で base64 にしてやり取りし、コマンドラインには載せない
// （他のプロセスから見えるコマンドラインに秘密を出さないため）。
// 補助プロセス（helper/apply-switch.js）からも使うので、このファイルでは vscode モジュールを使わない。

const { spawnSync } = require('child_process');
const C = require('./config');

// PowerShell の中で使う C# の部品。Type 1 = 汎用資格情報、Persist 2 = このPCに保存（ログオフしても残る）
const CS = `
using System; using System.Runtime.InteropServices;
public class AgCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredRead(string t, int type, int f, out IntPtr c);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredWrite(ref CREDENTIAL c, int f);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredDelete(string t, int type, int f);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string t) {
    IntPtr p; if (!CredRead(t, 1, 0, out p)) return "";
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    // 中身が空の資格情報は「無い」と同じに扱う（空のときは CredentialBlob が無効なアドレスのことがあるため、コピーしない）
    if (c.CredentialBlobSize <= 0 || c.CredentialBlob == IntPtr.Zero) { CredFree(p); return ""; }
    byte[] b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length); CredFree(p);
    return Convert.ToBase64String(b);
  }
  public static void Write(string t, string user, string b64) {
    byte[] b = Convert.FromBase64String(b64);
    var c = new CREDENTIAL(); c.Type = 1; c.TargetName = t; c.UserName = user; c.Persist = 2;
    c.CredentialBlobSize = b.Length; c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try { Marshal.Copy(b, 0, c.CredentialBlob, b.Length); if (!CredWrite(ref c, 0)) throw new Exception("CredWrite " + Marshal.GetLastWin32Error()); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static void Delete(string t) { CredDelete(t, 1, 0); }
}`;

// PowerShell を 1 回起動して、script を実行する。input は標準入力に渡す文字列
function runPs(script, input) {
  const full = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n${CS}\n'@; ${script}`;
  // スクリプトは -EncodedCommand（UTF-16LE を base64 にしたもの）で渡す。標準入力で渡すと 1 行ずつ実行されて
  // 複数行の C# を読めないため。スクリプトに秘密は入れず、書き込む値は環境変数で渡す
  // （コマンドラインと違い、他のプロセスからは見えない）
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout: C.CRED_TIMEOUT_MS,
    env: { ...process.env, AG_CRED_B64: input || '' }
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`資格情報の操作に失敗 (${(r.stderr || '').trim().split('\n')[0]})`);
  return (r.stdout || '').trim();
}

// 今の資格情報（JSON の文字列）。無ければ null
function read() {
  const b64 = runPs(`[Console]::Out.Write([AgCred]::Read('${C.CRED_TARGET}'))`);
  return b64 ? Buffer.from(b64, 'base64').toString('utf8') : null;
}

// 資格情報を書く。text が null なら削除する
function write(text) {
  if (text === null) { runPs(`[AgCred]::Delete('${C.CRED_TARGET}')`); return; }
  runPs(`[AgCred]::Write('${C.CRED_TARGET}', '${C.CRED_USER}', $env:AG_CRED_B64)`, Buffer.from(text, 'utf8').toString('base64'));
}

// 資格情報の JSON から { email, refresh } を取り出す。読めなければ空文字
function infoOf(text) {
  try {
    const j = JSON.parse(text);
    return { email: String(j.id_token_email || '').toLowerCase(), refresh: String(j.token?.refresh_token || '') };
  } catch { return { email: '', refresh: '' }; }
}

module.exports = { read, write, infoOf };
