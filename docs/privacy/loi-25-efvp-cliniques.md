# Protection des renseignements du personnel
## Fiche de préparation à l’EFVP · Gatineau et Ottawa

**Décision proposée** — Tester avec des données fictives. Avant le pilote avec les dossiers réels, faire approuver les accès, les flux de données et les mesures de protection par le responsable de chaque entreprise. Cette fiche prépare l’évaluation des facteurs relatifs à la vie privée (EFVP). Elle ne constitue ni une EFVP terminée ni une attestation de conformité.

**Entreprise** ____________________  **Responsable** ____________________  **Date** __________  
**Cliniques et rôles visés** ____________________  **Version déployée** ____________________

### Changements déjà inclus dans le correctif

- Le personnel ordinaire ne peut plus consulter directement les courriels, téléphones et identifiants de connexion de ses collègues dans la table des personnes.
- Les personnes ayant uniquement un rôle de planification reçoivent les noms nécessaires à leur horaire. Les coordonnées privées sont masquées. Les profils détaillés sont réservés à la personne concernée et aux utilisateurs autorisés pour les RH.
- Les clients standards ne peuvent plus interroger directement les taux horaires, les numéros de paie et les coordonnées GPS brutes. Un service distinct renvoie les numéros aux rôles autorisés pour la gestion du personnel ou des pointages.
- Pour tout nouveau pointage, le serveur vérifie la présence puis retire la latitude, la longitude, la précision et l’identifiant du réseau Wi-Fi avant l’insertion. La distance, la méthode, les anomalies et l’heure restent disponibles aux rôles autorisés. Les anciennes données sont conservées en attendant une décision documentée.
- Un avis bilingue explique la vérification par localisation, le stockage hors ligne et l’option du code QR. Les pointages hors ligne demeurent sur le téléphone en attendant la transmission. Les données locales et les journaux techniques doivent aussi être évalués.
- Le gestionnaire examine les propositions d’horaire. La sauvegarde du brouillon et la publication sont deux actions distinctes.

### Contrôles à compléter pour chaque employeur

| Contrôle | Preuve à conserver | Responsable et échéance |
|---|---|---|
| ☐ Nommer le responsable et publier ses coordonnées professionnelles | Désignation, coordonnées et procédure de demande d’accès ou de rectification | |
| ☐ Documenter la nécessité de chaque renseignement | Finalité, champ, destinataire, solution moins intrusive et décision motivée | |
| ☐ Examiner les communications entre les sociétés et hors Québec | Carte des flux, lieu des sauvegardes et du soutien, sous-traitants, EFVP et ententes écrites applicables | |
| ☐ Vérifier les rôles avec de vrais profils de test | Preuves des tests négatifs par clinique, y compris une personne partagée entre deux employeurs | |
| ☐ Approuver les avis au personnel avant la collecte | Finalités, moyens, accès, conservation, coordonnées du responsable et options QR ou borne | |
| ☐ Valider le mode hors ligne | Téléphone perdu, stockage local, refus de synchronisation, ancien compte et effacement après confirmation | |
| ☐ Limiter les données cliniques et les fichiers | Import Medesync sans identifiants de patients, contrôle des pièces jointes et des exports téléchargés | |
| ☐ Définir la conservation et la destruction | Calendrier par catégorie, sauvegardes, gels légaux, traitement des anciens pointages et preuve de destruction | |
| ☐ Préparer la réponse aux incidents | Registre, procédure d’évaluation du risque de préjudice sérieux, contacts et exercice de notification | |
| ☐ Vérifier les dossiers RH et la messagerie | Accès d’un gestionnaire à un dossier partagé, liens signés après départ, canaux intercliniques, notifications sur écran verrouillé | |
| ☐ Vérifier les obligations ontariennes séparément | Entité employeur, effectifs en Ontario, politique de surveillance électronique applicable et communication au personnel | |

### Essais de réception

1. Un employé de Gatineau tente d’obtenir le téléphone d’un collègue par l’API. Aucune coordonnée privée ne doit être retournée.
2. Un responsable des horaires sans accès RH voit le nom d’une personne admissible sans obtenir son salaire ni son contact d’urgence.
3. Le gestionnaire de Gatineau tente de lire et de modifier le solde d’Ottawa d’une personne employée par les deux sociétés. Les deux opérations doivent échouer.
4. Après un départ, essayer une session existante, un téléchargement déjà autorisé et un téléphone hors ligne. Documenter la durée de validité résiduelle des liens et les mesures prises.
5. Vérifier un pointage réel sur iOS et Android, en ligne puis hors ligne. Confirmer la minimisation dans la base de données et examiner les journaux, les sauvegardes et le stockage du téléphone.
6. Vérifier que le refus d’activer la localisation permet toujours un pointage par QR ou une autre méthode prévue par la clinique.

**Risques résiduels et mesures** ________________________________________________  
**Décision du responsable** ☐ À corriger  ☐ Pilote limité  ☐ Autorisé pour le périmètre indiqué  
**Signature et date** ___________________________________________________________

Références à valider avec le responsable et le conseiller juridique — [Loi sur la protection des renseignements personnels dans le secteur privé, RLRQ, c. P-39.1](https://www.legisquebec.gouv.qc.ca/fr/document/lc/P-39.1), notamment les articles 3.1 à 3.8, 5, 8, 8.1, 10, 17, 18.3, 20 et 23. Pour l’Ontario, vérifier la [politique écrite de surveillance électronique](https://www.ontario.ca/document/your-guide-employment-standards-act-0/written-policy-electronic-monitoring-employees).
