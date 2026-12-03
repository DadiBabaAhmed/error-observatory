# error-observatory

Dépôt annexe du défi **« Un café, deux sucres, trois erreurs dans les logs »** — Nuit de l'info 2026 (Campus La Futaie, thème Exploitation).

Un système qui enregistre les erreurs à plusieurs niveaux (code, base de données et SQL, serveur web, navigateur), les rend consultables sur les derniers jours et aide l'admin à comprendre la cause en quelques minutes.

Stack : Grafana Alloy + Faro, Loki (7 jours), PostgreSQL (`obs-db`), Grafana, Caddy, interface d'administration maison.

## Démarrage rapide

```bash
cp .env.example .env
docker compose up -d --build
scripts/smoke.sh
```

## Documentation

- [Installation et configuration](docs/INSTALL.md)
- Consulter les erreurs : [docs/CONSULT.md](docs/CONSULT.md) (en cours)
- Configuration du projet général (fichiers et lignes) : `docs/GENERAL_PROJECT_CONFIG.md` (en cours)
- Plan et répartition des tâches : [nuit-info-2026-error-observability-plan.md](nuit-info-2026-error-observability-plan.md)

## Démo

URL, identifiant et mot de passe de démo : à renseigner après la mise en ligne (voir [docs/research/demo-host.md](docs/research/demo-host.md)).
