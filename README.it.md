# MomAI Code

MomAI Code lascia che l'assistente lavori sul tuo codice. Esegue comandi nel terminale, legge e modifica file e lavora nella cartella del progetto che hai autorizzato.

## Cosa puoi fare

- Eseguire comandi dentro la cartella del progetto approvato su Windows (PowerShell o Prompt dei comandi) e su Linux o macOS (Bash). Senza un progetto approvato, il lavoro resta nella tua cartella personale; una cartella non ancora permessa viene prima richiesta nella chat.
- I comandi di terminale sensibili si mettono in pausa e chiedono nella chat prima di essere eseguiti (consenti una volta, consenti sempre o nega): eliminazione di file o cartelle, modifiche pesanti di Git, pubblicazione di pacchetti, azioni privilegiate o di sistema, distruzione di infrastrutture, lettura di file .env e download ed esecuzione di codice remoto. I comandi che cancellerebbero tutto, e gli strumenti per dischi e avvio, sono bloccati senza possibilità di approvazione.
- Vedere e modificare queste decisioni nella pagina dell'estensione: regole di terminale ordinate (consenti, chiedi o blocca per pattern) e le concessioni "consenti sempre" che hai dato. Lì gestisci anche i progetti approvati, scegli la shell del terminale e imposti il timeout predefinito dei comandi.
- Lasciare i comandi lunghi in esecuzione in background: server, watcher e build continuano mentre la conversazione prosegue, e un comando in primo piano che supera il timeout passa in background invece di essere terminato. I terminali in esecuzione della conversazione attuale possono essere elencati, ispezionati e fermati.
- Leggere i file a blocchi numerati, fare modifiche mirate, creare file e cercare in tutto il progetto. Alla fine di ogni turno, una scheda delle modifiche elenca ciò che è cambiato; aprila per rivedere il diff e annulla le modifiche recenti fatte nella chat se serve.
- Portare immagini e documenti dalla chat al progetto senza spostare file a mano.

## Esempi

- "Elenca i file del progetto MomAI e controlla cosa è cambiato in package.json."
- "Correggi l'import rotto in src/index.ts."
- "Esegui i test e dimmi quali sono falliti."
- "Avvia il server di sviluppo in background e dimmi l'indirizzo quando è pronto."
- "Mostra cosa è cambiato nel tuo ultimo turno."
- "Metti l'immagine che ho allegato in src/assets."
- "Lavoriamo nella cartella D:\MioSito."

## Permessi

- **Terminale:** per compilare, eseguire test, usare Git e lanciare script sul tuo computer.
- **File (lettura e scrittura):** per leggere il codice, salvare le modifiche e creare file nei progetti autorizzati.
- **Archiviazione locale:** progetti approvati, richieste di cartelle in sospeso, progetto attivo per conversazione e regole del terminale sono salvati su questo dispositivo.

## Compatibilità

Richiede MomAI 1.23.0 o più recente. Disponibile su Windows, Linux e macOS.
