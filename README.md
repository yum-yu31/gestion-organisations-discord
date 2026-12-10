# Gestion Organisations Discord

Bot Discord en Node.js / discord.js 14.

## Prérequis
- Node.js 20+
- Une application/bot Discord
- Intent **Server Members** activé
- Variables d'environnement `DISCORD_TOKEN` et `CLIENT_ID`

## Lancer en local
```bash
npm install
DISCORD_TOKEN=... CLIENT_ID=... npm start
```

## Déploiement Railway
1. Envoyer ces fichiers dans un dépôt GitHub.
2. Dans Railway, choisir **GitHub Repo** et connecter le dépôt.
3. Dans les variables du service, ajouter `DISCORD_TOKEN` et `CLIENT_ID`.
4. Ajouter un volume monté sur `/data`.
5. Déployer.

## Configuration Discord
- Donner au bot la permission **Gérer les rôles**.
- Placer le rôle du bot au-dessus des rôles d'organisations et des grades.
- Seuls les membres avec le rôle `Patron` peuvent utiliser les commandes.
- Les rôles d'organisation sont ajoutés à la liste avec `/configurer ajouter`.
- Configurer le salon de logs avec `/configurer logs`.

Les commandes slash sont enregistrées automatiquement au démarrage.
