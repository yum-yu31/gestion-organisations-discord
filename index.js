const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType
} = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID; // recommandé pour mettre à jour les commandes immédiatement
const DATA_DIR = process.env.DATA_DIR || '/data';
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

if (!TOKEN || !CLIENT_ID) {
  console.error('Variables manquantes : DISCORD_TOKEN et CLIENT_ID sont obligatoires.');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!data.guilds || typeof data.guilds !== 'object') return { guilds: {} };
    return data;
  } catch {
    return { guilds: {} };
  }
}

let config = loadConfig();

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function guildConfig(guildId) {
  config.guilds[guildId] ??= {
    organizations: [],
    organizationRoles: {},
    grades: [],
    members: {},
    logChannelId: null
  };

  const cfg = config.guilds[guildId];
  if (!Array.isArray(cfg.organizations)) cfg.organizations = [];
  if (!cfg.organizationRoles || typeof cfg.organizationRoles !== 'object' || Array.isArray(cfg.organizationRoles)) cfg.organizationRoles = {};
  if (!Array.isArray(cfg.grades)) cfg.grades = [];
  if (!cfg.members || typeof cfg.members !== 'object') cfg.members = {};
  if (!Object.prototype.hasOwnProperty.call(cfg, 'logChannelId')) cfg.logChannelId = null;
  return cfg;
}

// Migration de l'ancienne version : les organisations étaient stockées sous forme d'IDs de rôles.
function migrateLegacyOrganizations(guild, cfg) {
  let changed = false;
  const migrated = [];

  for (const item of cfg.organizations) {
    if (typeof item !== 'string') continue;
    const oldRole = guild.roles.cache.get(item);
    const name = oldRole ? oldRole.name : item;
    if (!migrated.some(x => x.toLowerCase() === name.toLowerCase())) migrated.push(name);
    if (name !== item) changed = true;
  }

  if (migrated.length !== cfg.organizations.length || changed) {
    cfg.organizations = migrated;
    saveConfig();
  }
}

function normalizeName(value) {
  return String(value || '').trim().toLocaleLowerCase('fr');
}

function findOrganization(cfg, name) {
  return cfg.organizations.find(x => normalizeName(x) === normalizeName(name));
}

function findGrade(cfg, name) {
  return cfg.grades.find(x => normalizeName(x.name) === normalizeName(name));
}

function getOrganizationRole(guild, cfg, organization) {
  const roleId = cfg.organizationRoles[normalizeName(organization)];
  return roleId ? guild.roles.cache.get(roleId) || null : null;
}

function isAdmin(interaction) {
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));
}

function isPatronOf(memberId, organization, cfg) {
  const record = cfg.members[memberId];
  return Boolean(
    record &&
    normalizeName(record.organization) === normalizeName(organization) &&
    normalizeName(record.grade) === 'patron'
  );
}

function canManageOrganization(interaction, organization, cfg) {
  return isAdmin(interaction) || isPatronOf(interaction.user.id, organization, cfg);
}

function canViewOrganization(interaction, organization, cfg) {
  if (isAdmin(interaction)) return true;
  const record = cfg.members[interaction.user.id];
  return Boolean(record && normalizeName(record.organization) === normalizeName(organization));
}

async function deny(interaction, message = '⛔ Tu n’as pas les permissions nécessaires pour cette action.') {
  const payload = { content: message, ephemeral: true };
  if (interaction.replied || interaction.deferred) {
    await interaction.followUp(payload).catch(() => {});
  } else {
    await interaction.reply(payload).catch(() => {});
  }
}

async function logAction(guild, text) {
  const cfg = guildConfig(guild.id);
  if (!cfg.logChannelId) return;
  const channel = await guild.channels.fetch(cfg.logChannelId).catch(() => null);
  if (channel?.isTextBased()) {
    await channel.send({ content: text }).catch(() => {});
  }
}

function getGradeRole(guild, grade) {
  return guild.roles.cache.get(grade.roleId) || null;
}

async function removeConfiguredGradeRoles(member, cfg) {
  const roleIds = cfg.grades.map(g => g.roleId).filter(Boolean);
  const oldRoles = member.roles.cache.filter(role => roleIds.includes(role.id));
  if (oldRoles.size) await member.roles.remove(oldRoles);
}

async function applyGradeRole(member, cfg, grade) {
  const role = getGradeRole(member.guild, grade);
  if (!role) {
    throw new Error(`Le rôle Discord associé au grade "${grade.name}" est introuvable.`);
  }
  await removeConfiguredGradeRoles(member, cfg);
  await member.roles.add(role);
}

async function applyOrganizationRole(member, cfg, organization) {
  const role = getOrganizationRole(member.guild, cfg, organization);
  if (!role) return null; // Une organisation peut ne pas encore avoir de rôle associé.
  await member.roles.add(role);
  return role;
}

async function updateOrganizationRole(member, cfg, oldOrganization, newOrganization) {
  const oldRoleId = cfg.organizationRoles[normalizeName(oldOrganization)];
  const newRole = getOrganizationRole(member.guild, cfg, newOrganization);

  // Ajouter le nouveau rôle avant de retirer l'ancien pour éviter de laisser le membre sans rôle en cas d'erreur.
  if (newRole) await member.roles.add(newRole);

  if (oldRoleId && oldRoleId !== newRole?.id && member.roles.cache.has(oldRoleId)) {
    await member.roles.remove(oldRoleId);
  }
}

const commands = [
  new SlashCommandBuilder()
    .setName('recruter')
    .setDescription('Recruter un membre dans une organisation')
    .addUserOption(o => o.setName('membre').setDescription('Membre à recruter').setRequired(true))
    .addStringOption(o => o.setName('organisation').setDescription('Organisation').setRequired(true).setAutocomplete(true))
    .addStringOption(o => o.setName('grade').setDescription('Grade du membre').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('modifier')
    .setDescription('Modifier l’organisation ou le grade d’un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre à modifier').setRequired(true))
    .addStringOption(o => o.setName('organisation').setDescription('Nouvelle organisation (facultatif)').setRequired(false).setAutocomplete(true))
    .addStringOption(o => o.setName('grade').setDescription('Nouveau grade (facultatif)').setRequired(false).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('retirer')
    .setDescription('Retirer un membre de son organisation')
    .addUserOption(o => o.setName('membre').setDescription('Membre concerné').setRequired(true)),

  new SlashCommandBuilder()
    .setName('effectif')
    .setDescription('Afficher les membres d’une organisation')
    .addStringOption(o => o.setName('organisation').setDescription('Organisation').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('configurer')
    .setDescription('Configuration générale du bot (administrateurs uniquement)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(s => s.setName('ajouter').setDescription('Ajouter une organisation')
      .addStringOption(o => o.setName('organisation').setDescription('Nom de l’organisation').setRequired(true)))
    .addSubcommand(s => s.setName('retirer').setDescription('Retirer une organisation')
      .addStringOption(o => o.setName('organisation').setDescription('Nom de l’organisation').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('liste').setDescription('Afficher les organisations configurées'))
    .addSubcommand(s => s.setName('logs').setDescription('Définir le salon des journaux')
      .addChannelOption(o => o.setName('salon').setDescription('Salon de logs').addChannelTypes(ChannelType.GuildText).setRequired(true)))
    .addSubcommand(s => s.setName('grade-ajouter').setDescription('Créer ou associer un grade à un rôle Discord')
      .addStringOption(o => o.setName('nom').setDescription('Nom du grade (ex. Patron)').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Rôle Discord associé à ce grade').setRequired(true))
      .addIntegerOption(o => o.setName('rang').setDescription('Ordre du grade : 1 = plus haut').setMinValue(1).setMaxValue(99).setRequired(true)))
    .addSubcommand(s => s.setName('grade-retirer').setDescription('Retirer un grade de la configuration')
      .addStringOption(o => o.setName('nom').setDescription('Nom du grade').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('grades').setDescription('Afficher les grades et leurs rôles Discord'))
    .addSubcommand(s => s.setName('organisation-role').setDescription('Associer un rôle Discord à une organisation')
      .addStringOption(o => o.setName('organisation').setDescription('Organisation concernée').setRequired(true).setAutocomplete(true))
      .addRoleOption(o => o.setName('role').setDescription('Rôle Discord de l’organisation').setRequired(true)))
].map(command => command.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

client.once('clientReady', async () => {
  console.log(`Connecté en tant que ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(TOKEN);

  try {
    if (GUILD_ID) {
      // Supprimer les anciennes commandes globales puis enregistrer la version serveur.
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [] });
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
      console.log(`Nouvelles commandes enregistrées sur le serveur ${GUILD_ID}.`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
      console.log('Commandes slash globales enregistrées.');
    }
  } catch (error) {
    console.error('Erreur d’enregistrement des commandes :', error);
  }
});

client.on('interactionCreate', async interaction => {
  try {
    if (!interaction.inGuild()) return;

    const cfg = guildConfig(interaction.guildId);
    migrateLegacyOrganizations(interaction.guild, cfg);

    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      const value = normalizeName(focused.value);

      if (focused.name === 'organisation') {
        const choices = cfg.organizations
          .filter(name => normalizeName(name).includes(value))
          .slice(0, 25)
          .map(name => ({ name, value: name }));
        await interaction.respond(choices);
      } else if (focused.name === 'grade' || focused.name === 'nom') {
        const choices = cfg.grades
          .filter(grade => normalizeName(grade.name).includes(value))
          .slice(0, 25)
          .map(grade => ({ name: grade.name, value: grade.name }));
        await interaction.respond(choices);
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    const guild = interaction.guild;
    const botMember = await guild.members.fetchMe();

    if (interaction.commandName === 'configurer') {
      if (!isAdmin(interaction)) {
        return deny(interaction, '⛔ La commande `/configurer` est réservée aux administrateurs du serveur.');
      }

      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return deny(interaction, '⛔ Le bot doit avoir la permission **Gérer les rôles**.');
      }

      const sub = interaction.options.getSubcommand();

      if (sub === 'ajouter') {
        const name = interaction.options.getString('organisation').trim();
        if (findOrganization(cfg, name)) {
          return interaction.reply({ content: `ℹ️ **${name}** est déjà dans la liste des organisations.`, ephemeral: true });
        }
        cfg.organizations.push(name);
        saveConfig();
        await interaction.reply({ content: `✅ L’organisation **${name}** a été ajoutée.`, ephemeral: true });
        await logAction(guild, `➕ Organisation ajoutée : **${name}** par ${interaction.user}.`);
        return;
      }

      if (sub === 'retirer') {
        const name = interaction.options.getString('organisation');
        const organization = findOrganization(cfg, name);
        if (!organization) {
          return interaction.reply({ content: '⛔ Cette organisation n’existe pas dans la configuration.', ephemeral: true });
        }
        const membersInOrg = Object.values(cfg.members).filter(m => normalizeName(m.organization) === normalizeName(organization));
        if (membersInOrg.length) {
          return interaction.reply({ content: `⛔ Impossible de retirer **${organization}** : ${membersInOrg.length} membre(s) y sont encore rattachés.`, ephemeral: true });
        }
        cfg.organizations = cfg.organizations.filter(x => normalizeName(x) !== normalizeName(organization));
        delete cfg.organizationRoles[normalizeName(organization)];
        saveConfig();
        await interaction.reply({ content: `✅ L’organisation **${organization}** a été retirée.`, ephemeral: true });
        await logAction(guild, `➖ Organisation retirée : **${organization}** par ${interaction.user}.`);
        return;
      }

      if (sub === 'liste') {
        const names = cfg.organizations.length
          ? cfg.organizations.map(name => {
              const role = getOrganizationRole(guild, cfg, name);
              return `• ${name}${role ? ` — ${role}` : ' — aucun rôle associé'}`;
            }).join('\n')
          : 'Aucune organisation configurée.';
        await interaction.reply({ content: `**Organisations configurées :**\n${names}`, ephemeral: true });
        return;
      }

      if (sub === 'logs') {
        const channel = interaction.options.getChannel('salon');
        cfg.logChannelId = channel.id;
        saveConfig();
        await interaction.reply({ content: `✅ Les logs seront envoyés dans ${channel}.`, ephemeral: true });
        await logAction(guild, `📝 Salon de logs configuré par ${interaction.user}.`);
        return;
      }

      if (sub === 'grade-ajouter') {
        const name = interaction.options.getString('nom').trim();
        const role = interaction.options.getRole('role');
        const rank = interaction.options.getInteger('rang');

        if (role.id === guild.id) {
          return interaction.reply({ content: '⛔ Le rôle @everyone ne peut pas être associé à un grade.', ephemeral: true });
        }
        const roleUsed = cfg.grades.find(g => g.roleId === role.id && normalizeName(g.name) !== normalizeName(name));
        if (roleUsed) {
          return interaction.reply({ content: `⛔ Le rôle ${role} est déjà associé au grade **${roleUsed.name}**.`, ephemeral: true });
        }
        if (role.position >= botMember.roles.highest.position) {
          return interaction.reply({ content: '⛔ Le rôle du bot doit être placé au-dessus du rôle de grade dans la hiérarchie Discord.', ephemeral: true });
        }

        const existing = findGrade(cfg, name);
        if (existing) {
          existing.name = name;
          existing.roleId = role.id;
          existing.rank = rank;
        } else {
          cfg.grades.push({ name, roleId: role.id, rank });
        }
        cfg.grades.sort((a, b) => a.rank - b.rank);
        saveConfig();
        await interaction.reply({ content: `✅ Le grade **${name}** (rang ${rank}) est associé au rôle ${role}.`, ephemeral: true });
        await logAction(guild, `🎖️ Grade **${name}** associé à ${role} (rang ${rank}) par ${interaction.user}.`);
        return;
      }

      if (sub === 'grade-retirer') {
        const name = interaction.options.getString('nom');
        const grade = findGrade(cfg, name);
        if (!grade) {
          return interaction.reply({ content: '⛔ Ce grade n’existe pas dans la configuration.', ephemeral: true });
        }
        const assigned = Object.values(cfg.members).filter(m => normalizeName(m.grade) === normalizeName(grade.name));
        if (assigned.length) {
          return interaction.reply({ content: `⛔ Impossible de retirer ce grade : ${assigned.length} membre(s) l’utilisent encore.`, ephemeral: true });
        }
        cfg.grades = cfg.grades.filter(g => normalizeName(g.name) !== normalizeName(grade.name));
        saveConfig();
        await interaction.reply({ content: `✅ Le grade **${grade.name}** a été retiré de la configuration.`, ephemeral: true });
        await logAction(guild, `🎖️ Grade **${grade.name}** retiré par ${interaction.user}.`);
        return;
      }

      if (sub === 'grades') {
        const lines = cfg.grades
          .sort((a, b) => a.rank - b.rank)
          .map(g => `• **${g.name}** — rang ${g.rank} — ${guild.roles.cache.get(g.roleId) || '`rôle introuvable`'}`);
        await interaction.reply({
          content: lines.length ? `**Grades configurés :**\n${lines.join('\n')}` : 'Aucun grade configuré. Utilisez `/configurer grade-ajouter`.',
          ephemeral: true
        });
        return;
      }

      if (sub === 'organisation-role') {
        const organizationInput = interaction.options.getString('organisation');
        const organization = findOrganization(cfg, organizationInput);
        const role = interaction.options.getRole('role');

        if (!organization) {
          return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée. Ajoute-la d’abord avec `/configurer ajouter`.', ephemeral: true });
        }
        if (role.id === guild.id) {
          return interaction.reply({ content: '⛔ Le rôle @everyone ne peut pas être associé à une organisation.', ephemeral: true });
        }
        if (role.position >= botMember.roles.highest.position) {
          return interaction.reply({ content: '⛔ Le rôle du bot doit être placé au-dessus du rôle de l’organisation dans la hiérarchie Discord.', ephemeral: true });
        }
        const roleUsed = Object.entries(cfg.organizationRoles).find(([orgKey, roleId]) =>
          roleId === role.id && orgKey !== normalizeName(organization)
        );
        if (roleUsed) {
          return interaction.reply({ content: `⛔ Le rôle ${role} est déjà associé à une autre organisation.`, ephemeral: true });
        }

        cfg.organizationRoles[normalizeName(organization)] = role.id;
        saveConfig();
        await interaction.reply({
          content: `✅ Le rôle ${role} est maintenant associé à **${organization}**.\n\n⚠️ Cette association s’applique uniquement aux prochains recrutements et aux futurs transferts vers cette organisation. Les membres déjà recrutés ne sont pas modifiés.`,
          ephemeral: true
        });
        await logAction(guild, `🏷️ Rôle d’organisation ${role} associé à **${organization}** par ${interaction.user}.`);
        return;
      }
    }

    if (interaction.commandName === 'recruter') {
      const user = interaction.options.getUser('membre');
      const organizationInput = interaction.options.getString('organisation');
      const gradeInput = interaction.options.getString('grade');
      const organization = findOrganization(cfg, organizationInput);
      const grade = findGrade(cfg, gradeInput);

      if (!organization) return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée. Un administrateur doit l’ajouter avec `/configurer ajouter`.', ephemeral: true });
      if (!grade) return interaction.reply({ content: '⛔ Ce grade n’est pas configuré. Un administrateur doit l’ajouter avec `/configurer grade-ajouter`.', ephemeral: true });
      if (!canManageOrganization(interaction, organization, cfg)) {
        return deny(interaction, '⛔ Seul le Patron de cette organisation ou un administrateur peut recruter.');
      }
      if (cfg.members[user.id]) {
        const current = cfg.members[user.id];
        return interaction.reply({ content: `⛔ ${user} appartient déjà à **${current.organization}** au grade **${current.grade}**. Il doit être retiré ou transféré par un administrateur avant un nouveau recrutement.`, ephemeral: true });
      }
      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return deny(interaction, '⛔ Le bot doit avoir la permission **Gérer les rôles** pour attribuer les rôles.');
      }

      const member = await guild.members.fetch(user.id);
      await applyGradeRole(member, cfg, grade);
      const organizationRole = await applyOrganizationRole(member, cfg, organization);
      cfg.members[user.id] = { organization, grade: grade.name, joinedAt: new Date().toISOString() };
      saveConfig();

      const roleInfo = organizationRole ? `Les rôles ${organizationRole} et ${guild.roles.cache.get(grade.roleId)} lui ont été attribués.` : `Le rôle de grade ${guild.roles.cache.get(grade.roleId)} lui a été attribué. Aucun rôle d’organisation n’est associé pour le moment.`;
      await interaction.reply({ content: `✅ ${user} a été recruté chez **${organization}** au grade **${grade.name}**. ${roleInfo}`, ephemeral: true });
      await logAction(guild, `🧑‍💼 ${user} recruté chez **${organization}** — **${grade.name}** par ${interaction.user}.`);
      return;
    }

    if (interaction.commandName === 'modifier') {
      const user = interaction.options.getUser('membre');
      const organizationInput = interaction.options.getString('organisation');
      const gradeInput = interaction.options.getString('grade');
      const record = cfg.members[user.id];

      if (!record) {
        return interaction.reply({ content: `⛔ ${user} n’est rattaché à aucune organisation.`, ephemeral: true });
      }
      if (!organizationInput && !gradeInput) {
        return interaction.reply({ content: 'Indique au moins une organisation ou un grade à modifier.', ephemeral: true });
      }
      if (!canManageOrganization(interaction, record.organization, cfg)) {
        return deny(interaction, '⛔ Seul le Patron de l’organisation concernée ou un administrateur peut modifier ce membre.');
      }

      const newOrganization = organizationInput ? findOrganization(cfg, organizationInput) : record.organization;
      const newGrade = gradeInput ? findGrade(cfg, gradeInput) : findGrade(cfg, record.grade);

      if (organizationInput && !newOrganization) {
        return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée.', ephemeral: true });
      }
      if (gradeInput && !newGrade) {
        return interaction.reply({ content: '⛔ Ce grade n’est pas configuré.', ephemeral: true });
      }
      if (!isAdmin(interaction) && normalizeName(newOrganization) !== normalizeName(record.organization)) {
        return deny(interaction, '⛔ Un Patron ne peut pas transférer un membre vers une autre organisation. Seul un administrateur peut effectuer ce transfert.');
      }

      const member = await guild.members.fetch(user.id);
      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles) && (gradeInput || normalizeName(newOrganization) !== normalizeName(record.organization))) {
        return deny(interaction, '⛔ Le bot doit avoir la permission **Gérer les rôles** pour modifier les rôles.');
      }

      if (normalizeName(newOrganization) !== normalizeName(record.organization)) {
        await updateOrganizationRole(member, cfg, record.organization, newOrganization);
      }
      if (gradeInput) {
        await applyGradeRole(member, cfg, newGrade);
      }

      cfg.members[user.id] = {
        ...record,
        organization: newOrganization,
        grade: newGrade ? newGrade.name : record.grade,
        updatedAt: new Date().toISOString()
      };
      saveConfig();

      await interaction.reply({ content: `✅ Les informations de ${user} ont été mises à jour : **${newOrganization}** — **${cfg.members[user.id].grade}**.`, ephemeral: true });
      await logAction(guild, `✏️ Informations de ${user} modifiées par ${interaction.user} : **${newOrganization}** — **${cfg.members[user.id].grade}**.`);
      return;
    }

    if (interaction.commandName === 'retirer') {
      const user = interaction.options.getUser('membre');
      const record = cfg.members[user.id];

      if (!record) {
        return interaction.reply({ content: `⛔ ${user} n’est rattaché à aucune organisation.`, ephemeral: true });
      }
      if (!canManageOrganization(interaction, record.organization, cfg)) {
        return deny(interaction, '⛔ Seul le Patron de l’organisation concernée ou un administrateur peut retirer ce membre.');
      }

      const member = await guild.members.fetch(user.id);
      const grade = findGrade(cfg, record.grade);
      if (grade) {
        const role = guild.roles.cache.get(grade.roleId);
        if (role && member.roles.cache.has(role.id)) await member.roles.remove(role);
      }
      const organizationRole = getOrganizationRole(guild, cfg, record.organization);
      if (organizationRole && member.roles.cache.has(organizationRole.id)) {
        await member.roles.remove(organizationRole);
      }

      delete cfg.members[user.id];
      saveConfig();

      await interaction.reply({ content: `✅ ${user} a été retiré de l’organisation **${record.organization}**. Ses rôles d’organisation et de grade configurés ont été retirés.`, ephemeral: true });
      await logAction(guild, `🗑️ ${user} retiré de **${record.organization}** par ${interaction.user}.`);
      return;
    }

    if (interaction.commandName === 'effectif') {
      const organizationInput = interaction.options.getString('organisation');
      const organization = findOrganization(cfg, organizationInput);

      if (!organization) {
        return interaction.reply({ content: '⛔ Cette organisation n’est pas configurée.', ephemeral: true });
      }
      if (!canViewOrganization(interaction, organization, cfg)) {
        return deny(interaction, '⛔ Tu peux uniquement consulter l’effectif de ton organisation.');
      }

      const entries = Object.entries(cfg.members)
        .filter(([, record]) => normalizeName(record.organization) === normalizeName(organization))
        .map(([userId, record]) => ({ userId, record }))
        .sort((a, b) => {
          const gradeA = findGrade(cfg, a.record.grade)?.rank ?? 999;
          const gradeB = findGrade(cfg, b.record.grade)?.rank ?? 999;
          return gradeA - gradeB;
        });

      const lines = [];
      for (const entry of entries) {
        const member = await guild.members.fetch(entry.userId).catch(() => null);
        const label = member ? member.user.tag : `<@${entry.userId}>`;
        lines.push(`• ${label} — **${entry.record.grade}**`);
      }

      const output = lines.length ? lines.join('\n') : 'Aucun membre dans cette organisation.';
      await interaction.reply({ content: `**Effectif de ${organization} (${entries.length}) :**\n${output}`.slice(0, 1900), ephemeral: true });
      return;
    }
  } catch (error) {
    console.error('Erreur interaction :', error);
    const message = 'Une erreur est survenue. Vérifie les permissions du bot, la hiérarchie des rôles et sa configuration.';
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content: message, ephemeral: true }).catch(() => {});
    } else {
      await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
    }
  }
});

client.login(TOKEN);
