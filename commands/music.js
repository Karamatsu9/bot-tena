const { SlashCommandBuilder } = require('discord.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('music')
        .setDescription('Kelola pemutar musik (Spotify, YouTube, YouTube Music, antrean & Party Mode)')
        .addSubcommand(sub =>
            sub.setName('play')
                .setDescription('Putar lagu dari link Spotify, YouTube, YouTube Music, atau pencarian judul')
                .addStringOption(opt =>
                    opt.setName('query')
                        .setDescription('Link atau judul lagu yang ingin diputar')
                        .setRequired(true)
                )
        )
        .addSubcommand(sub =>
            sub.setName('pause')
                .setDescription('Jeda lagu yang sedang diputar')
        )
        .addSubcommand(sub =>
            sub.setName('resume')
                .setDescription('Lanjutkan lagu yang dijeda')
        )
        .addSubcommand(sub =>
            sub.setName('skip')
                .setDescription('Lewati lagu yang sedang diputar')
        )
        .addSubcommand(sub =>
            sub.setName('stop')
                .setDescription('Hentikan musik dan bersihkan seluruh antrean')
        )
        .addSubcommand(sub =>
            sub.setName('queue')
                .setDescription('Lihat antrean lagu saat ini')
        )
        .addSubcommand(sub =>
            sub.setName('loop')
                .setDescription('Ubah mode pengulangan lagu')
                .addStringOption(opt =>
                    opt.setName('mode')
                        .setDescription('Pilih mode loop (kosongkan untuk ganti otomatis)')
                        .setRequired(false)
                        .addChoices(
                            { name: 'Off', value: 'off' },
                            { name: 'Track (Ulang 1 Lagu)', value: 'track' },
                            { name: 'Queue (Ulang Antrean)', value: 'queue' }
                        )
                )
        )
        .addSubcommand(sub =>
            sub.setName('shuffle')
                .setDescription('Acak urutan antrean lagumu')
        )
        .addSubcommand(sub =>
            sub.setName('clear')
                .setDescription('Kosongkan antrean lagumu')
        )
        .addSubcommandGroup(group =>
            group.setName('party')
                .setDescription('Kelola Party Mode untuk berbagi antrean lagu dengan teman')
                .addSubcommand(sub =>
                    sub.setName('start')
                        .setDescription('Aktifkan Party Mode')
                )
                .addSubcommand(sub =>
                    sub.setName('add')
                        .setDescription('Tambahkan teman ke Party Mode')
                        .addUserOption(opt =>
                            opt.setName('user')
                                .setDescription('User yang ingin ditambahkan')
                                .setRequired(true)
                        )
                )
                .addSubcommand(sub =>
                    sub.setName('remove')
                        .setDescription('Keluarkan teman dari Party Mode')
                        .addUserOption(opt =>
                            opt.setName('user')
                                .setDescription('User yang ingin dikeluarkan')
                                .setRequired(true)
                        )
                )
                .addSubcommand(sub =>
                    sub.setName('list')
                        .setDescription('Lihat daftar anggota Party Mode')
                )
                .addSubcommand(sub =>
                    sub.setName('stop')
                        .setDescription('Hentikan Party Mode')
                )
        ),

    async execute(interaction) {
        const {
            handlePlay,
            executeMusicAction,
            handlePartyAction,
        } = require('../utils/musicHandler');

        const guild = interaction.guild;
        if (!guild) {
            return interaction.reply({
                content: 'Perintah ini hanya bisa digunakan di dalam server.',
                ephemeral: true,
            });
        }

        const group = interaction.options.getSubcommandGroup(false);
        const subcommand = interaction.options.getSubcommand();

        if (group === 'party') {
            const targetUser = interaction.options.getUser('user');
            return handlePartyAction({
                guildId: guild.id,
                hostUser: interaction.user,
                subcommand,
                targetUser,
                replyFn: (payload) => interaction.reply(payload),
            });
        }

        if (subcommand === 'play') {
            await interaction.deferReply();
            const query = interaction.options.getString('query');
            return handlePlay({
                client: interaction.client,
                guild,
                member: interaction.member,
                channel: interaction.channel,
                query,
                replyFn: (payload) => interaction.editReply(payload),
            });
        }

        if (['pause', 'resume', 'skip', 'stop', 'queue', 'loop', 'shuffle', 'clear'].includes(subcommand)) {
            return executeMusicAction(subcommand, {
                client: interaction.client,
                guild,
                member: interaction.member,
                user: interaction.user,
                arg: subcommand === 'loop' ? interaction.options.getString('mode') : undefined,
                replyFn: (payload) => interaction.reply(payload),
            });
        }
    },
};