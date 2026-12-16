# MomAI Code

MomAI Code gives your assistant room to work on code. It runs terminal commands, reads and edits files, and works inside the project folder you allowed.

## What you can do

- Run commands inside the approved project folder on Windows (PowerShell or Command Prompt) and on Linux or macOS (Bash). Without an approved project, work stays in your home folder; a folder that is not allowed yet is requested in chat first.
- Sensitive terminal commands pause and ask in chat before running (allow once, allow always, or deny): deleting files or folders, hard Git changes, publishing packages, privileged or system actions, destroying infrastructure, reading .env files, and downloading and running remote code. Commands that would wipe everything, or disk and boot tools, are blocked with no approval option.
- See and adjust those decisions in the extension page: ordered terminal rules (allow, ask, or block per pattern) and the "allow always" grants you gave. There you also manage approved projects, choose the terminal shell, and set the default command timeout.
- Let long commands run in the background: servers, watchers, and builds keep running while the conversation continues, and a foreground command that times out moves to the background instead of being killed. Running terminals from the current chat can be listed, inspected, and stopped.
- Read files by numbered sections, make targeted replacements, create files, and search the whole project. At the end of each turn, a change card lists what changed; expand it to review the diff, and roll back recent edits made in the chat if needed.
- Move images and documents from chat into the project without moving files by hand.

## Examples

- "List the files in the MomAI project and check what changed in package.json."
- "Fix the broken import in src/index.ts."
- "Run the tests and tell me which ones failed."
- "Start the development server in the background and tell me the address when it is up."
- "Show what changed in your last turn."
- "Put the image I attached into src/assets."
- "Let's work in D:\MySite."

## Permissions

- **Terminal:** to build, run tests, use Git, and run scripts on your computer.
- **Files (read and write):** to read code, save edits, and create files in approved projects.
- **Local storage:** approved projects, pending folder requests, the active project per conversation, and your terminal rules are stored on this device.

## Compatibility

Requires MomAI 1.23.0 or newer. Available on Windows, Linux, and macOS.
