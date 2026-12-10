const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
  PermissionFlagsBits, ChannelType
} = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const DATA_DIR = process.env.DATA_DIR || '/data';
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

if (!TOKEN || !CLIENT_ID) {
  console.error('Variables manquantes : DISCORD_TOKEN et CLIENT_ID sont obligatoires.');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return { guilds: {} };
  }
}
let config = loadConfig();

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}
function guildConfig(guildId) {
  config.guilds[guildId] ??= { organizations: [], logChannelId: null };
  return config.guilds[guildId];
}
function isPatron(member) {
  return member.roles.cache.some(role => role.name.toLowerCase() === 'patron');
}
function patronOnly(interaction) {
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
    isPatron(interaction.member);
}
async function deny(interaction) {
  await interaction.reply({ content: '⛔ Cette commande est réservée aux membres ayant le rôle **Patron**.', ephemeral: true });
}
async function logAction(guild, text) {
  const cfg = guildConfig(guild.id);
  if (!cfg.logChannelId) return;
  const channel = await guild.channels.fetch(cfg.logChannelId).catch(() => null);
  if (channel?.isTextBased()) {
    await channel.send({ content: text }).catch(() => {});
  }
}
async function ensureGradeRoles(guild) {
  const roles = [];
  for (let i = 1; i <= 10; i++) {
    let role = guild.roles.cache.find(r => r.name === `Grade ${i}`);
    if (!role) role = await guild.roles.create({ name: `Grade ${i}`, reason: 'Création automatique des grades du bot' });
    roles.push(role);
  }
  return roles;
}
function organizationOption(command, name, description, required = true) {
  return command.addRoleOption(option =>
    option.setName(name).setDescription(description).setRequired(required).setAutocomplete(true)
  );
}

const commands = [
  new SlashCommandBuilder()
    .setName('recruter').setDescription('Attribuer une organisation et un grade à un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre à recruter').setRequired(true))
    .addRoleOption(o => o.setName('organisation').setDescription('Organisation').setRequired(true))
    .addIntegerOption(o => o.setName('grade').setDescription('Grade du membre').setRequired(true)
      .setMinValue(1).setMaxValue(10)),
  new SlashCommandBuilder()
    .setName('modifier').setDescription('Modifier l’organisation ou le grade d’un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre à modifier').setRequired(true))
    .addRoleOption(o => o.setName('organisation').setDescription('Nouvelle organisation (facultatif)').setRequired(false))
    .addIntegerOption(o => o.setName('grade').setDescription('Nouveau grade (facultatif)').setRequired(false)
      .setMinValue(1).setMaxValue(10)),
  new SlashCommandBuilder()
    .setName('retirer').setDescription('Retirer organisation et grade à un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre concerné').setRequired(true)),
  new SlashCommandBuilder()
    .setName('effectif').setDescription('Afficher les membres d’une organisation')
    .addRoleOption(o => o.setName('organisation').setDescription('Organisation').setRequired(true)),
  new SlashCommandBuilder()
    .setName('configurer').setDescription('Configurer les organisations et les logs')
    .addSubcommand(s => s.setName('ajouter').setDescription('Ajouter un rôle à la liste des organisations')
      .addRoleOption(o => o.setName('organisation').setDescription('Rôle de l’organisation').setRequired(true)))
    .addSubcommand(s => s.setName('retirer').setDescription('Retirer un rôle de la liste des organisations')
      .addRoleOption(o => o.setName('organisation').setDescription('Rôle de l’organisation').setRequired(true)))
    .addSubcommand(s => s.setName('liste').setDescription('Afficher les organisations configurées'))
    .addSubcommand(s => s.setName('logs').setDescription('Définir le salon des journaux')
      .addChannelOption(o => o.setName('salon').setDescription('Salon de logs').addChannelTypes(ChannelType.GuildText).setRequired(true)))
].map(c => c.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

client.once('ready', async () => {
  console.log(`Connecté en tant que ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  try {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('Commandes slash enregistrées.');
  } catch (error) {
    console.error('Erreur d’enregistrement des commandes :', error);
  }
});

client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isAutocomplete()) {
      const cfg = guildConfig(interaction.guildId);
      const focused = interaction.options.getFocused(true);
      if (focused.name === 'organisation') {
        const choices = cfg.organizations
          .map(id => interaction.guild.roles.cache.get(id))
          .filter(Boolean)
          .filter(role => role.name.toLowerCase().includes(focused.value.toLowerCase()))
          .slice(0, 25)
          .map(role => ({ name: role.name, value: role.id }));
        await interaction.respond(choices);
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;
    if (!patronOnly(interaction)) return deny(interaction);

    const guild = interaction.guild;
    const cfg = guildConfig(guild.id);
    const botMember = await guild.members.fetchMe();

    if (interaction.commandName === 'configurer') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'ajouter' || sub === 'retirer') {
        const role = interaction.options.getRole('organisation');
        if (sub === 'ajouter') {
          if (!cfg.organizations.includes(role.id)) cfg.organizations.push(role.id);
          saveConfig();
          await interaction.reply({ content: `✅ **${role.name}** est maintenant dans la liste des organisations.`, ephemeral: true });
          await logAction(guild, `➕ Organisation ajoutée : **${role.name}** par ${interaction.user}.`);
        } else {
          cfg.organizations = cfg.organizations.filter(id => id !== role.id);
          saveConfig();
          await interaction.reply({ content: `✅ **${role.name}** a été retirée de la liste.`, ephemeral: true });
          await logAction(guild, `➖ Organisation retirée : **${role.name}** par ${interaction.user}.`);
        }
      } else if (sub === 'liste') {
        const names = cfg.organizations.map(id => guild.roles.cache.get(id)?.name).filter(Boolean);
        await interaction.reply({ content: names.length ? `**Organisations configurées :**\n${names.map(n => `• ${n}`).join('\n')}` : 'Aucune organisation configurée. Utilisez `/configurer ajouter`.', ephemeral: true });
      } else if (sub === 'logs') {
        const channel = interaction.options.getChannel('salon');
        cfg.logChannelId = channel.id;
        saveConfig();
        await interaction.reply({ content: `✅ Les logs seront envoyés dans ${channel}.`, ephemeral: true });
        await logAction(guild, `📝 Salon de logs configuré par ${interaction.user}.`);
      }
      return;
    }

    if (interaction.commandName === 'recruter') {
      const user = interaction.options.getUser('membre');
      const org = interaction.options.getRole('organisation');
      const gradeNumber = interaction.options.getInteger('grade');
      if (!cfg.organizations.includes(org.id)) return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée. Utilisez `/configurer ajouter`.', ephemeral: true });
      const member = await guild.members.fetch(user.id);
      const grades = await ensureGradeRoles(guild);
      const managedOrgIds = cfg.organizations;
      const managedGradeIds = grades.map(r => r.id);
      const old = member.roles.cache.filter(r => managedOrgIds.includes(r.id) || managedGradeIds.includes(r.id));
      if (old.size) await member.roles.remove(old);
      const grade = grades[gradeNumber - 1];
      await member.roles.add([org, grade]);
      await interaction.reply({ content: `✅ ${user} a été recruté chez **${org.name}**, au **Grade ${gradeNumber}**.`, ephemeral: true });
      await logAction(guild, `🧑‍💼 ${user} recruté chez **${org.name}** — **Grade ${gradeNumber}** par ${interaction.user}.`);
    }

    if (interaction.commandName === 'modifier') {
      const user = interaction.options.getUser('membre');
      const org = interaction.options.getRole('organisation');
      const gradeNumber = interaction.options.getInteger('grade');
      if (!org && !gradeNumber) return interaction.reply({ content: 'Indique au moins une organisation ou un grade à modifier.', ephemeral: true });
      if (org && !cfg.organizations.includes(org.id)) return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée.', ephemeral: true });
      const member = await guild.members.fetch(user.id);
      if (org) {
        const oldOrgs = member.roles.cache.filter(r => cfg.organizations.includes(r.id));
        if (oldOrgs.size) await member.roles.remove(oldOrgs);
        await member.roles.add(org);
      }
      if (gradeNumber) {
        const grades = await ensureGradeRoles(guild);
        const oldGrades = member.roles.cache.filter(r => /^Grade (?:[1-9]|10)$/.test(r.name));
        if (oldGrades.size) await member.roles.remove(oldGrades);
        await member.roles.add(grades[gradeNumber - 1]);
      }
      await interaction.reply({ content: `✅ Les informations de ${user} ont été mises à jour.`, ephemeral: true });
      await logAction(guild, `✏️ Informations de ${user} modifiées par ${interaction.user} : ${org ? `organisation **${org.name}**` : ''}${org && gradeNumber ? ' et ' : ''}${gradeNumber ? `**Grade ${gradeNumber}**` : ''}.`);
    }

    if (interaction.commandName === 'retirer') {
      const user = interaction.options.getUser('membre');
      const member = await guild.members.fetch(user.id);
      const gradeRoles = member.roles.cache.filter(r => /^Grade (?:[1-9]|10)$/.test(r.name));
      const orgRoles = member.roles.cache.filter(r => cfg.organizations.includes(r.id));
      const old = member.roles.cache.filter(r => gradeRoles.has(r.id) || orgRoles.has(r.id));
      if (old.size) await member.roles.remove(old);
      await interaction.reply({ content: `✅ Les rôles d’organisation et de grade ont été retirés à ${user}.`, ephemeral: true });
      await logAction(guild, `🗑️ Rôles d’organisation/grade retirés à ${user} par ${interaction.user}.`);
    }

    if (interaction.commandName === 'effectif') {
      const org = interaction.options.getRole('organisation');
      if (!cfg.organizations.includes(org.id)) return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée.', ephemeral: true });
      await guild.members.fetch();
      const members = guild.members.cache.filter(m => m.roles.cache.has(org.id));
      const sorted = members.map(m => {
        const grade = m.roles.cache.find(r => /^Grade (?:[1-9]|10)$/.test(r.name));
        const n = grade ? Number(grade.name.replace('Grade ', '')) : 99;
        return { member: m, n, grade: grade?.name || 'Sans grade' };
      }).sort((a, b) => a.n - b.n);
      const lines = sorted.map(x => `• ${x.member.user.tag} — ${x.grade}`);
      const output = lines.length ? lines.join('\n') : 'Aucun membre dans cette organisation.';
      await interaction.reply({ content: `**Effectif de ${org.name} (${members.size}) :**\n${output}`.slice(0, 1900), ephemeral: true });
    }
  } catch (error) {
    console.error(error);
    const message = 'Une erreur est survenue. Vérifiez les permissions et la hiérarchie des rôles du bot.';
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content: message, ephemeral: true }).catch(() => {});
    } else {
      await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
    }
  }
});

client.login(TOKEN);
