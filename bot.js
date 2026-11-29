const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource,
  AudioPlayerStatus, VoiceConnectionStatus, entersState, StreamType, generateDependencyReport,
} = require('@discordjs/voice');
const prism = require('prism-media');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Ytdl, parseVideoId } = require('@distube/ytdl-core');
const { Soundcloud } = require('soundcloud.ts');

const PREFIX = process.env.PREFIX || '!';
const yt = new Ytdl();
const sc = new Soundcloud(process.env.SOUNDCLOUD_CLIENT_ID || undefined); // kosong = client id diambil otomatis
const queues = new Map(); // guildId -> { connection, player, songs, text }

// song: { title, url, source (cara streaming), platform (buat tampilan), author, duration (detik), thumbnail, requester }
const PLATFORM = {
  YouTube: { color: 0xff0000, icon: '▶️' },
  Spotify: { color: 0x1db954, icon: '🟢' },
  SoundCloud: { color: 0xff5500, icon: '☁️' },
};

// ---------- Spotify (client credentials: cuma metadata, audionya dicari di YouTube) ----------
let spToken = null;
let spExpires = 0;
async function spotify(path) {
  if (Date.now() >= spExpires) {
    const auth = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) throw new Error(`Login Spotify gagal (${res.status}), cek SPOTIFY_CLIENT_ID/SECRET`);
    const data = await res.json();
    spToken = data.access_token;
    spExpires = Date.now() + (data.expires_in - 60) * 1000;
  }
  const url = path.startsWith('http') ? path : `https://api.spotify.com/v1${path}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${spToken}` } });
  if (!res.ok) throw new Error(`Spotify API error (${res.status})`);
  return res.json();
}
const spSong = (t, album = t.album) => ({
  title: t.name,
  author: t.artists.map((a) => a.name).join(', '),
  duration: Math.round(t.duration_ms / 1000),
  thumbnail: album?.images?.[0]?.url,
  source: 'search',
  platform: 'Spotify',
});

const ytSong = (id, title, author, duration) => ({
  title, author, duration, url: `https://www.youtube.com/watch?v=${id}`,
  thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, source: 'youtube', platform: 'YouTube',
});

async function searchYT(query) {
  const [v] = await yt.search(query, { limit: 1 });
  if (!v) throw new Error(`Nggak nemu di YouTube: ${query}`);
  return ytSong(v.id, v.title, v.author?.name, v.lengthSeconds);
}

// input (link / judul) -> { songs, name? }  (name diisi kalau album)
async function resolve(input) {
  const sp = input.match(/open\.spotify\.com\/(?:intl-[\w-]+\/)?(track|album|playlist)\/(\w+)/);
  if (sp) {
    const [, type, id] = sp;
    if (type === 'track') return { songs: [spSong(await spotify(`/tracks/${id}`))] };
    // shortcut: isi playlist Spotify butuh token user sejak Feb 2026, client credentials ditolak
    if (type === 'playlist') throw new Error('Playlist Spotify belum didukung, pakai link track/album');
    const album = await spotify(`/albums/${id}`);
    const songs = album.tracks.items.map((t) => spSong(t, album));
    for (let next = album.tracks.next; next; ) {
      const page = await spotify(next);
      songs.push(...page.items.map((t) => spSong(t, album)));
      next = page.next;
    }
    return { songs, name: album.name, thumbnail: album.images?.[0]?.url };
  }
  if (/soundcloud\.com\//.test(input)) {
    const t = await sc.tracks.get(input);
    return { songs: [{
      title: t.title, author: t.user?.username, duration: Math.round(t.duration / 1000),
      url: t.permalink_url, thumbnail: (t.artwork_url || t.user?.avatar_url)?.replace('-large', '-t500x500'),
      source: 'soundcloud', platform: 'SoundCloud',
    }] };
  }
  const id = /^https?:\/\//.test(input) && parseVideoId(input);
  if (id) {
    const [title, author, duration] = await ytdlp(['--print', 'title', '--print', 'uploader', '--print', 'duration', input]);
    return { songs: [ytSong(id, title, author, Number(duration) || undefined)] };
  }
  return { songs: [await searchYT(input)] };
}

async function resourceOf(song) {
  if (song.source === 'search') { // lagu Spotify dicari di YouTube pas mau diputar, metadata Spotify tetap dipakai
    const v = await searchYT(`${song.author} - ${song.title}`);
    song.url = v.url;
    song.source = 'youtube';
  }
  // streamTrack bawaan soundcloud.ts rusak kalau path project ada spasinya, jadi URL-nya langsung ke ffmpeg
  if (song.source === 'soundcloud') {
    return rawResource(ffmpeg(['-reconnect', '1', '-reconnect_streamed', '1', '-i', await sc.util.streamLink(song.url)]));
  }
  // yt-dlp yang download sendiri (header, HLS, retry diurus dia), ffmpeg tinggal baca dari stdin.
  // Link -g dibuka langsung pakai ffmpeg cuma bunyi sebentar lalu berhenti di Railway.
  const proc = spawn(YTDLP, ytdlpArgs(['-f', 'bestaudio/best', '-o', '-', song.url]));
  const ff = ffmpeg([]); // tanpa -i, prism baca dari stdin
  const resource = rawResource(ff);
  // error harus ke playStream; ff.destroy(err) nggak diterusin ke player, jadi player cuma diam-diam idle
  // setImmediate: spawn yang langsung gagal (ENOENT) jangan sampai error duluan sebelum player.play() pasang listener
  const fail = (err) => setImmediate(() => resource.playStream.destroy(err));
  let log = '';
  let bytes = 0;
  proc.stdout.on('data', (c) => { bytes += c.length; });
  proc.stderr.on('data', (d) => { log += d; console.error('[yt-dlp]', d.toString().trim()); });
  proc.on('error', (err) => fail(err.code === 'ENOENT' ? new Error('yt-dlp belum terinstall (atau isi YTDLP_PATH)') : err));
  proc.on('close', (code, signal) => {
    console.log(`[yt-dlp] selesai, kode ${code ?? signal}, ${bytes} byte`);
    if (signal) return; // di-kill karena skip/stop
    if (code) fail(new Error(log.trim().split('\n').pop() || `yt-dlp gagal (kode ${code})`));
    else if (!bytes) fail(new Error('yt-dlp nggak ngeluarin audio'));
  });
  proc.stdout.pipe(ff);
  ff.once('close', () => proc.kill()); // di-skip/stop: berhentiin download
  return resource;
}

// ytdl-core 5.2.1 gagal solve player YouTube terbaru (b485e332) dari IP server; yt-dlp jauh lebih cepat di-update.
// ytdl-core tetap dipakai buat search, karena search nggak lewat solver.
const execFileAsync = promisify(execFile);
// IP server sering kena "Sign in to confirm you're not a bot": isi cookies.txt (mentah atau base64) dari env ditulis ke file
const COOKIES = process.env.YOUTUBE_COOKIES && path.join(os.tmpdir(), 'yt-cookies.txt');
if (COOKIES) {
  const v = process.env.YOUTUBE_COOKIES.trim();
  fs.writeFileSync(COOKIES, v.includes('\t') ? v : Buffer.from(v, 'base64').toString(), { mode: 0o600 });
}
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const ytdlpArgs = (args) => [
  '--js-runtimes', 'node', '--no-playlist', '--no-warnings', '-q', ...(COOKIES ? ['--cookies', COOKIES] : []), ...args,
];
async function ytdlp(args) {
  try {
    const { stdout } = await execFileAsync(YTDLP, ytdlpArgs(args), { timeout: 30_000 });
    return stdout.trim().split('\n');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('yt-dlp belum terinstall (atau isi YTDLP_PATH)');
    throw new Error(err.stderr?.trim().split('\n').pop() || err.message);
  }
}

function ffmpeg(inputArgs) {
  const ff = new prism.FFmpeg({ args: [...inputArgs, '-loglevel', 'error', '-f', 's16le', '-ar', '48000', '-ac', '2'] });
  ff.process.stderr.on('data', (d) => console.error('[ffmpeg]', d.toString().trim()));
  return ff;
}
const rawResource = (ff) => createAudioResource(ff, { inputType: StreamType.Raw });

// ---------- Embed ----------
function fmt(sec) {
  if (!sec) return 'Live';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
const clean = (t) => t.replace(/[[\]]/g, ''); // kurung siku ngerusak [teks](link)
const linked = (s) => (s.url ? `[${clean(s.title)}](${s.url})` : clean(s.title));
const info = (text, color = 0x5865f2) => ({ embeds: [new EmbedBuilder().setColor(color).setDescription(text)] });
const errorEmbed = (text) => info(`❌ ${text}`, 0xed4245);

function songEmbed(song, heading) {
  const p = PLATFORM[song.platform];
  const e = new EmbedBuilder()
    .setColor(p.color)
    .setAuthor({ name: heading })
    .setTitle(song.title.slice(0, 256))
    .addFields(
      { name: 'Artis', value: song.author || '-', inline: true },
      { name: 'Durasi', value: fmt(song.duration), inline: true },
      { name: 'Request', value: `${song.requester}`, inline: true },
    )
    .setFooter({ text: `${p.icon} ${song.platform}` });
  if (song.url) e.setURL(song.url);
  if (song.thumbnail) e.setThumbnail(song.thumbnail);
  return e;
}

function nowPlayingEmbed(q) {
  const [song, next] = q.songs;
  const e = songEmbed(song, '🎶 Sedang diputar');
  if (next) e.addFields({ name: 'Selanjutnya', value: linked(next) });
  return e.setFooter({ text: `${PLATFORM[song.platform].icon} ${song.platform} • ${q.songs.length - 1} lagu di antrian` });
}

function queueEmbed(q) {
  const [now, ...rest] = q.songs;
  const total = q.songs.reduce((a, s) => a + (s.duration || 0), 0);
  const list = rest.slice(0, 10).map((s, i) => `\`${i + 1}.\` ${linked(s)} • \`${fmt(s.duration)}\``).join('\n');
  return new EmbedBuilder()
    .setColor(PLATFORM[now.platform].color)
    .setTitle('📜 Antrian')
    .setThumbnail(now.thumbnail || null)
    .setDescription(`**Sedang diputar**\n${linked(now)} • \`${fmt(now.duration)}\`\n\n**Selanjutnya**\n${list || '_kosong_'}`
      + (rest.length > 10 ? `\n...dan ${rest.length - 10} lagu lagi` : ''))
    .setFooter({ text: `${q.songs.length} lagu • total ${fmt(total)}` });
}

async function playNext(guildId) {
  const q = queues.get(guildId);
  if (!q) return;
  const song = q.songs[0];
  if (!song) {
    q.connection.destroy();
    queues.delete(guildId);
    return q.text.send(info('👋 Antrian habis, cabut dulu.'));
  }
  try {
    console.log(`[play] ${song.platform}: ${song.title} (${song.url ?? 'cari di YouTube'})`);
    q.player.play(await resourceOf(song));
    q.text.send({ embeds: [nowPlayingEmbed(q)] });
  } catch (err) {
    q.text.send(errorEmbed(`Gagal muter **${clean(song.title)}**: ${err.message}`));
    q.songs.shift();
    playNext(guildId);
  }
}

function createQueue(msg, voiceChannel) {
  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: msg.guild.id,
    adapterCreator: msg.guild.voiceAdapterCreator,
  });
  const player = createAudioPlayer();
  connection.subscribe(player);
  const q = { connection, player, songs: [], text: msg.channel };
  queues.set(msg.guild.id, q);

  player.on(AudioPlayerStatus.Idle, () => { q.songs.shift(); playNext(msg.guild.id); });
  player.on('error', (err) => {
    console.error('[player]', err);
    q.text.send(errorEmbed(`Error audio: ${err.message}`)); // lalu jadi Idle -> lanjut
  });
  player.on('stateChange', (a, b) => console.log(`[player] ${a.status} -> ${b.status}`));
  connection.on('stateChange', (a, b) => console.log(`[voice] ${a.status} -> ${b.status}`,
    b.reason !== undefined ? `reason=${b.reason} closeCode=${b.closeCode}` : ''));
  // tanpa listener ini, error jaringan voice bikin proses crash dan bot keluar diam-diam
  connection.on('error', (err) => {
    console.error('[voice]', err);
    q.text.send(errorEmbed(`Error koneksi voice: ${err.message}`));
  });
  connection.on(VoiceConnectionStatus.Disconnected, async (_, state) => {
    try { // reconnect kalau cuma pindah channel/region, selain itu bersihin
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (queues.get(msg.guild.id) !== q) return; // udah di-!stop
      connection.destroy();
      queues.delete(msg.guild.id);
      q.text.send(errorEmbed(`Keputus dari voice (closeCode ${state.closeCode ?? '-'}), coba \`${PREFIX}play\` lagi.`));
    }
  });
  return q;
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.on('messageCreate', async (msg) => {
  if (msg.author.bot || !msg.guild || !msg.content.startsWith(PREFIX)) return;
  const [cmd, ...rest] = msg.content.slice(PREFIX.length).trim().split(/\s+/);
  const arg = rest.join(' ');
  const q = queues.get(msg.guild.id);
  const idle = () => msg.reply(errorEmbed('Nggak ada yang diputar.'));

  try {
    switch (cmd.toLowerCase()) {
      case 'play':
      case 'p': {
        const vc = msg.member.voice.channel;
        if (!vc) return msg.reply(errorEmbed('Masuk voice channel dulu.'));
        if (!arg) return msg.reply(info(`Pakai: \`${PREFIX}play <link YouTube/Spotify/SoundCloud atau judul>\``));
        const { songs, name, thumbnail } = await resolve(arg);
        songs.forEach((s) => { s.requester = msg.author; });
        const queue = q || createQueue(msg, vc);
        const wasEmpty = queue.songs.length === 0;
        queue.songs.push(...songs);
        if (songs.length > 1) {
          const total = songs.reduce((a, s) => a + (s.duration || 0), 0);
          msg.reply({ embeds: [new EmbedBuilder()
            .setColor(PLATFORM[songs[0].platform].color)
            .setAuthor({ name: '💿 Album masuk antrian' })
            .setTitle(name || `${songs.length} lagu`)
            .setURL(arg.startsWith('http') ? arg : null)
            .setThumbnail(thumbnail || null)
            .setDescription(`**${songs.length}** lagu • total \`${fmt(total)}\``)
            .setFooter({ text: `Request: ${msg.author.username}` })] });
        } else if (!wasEmpty) {
          msg.reply({ embeds: [songEmbed(songs[0], `➕ Masuk antrian • posisi #${queue.songs.length - 1}`)] });
        }
        if (wasEmpty) playNext(msg.guild.id);
        return;
      }
      case 'skip':
      case 's':
        if (!q) return idle();
        q.text.send(info(`⏭️ Skip **${clean(q.songs[0].title)}**`));
        return q.player.stop(); // -> Idle -> lagu berikutnya
      case 'stop':
        if (!q) return idle();
        queues.delete(msg.guild.id);
        q.connection.destroy();
        return msg.reply(info('⏹️ Berhenti dan antrian dikosongin.'));
      case 'pause':
        if (!q) return idle();
        q.player.pause();
        return msg.reply(info('⏸️ Dijeda.'));
      case 'resume':
        if (!q) return idle();
        q.player.unpause();
        return msg.reply(info('▶️ Lanjut.'));
      case 'np':
      case 'nowplaying':
        if (!q?.songs.length) return idle();
        return msg.reply({ embeds: [nowPlayingEmbed(q)] });
      case 'queue':
      case 'q':
        if (!q?.songs.length) return msg.reply(info('📭 Antrian kosong.'));
        return msg.reply({ embeds: [queueEmbed(q)] });
      case 'help':
        return msg.reply({ embeds: [new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle('🎵 Command')
          .setDescription([
            `\`${PREFIX}play <link/judul>\` putar dari YouTube, Spotify, atau SoundCloud`,
            `\`${PREFIX}skip\` lewati lagu`,
            `\`${PREFIX}pause\` / \`${PREFIX}resume\` jeda / lanjut`,
            `\`${PREFIX}np\` lagu yang lagi diputar`,
            `\`${PREFIX}queue\` lihat antrian`,
            `\`${PREFIX}stop\` berhenti dan keluar`,
          ].join('\n'))] });
    }
  } catch (err) {
    console.error(err);
    msg.reply(errorEmbed(err.message));
  }
});

if (require.main === module) {
  console.log(generateDependencyReport());
  client.once('clientReady', () => console.log(`Online sebagai ${client.user.tag}`));
  client.login(process.env.DISCORD_TOKEN);
}
module.exports = { resolve, resourceOf, songEmbed, nowPlayingEmbed, queueEmbed };
