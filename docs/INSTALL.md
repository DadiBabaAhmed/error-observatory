# Installation et configuration

Dépôt annexe du défi « Un café, deux sucres, trois erreurs dans les logs » (Nuit de l'info 2026). Cette page explique comment **installer** et **configurer** la solution. Pour **consulter** les erreurs, voir [CONSULT.md](CONSULT.md) (à compléter par l'équipe UI) et la section « Consulter les erreurs avec Grafana » plus bas.

## Comment ça marche

```
 Navigateur (Faro) ──POST /collect──┐
                                    ▼
 Caddy (:80/:443, seul point d'entrée public)
   ├── /collect  → Alloy :12347 (récepteur Faro)
   ├── /grafana/ → Grafana
   └── /         → admin-api (API + interface d'administration)
   └── écrit un journal d'accès JSON  → volume caddy-logs

 Projet général
   ├── application ── logs JSON ─► volume app-logs (app.json, stderr.log)
   └── PostgreSQL ── jsonlog ────► volume pg-logs  (pg-*.json)

 Alloy (lit les 3 volumes en lecture seule + reçoit Faro) ──► Loki (7 jours)
 admin-api (ingestor) interroge Loki ──► obs-db (PostgreSQL dédié aux erreurs)
 Grafana : sources Loki (logs bruts) + obs-db (agrégats)
```

Chaque erreur est enregistrée à plusieurs niveaux : code (logs JSON de l'application), crash au démarrage (`stderr.log`), base de données et requêtes SQL en échec (PostgreSQL `jsonlog`), serveur web (journal d'accès Caddy, statut ≥ 500) et navigateur (Faro).

## Prérequis

- Docker avec le plugin Compose v2 (`docker compose version`)
- Ports 80 et 443 libres sur la machine
- Environ 2 Go de RAM disponibles (estimation)

## Installation

```bash
git clone <url-du-depot-annexe> error-observatory
cd error-observatory
cp .env.example .env          # puis éditer .env (voir « Configuration »)
docker compose up -d --build
docker compose ps             # tous les services doivent être « running » / « healthy »
```

Vérification rapide : `scripts/smoke.sh` génère une erreur de test par source (code, stderr, PostgreSQL, serveur web, navigateur) et vérifie qu'elles arrivent dans Loki. Elle affiche `SMOKE: OK` si tout est bon.

Adresses (machine locale) :

| Adresse | Contenu |
|---|---|
| `http://localhost/` | Interface d'administration (via Caddy) |
| `http://localhost/grafana/` | Grafana (consultation anonyme en lecture seule ; admin : `admin` / `GRAFANA_ADMIN_PASSWORD`) |
| `http://127.0.0.1:12345` | Interface d'Alloy (sources et état du pipeline) |
| `http://127.0.0.1:3100/ready` | État de Loki |

Les ports 127.0.0.1 viennent de `docker-compose.override.yml` (chargé automatiquement) et ne sont pas accessibles depuis l'extérieur.

## Configuration

### Variables d'environnement (`.env`)

| Variable | Rôle | Valeur par défaut |
|---|---|---|
| `ADMIN_USER` / `ADMIN_PASSWORD` | Identifiants de l'interface d'administration (démo) | `admin` / `changeme` |
| `OBS_DB_PASSWORD` | Mot de passe de la base `obs-db` (erreurs) | `obs_changeme` |
| `APP_DB_PASSWORD` | Mot de passe de la base du projet général | `app_changeme` |
| `GRAFANA_ADMIN_PASSWORD` | Mot de passe admin Grafana | `admin` |
| `SITE_ADDRESS` | Adresse servie par Caddy : `:80` (local) ou un nom de domaine (HTTPS automatique) | `:80` |
| `DEMO_ORIGIN` | Origine navigateur autorisée pour Faro (l'URL publique) | `http://localhost` |

Changer tous les mots de passe avant toute mise en ligne. Ne jamais committer `.env`.

### Fichiers de configuration

| Fichier | Rôle |
|---|---|
| `docker-compose.yml` | Les 7 services (proxy, admin-api, obs-db, loki, alloy, grafana, db), les volumes nommés et le service `pg-logs-init` (droits du volume des logs PostgreSQL). Seul Caddy publie des ports. |
| `docker-compose.override.yml` | Ports de développement liés à `127.0.0.1` uniquement |
| `proxy/Caddyfile` | Routage `/` · `/grafana/` · `/collect`, journal d'accès JSON `/var/log/caddy/access.log` |
| `alloy/config.alloy` | Lit `app.json`, `stderr.log`, `pg-*.json`, `access.log` et reçoit Faro, puis envoie à Loki. Libellés Loki : `source`, `component`, `level` |
| `loki/loki-config.yml` | Rétention de 7 jours (`retention_period: 168h`, compacteur activé) |
| `grafana/provisioning/datasources/ds.yml` | Sources de données Loki (`loki`) et obs-db (`obsdb`) |
| `grafana/provisioning/dashboards/` | Tableau de bord « Errors overview » (`errors-overview.json`) |
| `obs-db/init/` | Scripts SQL exécutés au premier démarrage d'obs-db (schéma des erreurs) |

### Brancher le projet général

1. **Logs applicatifs** : l'application écrit une ligne JSON par erreur dans `/var/log/app/app.json` et redirige stderr vers `/var/log/app/stderr.log`. Monter le volume `app-logs` sur `/var/log/app` (le service `app` de `docker-compose.yml`, profil `app`, sert de modèle ; lancer avec `docker compose --profile app up -d`).
2. **PostgreSQL du projet** : utiliser les options de la commande du service `db` (`logging_collector=on`, `log_destination=jsonlog`, `log_directory=/var/log/postgresql`, `log_min_error_statement=error`, PostgreSQL ≥ 15) et monter le volume `pg-logs` sur `/var/log/postgresql`.
3. **Navigateur** : envoyer les événements Faro vers `/collect` du même domaine.

Les chemins et lignes exacts modifiés dans le projet général sont décrits dans `GENERAL_PROJECT_CONFIG.md`.

### Rétention

Loki supprime les logs de plus de 7 jours. La purge de `obs-db` (7 jours aussi) est faite par l'ingestor.

## Consulter les erreurs avec Grafana

Ouvrir `http://localhost/grafana/` → tableau de bord **Errors overview** (erreurs par minute et par composant, logs bruts, détail d'une requête via la variable `request_id`). Pour une recherche libre : *Explore* → source **Loki**, par exemple :

| Question | Requête LogQL |
|---|---|
| Erreurs du code applicatif | `{source="backend", level="error"}` |
| Plantages au démarrage | `{source="backend", stream="stderr"}` |
| Erreurs SQL / base de données | `{source="database", level=~"ERROR\|FATAL"}` |
| Erreurs 5xx du serveur web | `{source="webserver"} \| json \| status >= 500` |
| Erreurs du navigateur | `{source="frontend"}` |
| Tout ce qui concerne une requête | `{source=~".+"} \|= "<request_id>"` |

Choisir la plage de temps « hier 15:30 – 16:00 » en haut à droite pour retrouver un incident passé.

## Dépannage

| Symptôme | Cause probable | Correction |
|---|---|---|
| Aucune erreur PostgreSQL dans Loki | Le volume `pg-logs` n'est pas inscriptible par l'utilisateur `postgres` (uid 999) | `docker compose logs pg-logs-init` ; `docker compose exec db ls -ld /var/log/postgresql` doit montrer `postgres` ; puis `docker compose restart db` |
| Aucun événement navigateur | Récepteur Faro non joignable ou origine refusée | Vérifier `DEMO_ORIGIN` dans `.env` ; `listen_address` doit rester `0.0.0.0` dans `alloy/config.alloy` |
| Les logs ne sont jamais purgés | Rétention Loki désactivée | `loki/loki-config.yml` doit contenir `retention_enabled: true` et `delete_request_store` |
| `port is already allocated` | Port 80/443 déjà utilisé | Arrêter l'autre service ou changer les ports de `proxy` |
| Un test `smoke.sh` échoue pour une source | Pipeline interrompu pour cette source | `docker compose logs alloy` ; `http://127.0.0.1:12345` pour l'état de chaque composant |
| Repartir de zéro | | `docker compose down -v` (**supprime tout l'historique**) puis `docker compose up -d --build` |

## Mise en ligne de la démo

Voir [research/demo-host.md](research/demo-host.md) : une machine virtuelle avec Docker et un nom de domaine, `SITE_ADDRESS=<domaine>` et `DEMO_ORIGIN=https://<domaine>` dans `.env`.
