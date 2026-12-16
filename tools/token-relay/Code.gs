// 案件管理アプリの Google ログインの中継（Apps Script の「ウェブアプリ」として置く）
// アプリ（GitHub Pages）は公開されているので「クライアントの秘密」を中に置けない。秘密はここ（スクリプト プロパティ）だけに置き、
// アプリから届いた「認可コード」や「更新用の鍵」を Google と取り替えて、合鍵（1 時間）を返す。
// 置き方は docs/ログインを1回にする設定.md。中継はデータを読まない・残さない（取り替えて返すだけ）。
//
// スクリプト プロパティ（プロジェクトの設定 → スクリプト プロパティ）:
//   CLIENT_ID     … js/config.js の GOOGLE_CLIENT_ID と同じ（ウェブ アプリケーションのクライアント）
//   CLIENT_SECRET … そのクライアントの秘密（GOCSPX-…）

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply_({ error: 'bad_request', error_description: '中身が JSON ではありません' });
  }
  const props = PropertiesService.getScriptProperties();
  const clientId = props.getProperty('CLIENT_ID');
  const secret = props.getProperty('CLIENT_SECRET');
  if (!clientId || !secret) return reply_({ error: 'not_configured', error_description: 'スクリプト プロパティに CLIENT_ID・CLIENT_SECRET がありません' });
  if (req.client_id && req.client_id !== clientId) return reply_({ error: 'wrong_client', error_description: 'クライアント ID が中継と合いません' });

  let params;
  if (req.action === 'exchange' && req.code) {
    params = { grant_type: 'authorization_code', code: req.code, redirect_uri: req.redirect_uri || 'postmessage' };
    // AI の窓口（tools/anken-mcp）は PKCE でログインするので、合言葉も Google に渡す
    if (req.code_verifier) params.code_verifier = req.code_verifier;
  } else if (req.action === 'refresh' && req.refresh_token) {
    params = { grant_type: 'refresh_token', refresh_token: req.refresh_token };
  } else {
    return reply_({ error: 'bad_request', error_description: 'action が違います' });
  }
  params.client_id = clientId;
  params.client_secret = secret;
  const res = UrlFetchApp.fetch(TOKEN_URL, { method: 'post', payload: params, muteHttpExceptions: true });
  let body;
  try {
    body = JSON.parse(res.getContentText());
  } catch (err) {
    body = { error: 'google_' + res.getResponseCode() };
  }
  // 返すのはアプリが使う物だけ
  const out = {};
  ['access_token', 'expires_in', 'scope', 'refresh_token', 'error', 'error_description'].forEach((k) => {
    if (body[k] !== undefined) out[k] = body[k];
  });
  return reply_(out);
}

// 動いているかをブラウザで開いて確かめる用
function doGet() {
  const ok = !!PropertiesService.getScriptProperties().getProperty('CLIENT_SECRET');
  return reply_({ ok, app: 'anken-kanri-token-relay' });
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
