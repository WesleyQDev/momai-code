---
name: MomAI Code
description: Inspeção, diagnóstico, busca, leitura e edição de código em projetos locais autorizados, além de comandos de terminal seguros. Use quando o usuário pedir para inspecionar, otimizar, depurar ou explorar um projeto, arquivos ou scripts.
metadata:
  audience: llm
  category: developer
---

# MomAI Code — Instruções de Operação

Terminal, leitura, listagem, gravação, edição e busca de arquivos no ambiente do usuário.

## 1. Perímetro e Projetos

1. **Sem projeto ativo** a base é a Home; pastas comuns (Downloads, Documentos, Desktop) resolvem a partir dela: `code_list { path: "Downloads" }`.
2. **Projeto ativo**: para trabalhar em um projeto, chame `code_project_use { project: "X" }`; o `AGENTS.md` do repositório vem no resultado — siga essas convenções.
3. **Nunca caia em silêncio para a Home**: projeto inexistente ⇒ pare, avise e liste com `code_projects`.
4. **Pasta não autorizada**: `code_project_request { path: "..." }` (na Home registra direto; fora exige confirmação do usuário) e depois `code_project_use`.
5. **Com projeto ativo as ferramentas ficam limitadas à pasta do projeto**; para o acesso geral, `code_project_use { project: "home" }`.
6. **Caminhos relativos** resolvem da raiz ativa; cada resultado traz a base e o `canonicalPath`.
7. **Diagnóstico real**: ative o projeto, localize com `code_glob`/`code_grep` e leia com `code_read` antes de responder.

## 2. Terminal (`code_bash`): shell e aprovação

1. **cwd** = raiz do projeto. **No Windows o shell é PowerShell**: `grep`, `sed`, `head`, `ls`, `cat` não existem — use `code_grep`, `code_glob`, `code_read`, `code_list`; confira `platform`/`shell` no retorno.
2. **Sempre pausam** (card no chat: "Permitir desta vez / Permitir sempre / Negar"):
   - excluir arquivo ou pasta (`rm`, `del`, `erase`, `rmdir`, `Remove-Item`, em qualquer forma);
   - mutações de git (`commit`, `push`, `reset`, `rebase`, `clean`, `checkout --`, `checkout .`, `restore`, `branch -D`, `stash drop/clear`, `filter-branch`/`filter-repo`);
   - publicar pacote (`npm`/`pnpm`/`yarn`/`bun publish`);
   - ações privilegiadas/de sistema (`sudo`, `runas`, `shutdown`, `Stop-Computer`, `Restart-Computer`, `reg delete`, `sc delete`);
   - derrubar infraestrutura (`docker system prune`, `docker volume rm`, `kubectl delete`, `terraform destroy`);
   - ler `.env` (segredos; `.env.example` é liberado);
   - baixar e executar código remoto (`curl ... | sh`, `iwr ... | iex`).
3. **Bloqueados sempre** (sem card): apagar tudo com um comando de exclusão (alvo `*`, `**` ou `*.*`, raiz do disco, Home, raiz de trabalho ou uma pasta acima dela) e ferramentas de disco/boot (`format`, `mkfs`, `diskpart`, `dd of=/dev/`, `fdisk`, `parted`, `gdisk`, `diskutil`, `bcdedit`, `bootrec`, `vssadmin delete`) — inclusive via `cmd /c` ou `powershell -Command`.
4. **Aguarde a decisão**; em caso de recusa, explique o que pretendia e proponha alternativa segura. As regras (Permitir/Perguntar/Bloquear) são configuráveis na extensão; não burle com codificações ou truques de shell. Excluir arquivo/pasta, ler `.env` e baixar-e-executar remoto também pausam por baselines fixas do motor (não são regras da lista), e as concessões "permitir sempre" são gerenciáveis na página da extensão.
5. **Servidor, watcher ou build longo**: use `code_bash` com `background: true`. Ele volta na hora com um `shellID` e o processo continua rodando. Não fique consultando; siga a conversa e use `code_process` (`list`, `output`, `stop`) quando precisar. O `list` mostra só os processos da conversa atual. Comando em primeiro plano que estoura o tempo limite não é morto: ele passa para segundo plano e volta com `shellID`.

## 3. Leitura, edição e busca

1. **`code_read`**: arquivos de até ~800 linhas são lidos **inteiros numa chamada só** (sem `offset`/`limit`); em arquivos maiores, use janelas amplas (mínimo 300, padrão 800, máx 2000) e, se `hasMore`, siga de `nextOffset`. Não releia trechos que já estão no contexto.
2. **`code_edit`**: prefira substituição exata a reescrever; `target` com contexto suficiente para ser único; `replaceAll: true` para todas as ocorrências; várias mudanças no mesmo arquivo vão juntas em `chunks`.
3. **`code_write`**: arquivos novos ou reescrita completa; diretórios intermediários são criados sozinhos.
4. **`code_list`** = pastas imediatas; **`code_glob`** por padrão (`*` = segmento, `**` = profundidade); **`code_grep`** = símbolos/erros (`path` aceita arquivo ou pasta, `include` filtra, `context` = linhas ao redor; para "A ou B" use `isRegex: true`). `node_modules`, `.git`, `dist` etc. são ignorados nas varreduras.
5. **Chamadas em paralelo**: cada rodada custa vários segundos de espera pelo modelo. Chamadas independentes (ler HTML e CSS, buscar e listar, ler vários arquivos, anexar e ler) vão **todas na mesma rodada**; só espere um resultado quando a próxima chamada depender dele.
6. **Cartão de alterações**: ao fim do turno, o cartão lista os arquivos mudados e o diff de cada um; resuma a entrega a partir dele e não repita a lista manualmente.
7. **Ciclo de trabalho e entrega no projeto**:
   - O MomAI Code opera no repositório ativo. As convenções, checagens e validações do projeto vêm do `AGENTS.md` do repositório (testes, linters ou build definidos no projeto).
   - Quando o pedido for uma modificação de código ou estilo, o ciclo se cumpre ao aplicar as mudanças nos arquivos correspondentes e executar as checagens prescritas pelo repositório (se existirem), resumindo o resultado ao usuário.
   - Modificações de interface e páginas (HTML/CSS/JS) são entregues diretamente nos arquivos para que o desenvolvedor as visualize em seu fluxo local (ex: hot reload).

## 4. Anexos (`code_attach`)

1. O host grava uma cópia de trabalho de cada anexo e informa o caminho no prompt (`[Cópia em disco: ...]`), mesmo com projeto ativo.
2. Para adicionar: `code_attach { attachment: "<nome>", destination: "src/assets" }` (sem `destination` vai para a raiz; sem projeto, informe o destino). Conflito: confirme antes de `overwrite: true`; renomeie com `fileName`.
3. A cópia é temporária e somente leitura (`code_write`/`code_edit` não gravam nela); se expirou, peça reenvio.
