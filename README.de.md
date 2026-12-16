# MomAI Code

MomAI Code lässt den Assistenten an Ihrem Code arbeiten. Er führt Befehle im Terminal aus, liest und bearbeitet Dateien und arbeitet in dem Projektordner, den Sie freigegeben haben.

## Was Sie damit machen können

- Befehle im freigegebenen Projektordner ausführen, unter Windows mit PowerShell oder Eingabeaufforderung und unter Linux oder macOS mit Bash. Ohne freigegebenes Projekt bleibt die Arbeit in Ihrem Benutzerordner; ein noch nicht erlaubter Ordner wird zuerst im Chat angefragt.
- Sensible Terminalbefehle pausieren und fragen vor der Ausführung im Chat nach (einmal erlauben, immer erlauben oder ablehnen): Dateien oder Ordner löschen, harte Git-Änderungen, Pakete veröffentlichen, privilegierte oder Systemaktionen, Infrastruktur zerstören, .env-Dateien lesen und Remote-Code herunterladen und ausführen. Befehle, die alles löschen würden, und Datenträger- oder Boot-Tools werden ohne Freigabeoption blockiert.
- Diese Entscheidungen auf der Erweiterungsseite einsehen und anpassen: geordnete Terminal-Regeln (erlauben, fragen oder nach Muster blockieren) und die von Ihnen erteilten „immer erlauben“-Freigaben. Dort verwalten Sie auch die freigegebenen Projekte, wählen die Terminal-Shell und legen die Standard-Zeitüberschreitung für Befehle fest.
- Lange Befehle im Hintergrund laufen lassen: Server, Watcher und Builds laufen weiter, während das Gespräch weitergeht, und ein Vordergrundbefehl, der die Zeitüberschreitung erreicht, wechselt in den Hintergrund, statt beendet zu werden. Laufende Terminals des aktuellen Chats können aufgelistet, geprüft und gestoppt werden.
- Dateien in nummerierten Abschnitten lesen, gezielte Änderungen vornehmen, neue Dateien anlegen und das ganze Projekt durchsuchen. Am Ende jeder Runde listet eine Änderungskarte, was sich geändert hat; öffnen Sie sie, um den Diff zu prüfen, und machen Sie die jüngsten Änderungen im Chat bei Bedarf rückgängig.
- Bilder und Dokumente aus dem Chat in das Projekt übernehmen, ohne Dateien von Hand zu verschieben.

## Beispiele

- "Zeige die Dateien im Projekt MomAI und prüfe, was sich in package.json geändert hat."
- "Repariere den defekten Import in src/index.ts."
- "Führe die Tests aus und sage mir, welche fehlgeschlagen sind."
- "Starte den Entwicklungsserver im Hintergrund und nenne mir die Adresse, sobald er läuft."
- "Zeige, was sich in deiner letzten Runde geändert hat."
- "Lege das angehängte Bild in src/assets ab."
- "Arbeiten wir im Ordner D:\MeineSite."

## Berechtigungen

- **Terminal:** zum Bauen, Testen, für Git und für Skripte auf Ihrem Computer.
- **Dateien (Lesen und Schreiben):** zum Lesen des Codes, Speichern von Änderungen und Anlegen von Dateien in freigegebenen Projekten.
- **Lokale Speicherung:** freigegebene Projekte, ausstehende Ordneranfragen, das aktive Projekt pro Gespräch und Ihre Terminal-Regeln werden auf diesem Gerät gespeichert.

## Kompatibilität

Erfordert MomAI 1.23.0 oder neuer. Verfügbar unter Windows, Linux und macOS.
