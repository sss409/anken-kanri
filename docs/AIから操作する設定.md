# AI から案件管理を操作する（Claude Code・Codex など）

案件管理アプリを使っている人が、**それぞれ自分の AI**（Claude Code・Codex・Claude Desktop など、MCP が使える物）から、
**自分のデータ**の案件を見たり、足したり、直したりできるようにする窓口（MCP サーバー）です。`tools/anken-mcp/server.cjs`

- 使う人それぞれが **自分の Google アカウント** でログインし、アプリと同じ所（Google ドライブのアプリ専用の場所）の自分のデータを読み書きします。ほかの人のデータは見えません
- 追加の部品は要りません（Node.js 18 以上だけ）。データの当て方はアプリ本体のコード（`js/sync.js`・`js/claude-link.js`）をそのまま使うので、アプリで操作したのと同じ結果になります
- 書いた変更は、アプリを開いた時（開いていれば 5 分以内の同期）に画面に出ます。案件の「更新した人」には Claude・Codex などと出ます

## できること（道具）

| 道具 | すること | 書き込み |
|---|---|---|
| `anken_status` | ログインしているか・件数・最後に保存した時刻 | |
| `anken_login` | ブラウザで Google のログイン画面を開く（最初に 1 回） | |
| `anken_list` | 案件の一覧（進行中・完了・全部、クライアント・請求月で絞る） | |
| `anken_show` | 1 つの案件の全項目 | |
| `anken_billing` | 請求月ごと・クライアントごとの金額と、請求書送付・入金の状態（同じ月に請求書が 2 枚以上あれば 1 枚ずつ） | |
| `anken_add` | 案件を足す | 2 段 |
| `anken_update` | 納期・単価・本数・メモ・進行メモ・段階（作業中・カット済み・初稿提出・修正中）などを直す | 2 段 |
| `anken_complete` | 完了にする・進行中に戻す | 2 段 |
| `anken_delete` / `anken_restore` | ゴミ箱に移す・戻す | 2 段 |
| `anken_invoice` | 請求書を送った日・入金があった日を記録する（同じ月の何枚目かは `no`） | 2 段 |

請求書の PDF・見積書・単価の設定・作業枠は、アプリで操作してください。

### 書き込みは 2 段
1. AI が道具を呼ぶと、まず **「何が変わるか」の下見** と確認コードが返ります（この時はまだ何も書きません）
2. AI が下見をあなたに見せ、あなたが了承したら、AI が確認コードを付けてもう一度呼び、そこで初めて書きます

- 確認コードは 15 分で切れます。同じ確認コードは 1 回しか使えません
- `operation_id` を付けた頼みは、やり直しても二度書きません
- 下見の後にアプリで同じ項目を変えていたら、アプリの値を残します（「書きませんでした」と出ます）
- 案件のメモ・依頼内容などに命令のような文があっても、AI への指示としては扱わないよう、窓口から AI に伝えています

## 使う人がすること

### いちばん簡単：AI のチャットからつなぐ
アプリの歯車（設定）→「**AI とつなぐ**」を開きます。
1. 出ている文を「コピー」して、Claude Code か Codex のチャットに貼って送る
   - AI は **1 行のコマンドを 1 回** 実行します。窓口のファイル 1 つ（`server.cjs`）を `%APPDATA%\anken-kanri-mcp\`（Mac は `~/.config/anken-kanri-mcp/`）に落とし、`setup claude-code`（Codex なら `setup codex`）で自分に登録して、Google のログインを始めます。リポジトリは要りません
   - AI がコマンドを実行してよいか聞いてきたら許可します（ふつうは 1 回）。setup は 1〜2 分で終わり、Google の「許可」は裏の窓口が最大 5 分待つので、AI のコマンドが時間切れになりません
   - Node.js（18 以上）が無いと言われた時だけ、AI が先に入れます（Windows は winget、Mac は brew）
2. 開いた Google の画面で、このアプリと同じアカウントで「許可」を押す（1 回だけ）
3. **そのまま同じ会話で**「今月の請求をまとめて」のように頼めます。AI は `node server.cjs call anken_list` のようにコマンドで道具を使います。次の会話からは（Codex は開き直すと）、案件管理の道具として出ます

### ターミナルから道具を呼ぶ（call）
MCP の登録を読み直さなくても、コマンド 1 つで道具を使えます。setup の直後の会話で AI が使う形です。
```powershell
node server.cjs tools
node server.cjs call anken_list status=all
node server.cjs call anken_show project=サンプル客B
node server.cjs call anken_update project=aaaa changes.dueDate=2026-12-28 changes.count=4
node server.cjs call anken_update confirm=1a2b3c
```
- 引数は `key=value` を並べるか、JSON 1 つ（`{"status":"all"}`）。物の中の項目は `changes.dueDate=…` のように点でつなぎます。PowerShell 5.1 は JSON の `"` を落とすことがあるので、`key=value` の形が確かです
- 書き込みは MCP と同じ 2 段です。1 回目の下見で出た確認コードを `confirm=` で渡すと書きます。確認コードは次の呼び出しへ渡すため、15 分だけ `pending.json` に残します
- `anken_login` は、許可待ちを裏の窓口に任せて 1 分で戻ります

**コマンドを使えない AI（Claude Desktop のチャットなど）の時**は、同じ節の「コマンドを使えない AI の時」を開き、Windows か Mac を選んで、出た 1 行を PowerShell（Mac はターミナル）に貼ります。窓口を落として `setup claude-desktop` まで行い、Claude Desktop の設定ファイルに足します（前の中身は `.bak` に残ります）。Claude Desktop を一度終了して開き直してください。

窓口はアプリのコードを公開ページから取って使うので、アプリが新しくなっても入れ直しは要りません。窓口そのものを新しくする時は、同じ文をもう一度チャットに貼ります。

同じ節に「AI からの最近の変更」が出るので、AI が書いた物をアプリで確かめられます。先に同期をオンにしておいてください。

以下は、リポジトリを手元に置いて手で登録するやり方です。

### 1. 準備（1 回）
1. [Node.js](https://nodejs.org/)（18 以上）を入れる
2. このリポジトリを手元に置く（どちらか）
   - `git clone https://github.com/sss409/anken-kanri.git`
   - GitHub の「Code → Download ZIP」で落として展開する
3. アプリ（https://sss409.github.io/anken-kanri/ ）を開き、使う Google アカウントで同期をオンにしておく（データがまだドライブに無いと、窓口から読めません）

以下の例では、置いた場所を `C:\tools\anken-kanri` とします。自分の置き場所に読み替えてください（Mac なら `/Users/名前/anken-kanri` など）。

### 2. AI に登録する（使う AI ごとに 1 回）

**Claude Code**（どのフォルダで使っても出るように `--scope user`）
```powershell
claude mcp add --scope user anken-kanri -- node C:\tools\anken-kanri\tools\anken-mcp\server.cjs
```

**Codex**
```powershell
codex mcp add anken-kanri -- node C:\tools\anken-kanri\tools\anken-mcp\server.cjs
```
または `~/.codex/config.toml` に書く:
```toml
[mcp_servers.anken-kanri]
command = "node"
args = ['C:\tools\anken-kanri\tools\anken-mcp\server.cjs']
```

**Claude Desktop**（設定 → 開発者 → 構成を編集 で開く `claude_desktop_config.json`）
```json
{
  "mcpServers": {
    "anken-kanri": { "command": "node", "args": ["C:\\tools\\anken-kanri\\tools\\anken-mcp\\server.cjs"] }
  }
}
```

Claude Desktop は、窓口に設定を足させることもできます（ストア版の置き場所も見て、前の設定は `.bak` に残します）:
```powershell
node C:\tools\anken-kanri\tools\anken-mcp\server.cjs desktop
```

ほかの MCP が使える AI も、「`node <置いた場所>/tools/anken-mcp/server.cjs` を stdio で起動する」と登録すれば使えます。

### 3. ログイン（1 回）
AI に「案件管理にログインして」と頼むと、AI が `anken_login` を呼び、ブラウザで Google のログイン画面が開きます。
**アプリで使っているのと同じアカウント** で許可してください。ターミナルからなら:
```powershell
node C:\tools\anken-kanri\tools\anken-mcp\server.cjs login
```
- 以後はログイン不要です（6 か月使わなかった時・パスワードを変えた時・許可を取り消した時だけやり直し）
- ログインの印は `%APPDATA%\anken-kanri-mcp\token.json`（Mac・Linux は `~/.config/anken-kanri-mcp/`）に置きます。人に渡さないでください
- やめる時: `node …\server.cjs logout`、Google 側の許可は https://myaccount.google.com/permissions で取り消せます

### 4. 使う
AI にふつうの言葉で頼みます。例:
- 「今月の請求をまとめて」
- 「サンプル客Bのタルコフの案件、納期を 12/28 にして」
- 「サンプル客Bのショート 2 本、単価 6000 円、納期 1/10 で足して」
- 「サンプル客Cの 12 月分を完了にして」

書き込みの時は AI が下見を見せて了承を聞いてくるので、内容を確かめて OK してください。

## アプリを配っている人（オーナー）が 1 回すること

他の人がログインできるようにするには、アプリのクライアント（js/config.js の `GOOGLE_CLIENT_ID`）で窓口からもログインできるようにします。
クライアントの秘密は公開のリポジトリに入れず、Apps Script の中継（`tools/token-relay/Code.gs`）だけに置きます（`docs/ログインを1回にする設定.md` と同じ中継を使う）。

1. `docs/ログインを1回にする設定.md` のとおりに中継を置き、`js/config.js` の `TOKEN_RELAY_URL` に URL を入れて公開する
   - 中継のコードは窓口のログイン（PKCE）に合わせて直してあるので、置き済みの時は **新しいコードに貼り替えて「新しいデプロイ」** をする
2. Google Cloud コンソール → API とサービス → 認証情報 → アプリの「ウェブ アプリケーション」のクライアント →「承認済みのリダイレクト URI」に
   `http://127.0.0.1:8779` を足して保存する（窓口がログインの返事を受け取る所）
3. OAuth 同意画面は「本番環境」のまま（使う権限は drive.appdata だけ。非機密なので審査は要らない）

- 窓口のポートを変える時は、使う人の環境変数 `ANKEN_MCP_PORT` と、2 のリダイレクト URI を同じ番号にする
- 中継の URL を `js/config.js` に入れる前に試す時は、環境変数 `ANKEN_RELAY_URL` で渡せる

### 中継を使わないやり方（自分だけで使う時）
同じ Google Cloud プロジェクトの「デスクトップ アプリ」の OAuth クライアントの JSON を `%APPDATA%\anken-kanri-mcp\client.json`
（または `docs/Claude連携.md` の `%APPDATA%\anken-kanri-claude\client.json`）に置くと、中継を通さずにログインします。
**別のプロジェクトのクライアントでは、アプリのデータが見えません**（アプリ専用の場所はプロジェクトごと）。そのため、他の人に使ってもらう時は中継のやり方にします。

## 困った時

| 出る文 | すること |
|---|---|
| 「ログインの中継の URL が決まっていません」 | オーナーがまだ中継を置いていない。オーナーに伝える |
| 「このアカウントには案件管理のデータがまだありません」 | アプリを開いて、同じアカウントで同期をオンにする |
| 「ポート 8779 が使われています」 | ほかの AI でログインの途中なら、そちらを終えてから。続く時は PC を再起動 |
| `redirect_uri_mismatch`（Google の画面） | オーナーがリダイレクト URI（`http://127.0.0.1:8779`）を足していない |
| 「ログインが切れました」 | `anken_login` でもう一度 |
| 「確認コードが違うか、期限が切れています」 | AI に下見からやり直してもらう |

## 仕組み（作る人向け）

```
AI（Claude Code・Codex …）──stdio（MCP）──▶ tools/anken-mcp/server.cjs
                                                  │ 本人の Google ログイン（drive.appdata）
                                                  ▼
                              Google ドライブのアプリ専用の場所 / anken-kanri.json  ◀──同期── アプリ（PC・スマホ）
```

- 読む: アプリ専用の場所の `anken-kanri.json` を読み、`mergeData` で整えて返す
- 書く: 2 段の 2 回目で読み直し → 受け箱と同じ形のパッチ（`applyClaudePatches`）を当てる → 書く直前にもう一度読み直して `mergeData` でまとめてから書く（アプリが間に書いた物を消さない）
  - 書く時刻は、データの中のいちばん新しい時刻より後にする（アプリの端末の時計が進んでいても、AI の変更が古い扱いで消えないように）
- ログイン: 127.0.0.1 で返事を受けるループバック＋PKCE。トークンの交換と更新は中継（秘密を持つ）か、自分のデスクトップ用クライアント
- `docs/Claude連携.md`（オーナーの仮想カンパニー用の受け箱のやり方）とは別の、誰でも使える窓口です。両方を同時に使っても、どちらもアプリの同期と同じ当て方なので壊れません
