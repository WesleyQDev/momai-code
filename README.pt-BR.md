# MomAI Code

O MomAI Code deixa o assistente trabalhar no seu código. Ele roda comandos no terminal, lê e edita arquivos e trabalha dentro da pasta do projeto que você autorizou.

## O que você pode fazer

- Rodar comandos dentro da pasta do projeto aprovado no Windows (PowerShell ou Prompt de Comando) e no Linux ou macOS (Bash). Sem um projeto aprovado, o trabalho fica na sua pasta pessoal; uma pasta ainda não liberada é pedida no chat primeiro.
- Comandos de terminal sensíveis pausam e pedem no chat antes de rodar (permitir uma vez, permitir sempre ou negar): apagar arquivos ou pastas, mudanças pesadas de Git, publicar pacotes, ações privilegiadas ou de sistema, derrubar infraestrutura, ler arquivos .env e baixar e executar código remoto. Comandos que apagariam tudo, e ferramentas de disco e de inicialização, são bloqueados sem opção de aprovação.
- Ver e ajustar essas decisões na página da extensão: regras ordenadas do terminal (permitir, perguntar ou bloquear por padrão) e as concessões "permitir sempre" que você deu. Ali você também gerencia os projetos aprovados, escolhe o shell do terminal e define o timeout padrão dos comandos.
- Deixar comandos longos rodando em segundo plano: servidores, watchers e builds continuam rodando enquanto a conversa segue, e um comando em primeiro plano que estoura o tempo limite passa para segundo plano em vez de ser encerrado. Os terminais em execução da conversa atual podem ser listados, inspecionados e encerrados.
- Ler arquivos por trechos numerados, fazer trocas pontuais, criar arquivos e buscar no projeto inteiro. Ao fim de cada turno, um cartão de alterações lista o que mudou; abra para revisar o diff e reverta as edições recentes feitas no chat se precisar.
- Levar imagens e documentos do chat para o projeto sem mover arquivos na mão.

## Exemplos

- "Liste os arquivos do projeto MomAI e veja o que mudou no package.json."
- "Corrija o import quebrado em src/index.ts."
- "Rode os testes e me diga quais falharam."
- "Suba o servidor de desenvolvimento em segundo plano e me diga o endereço quando estiver no ar."
- "Mostre o que mudou no seu último turno."
- "Coloque a imagem que anexei em src/assets."
- "Vamos trabalhar na pasta D:\MeuSite."

## Permissões

- **Terminal:** para compilar, rodar testes, usar Git e executar scripts no seu computador.
- **Arquivos (leitura e escrita):** para ler o código, salvar edições e criar arquivos nos projetos autorizados.
- **Armazenamento local:** projetos aprovados, pedidos de pasta pendentes, o projeto ativo por conversa e suas regras do terminal ficam salvos neste dispositivo.

## Compatibilidade

Requer o MomAI 1.23.0 ou mais recente. Disponível no Windows, no Linux e no macOS.
