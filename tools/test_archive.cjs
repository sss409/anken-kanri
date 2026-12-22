// 配信の素材取りの計算（js/archive-core.js）を確かめる。node tools/test_archive.cjs
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const file = path.join(__dirname, '../js/archive-core.js');
const C = vm.runInThisContext(`(() => {${fs.readFileSync(file, 'utf8')}\nreturn ArchiveCore;})()`, { filename: file });

let n = 0;
const eq = (got, want, name) => { assert.deepStrictEqual(got, want, name); n++; };

// 時刻
eq(C.parseTime('1:23:45'), 5025);
eq(C.parseTime('23:45'), 1425);
eq(C.parseTime('45'), 45);
eq(C.parseTime('１：２３：４５'), 5025, '全角');
eq(C.parseTime('1h23m45s'), 5025);
eq(C.parseTime('1時間23分45秒'), 5025);
eq(C.parseTime(''), null);
eq(C.parseTime('あとで'), null);
eq(C.formatTime(5025), '1:23:45');
eq(C.formatTime(65), '1:05');

// 範囲
eq(C.checkRange('10:00', '10:20', 3600), { start: 600, end: 620 });
eq(C.checkRange('10:00', '2:00:00', 3600), { start: 600, end: 3600 }, '終わりは動画の長さまで');
eq(C.checkRange('10:00', '2:00:00', 0), { start: 600, end: 7200 }, '長さが分からない時');
eq(!!C.checkRange('10:20', '10:00', 3600).error, true, '終了が先');
eq(!!C.checkRange('', '10:00', 3600).error, true, '空');
eq(!!C.checkRange('2:00:00', '2:10:00', 3600).error, true, '開始が動画の外');
eq(C.widen(5, 3595, 10, 3600), { start: 0, end: 3600 });

// 線を押す：開始 → 終了 → 新しい開始
eq(C.pickOnLine({ start: null, end: null }, 100), { start: 100, end: null });
eq(C.pickOnLine({ start: 100, end: null }, 200), { start: 100, end: 200 });
eq(C.pickOnLine({ start: 100, end: null }, 50), { start: 50, end: null });
eq(C.pickOnLine({ start: 100, end: 200 }, 300), { start: 300, end: null });

eq(C.downsample([1, 5, 2, 8], 2), [5, 8]);
eq(C.downsample(undefined, 10), []);

// 期間（終わりの日はその日の最後まで。今より後にはしない）
const now = new Date(2026, 11, 20, 12).getTime();
eq(C.periodRange('24', '', '', now), { from: now - 86400000, to: now });
eq(C.periodRange('custom', '2026-12-01', '2026-12-03', now), { from: new Date(2026, 11, 1).getTime(), to: new Date(2026, 11, 4).getTime() });
eq(C.periodRange('custom', '2026-12-19', '2026-12-20', now).to, now);
eq(!!C.periodRange('custom', '2026-12-05', '2026-12-01', now).error, true);
eq(!!C.periodRange('custom', '', '2026-12-01', now).error, true);
eq(C.parseDay('2026-02-30', now), null);

// 版
eq(C.isOlderVersion('1.1.9', '1.2.0'), true);
eq(C.isOlderVersion('1.10.0', '1.2.0'), false);
eq(C.isOlderVersion('', '1.2.0'), true);

// URL
const tw = { platform: 'twitch', kind: 'video', id: '123', url: 'https://www.twitch.tv/videos/123' };
const yt = { platform: 'youtube', kind: 'video', id: 'abcdefghijk', url: 'https://www.youtube.com/watch?v=abcdefghijk' };
const clip = { platform: 'twitch', kind: 'clip', id: 'SampleClip-1', url: 'https://clips.twitch.tv/SampleClip-1' };
eq(C.parseUrl('https://www.twitch.tv/videos/123?t=1h'), tw);
eq(C.parseUrl('twitch.tv/videos/123'), tw);
eq(C.parseUrl('https://clips.twitch.tv/SampleClip-1'), clip);
eq(C.parseUrl('https://www.twitch.tv/sample/clip/SampleClip-1'), clip);
eq(C.parseUrl('https://www.twitch.tv/Sample'), { platform: 'twitch', kind: 'channel', id: 'sample' });
eq(C.parseUrl('https://www.youtube.com/watch?v=abcdefghijk&t=5'), yt);
eq(C.parseUrl('https://youtu.be/abcdefghijk'), yt);
eq(C.parseUrl('https://www.youtube.com/live/abcdefghijk'), yt);
eq(C.parseUrl('https://www.youtube.com/@sample/streams'), { platform: 'youtube', kind: 'channel', id: '@sample' });
eq(C.parseUrl('https://example.com/videos/123'), null);
eq(C.parseUrl('https://nottwitch.tv/videos/123'), null, '似た名前の別のサイト');
eq(C.parseUrl('見本のチャンネル'), null);

// 保存先
eq(C.saveFolder('D:\\Video', '見本'), 'D:\\Video\\見本');
eq(C.saveFolder('"D:\\Video\\"', '@sample'), 'D:\\Video\\sample');
eq(C.saveFolder('D:', ''), 'D:\\');
eq(C.saveFolder('D:', '見本'), 'D:\\見本');
eq(C.saveFolder('D:\\Video', '..\\外/へ'), 'D:\\Video\\.._外_へ', '名前で外のフォルダへ出ない');
eq(C.saveFolder('D:\\Video', '..'), 'D:\\Video');
eq(C.isFolderPath('D:\\Video'), true);
eq(C.isFolderPath('\\\\server\\x'), false);
eq(C.isFolderPath('Video'), false);

// 日付
eq(C.formatDay('20261201'), '2026/12/01');
eq(C.formatDay(new Date(2026, 11, 1, 9).getTime() / 1000), '2026/12/01');
eq(C.formatDay(''), '');

// クリップの並べ替え（元の並びは変えない）
const clips = [
  { slug: 'a', createdAt: '2026-12-02T00:00:00Z', views: 5, offset: null },
  { slug: 'b', createdAt: '2026-12-03T00:00:00Z', views: 1, offset: 90 },
  { slug: 'c', createdAt: '2026-12-01T00:00:00Z', views: 9, offset: 0 },
];
const order = (o) => C.sortClips(clips, o).map((c) => c.slug).join('');
eq(order('new'), 'bac');
eq(order('old'), 'cab');
eq(order('views'), 'cab');
eq(order('time'), 'cba', '位置の分からない物は最後');
eq(clips.map((c) => c.slug).join(''), 'abc');
eq(C.sortClips(null, 'new'), []);

// プレビューの URL
eq(C.embedUrl({ platform: 'twitch', kind: 'clip', id: 'Abc-1' }, 0, 'example.com'), 'https://clips.twitch.tv/embed?clip=Abc-1&parent=example.com&autoplay=true&muted=false');
eq(C.embedUrl({ platform: 'twitch', kind: 'video', id: '123' }, 3725, 'example.com'), 'https://player.twitch.tv/?video=123&parent=example.com&autoplay=true&muted=false&time=1h2m5s');
eq(C.embedUrl({ platform: 'youtube', kind: 'video', id: 'abc' }, 61.9, 'example.com'), 'https://www.youtube-nocookie.com/embed/abc?autoplay=1&enablejsapi=1&start=61');
// 手で打つ欄：":" なしの数字は時計の並び
for (const [t, sec] of [['12345', 5025], ['012345', 5025], ['2345', 1425], ['130', 90], ['45', 45], ['1:30', 90], ['１２３４５', 5025], ['175', 175], ['', null], ['abc', null]]) eq(C.parseClock(t), sec);
// 再生画面から届く今の位置
eq(C.playerTime('{"event":"infoDelivery","info":{"currentTime":62.8}}'), 62.8);
eq(C.playerTime({ namespace: 'twitch-embed-player-proxy', eventName: 'UPDATE_STATE', params: { currentTime: 125 } }), 125);
eq(C.playerTime('{"event":"infoDelivery","info":{"volume":1}}'), null);
eq(C.playerTime('x'), null);

// クライアントのリンク（js/app.js の parseSocial。関数の所だけ取り出して動かす）
const app = fs.readFileSync(path.join(__dirname, '../js/app.js'), 'utf8').replace(/\r\n/g, '\n');
const parseSocial = vm.runInThisContext(`(${app.match(/^function parseSocial[\s\S]*?^}/m)[0]})`);
eq(parseSocial('twitch', 'https://www.twitch.tv/Example_1'), 'example_1');
eq(parseSocial('twitch', 'twitch.tv/example/videos'), 'example');
eq(parseSocial('twitch', 'https://www.twitch.tv/videos/123'), null, '配信の URL はチャンネルではない');
eq(parseSocial('twitch', '@example'), null, '@ID だけは YouTube と区別できない');
eq(parseSocial('youtube', '@example'), '@example');
eq(parseSocial('youtube', 'https://m.youtube.com/@example/shorts'), '@example');
eq(parseSocial('x', 'https://twitter.com/example?s=20'), 'example');
eq(parseSocial('x', 'https://x.com/home'), null);

// X のアイコンの場所（大きい画像を先に、X 以外の場所は使わない）
const xAvatarUrls = vm.runInThisContext(`(${app.match(/^function xAvatarUrls[\s\S]*?^}/m)[0]})`);
const pic = 'https://pbs.twimg.com/profile_images/1/abc';
eq(xAvatarUrls({ user: { avatar_url: `${pic}_normal.jpg` } }), [`${pic}_400x400.jpg`, `${pic}_normal.jpg`]);
eq(xAvatarUrls({ profile_image_url: `${pic}.png` }), [`${pic}.png`]);
eq(xAvatarUrls({ user: { avatar_url: 'https://example.com/a_normal.jpg' } }), []);
eq(xAvatarUrls({}), []);

console.log(`OK ${n} 件`);
