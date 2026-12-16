# MomAI Code

MomAI Code laisse votre assistant travailler sur votre code. Il exécute des commandes dans le terminal, lit et modifie des fichiers et travaille dans le dossier du projet que vous avez autorisé.

## Ce que vous pouvez faire

- Lancer des commandes dans le dossier du projet approuvé sous Windows (PowerShell ou Invite de commandes) et sous Linux ou macOS (Bash). Sans projet approuvé, le travail reste dans votre dossier personnel ; un dossier pas encore autorisé est d'abord demandé dans le chat.
- Les commandes de terminal sensibles se mettent en pause et demandent dans le chat avant de s'exécuter (autoriser une fois, toujours autoriser ou refuser) : suppression de fichiers ou de dossiers, changements Git radicaux, publication de paquets, actions privilégiées ou système, destruction d'infrastructure, lecture de fichiers .env et téléchargement et exécution de code distant. Les commandes qui effaceraient tout, et les outils de disque et de démarrage, sont bloqués sans possibilité d'approbation.
- Voir et ajuster ces décisions sur la page de l'extension : règles de terminal ordonnées (autoriser, demander ou bloquer selon le motif) et dérogations « toujours autoriser » que vous avez accordées. Vous y gérez aussi les projets approuvés, choisissez le shell du terminal et définissez le délai d'attente par défaut des commandes.
- Laisser les longues commandes tourner en arrière-plan : serveurs, watchers et builds continuent pendant que la conversation se poursuit, et une commande au premier plan qui dépasse le délai passe en arrière-plan au lieu d'être tuée. Les terminaux en cours de la conversation actuelle peuvent être listés, inspectés et arrêtés.
- Lire les fichiers par sections numérotées, faire des remplacements ciblés, créer des fichiers et chercher dans tout le projet. À la fin de chaque tour, une carte des modifications liste ce qui a changé ; ouvrez-la pour vérifier le diff, et annulez les modifications récentes faites dans le chat si besoin.
- Déplacer des images et des documents du chat vers le projet sans manipuler les fichiers à la main.

## Exemples

- « Liste les fichiers du projet MomAI et regarde ce qui a changé dans package.json. »
- « Corrige l'import cassé dans src/index.ts. »
- « Lance les tests et dis-moi lesquels ont échoué. »
- « Démarre le serveur de développement en arrière-plan et donne-moi l'adresse quand il sera prêt. »
- « Montre ce qui a changé dans ton dernier tour. »
- « Place l'image que j'ai jointe dans src/assets. »
- « Travaillons dans le dossier D:\MonSite. »

## Autorisations

- **Terminal :** pour compiler, lancer les tests, utiliser Git et exécuter des scripts sur votre ordinateur.
- **Fichiers (lecture et écriture) :** pour lire le code, enregistrer les modifications et créer des fichiers dans les projets autorisés.
- **Stockage local :** les projets approuvés, les demandes de dossier en attente, le projet actif par conversation et vos règles de terminal sont enregistrés sur cet appareil.

## Compatibilité

Nécessite MomAI 1.23.0 ou plus récent. Disponible sous Windows, Linux et macOS.
