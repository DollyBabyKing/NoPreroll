# NoPreroll — Anti Pré-Roll Twitch (Extension Chrome & Userscript)

**NoPreroll** supprime les publicités **pré-roll** sur les lives Twitch (les publicités imposées automatiquement dès que l'on clique sur un stream), tout en **conservant par défaut les publicités mid-roll** lancées pendant le live afin de continuer à soutenir les streamers.

L'architecture s'appuie sur l'interception du `Web Worker` Amazon IVS du lecteur Twitch (comme [TwitchNoSub](https://github.com/besuper/TwitchNoSub) et [TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions)) et cohabite nativement avec **TwitchNoSub**.

---

## Fonctionnalités

- **Double protection contre le pré-roll :**
  1. **Prévention GraphQL (`PlaybackAccessToken`)** : remplace le `playerType` initial (`site` → `popout`) uniquement sur les flux en direct pour éviter le déclenchement du pré-roll dès le clic.
  2. **Interception HLS dans le Web Worker (`self.fetch`)** : si Twitch injecte malgré tout des segments publicitaires (`stitched`) de type `PREROLL` dans la playlist `.m3u8`, bascule instantanément sur un flux de secours propre (`embed` / `popout` / `autoplay`) et filtre les segments pub résiduels.
- **Soutien des streamers par défaut :** les publicités `MIDROLL` lancées pendant le live sont détectées via les balises HLS (`ROLL-TYPE="MIDROLL"`) et laissées intactes par défaut (une option dans la popup permet de les bloquer aussi au besoin).
- **Popup temps réel (Chrome / Brave / Edge / Opera) :** activation/désactivation instantanée sans recharger l'onglet Twitch, options détaillées et compteur de pré-rolls évités.
- **100 % compatible avec TwitchNoSub :** préserve la chaîne d'héritage de `window.Worker` et n'intercepte aucune requête VOD (`/vod/`).

---

## Installation

### Option 1 — Extension Chrome / Brave / Edge / Opera (recommandé)

1. Téléchargez l'archive **`NoPreroll-chrome-v1.0.0.zip`** depuis la section [**Releases**](https://github.com/DollyBabyKing/NoPreroll/releases) (ou depuis le dossier [`dist/`](./dist) / en clonant ce dépôt) puis décompressez-la.
2. Ouvrez **`chrome://extensions/`** dans votre navigateur (ou `brave://extensions/`, `edge://extensions/`).
3. Activez le **Mode développeur** en haut à droite.
4. Cliquez sur **Charger l'extension non empaquetée** (*Load unpacked*) et sélectionnez le dossier décompressé (celui qui contient `manifest.json`).
5. Épinglez l'icône **NoPreroll** dans la barre d'outils pour accéder à la popup de réglages.

### Option 2 — Userscript (Tampermonkey / Violentmonkey)

1. Installez [Violentmonkey](https://violentmonkey.github.io/) ou [Tampermonkey](https://www.tampermonkey.net/).
2. Cliquez sur le lien brut du script pour l'installer en un clic :  
   👉 [**Installer `nopreroll.user.js`**](https://raw.githubusercontent.com/DollyBabyKing/NoPreroll/main/userscript/nopreroll.user.js)
3. *(Optionnel)* Pour modifier un réglage depuis la console sur `twitch.tv` avec le userscript :
   ```js
   // Activer aussi le blocage des mid-rolls :
   window.NoPrerollSetConfig({ blockMidroll: true });

   // Revenir au comportement par défaut (pré-roll bloqué, mid-roll conservé) :
   window.NoPrerollSetConfig({ blockMidroll: false });
   ```

---

## Développement & Build

Aucun paquet npm externe n'est requis (Node.js ≥ 18 suffit) :

```bash
# Génère les icônes PNG, userscript/nopreroll.user.js et dist/NoPreroll-chrome-v1.0.0.zip
npm run build

# Vérifie la syntaxe JavaScript de tous les fichiers
npm run check
```

## Structure du projet

```text
NoPreroll/
├── assets/icons/            # Icônes PNG 16, 48 et 128 px
├── dist/                    # Archive ZIP prête à charger dans Chrome
├── popup/                   # Interface de réglages de l'extension Chrome
├── src/
│   ├── bridge.js            # Pont temps réel chrome.storage <-> page Twitch
│   ├── page.js              # Hook principal (GraphQL PlaybackAccessToken + window.Worker + UI)
│   └── worker_patch.js      # Intercepteur HLS (.m3u8) injecté dans le Web Worker Twitch
├── tools/build.js           # Générateur d'icônes, du userscript et du ZIP Chrome
├── userscript/
│   └── nopreroll.user.js    # Script autonome Tampermonkey / Violentmonkey
└── manifest.json            # Manifest V3 Chrome
```

## Licence

Distribué sous licence [MIT](./LICENSE).
