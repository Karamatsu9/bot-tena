const {
    ActionRowBuilder,
    StringSelectMenuBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
} = require('discord.js');
const { Connectors } = require('shoukaku');
const { Kazagumo } = require('kazagumo');

const URL_REGEX = /^https?:\/\/(open\.spotify\.com|(www\.|music\.)?youtube\.com|youtu\.be)\//i;
const IDLE_LEAVE_MS = 10 * 60 * 1000; // 10 menit
const guildStates = new Map();

function formatDuration(ms) {
    if (!ms || ms <= 0 || !Number.isFinite(ms)) return 'LIVE';
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hours > 0
        ? `${hours}:${pad(minutes)}:${pad(seconds)}`
        : `${pad(minutes)}:${pad(seconds)}`;
}

// ==========================================
// 1. Manajemen State, Antrean & Auto-Leave 10 Menit
// ==========================================

function getGuildState(guildId) {
    if (!guildStates.has(guildId)) {
        guildStates.set(guildId, {
            userQueues: new Map(), // Map<userId, KazagumoTrack[]>
            userOrder: [],         // Urutan giliran user
            party: {
                enabled: false,
                hostId: null,
                members: new Set(),
                queue: [],
            },
            loopMode: 'off',       // 'off' | 'track' | 'queue'
            nowPlayingMsg: null,
            currentTrack: null,
            idleTimer: null,
        });
    }
    return guildStates.get(guildId);
}

function cancelIdleTimer(guildId) {
    const state = guildStates.get(guildId);
    if (state?.idleTimer) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
    }
}

function scheduleIdleLeave(client, guildId, textChannel) {
    cancelIdleTimer(guildId);
    const state = getGuildState(guildId);
    state.idleTimer = setTimeout(async () => {
        const player = client.kazagumo?.players.get(guildId);
        // Jika ternyata sedang memutar lagu lagi, batalkan
        if (player && (player.playing || player.paused)) {
            return;
        }
        clearGuildMusicState(guildId);
        if (player) {
            await player.destroy().catch(() => {});
        }
        if (textChannel) {
            textChannel
                .send('⏳ Tidak ada lagu baru selama 10 menit. Bot keluar dari voice channel dan seluruh antrean dibersihkan.')
                .catch(() => {});
        }
    }, IDLE_LEAVE_MS);
}

function enqueueTracks(guildId, userId, tracks) {
    const state = getGuildState(guildId);

    if (state.party.enabled && state.party.members.has(userId)) {
        state.party.queue.push(...tracks);
        return { mode: 'party', count: tracks.length };
    }

    if (!state.userQueues.has(userId)) {
        state.userQueues.set(userId, []);
        state.userOrder.push(userId);
    }
    state.userQueues.get(userId).push(...tracks);
    return { mode: 'personal', count: tracks.length };
}

function popNextTrack(guildId) {
    const state = getGuildState(guildId);

    if (state.party.enabled && state.party.queue.length > 0) {
        return state.party.queue.shift();
    }

    while (state.userOrder.length > 0) {
        const nextUserId = state.userOrder.shift();
        const queue = state.userQueues.get(nextUserId);
        if (queue && queue.length > 0) {
            const track = queue.shift();
            if (queue.length > 0) {
                state.userOrder.push(nextUserId);
            } else {
                state.userQueues.delete(nextUserId);
            }
            return track;
        }
        state.userQueues.delete(nextUserId);
    }

    return null;
}

function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function clearGuildMusicState(guildId) {
    cancelIdleTimer(guildId);
    const state = guildStates.get(guildId);
    if (!state) return;
    state.userQueues.clear();
    state.userOrder = [];
    state.party.enabled = false;
    state.party.hostId = null;
    state.party.members.clear();
    state.party.queue = [];
    state.loopMode = 'off';
    state.nowPlayingMsg = null;
    state.currentTrack = null;
    guildStates.delete(guildId);
}

// ==========================================
// 2. Helper UI & Pencarian
// ==========================================

function isExactMatch(query, trackTitle) {
    const clean = (s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    const q = clean(query);
    const t = clean(trackTitle);
    return t === q || t.startsWith(q);
}

function buildNowPlayingComponents(paused = false, loopMode = 'off') {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('music_toggle_pause')
            .setLabel(paused ? 'Resume' : 'Pause')
            .setEmoji(paused ? '▶️' : '⏸️')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId('music_skip')
            .setLabel('Skip')
            .setEmoji('⏭️')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId('music_loop')
            .setLabel(`Loop: ${loopMode}`)
            .setEmoji('🔁')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId('music_queue')
            .setLabel('Queue')
            .setEmoji('📜')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId('music_stop')
            .setLabel('Stop')
            .setEmoji('⏹️')
            .setStyle(ButtonStyle.Danger)
    );
}

function buildNowPlayingEmbed(track) {
    const duration = formatDuration(track.length);
    return new EmbedBuilder()
        .setColor(0x1db954)
        .setTitle('🎶 Sedang Diputar')
        .setDescription(`**[${track.title}](${track.uri})**\nArtis: **${track.author || 'Unknown'}** • Durasi: \`${duration}\``)
        .setThumbnail(track.thumbnail || null)
        .setFooter({ text: `Diminta oleh ${track.requester?.username || 'User'}` });
}

function buildQueueEmbed(client, guildId, userId) {
    const player = client.kazagumo?.players.get(guildId);
    const state = getGuildState(guildId);
    const current = player?.queue.current || state.currentTrack;

    const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('📜 Daftar Antrean Musik');

    embed.addFields({
        name: '🎶 Sedang Diputar',
        value: current
            ? `**[${current.title}](${current.uri})** (\`${formatDuration(current.length)}\`)`
            : '*Tidak ada lagu yang diputar*',
    });

    if (state.party.enabled) {
        const list = state.party.queue
            .slice(0, 10)
            .map((t, i) => `${i + 1}. **${t.title}** (\`${formatDuration(t.length)}\`)`)
            .join('\n');
        embed.addFields({
            name: `🎉 Party Mode (${state.party.queue.length} lagu • ${state.party.members.size} anggota)`,
            value: list || '*Antrean party masih kosong*',
        });
    } else {
        const myQueue = state.userQueues.get(userId) || [];
        const myList = myQueue
            .slice(0, 10)
            .map((t, i) => `${i + 1}. **${t.title}** (\`${formatDuration(t.length)}\`)`)
            .join('\n');
        embed.addFields({
            name: `👤 Antrean Kamu (${myQueue.length} lagu)`,
            value: myList || '*Antrean kamu kosong*',
        });

        let otherCount = 0;
        for (const [uid, q] of state.userQueues.entries()) {
            if (uid !== userId) otherCount += q.length;
        }
        if (otherCount > 0) {
            embed.setFooter({ text: `Ada ${otherCount} lagu lain dari user berbeda dalam giliran.` });
        }
    }

    return embed;
}

// ==========================================
// 3. Inisialisasi Lavalink (Kazagumo + Shoukaku)
// ==========================================

async function initMusic(client) {
    if (client.kazagumo) return client.kazagumo;

    const host = process.env.LAVALINK_HOST;
    const port = process.env.LAVALINK_PORT || '443';
    const auth = process.env.LAVALINK_PASSWORD;
    const secure = String(process.env.LAVALINK_SECURE || 'true').toLowerCase() === 'true';

    if (!host || !auth) {
        console.warn('[MUSIC] LAVALINK_HOST atau LAVALINK_PASSWORD belum diisi di .env!');
        return null;
    }

    const nodes = [
        {
            name: process.env.LAVALINK_NAME || 'MainNode',
            url: `${host}:${port}`,
            auth,
            secure,
        },
    ];

    const kazagumo = new Kazagumo(
        {
            defaultSearchEngine: 'youtube',
            send: (guildId, payload) => {
                const guild = client.guilds.cache.get(guildId);
                if (guild) guild.shard.send(payload);
            },
        },
        new Connectors.DiscordJS(client),
        nodes
    );

    client.kazagumo = kazagumo;

    kazagumo.shoukaku.on('ready', (name) => {
        console.log(`\x1b[32m[MUSIC] Lavalink node "${name}" terhubung!\x1b[0m`);
    });

    kazagumo.shoukaku.on('error', (name, error) => {
        console.error(`[MUSIC] Lavalink node "${name}" error:`, error.message);
    });

    kazagumo.shoukaku.on('disconnect', (name) => {
        console.warn(`[MUSIC] Lavalink node "${name}" terputus.`);
    });

    kazagumo.on('playerStart', async (player, track) => {
        cancelIdleTimer(player.guildId);
        const state = getGuildState(player.guildId);
        state.currentTrack = track;
        const textChannel = client.channels.cache.get(player.textId);
        if (!textChannel) return;

        const msg = await textChannel.send({
            embeds: [buildNowPlayingEmbed(track)],
            components: [buildNowPlayingComponents(false, state.loopMode)],
        }).catch(() => null);
        state.nowPlayingMsg = msg;
    });

    kazagumo.on('playerEnd', (player) => {
        const state = getGuildState(player.guildId);
        const finished = state.currentTrack;
        if (!finished) return;

        if (state.loopMode === 'track') {
            player.queue.add(finished);
            return;
        }
        if (state.loopMode === 'queue' && finished.requester?.id) {
            enqueueTracks(player.guildId, finished.requester.id, [finished]);
        }
    });

    kazagumo.on('playerEmpty', async (player) => {
        const state = getGuildState(player.guildId);
        const next = popNextTrack(player.guildId);
        if (next) {
            player.queue.add(next);
            await player.play().catch(() => {});
            return;
        }

        state.currentTrack = null;
        const textChannel = client.channels.cache.get(player.textId);
        if (textChannel) {
            textChannel
                .send('✅ Semua antrean lagu sudah selesai diputar. Bot akan keluar otomatis jika tidak ada lagu baru dalam 10 menit.')
                .catch(() => {});
        }
        scheduleIdleLeave(client, player.guildId, textChannel);
    });

    kazagumo.on('playerDestroy', (player) => {
        clearGuildMusicState(player.guildId);
    });

    kazagumo.on('playerException', (player, data) => {
        console.error('[MUSIC] Lavalink playback exception:', data);
        const textChannel = client.channels.cache.get(player.textId);
        if (textChannel) {
            textChannel.send('❌ Gagal memutar lagu ini, mencoba lagu berikutnya...').catch(() => {});
        }
    });

    console.log('\x1b[36m[INFO] Sistem Musik (Lavalink) siap.\x1b[0m');
    return kazagumo;
}

async function startOrEnqueue(client, guild, voiceChannel, textChannel, userId, tracks) {
    cancelIdleTimer(guild.id);
    let player = client.kazagumo.players.get(guild.id);
    if (!player) {
        player = await client.kazagumo.createPlayer({
            guildId: guild.id,
            textId: textChannel.id,
            voiceId: voiceChannel.id,
            deaf: true,
        });
    }

    const res = enqueueTracks(guild.id, userId, tracks);

    if (!player.playing && !player.paused) {
        const next = popNextTrack(guild.id);
        if (next) {
            player.queue.add(next);
            await player.play();
        }
    }

    return res;
}

async function handlePlay({ client, guild, member, channel, query, replyFn }) {
    if (!client.kazagumo) {
        return replyFn({ content: '⚠️ Lavalink belum dikonfigurasi (`LAVALINK_HOST` / `LAVALINK_PASSWORD` kosong di `.env`).', ephemeral: true });
    }

    const voiceChannel = member?.voice?.channel;
    if (!voiceChannel) {
        return replyFn({ content: '⚠️ Kamu harus masuk ke **Voice Channel** dulu sebelum memutar lagu.', ephemeral: true });
    }

    const existingPlayer = client.kazagumo.players.get(guild.id);
    if (existingPlayer && existingPlayer.voiceId !== voiceChannel.id) {
        return replyFn({ content: `⚠️ Bot sedang digunakan di <#${existingPlayer.voiceId}>.`, ephemeral: true });
    }

    const result = await client.kazagumo.search(query, { requester: member.user });
    if (!result || !result.tracks || result.tracks.length === 0) {
        return replyFn({ content: `❌ Lagu untuk **${query}** tidak ditemukan.`, ephemeral: true });
    }

    const isUrl = URL_REGEX.test(query);

    if (!isUrl && result.type !== 'PLAYLIST' && result.tracks.length > 1 && !isExactMatch(query, result.tracks[0].title)) {
        const topTracks = result.tracks.slice(0, 5);
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`music_select_${member.id}`)
            .setPlaceholder('Pilih lagu yang ingin diputar...')
            .addOptions(
                topTracks.map((t, idx) => ({
                    label: t.title.slice(0, 100),
                    description: `${t.author || 'Unknown'} • ${formatDuration(t.length)}`.slice(0, 100),
                    value: String(idx),
                }))
            );

        const msg = await replyFn({
            content: `🔍 Ditemukan beberapa hasil untuk **${query}**, silakan pilih:`,
            components: [new ActionRowBuilder().addComponents(selectMenu)],
            fetchReply: true,
        });

        const collector = msg.createMessageComponentCollector({
            filter: (i) => i.user.id === member.id && i.customId === `music_select_${member.id}`,
            time: 30_000,
            max: 1,
        });

        collector.on('collect', async (i) => {
            const chosen = topTracks[Number(i.values[0])];
            await i.update({ content: `✅ Dipilih: **${chosen.title}**`, components: [] }).catch(() => {});
            try {
                await startOrEnqueue(client, guild, voiceChannel, channel, member.id, [chosen]);
            } catch (err) {
                console.error('[MUSIC] Gagal memutar lagu pilihan:', err);
                await channel.send(`❌ Gagal memutar **${chosen.title}**: ${err.message}`).catch(() => {});
            }
        });

        collector.on('end', (collected) => {
            if (collected.size === 0) {
                msg.edit({ content: '⌛ Waktu pemilihan lagu habis.', components: [] }).catch(() => {});
            }
        });
        return;
    }

    const isPlaylist = result.type === 'PLAYLIST';
    const tracksToAdd = isPlaylist ? result.tracks : [result.tracks[0]];
    const enq = await startOrEnqueue(client, guild, voiceChannel, channel, member.id, tracksToAdd);
    const modeLabel = enq.mode === 'party' ? 'antrean **Party Mode**' : 'antrean pribadimu';

    await replyFn({
        content: isPlaylist
            ? `✅ Menambahkan **${tracksToAdd.length} lagu** (${result.playlistName || 'Playlist'}) ke ${modeLabel}.`
            : `✅ Menambahkan **${tracksToAdd[0].title}** ke ${modeLabel}.`,
    });
}

async function executeMusicAction(action, { client, guild, user, replyFn, arg }) {
    const player = client.kazagumo?.players.get(guild.id);
    const state = getGuildState(guild.id);

    switch (action) {
        case 'pause': {
            if (!player || !player.playing) return replyFn({ content: '⚠️ Tidak ada lagu yang sedang diputar.', ephemeral: true });
            player.pause(true);
            return replyFn({ content: '⏸️ Musik dijeda.' });
        }
        case 'resume': {
            if (!player) return replyFn({ content: '⚠️ Tidak ada lagu yang sedang dijeda.', ephemeral: true });
            player.pause(false);
            return replyFn({ content: '▶️ Musik dilanjutkan.' });
        }
        case 'skip': {
            if (!player || (!player.playing && !player.paused)) return replyFn({ content: '⚠️ Tidak ada lagu yang sedang diputar.', ephemeral: true });
            player.skip();
            return replyFn({ content: '⏭️ Lagu dilewati.' });
        }
        case 'stop': {
            clearGuildMusicState(guild.id);
            if (player) await player.destroy().catch(() => {});
            return replyFn({ content: '⏹️ Musik dihentikan dan seluruh antrean dibersihkan.' });
        }
        case 'queue': {
            const embed = buildQueueEmbed(client, guild.id, user.id);
            return replyFn({ embeds: [embed], ephemeral: true });
        }
        case 'loop': {
            const modes = ['off', 'track', 'queue'];
            const nextMode = arg && modes.includes(arg)
                ? arg
                : modes[(modes.indexOf(state.loopMode) + 1) % modes.length];
            state.loopMode = nextMode;
            return replyFn({ content: `🔁 Mode loop diatur ke: **${nextMode.toUpperCase()}**` });
        }
        case 'shuffle': {
            if (state.party.enabled && state.party.members.has(user.id)) {
                if (state.party.queue.length < 2) return replyFn({ content: '⚠️ Lagu di antrean party terlalu sedikit untuk diacak.', ephemeral: true });
                shuffleArray(state.party.queue);
                return replyFn({ content: '🔀 Antrean **Party Mode** berhasil diacak!' });
            }
            const myQueue = state.userQueues.get(user.id);
            if (!myQueue || myQueue.length < 2) return replyFn({ content: '⚠️ Antreanmu terlalu sedikit untuk diacak.', ephemeral: true });
            shuffleArray(myQueue);
            return replyFn({ content: '🔀 Antrean pribadimu berhasil diacak!' });
        }
        case 'clear': {
            if (state.party.enabled && state.party.hostId === user.id) {
                state.party.queue = [];
                return replyFn({ content: '🗑️ Antrean **Party Mode** telah dikosongkan oleh host.' });
            }
            state.userQueues.delete(user.id);
            state.userOrder = state.userOrder.filter((id) => id !== user.id);
            return replyFn({ content: '🗑️ Antrean pribadimu telah dikosongkan.' });
        }
        default:
            return false;
    }
}

async function handlePartyAction({ guildId, hostUser, subcommand, targetUser, replyFn }) {
    const state = getGuildState(guildId);

    if (subcommand === 'start') {
        if (state.party.enabled) {
            return replyFn({ content: `🎉 Party Mode sudah aktif (Host: <@${state.party.hostId}>).`, ephemeral: true });
        }
        state.party.enabled = true;
        state.party.hostId = hostUser.id;
        state.party.members = new Set([hostUser.id]);
        state.party.queue = [];
        return replyFn({ content: `🎉 **Party Mode aktif!** Host: <@${hostUser.id}>. Gunakan \`/music party add\` atau \`!party add @user\` untuk mengajak teman.` });
    }

    if (subcommand === 'list') {
        if (!state.party.enabled) return replyFn({ content: 'ℹ️ Party Mode sedang tidak aktif.', ephemeral: true });
        const members = Array.from(state.party.members).map((id) => `<@${id}>`).join(', ');
        return replyFn({ content: `🎉 **Anggota Party Mode** (Host: <@${state.party.hostId}>):\n${members}` });
    }

    if (!state.party.enabled) {
        return replyFn({ content: '⚠️ Party Mode belum aktif. Mulai dengan `/music party start` atau `!party start`.', ephemeral: true });
    }

    if (state.party.hostId !== hostUser.id) {
        return replyFn({ content: `❌ Hanya host (<@${state.party.hostId}>) yang dapat mengelola Party Mode.`, ephemeral: true });
    }

    if (subcommand === 'add') {
        if (!targetUser) return replyFn({ content: '⚠️ Tag user yang ingin ditambahkan!', ephemeral: true });
        state.party.members.add(targetUser.id);
        return replyFn({ content: `✅ <@${targetUser.id}> ditambahkan ke **Party Mode**.` });
    }

    if (subcommand === 'remove') {
        if (!targetUser) return replyFn({ content: '⚠️ Tag user yang ingin dikeluarkan!', ephemeral: true });
        if (targetUser.id === state.party.hostId) return replyFn({ content: '⚠️ Host tidak bisa dikeluarkan.', ephemeral: true });
        state.party.members.delete(targetUser.id);
        return replyFn({ content: `👋 <@${targetUser.id}> dikeluarkan dari **Party Mode**.` });
    }

    if (subcommand === 'stop') {
        state.party.enabled = false;
        state.party.hostId = null;
        state.party.members.clear();
        state.party.queue = [];
        return replyFn({ content: '🛑 **Party Mode** dihentikan. Antrean kembali terpisah per user.' });
    }
}

async function handleMusicComponentInteraction(interaction) {
    if (!interaction.isButton()) return false;
    if (!interaction.customId.startsWith('music_')) return false;

    const player = interaction.client.kazagumo?.players.get(interaction.guildId);
    const state = getGuildState(interaction.guildId);

    if (interaction.customId === 'music_toggle_pause') {
        if (!player || (!player.playing && !player.paused)) {
            await interaction.reply({ content: '⚠️ Tidak ada lagu yang diputar.', ephemeral: true }).catch(() => {});
            return true;
        }
        const nextPaused = !player.paused;
        player.pause(nextPaused);
        await interaction.update({
            components: [buildNowPlayingComponents(nextPaused, state.loopMode)],
        }).catch(() => {});
        return true;
    }

    if (interaction.customId === 'music_skip') {
        if (!player || (!player.playing && !player.paused)) {
            await interaction.reply({ content: '⚠️ Tidak ada lagu yang diputar.', ephemeral: true }).catch(() => {});
            return true;
        }
        player.skip();
        await interaction.reply({ content: `⏭️ Lagu dilewati oleh <@${interaction.user.id}>.` }).catch(() => {});
        return true;
    }

    if (interaction.customId === 'music_loop') {
        const modes = ['off', 'track', 'queue'];
        state.loopMode = modes[(modes.indexOf(state.loopMode) + 1) % modes.length];
        const isPaused = player ? player.paused : false;
        await interaction.update({
            components: [buildNowPlayingComponents(isPaused, state.loopMode)],
        }).catch(() => {});
        return true;
    }

    if (interaction.customId === 'music_queue') {
        const embed = buildQueueEmbed(interaction.client, interaction.guildId, interaction.user.id);
        await interaction.reply({ embeds: [embed], ephemeral: true }).catch(() => {});
        return true;
    }

    if (interaction.customId === 'music_stop') {
        clearGuildMusicState(interaction.guildId);
        if (player) await player.destroy().catch(() => {});
        await interaction.update({ components: [] }).catch(() => {});
        await interaction.followUp({ content: `⏹️ Musik dihentikan oleh <@${interaction.user.id}>.` }).catch(() => {});
        return true;
    }

    return false;
}

async function handleMusicPrefix(message, prefix) {
    if (!message.guild) return false;
    const content = message.content.trim();
    if (!content.startsWith(prefix)) return false;

    const withoutPrefix = content.slice(prefix.length).trim();
    const parts = withoutPrefix.split(/\s+/);
    const cmd = parts[0]?.toLowerCase();
    const argText = withoutPrefix.slice(cmd.length).trim();

    const replyFn = (payload) => message.reply(payload);

    if (cmd === 'play' || cmd === 'p') {
        if (!argText) {
            await message.reply(`⚠️ Masukkan judul atau link lagu! Contoh: \`${prefix}play https://open.spotify.com/...\``);
            return true;
        }
        await handlePlay({
            client: message.client,
            guild: message.guild,
            member: message.member,
            channel: message.channel,
            query: argText,
            replyFn,
        });
        return true;
    }

    const simpleActions = {
        pause: 'pause',
        resume: 'resume',
        skip: 'skip',
        s: 'skip',
        stop: 'stop',
        queue: 'queue',
        q: 'queue',
        loop: 'loop',
        shuffle: 'shuffle',
        clear: 'clear',
    };

    if (simpleActions[cmd]) {
        await executeMusicAction(simpleActions[cmd], {
            client: message.client,
            guild: message.guild,
            member: message.member,
            user: message.author,
            replyFn,
            arg: parts[1]?.toLowerCase(),
        });
        return true;
    }

    if (cmd === 'party') {
        const sub = parts[1]?.toLowerCase() || 'list';
        const targetUser = message.mentions.users.first() || null;
        await handlePartyAction({
            guildId: message.guild.id,
            hostUser: message.author,
            subcommand: sub,
            targetUser,
            replyFn,
        });
        return true;
    }

    return false;
}

module.exports = {
    initMusic,
    handlePlay,
    executeMusicAction,
    handlePartyAction,
    handleMusicComponentInteraction,
    handleMusicPrefix,
};