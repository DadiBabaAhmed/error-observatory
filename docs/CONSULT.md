# Consulter les erreurs (CONSULT.md)

Comment retrouver, en moins de deux minutes, les erreurs d'hier : via Grafana (logs bruts Loki) ou via l'API admin (`error_events` dans obs-db). L'interface d'administration (React/Vite) est servie par `admin-api` derrière Caddy.

## Où consulter

| Accès | Contenu |
|---|---|
| `http://localhost/` | Interface d'administration (liste d'erreurs, groupes, détail, trace, bug report) |
| `http://localhost/grafana/` | Grafana (Loki logs bruts + obs-db agrégats, lecture anonyme) |
| `http://127.0.0.1:3100/ready` | État de Loki |
| `http://127.0.0.1:12345` | Interface d'Alloy (sources et état du pipeline) |

Les ports `127.0.0.1` viennent de `docker-compose.override.yml` (boucle locale uniquement). En production/démo, tout passe par l'unique point d'entrée Caddy (`SITE_ADDRESS`).

## 1. Via Grafana — logs bruts (Loki)

Ouvrir `http://localhost/grafana/` → tableau de bord **Errors overview**, ou **Explore** → source **Loki**. Choisir la plage de temps, par exemple *hier 15:30 – 16:00*.

Requêtes LogQL par source :

| Question | Requête LogQL |
|---|---|
| Erreurs du code applicatif | `{source="backend", level="error"}` |
| Plantages au démarrage (stderr) | `{source="backend", stream="stderr"}` |
| Erreurs SQL / base de données | `{source="database", level=~"ERROR|FATAL"}` |
| Erreurs 5xx du serveur web | `{source="webserver"} | json | status >= 500` |
| Erreurs du navigateur | `{source="frontend"}` |
| Tout ce qui concerne une requête | `{source=~".+"} |= "<request_id>"` |

Les libellés Loki sont à faible cardinalité uniquement : `source`, `component`, `level` (+ `stream`). Jamais `request_id`, le message ou des identifiants utilisateurs.

## 2. Via l'API admin — liste structurée (obs-db)

L'API lit la table `error_events` (7 jours de rétention), plus rapide et déjà regroupée par empreinte (`fingerprint`).

### Liste filtrée

`GET /api/errors?from=<ISO>&to=<ISO>&component=<c>&level=<l>&q=<texte>&group=0|1&limit=50&cursor=<token>`

- Fenêtre par défaut : dernières 24 h
- Préférérages rapides : 1 h / 24 h / 7 d
- `group=0` : événements bruts ; `group=1` : groupes par empreinte (compteur, statut `new/ack/resolved`)
- Colonnes visibles en ligne : **date/heure · composant · niveau · message** (+ nombre si groupé)

### Détail d'une erreur

`GET /api/errors/:id` — stack, SQL (requête échouée + SQLSTATE), HTTP (méthode, chemin, statut, durée), `request_id`, JSON brut.

### Trace d'une requête

`GET /api/trace/:request_id` — tous les événements portant cet identifiant de corrélation, ordonnés par le temps, à travers les composants (navigateur → API → base de données).

### Rapport pour le développeur

`GET /api/bugreport/:id` — Markdown prêt à coller dans un issue : quand, composant, niveau, message, `request_id`, lien de trace, HTTP, SQL (le cas échéant), occurrences depuis `first_seen`, stack.

### Changer le statut d'un groupe

`PATCH /api/groups/:fingerprint` — `status` (`new`/`ack`/`resolved`) + `note`.

## 3. Scénario : "le plantage de hier 15:45"

1. Se connecter à l'interface d'administration (`ADMIN_USER` / `ADMIN_PASSWORD` de `.env`, démo uniquement).
2. Choisir la fenêtre *hier 15:30 – 16:00* (ou *24 h*).
3. La liste affiche date/heure, composant et message de chaque erreur. Repérer la ligne concernant l'incident.
4. Ouvrir le détail : lire le SQLSTATE, la requête SQL en échec et le `request_id`.
5. Ouvrir la trace (`/api/trace/:request_id`) pour voir l'ordre navigateur → API → base de données et l'origine probable.
6. Cliquer **Copy as bug report** (`/api/bugreport/:id`) et coller dans un issue : le développeur dispose de tout pour agir.

## Rétention

- Loki supprime les logs de plus de 7 jours (`retention_period: 168h`, compacteur activé).
- L'ingestor purge `error_events` toutes les heures (`occurred_at < now() - interval '7 days'`) et retire les groupes vides.

## Dépannage rapide

| Symptôme | Cause probable | Correction |
|---|---|---|
| Aucune erreur PostgreSQL dans Loki | Volume `pg-logs` non inscriptible par `postgres` (uid 999) | `docker compose logs pg-logs-init` ; vérifier `postgres` propriétaire de `/var/log/postgresql` |
| Aucun événement navigateur | Récepteur Faro inaccessible ou origine refusée | `DEMO_ORIGIN` dans `.env` ; `listen_address = "0.0.0.0"` dans `alloy/config.alloy` |
| Les logs ne sont jamais purgés | Rétention Loki désactivée | `retention_enabled: true` + `delete_request_store` dans `loki/loki-config.yml` |
