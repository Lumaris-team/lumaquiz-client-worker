# LumaQuiz · salles du compte créateur

Chaque compte héberge son propre worker de jeu, lié au `main-client-worker` du même compte par `MAIN_CLIENT`. Le registre global résout le code à six chiffres. Une partie peut être rejointe avec un pseudo, sans compte Lumaris.

| Opération | Autorisation |
| --- | --- |
| Créer le quiz | Session du créateur sur le worker principal |
| Rejoindre la salle | Code actif sur ce compte, pseudo disponible, salle en attente |
| Ouvrir la vue hôte | Clé privée du quiz, échangée contre un jeton d’hôte |
| Lire l’état et ouvrir le WebSocket | Jeton de la salle correspondant au rôle |
| Répondre | Une réponse par joueur et par question en cours |
| Choisir les destinataires des bilans de fin | Hôte, avant le démarrage, uniquement si le créateur a activé l’option |
| Démarrer, retirer un joueur, avancer | Hôte actif uniquement |

Le lien public contient le code. Le lien hôte contient aussi une clé dans le fragment et doit rester privé. Les pages de jeu gardent leurs jetons dans l’onglet, séparés par rôle et par code, pour pouvoir reprendre après rechargement. Une nouvelle ouverture avec la clé remplace l’hôte précédent.

Les données de la salle sont gérées par `QuizRoom`. Les alarmes ferment les questions et nettoient la salle à l’expiration du quiz. La liaison de service renvoie uniquement l’expiration lors de la vérification d’un code invité. La récupération des questions et la correction des réponses rédigées nécessitent la clé du quiz.

Le bilan de connaissances est désactivé par défaut et doit être activé à la création. Si l’hôte ne change rien, tous les joueurs sont ciblés ; il peut décocher certains joueurs dans le lobby avant de lancer la partie. À la fin, le worker prépare une seule requête IA regroupant les réponses d’un joueur, puis lui envoie son bilan par WebSocket. Le résultat est conservé dans l’état de salle pour que ce joueur le retrouve après reconnexion. L’hôte et les autres joueurs ne reçoivent pas son contenu. Les requêtes sont traitées une à la fois par alarme pour éviter un pic d’appels simultanés.

## Vérification

Sous Node 24, lancer `npm test` et `npx tsc --noEmit`. Les tests couvrent les rôles, la révocation, l’expiration, la reprise après hibernation, les scores, le ciblage des bilans et leur envoi privé. En environnement intégré, vérifier aussi le lien public dans un second navigateur déconnecté et recharger les deux pages pendant une question.

### Partie locale avec Chromium

Placer les dépôts `main-website` et `main-client-worker` à côté de ce dépôt, avec leurs dépendances installées. Depuis `lumaquiz-client-worker`, exécuter sous Node 24 les commandes suivantes.

```sh
npm ci
npx playwright install chromium
npm run test:game
```

Miniflare charge les trois workers. Le test utilise une leçon et des questions fictives, crée deux contextes Chromium indépendants, vérifie le routage public, les permissions et le retrait d’un joueur, puis recharge les pages pendant la partie et vérifie le podium.
