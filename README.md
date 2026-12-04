# HelpAI

**Le tue specifiche non invecchiano più da sole.**

HelpAI tiene allineate tra loro le **specifiche** (`*.helpai.md`) di un repository e il **codice** delle sue cartelle. Ogni cartella può avere una spec che descrive cosa deve fare; HelpAI la confronta con il codice, segnala quello che è fuori sincronia e, con un comando, fa lavorare un agente AI per riportare codice e documentazione in pari.

Funziona in locale, sul tuo repository, e si usa in due modi: una **Web UI** per esplorare il progetto e una **CLI** per scripting e pipeline CI. Entrambe usano le stesse funzioni e la stessa configurazione.

---

## Cosa fa

- **Mappa il progetto.** Scansiona le cartelle, trova le spec, costruisce il grafo delle dipendenze tra spec (una spec può linkare quelle dei figli o di altre cartelle).
- **Valida.** Segnala spec duplicate in una cartella, link rotti, dipendenze circolari.
- **Dice cosa è fuori sincronia.** Ogni spec è `synced`, `stale` (il codice è cambiato dopo l'ultimo allineamento), `error` o `never` (mai allineata).
- **Genera codice dalla spec** (Spec → Code): `gencode` o il pulsante nella Web UI.
- **Genera la spec dal codice** (Code → Spec): `gendoc`, oppure `helpai init` per documentare un progetto che non ne ha.
- **Si ferma se sbagli.** Non parte se l'harness non è verificato o se la spec ha errori; in modalità CTRL ti chiede conferma per ogni file.
- **Si contiene.** Un run può modificare solo la cartella della spec: tutto il resto viene annullato.
- **Storico.** Ogni run è registrato; gli ultimi 3 run per spec sono consultabili con il confronto.

## Come funziona

1. **Scansione.** HelpAI legge la cartella di progetto (`rootPath`), ignora le directory tipiche (`node_modules`, `.git`, ecc.) e trova tutti i file `*.helpai.md`.
2. **Grafo.** Ogni spec può linkare altre spec con un link Markdown relativo, es. `[songs](./songs/.helpai.md)`. HelpAI costruisce il grafo e rileva errori.
3. **Stato.** Per ogni spec confronta il fingerprint del codice con quello salvato all'ultimo allineamento in `<progetto>/.helpai/state.json`.
4. **Allineamento.** Un run costruisce il contesto della cartella (spec, codice, spec figlie) e lo invia all'harness. La risposta è una proposta di file; HelpAI la applica secondo la modalità scelta.
5. **Harness.** L'agente è un comando esterno. Oggi HelpAI è pensato per **Hermes**, eseguito in Docker: `docker compose exec -T hermes-agent hermes chat -Q -q <prompt>`.

### Modalità di applicazione

| Modalità | Comportamento |
|---|---|
| **YOLO** | Applica tutto senza conferme. Annulla solo ciò che è fuori dal perimetro della cartella. |
| **CTRL** | Ti mostra ogni file proposto e chiede approvazione. I file rifiutati vengono ripristinati. |

### Regole di sicurezza

- Lo Spec → Code è bloccato finché l'harness non è **verificato** (`helpai config harness-test`). Ogni cambio di comando richiede un nuovo test.
- L'allineamento è bloccato se la spec o le sue basi hanno errori di validazione.
- `gencode` e `gendoc` chiedono conferma se esiste già un run o una doc con contenuto (salvo `--yes`).

---

## Installazione

Requisiti: **Node.js 20+** e, per l'harness, Docker con il servizio `hermes-agent`.

```bash
git clone <questo-repo> helpai
cd helpai
npm install
npm run build
```

Per avere il comando `helpai` nel terminale:

```bash
npm link
helpai --help
```

## Avvio della Web UI

```bash
npm start            # oppure: node dist/server/main.js
```

Apri `http://127.0.0.1:4321`. Al primo avvio chiede il percorso assoluto del progetto da analizzare. La porta si cambia con `HELPAI_PORT`.

Il progetto target **non** si passa all'avvio: si configura dalla UI o dalla CLI (vedi sotto). Finché non è impostato, gli endpoint di progetto rispondono `409`.

---

## La CLI

La CLI è un'alternativa alla Web UI, pensata per terminale, script e CI. Chiama le **stesse funzioni** della UI (`alignSpec` per la generazione, `projectStatus` per lo stato) e legge la **stessa configurazione**: quello che imposti da una parte vale anche dall'altra.

### Configurazione (una volta sola)

```bash
helpai config root /percorso/assoluto/al/progetto
helpai config harness 'docker compose -f /percorso/docker-compose.yml exec -T hermes-agent hermes chat -Q -q {prompt}'
helpai config harness-test     # deve rispondere OK
helpai config show             # verifica la configurazione
```

- `{prompt}` è il segnaposto che HelpAI sostituisce con il prompt.
- Ogni cambio di harness azzera il test: ripeti `harness-test` prima di generare codice.

### Documentare un progetto che non ha spec: `init`

```bash
helpai init            # mostra il piano e chiede conferma
helpai init --yes      # per script: nessuna conferma
```

`init` crea un `.helpai.md` in ogni cartella che ne è priva e lo riempie dal codice (Code → Spec). Lavora **dal basso verso l'alto**: prima le cartelle figlie, poi i padri, così ogni spec linka quelle già documentate. Le spec esistenti non vengono toccate: una cartella con `.helpai.md` viene saltata. Rieseguirlo non fa nulla se non ci sono cartelle da inizializzare.

### Generare codice da una spec: `gencode`

Lavora sulla **cartella corrente**: legge la sua spec e produce il codice.

```bash
cd src/app/models/song
helpai gencode              # modalità CTRL: approva file per file
helpai gencode --yolo       # applica senza conferme (fuori perimetro annullato)
helpai gencode --yolo --yes # non chiede conferma se esiste già codice o un run
```

### Documentare una cartella dal codice: `gendoc`

```bash
cd src/app/models/song
helpai gendoc --yolo --yes  # riscrive la spec dal codice della cartella
```

`gendoc` chiede conferma se la doc esiste già con contenuto (salvo `--yes`).

### Controllo per CI: `check`

```bash
helpai check           # exit 1 se una spec è stale/error o c'è un errore di validazione
helpai check --strict  # exit 1 anche per le spec mai allineate
```

Stampa lo stato di ogni spec (`synced`, `stale`, `error`, `never`) e un riepilogo. Non modifica nulla. Esempio in una pipeline:

```yaml
- run: npm ci && npm run build && npm link
- run: helpai check --strict
```

### Riferimento rapido

| Comando | Cosa fa | Exit code |
|---|---|---|
| `helpai gencode [--yolo] [--yes]` | Spec → Code nella cartella corrente | 0 ok, ≠0 errore o annullato |
| `helpai gendoc [--yolo] [--yes]` | Code → Spec nella cartella corrente | 0 ok, ≠0 errore o annullato |
| `helpai init [--ctrl] [--yes]` | Crea e documenta le spec mancanti | 0 ok, ≠0 errore o annullato |
| `helpai config show` | Mostra rootPath e harness | 0 |
| `helpai config root <percorso>` | Imposta il progetto | 0 ok, ≠0 percorso non valido |
| `helpai config harness <comando>` | Imposta il comando harness | 0 |
| `helpai config harness-test` | Verifica l'harness | 0 verificato, ≠0 no |
| `helpai check [--strict]` | Controllo stato per CI | 0 ok, 1 fallito |

Opzioni: `--yolo` applica senza conferma per ogni file (default CTRL); `--yes` salta le conferme di sovrascrittura.

---

## Web UI

- **Esplora**: albero delle cartelle con lo stato di ogni spec e il grafo dei link.
- **Nuova spec**: crea un `.helpai.md` in una cartella (il pulsante è disattivato se già presente).
- **Init progetto**: crea e documenta le spec mancanti. Compare solo se l'init non è mai stato eseguito (controllo su `state.json`).
- **Harness**: configura e verifica il comando dell'agente.
- **Allineamento**: avvia Spec → Code in YOLO o CTRL e segue il log in tempo reale.

---

## Variabili d'ambiente

| Variabile | Default | Significato |
|---|---|---|
| `HELPAI_PORT` | `4321` | Porta HTTP della Web UI (bind su 127.0.0.1) |
| `HELPAI_DATA_DIR` | `./data` (CLI: `<repo>/data`) | Dove vive `config.json` (rootPath e harness), condiviso tra Web UI e CLI |
| `HELPAI_HARNESS` | `mock` | `mock` oppure `cli` (harness di test, senza Docker) |
| `HELPAI_HARNESS_CMD` | — | Comando dell'harness quando `HELPAI_HARNESS=cli` |
| `HELPAI_HARNESS_ARGS` | — | Argomenti del comando, separati da spazio |

Nota: la Web UI avviata con `npm start` legge `./data` rispetto alla cartella da cui parti; la CLI usa sempre `<repo>/data` salvo `HELPAI_DATA_DIR`. Per usare la stessa configurazione da entrambe, imposta `HELPAI_DATA_DIR` in modo esplicito.

## Struttura di una spec

Una spec è un file `.helpai.md` in una cartella, in Markdown libero. Per collegare le spec tra loro usa link Markdown relativi:

```markdown
# song

Modello di una canzone: titolo, durata, testi.

Dipende da:
- [songs](./songs/.helpai.md)
```

Un `.helpai.md` per cartella. Il progetto `project-test/` nel repository è un esempio completo di spec collegate.

---

## Regole di validazione

- Massimo un `.helpai.md` per cartella (`MULTIPLE_SPEC_FILES_IN_FOLDER`).
- Link tra spec risolti anche fuori dal progetto, se raggiungibili; altrimenti `BROKEN_SPEC_LINK`.
- Dipendenze circolari: `CIRCULAR_SPEC_DEPENDENCY`.

## Stato del progetto

- [x] Core: scanner, parser, validatore, grafo
- [x] Contesto, harness, YOLO/CTRL, stato, storico
- [x] Backend API e configurazione dalla Web UI
- [x] CLI: `gencode`, `gendoc`, `init`, `config`, `check`
- [ ] Web UI: reverse-align (Code → Spec) non ancora disponibile dalla UI
- [ ] Packaging Docker (vedi `docs/ROADMAP.md`)

Limiti attuali: l'harness è Hermes via Docker; non è ancora previsto un adapter per altri agenti; la verifica visiva della Web UI va fatta a mano.

## API

| Metodo | Percorso | Descrizione |
|---|---|---|
| GET | `/api/config` | rootPath corrente |
| PUT | `/api/config` | imposta/cambia rootPath |
| GET | `/api/project` | contatori, nodi, archi, errori, `initDone` |
| POST | `/api/project/rescan` | nuova scansione |
| GET | `/api/init/plan` | cartelle da inizializzare |
| POST | `/api/init` | esegue l'init (`{"mode":"yolo"\|"ctrl"}`) |
| GET | `/api/specs/:id` | dettaglio nodo + contenuto (id URL-encoded) |
| PUT | `/api/specs/:id` | salva la spec |
| GET | `/api/specs/:id/history?a=&b=` | storico e confronto |
| POST | `/api/specs/:id/align` | avvia Spec → Code (`{"mode":"yolo"\|"ctrl"}`), risponde 202 con `runId` |
| POST | `/api/runs/:runId/decision` | approvazione CTRL (`{"keep":true\|false}`) |
| GET | `/api/runs/:runId/stream` | SSE con log e stato del run |

## Sviluppo

```bash
npm test          # Vitest
npm run typecheck
npm run build
```

Documentazione di progetto: `docs/ROADMAP.md`.
