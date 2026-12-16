// Google ドライブ同期の設定
// Google Cloud で発行した「OAuth クライアント ID」を入れる（手順は docs/公開と同期の設定手順.md）
// 空のままだと同期ボタンは出ない
const GOOGLE_CLIENT_ID = '567849109709-e74j2kpa5smnmh21308mkkvafm0hg78j.apps.googleusercontent.com';
// ログインを 1 回で済ませる中継（Apps Script のウェブアプリの URL。手順は docs/ログインを1回にする設定.md）
// 空のままだと、いままでどおり 1 時間ごとにログインし直す
const TOKEN_RELAY_URL = 'https://script.google.com/macros/s/AKfycbyRs-rbnvbDd4guB4tYbXAGjUAqMfva9kyf7eT74GYj5f5uAipKrXlktgKQJ9ZFrrY1/exec';
