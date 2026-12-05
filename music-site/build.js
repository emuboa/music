// Runs on every deploy. Reads tags from the files in public/music and writes:
//   public/tracks.json (album, artist, tracks), public/cover.jpg,
//   public/viz/*.bin (spectrum data for the visualiser),
//   public/audio/*.mp3 (WAV/FLAC converted to MP3 so they load fast)
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const pub = path.join(__dirname, 'public'), mdir = path.join(pub, 'music');
const MP3_QUALITY = 3; // 0 = best ... 9 = smallest; 3 is about 170 kbps (320 kbps files shrink to roughly half)
const SR = 16000, N = 512, HOP = 800, B = 32, S = 4, FPS = SR / HOP;
const ff = a => spawnSync('ffmpeg', ['-v', 'error', '-y', ...a], { maxBuffer: 1 << 28 });
const hasFF = spawnSync('ffmpeg', ['-version']).status === 0;
if (!hasFF) console.log('ffmpeg not found: no MP3 conversion, no visualiser data');

const freqs = Array.from({ length: B * S }, (_, i) => 60 * Math.pow(7500 / 60, i / (B * S - 1)));
const coef = freqs.map(f => 2 * Math.cos(2 * Math.PI * f / SR));
const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));

function decode(file) {
  const r = ff(['-i', file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', '-']);
  if (r.status !== 0) return null;
  const b = r.stdout, n = Math.floor(b.length / 2), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = b.readInt16LE(i * 2) / 32768;
  return x;
}

// Backup tag reader (ffprobe): FL writes the tempo as TBPM, iTunes writes comments as COMM.
function probeTags(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', file], { maxBuffer: 1 << 24 });
  if (r.status !== 0) return {};
  try { return JSON.parse(r.stdout).format.tags || {}; } catch (e) { return {}; }
}

function decode(file) {
  const r = ff(['-i', file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', '-']);
  if (r.status !== 0) return null;
  const b = r.stdout, n = Math.floor(b.length / 2), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = b.readInt16LE(i * 2) / 32768;
  return x;
}

// Backup tag reader: FL Studio writes the tempo as an ID3 TBPM tag.
function probeBpm(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', file], { maxBuffer: 1 << 24 });
  if (r.status !== 0) return 0;
  try {
    const tags = JSON.parse(r.stdout).format.tags || {};
    for (const k of Object.keys(tags)) if (/^t?bpm$/i.test(k)) { const n = parseFloat(tags[k]); if (n) return Math.round(n); }
  } catch (e) {}
  return 0;
}

function spectrum(x) {
  const n = x.length, frames = Math.floor((n - N) / HOP) + 1;
  if (frames < 1) return null;
  const out = Buffer.alloc(frames * B);
  for (let t = 0; t < frames; t++) {
    const o = t * HOP;
    for (let k = 0; k < B; k++) {
      let p = 0;
      for (let j = k * S; j < (k + 1) * S; j++) {
        let s1 = 0, s2 = 0; const c = coef[j];
        for (let i = 0; i < N; i++) { const s = x[o + i] * win[i] + c * s1 - s2; s2 = s1; s1 = s; }
        p = Math.max(p, s1 * s1 + s2 * s2 - c * s1 * s2);
      }
      const db = 10 * Math.log10(p / (N * N) + 1e-12) + 10 * k / (B - 1);
      out[t * B + k] = Math.max(0, Math.min(255, Math.round((db + 80) / 60 * 255)));
    }
  }
  return out;
}

const mode = a => { const c = {}; a.filter(Boolean).forEach(x => c[x] = (c[x] || 0) + 1);
  return Object.keys(c).sort((x, y) => c[y] - c[x])[0] || ''; };

const norm = c => (Array.isArray(c) ? c : c ? [c] : []).filter(x => !(x && x.descriptor && /^iTun/i.test(x.descriptor))).map(x => typeof x === 'string' ? x : (x && x.text) || '').join('\n');
// Understands lines like "BPM: 140", "Sample: Artist - Song", "Notes: ..."; any other line counts as a note.
function parseInfo(text) {
  const o = {}, rest = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(bpm|tempo|samples?|notes?|comments?)\s*[:=]\s*(.*)$/i);
    if (!m) { if (line.trim()) rest.push(line.trim()); continue; }
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (/^(bpm|tempo)/.test(k)) { const n = parseFloat(v); if (n) o.bpm = Math.round(n); }
    else if (/^sample/.test(k)) { if (v) o.sample = v; }
    else if (v) rest.push(v);
  }
  if (rest.length) o.notes = rest.join('\n');
  return o;
}
let nj = {}; try { nj = JSON.parse(fs.readFileSync(path.join(pub, 'notes.json'), 'utf8')); } catch (e) {}

const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i;
const nat = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const strip = f => f.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]+/, '');

(async () => {
  const mm = await import('music-metadata');
  for (const d of [mdir, path.join(pub, 'audio'), path.join(pub, 'viz')]) fs.mkdirSync(d, { recursive: true });

  // A track is either a file in music/, or a folder (main mix + alternate mixes).
  const entries = [];
  for (const d of fs.readdirSync(mdir, { withFileTypes: true }).sort((a, b) => nat(a.name, b.name))) {
    if (d.isFile() && AUDIO.test(d.name)) entries.push({ dir: null, files: [d.name] });
    else if (d.isDirectory()) {
      const files = fs.readdirSync(path.join(mdir, d.name)).filter(f => AUDIO.test(f)).sort(nat);
      if (!files.length) continue;
      const i = files.findIndex(f => /^main\./i.test(f));
      if (i > 0) files.unshift(files.splice(i, 1)[0]);
      entries.push({ dir: d.name, files });
    }
  }

  async function read(e, f, isMain) {
    const p = path.join(mdir, e.dir || '', f); let m = { common: {}, format: {} };
    try { m = await mm.parseFile(p); } catch (err) { console.log('could not read tags: ' + f); }
    const c = m.common, base = f.replace(/\.[^.]+$/, ''), info = {};
    const tg = hasFF ? probeTags(p) : {}, bk = Object.keys(tg).find(k => /^t?bpm$/i.test(k));
    if (c.bpm) info.bpm = Math.round(c.bpm);
    else if (bk && parseFloat(tg[bk])) info.bpm = Math.round(parseFloat(tg[bk]));
    let ct = norm(c.comment);
    if (!ct.trim()) ct = Object.keys(tg).filter(k => /^comment/i.test(k) && !/iTun/i.test(k)).map(k => tg[k]).join('\n');
    const pc = parseInfo(ct);
    console.log(f + ' -> bpm ' + (info.bpm || '-') + ', comment ' + (ct.trim() ? JSON.stringify(ct.slice(0, 40)) : 'none'));
    const keys = e.dir ? (isMain ? [e.dir, e.dir + '/' + f, e.dir + '/' + base] : [e.dir + '/' + base, e.dir + '/' + f]) : [f, base];
    const fb = keys.map(k => nj[k]).find(Boolean) || {};
    for (const k of ['bpm', 'sample', 'notes']) {
      if (!info[k] && pc[k]) info[k] = pc[k];
      if (!info[k] && fb[k]) info[k] = fb[k];
    }
    return { f, p, c, info, dur: Math.round(m.format.duration || 0) };
  }

  let pic = null;
  for (const e of entries) {
    e.mixes = [];
    for (let j = 0; j < e.files.length; j++) {
      const r = await read(e, e.files[j], j === 0);
      if (!pic && r.c.picture && r.c.picture[0]) pic = r.c.picture[0];
      e.mixes.push(r);
    }
    const c = e.mixes[0].c;
    e.title = e.dir ? strip(e.dir) : (c.title || strip(e.files[0]));
    e.artist = c.artist || ''; e.albumartist = c.albumartist || c.artist || ''; e.album = c.album || '';
    e.no = (c.track && c.track.no) || 0;
  }
  if (entries.length && entries.every(e => e.no)) entries.sort((a, b) => a.no - b.no);

  function encode(r, id) {
    const x = hasFF ? decode(r.p) : null;
    let url = 'music/' + path.relative(mdir, r.p).split(path.sep).map(encodeURIComponent).join('/'), viz = null;
    if (hasFF) {
      const out = path.join(pub, 'audio', id + '.mp3');
      const ok = ff(['-i', r.p, '-vn', '-map_metadata', '-1', '-codec:a', 'libmp3lame', '-q:a', String(MP3_QUALITY), out]).status === 0;
      if (ok && (/\.(wav|flac)$/i.test(r.f) || fs.statSync(out).size < fs.statSync(r.p).size)) url = 'audio/' + id + '.mp3';
      else if (fs.existsSync(out)) fs.unlinkSync(out);
    }
    if (x) { const v = spectrum(x); if (v) { fs.writeFileSync(path.join(pub, 'viz', id + '.bin'), v); viz = 'viz/' + id + '.bin'; } }
    return { dur: r.dur, url, viz, info: Object.keys(r.info).length ? r.info : undefined };
  }

  const tracks = entries.map((e, i) => {
    const id = String(i + 1).padStart(2, '0');
    const t = { title: e.title, artist: e.artist, ...encode(e.mixes[0], id) };
    if (e.mixes.length > 1) t.alts = e.mixes.slice(1).map((r, j) => ({ title: strip(r.f), ...encode(r, id + '-' + (j + 1)) }));
    return t;
  });

  let cover = null;
  if (pic) {
    const raw = path.join(pub, 'cover-raw.' + (/png/i.test(pic.format) ? 'png' : 'jpg')), out = path.join(pub, 'cover.jpg');
    fs.writeFileSync(raw, pic.data);
    if (!(hasFF && ff(['-i', raw, '-vf', "scale='min(800,iw)':-2", '-q:v', '3', '-frames:v', '1', out]).status === 0)) fs.copyFileSync(raw, out);
    fs.unlinkSync(raw); cover = 'cover.jpg';
  }
  fs.writeFileSync(path.join(pub, 'tracks.json'), JSON.stringify({
    album: mode(entries.map(e => e.album)), artist: mode(entries.map(e => e.albumartist)), cover, fps: FPS, bands: B, tracks }));
  console.log(tracks.length + ' track(s), ' + tracks.reduce((n, t) => n + (t.alts ? t.alts.length : 0), 0) + ' alternate mix(es), cover: ' + (cover || 'none'));
})();
