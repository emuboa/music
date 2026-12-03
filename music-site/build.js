// Runs on every Vercel deploy: scans public/music and writes public/tracks.json
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, 'public', 'music');
fs.mkdirSync(dir, { recursive: true });

const audio = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i;
const files = fs.readdirSync(dir)
  .filter(f => audio.test(f))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

const tracks = files.map(f => ({
  // "01 - Song Name.mp3" -> "Song Name"
  title: f.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]+/, ''),
  url: '/music/' + encodeURIComponent(f)
}));

fs.writeFileSync(path.join(__dirname, 'public', 'tracks.json'), JSON.stringify(tracks));
console.log('tracks.json: ' + tracks.length + ' track(s)');
