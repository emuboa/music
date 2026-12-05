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

const norm = c => (Array.isArray(c) ? c : c ? [c] : []).map(x => typeof x === 'string' ? x : (x && x.text) || '').join('\n');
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

(async () => {
  const mm = await import('music-metadata');
  for (const d of [mdir, path.join(pub, 'audio'), path.join(pub, 'viz')]) fs.mkdirSync(d, { recursive: true });
  const files = fs.readdirSync(mdir).filter(f => /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const list = []; let pic = null;
  for (const f of files) {
    const p = path.join(mdir, f); let m = { common: {}, format: {} };
    try { m = await mm.parseFile(p); } catch (e) { console.log('could not read tags: ' + f); }
    const c = m.common;
    if (!pic && c.picture && c.picture[0]) pic = c.picture[0];
    const info = {};
    if (c.bpm) info.bpm = Math.round(c.bpm);
    else if (hasFF) { const b = probeBpm(p); if (b) info.bpm = b; }
    const pc = parseInfo(norm(c.comment));
    for (const k of ['bpm', 'sample', 'notes']) if (!info[k] && pc[k]) info[k] = pc[k];
    const fb = nj[f] || nj[f.replace(/\.[^.]+$/, '')] || {};
    for (const k of ['bpm', 'sample', 'notes']) if (!info[k] && fb[k]) info[k] = fb[k];
    list.push({ f, p, info, title: c.title || f.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]+/, ''),
      artist: c.artist || '', albumartist: c.albumartist || c.artist || '', album: c.album || '',
      no: (c.track && c.track.no) || 0, dur: Math.round(m.format.duration || 0) });
  }
  if (list.length && list.every(t => t.no)) list.sort((a, b) => a.no - b.no);

  const tracks = list.map((t, i) => {
    const id = String(i + 1).padStart(2, '0');
    const x = hasFF ? decode(t.p) : null;
    let url = 'music/' + encodeURIComponent(t.f), viz = null;
    if (hasFF) {
      const out = path.join(pub, 'audio', id + '.mp3');
      const ok = ff(['-i', t.p, '-vn', '-map_metadata', '-1', '-codec:a', 'libmp3lame', '-q:a', String(MP3_QUALITY), out]).status === 0;
      if (ok && (/\.(wav|flac)$/i.test(t.f) || fs.statSync(out).size < fs.statSync(t.p).size)) url = 'audio/' + id + '.mp3';
      else if (fs.existsSync(out)) fs.unlinkSync(out);
    }
    if (x) { const v = spectrum(x); if (v) { fs.writeFileSync(path.join(pub, 'viz', id + '.bin'), v); viz = 'viz/' + id + '.bin'; } }
    return { title: t.title, artist: t.artist, dur: t.dur, url, viz, info: Object.keys(t.info).length ? t.info : undefined };
  });

  let cover = null;
  if (pic) {
    const raw = path.join(pub, 'cover-raw.' + (/png/i.test(pic.format) ? 'png' : 'jpg')), out = path.join(pub, 'cover.jpg');
    fs.writeFileSync(raw, pic.data);
    if (!(hasFF && ff(['-i', raw, '-vf', "scale='min(800,iw)':-2", '-q:v', '3', '-frames:v', '1', out]).status === 0)) fs.copyFileSync(raw, out);
    fs.unlinkSync(raw); cover = 'cover.jpg';
  }
  fs.writeFileSync(path.join(pub, 'tracks.json'), JSON.stringify({
    album: mode(list.map(t => t.album)), artist: mode(list.map(t => t.albumartist)), cover, fps: FPS, bands: B, tracks }));
  console.log(tracks.length + ' track(s), cover: ' + (cover || 'none'));
})();
