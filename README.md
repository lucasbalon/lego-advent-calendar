# L'Avent à Giverny

Calendrier de l'avent pour le LEGO Art 31220 (Monet), avec 25 sachets et une case par jour du 1er au 25 décembre (heure de Bruxelles).

Un seul conteneur Docker sert le site et l'API qui synchronise la progression entre les navigateurs. Il tourne sur le VPS, derrière Caddy.

## Contenu

| Chemin | Rôle |
|---|---|
| `public/` | le site : `index.html`, `style.css`, `app.js`, et `pages/` (370 images WebP, environ 68 Mo) |
| `server/server.js` | serveur Node sans dépendance : fichiers du site, connexion, progression |
| `Dockerfile`, `docker-compose.yml`, `.env.example` | déploiement |
| `Caddyfile.example` | bloc à ajouter au Caddy du VPS |
| `tools/build_pages.py` | régénère `public/pages/` à partir de `monet.pdf` |
| `monet.pdf` | notice d'origine (environ 300 Mo), **non versionnée** |

## Sécurité

- Le mot de passe (`APP_PASSWORD`) est vérifié par le serveur. Il ouvre une session de 180 jours, conservée dans un cookie HttpOnly.
- Sans session, les images des notices et la progression renvoient une erreur 401. Seuls l'écran de connexion et ses fichiers (`index.html`, `style.css`, `app.js`) sont publics.
- Le code de l'atelier (`UNLOCK_CODE`, qui débloque toutes les cases) est lui aussi vérifié par le serveur.
- Après 10 essais ratés en 15 minutes, l'adresse IP est bloquée temporairement.
- Changer `APP_PASSWORD` déconnecte toutes les sessions.

## Déploiement sur le VPS

Caddy tourne dans son propre conteneur (`/docker/caddy`, réseau Docker `proxy-network`). Le calendrier rejoint ce réseau et ne publie aucun port : Caddy le joint par son nom, `lego-advent:3000`.

```
cd /docker
git clone https://github.com/lucasbalon/lego-advent-calendar.git lego-advent
cd lego-advent
cp .env.example .env          # renseigner APP_PASSWORD (et UNLOCK_CODE si différent)
docker compose up -d --build
docker exec lego-advent wget -qO- http://127.0.0.1:3000/api/health    # {"ok":true}
```

Ensuite, ajouter le bloc de `Caddyfile.example` dans `/docker/caddy/Caddyfile` et recharger Caddy :

```
docker exec caddy caddy reload --config /etc/caddy/Caddyfile
```

Le site est alors disponible sur https://mamarmotte.duckdns.org (certificat HTTPS géré par Caddy).

Pour mettre à jour après un `git pull` : `docker compose up -d --build`. La progression est conservée dans le volume `lego-advent-data`.

## Réglages (en haut de `public/app.js`)

- `YEAR` : année du calendrier. `TIME_ZONE` : fuseau utilisé pour ouvrir les cases.
- `BAG_START` : première page de chaque sachet dans le PDF.
- `BONUS_PAGES` : préface, aperçus et inventaire, révélés le 25.
- `GRID_ORDER` : ordre des cases dans la grille.

## Mode admin

« Code secret », en bas de page, active le mode admin sur l’appareil. Le lien devient alors « Gérer les sachets ». Depuis ce panneau, on peut :

- ouvrir un sachet en avance, ou annuler l’avance ;
- refermer un sachet comme s’il n’avait jamais été ouvert : il redevient non ouvert et non terminé, et repart à la première page ;
- tout débloquer, annuler toutes les avances, ou tout remettre à zéro (avec une confirmation).

Les actions admin sont synchronisées et l’emportent sur les autres appareils. En dernier recours, on peut aussi tout effacer côté serveur : `docker exec lego-advent rm /data/progress.json`.

Le bouton « Mélangés / Dans l’ordre » au-dessus de la grille est un réglage propre à chaque appareil.

## Synchronisation

La progression (cases ouvertes, sachets terminés, page en cours, mode atelier) est enregistrée sur le serveur et dans le navigateur. Le site récupère les changements faits ailleurs au retour sur l'onglet, à chaque minute et au retour du réseau.

Sans connexion, il continue de fonctionner avec la copie locale et envoie les changements plus tard. Si deux appareils ont été modifiés en même temps, on garde les cases ouvertes et les sachets terminés des deux.

## Tester en local

```
APP_PASSWORD=marmotte node server/server.js     # puis http://localhost:3000
```

Ou bien `docker compose up --build` avec un fichier `.env`, puis ouvrir http://localhost:8090.

## Régénérer les images

```
pip install pymupdf pillow
python tools/build_pages.py monet.pdf public/pages
```
