// 配信の素材取りの計算だけ（画面にも通信にも頼らない。tools/test_archive.cjs で確かめる）。0.46.0
// 上の半分は Premiere のパネル（Archive Downloader の src/scene-core.js）と同じ物。直す時は両方を直す

const ArchiveCore = (() => {
  /** "1:23:45"・"23:45"・"45"・"1h23m45s"・"1時間23分45秒" → 秒。読めなければ null */
  function parseTime(text) {
    var s = String(text == null ? "" : text)
      .replace(/[０-９]/g, function(c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/：/g, ":").replace(/．/g, ".").replace(/\s+/g, "").toLowerCase();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
    var m = s.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
    if (!m) {
      m = s.match(/^(?:(\d+)(?:h|時間))?(?:(\d+)(?:m|分))?(?:(\d+(?:\.\d+)?)(?:s|秒))?$/);
      if (!m) return null;
    }
    return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  }

  /** 手で打つ欄用。":" なしの 3〜6 桁は時計の並びとして読む（12345 → 1:23:45、130 → 1:30）。ほかは parseTime と同じ */
  function parseClock(text) {
    var s = String(text == null ? "" : text)
      .replace(/[０-９]/g, function(c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); }).trim();
    var m = s.match(/^(\d{0,2}?)(\d{1,2})(\d{2})$/);
    if (m && Number(m[2]) < 60 && Number(m[3]) < 60) return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    return parseTime(s);
  }

  /** 再生画面（YouTube・Twitch）から届いた知らせの中の、今の再生位置（秒）。入っていなければ null */
  function playerTime(data) {
    var d = data;
    if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { return null; } }
    if (!d) return null;
    var info = d.event === "infoDelivery" ? d.info : d.namespace === "twitch-embed-player-proxy" ? d.params : null;
    return info && typeof info.currentTime === "number" && isFinite(info.currentTime) ? info.currentTime : null;
  }

  /** 秒 → "1:23:45"（1 時間未満は "23:45"） */
  function formatTime(sec) {
    var t = Math.max(0, Math.round(sec));
    var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    var two = function(n) { return (n < 10 ? "0" : "") + n; };
    return h > 0 ? h + ":" + two(m) + ":" + two(s) : m + ":" + two(s);
  }

  /** 開始と終了の欄を確かめる。{ start, end } か { error }。duration が 0 なら長さは見ない */
  function checkRange(startText, endText, duration) {
    var start = parseClock(startText), end = parseClock(endText);
    if (start === null || end === null) return { error: "開始と終了を 1:23:45 の形で入れてください" };
    if (duration > 0 && start >= duration) return { error: "開始が動画の長さ（" + formatTime(duration) + "）を越えています" };
    if (duration > 0 && end > duration) end = duration;
    if (end <= start) return { error: "終了は開始より後にしてください" };
    return { start: start, end: end };
  }

  /** 範囲の前後を広げ、動画の中に収める */
  function widen(start, end, pad, duration) {
    var e = end + pad;
    return { start: Math.max(0, start - pad), end: duration > 0 ? Math.min(duration, e) : e };
  }

  /**
   * 時間の線を押した時の決まり。1 回目は開始、2 回目は終了。
   * 開始より前を押した・両方入っている時は、そこを新しい開始にする。
   */
  function pickOnLine(cur, sec) {
    if (cur.start === null || cur.end !== null || sec <= cur.start) return { start: sec, end: null };
    return { start: cur.start, end: sec };
  }

  /** グラフの値を count 本に間引く（区間の中のいちばん高い値） */
  function downsample(values, count) {
    if (!values || !values.length) return [];
    var n = Math.min(count, values.length), out = [];
    for (var i = 0; i < n; i++) {
      var a = Math.floor(i * values.length / n), b = Math.floor((i + 1) * values.length / n), max = 0;
      for (var j = a; j < b; j++) if (values[j] > max) max = values[j];
      out.push(max);
    }
    return out;
  }

  /** "2026-12-01"・"2026/12/1"・"12/1"（今年）→ その日の 0 時（ミリ秒）。読めなければ null */
  function parseDay(text, now) {
    var m = String(text || "").trim().match(/^(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})$/);
    if (!m) return null;
    var y = m[1] ? Number(m[1]) : new Date(now).getFullYear();
    var d = new Date(y, Number(m[2]) - 1, Number(m[3]));
    return d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d.getTime() : null;
  }

  /** 期間の選び方 → { from, to }（ミリ秒）か { error }。終わりの日はその日の最後まで入れる */
  function periodRange(kind, fromText, toText, now) {
    if (kind !== "custom") return { from: now - Number(kind) * 3600 * 1000, to: now };
    var from = parseDay(fromText, now), last = parseDay(toText, now);
    if (from === null || last === null) return { error: "日付を 2026-12-01 の形で入れてください" };
    var d = new Date(last);
    var to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    if (to <= from) return { error: "終わりの日は始まりの日より後にしてください" };
    return { from: from, to: Math.min(to, now) > from ? Math.min(to, now) : to };
  }

  /** 版 a が b より古いか（版が分からない物は古い） */
  function isOlderVersion(a, b) {
    var x = String(a || "0").split("."), y = String(b || "0").split(".");
    for (var i = 0; i < 3; i++) {
      var p = Number(x[i] || 0), q = Number(y[i] || 0);
      if (p !== q) return p < q;
    }
    return false;
  }

  // ---------- ここから下は案件管理だけの物 ----------

  /** URL → { platform, kind: 'video' | 'channel' | 'clip', id, url }。YouTube・Twitch の物でなければ null */
  function parseUrl(text) {
    var url;
    var s = String(text || "").trim();
    if (!/^(https?:\/\/)?([\w-]+\.)*(youtube\.com|youtu\.be|twitch\.tv)\//i.test(s)) return null;
    try { url = new URL(/^https?:/i.test(s) ? s : "https://" + s); } catch (e) { return null; }
    var parts = url.pathname.split("/").filter(Boolean);
    if (/twitch\.tv$/i.test(url.hostname)) {
      if (/^clips\./i.test(url.hostname) && parts[0]) return clipUrl(parts[0]);
      if (parts[0] === "videos" && /^\d+$/.test(parts[1] || "")) {
        return { platform: "twitch", kind: "video", id: parts[1], url: "https://www.twitch.tv/videos/" + parts[1] };
      }
      if (parts[1] === "clip" && parts[2]) return clipUrl(parts[2]);
      return parts[0] ? { platform: "twitch", kind: "channel", id: parts[0].toLowerCase() } : null;
    }
    var id = /youtu\.be$/i.test(url.hostname) ? parts[0]
      : url.searchParams.get("v") || (/^(live|shorts|embed)$/.test(parts[0] || "") ? parts[1] : "");
    if (id) return { platform: "youtube", kind: "video", id: id, url: "https://www.youtube.com/watch?v=" + id };
    return (parts[0] || "")[0] === "@" ? { platform: "youtube", kind: "channel", id: decodeURIComponent(parts[0]) } : null;
  }

  function clipUrl(slug) {
    return { platform: "twitch", kind: "clip", id: slug, url: "https://clips.twitch.tv/" + slug };
  }

  /** 保存先とチャンネル名から、実際に入れるフォルダを作る。フォルダ名に使えない字は _ にする */
  function saveFolder(base, channel) {
    var dir = String(base || "").trim().replace(/^"(.*)"$/, "$1").replace(/[\\/]+$/, "");
    if (/^[A-Za-z]:$/.test(dir)) dir += "\\";
    var name = String(channel || "").replace(/^@/, "").replace(/[<>:"|?*\\/\x00-\x1f]/g, "_").replace(/[. ]+$/, "").trim();
    return name ? dir.replace(/\\$/, "") + "\\" + name : dir;
  }

  /** 保存先に使えるパスか（ドライブから始まる物だけ） */
  function isFolderPath(text) { return /^"?[A-Za-z]:([\\/]|"?$)/.test(String(text || "").trim()); }

  /** yt-dlp の日付（YYYYMMDD か 秒）→ 2026/12/01 */
  function formatDay(v) {
    var m = String(v || "").match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m) return m[1] + "/" + m[2] + "/" + m[3];
    if (typeof v !== "number" || !v) return "";
    var d = new Date(v * 1000), two = function(n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "/" + two(d.getMonth() + 1) + "/" + two(d.getDate());
  }

  /** クリップを並べ替えた写し。new: 新しい順、old: 古い順、views: 再生回数順、time: 配信の時間順（位置の分からない物は最後） */
  function sortClips(list, order) {
    var at = function(c) { return Date.parse(c.createdAt) || 0; };
    var pos = function(c) { return c.offset === null || c.offset === undefined ? Infinity : c.offset; };
    var by = {
      "new": function(a, b) { return at(b) - at(a); },
      old: function(a, b) { return at(a) - at(b); },
      time: function(a, b) { return pos(a) === pos(b) ? 0 : pos(a) - pos(b); }
    }[order] || function(a, b) { return b.views - a.views; };
    return (list || []).slice().sort(by);
  }

  /** アプリの中で再生する画面の URL。v: { platform, kind: video / clip, id }、at: 始める秒、host: このページのホスト名（Twitch に要る） */
  function embedUrl(v, at, host) {
    var t = Math.max(0, Math.floor(at || 0)), id = encodeURIComponent(v.id), parent = "&parent=" + encodeURIComponent(host);
    if (v.kind === "clip") return "https://clips.twitch.tv/embed?clip=" + id + parent + "&autoplay=true&muted=false";
    if (v.platform === "twitch") {
      return "https://player.twitch.tv/?video=" + id + parent + "&autoplay=true&muted=false&time="
        + Math.floor(t / 3600) + "h" + Math.floor(t % 3600 / 60) + "m" + t % 60 + "s";
    }
    // youtube-nocookie.com だと YouTube のログインが届かず、Premium でも広告が出る
    return "https://www.youtube.com/embed/" + id + "?autoplay=1&enablejsapi=1&start=" + t;
  }

  return { sortClips, embedUrl, parseTime, parseClock, playerTime, formatTime, checkRange, widen, pickOnLine, downsample, parseDay, periodRange, isOlderVersion, parseUrl, saveFolder, isFolderPath, formatDay };
})();
