#!/usr/bin/env node
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { ConfigStore, validateRootPath } from '../server/config.js';
import { CommandHarness, type CodingHarness } from '../harness/adapters.js';
import {
  alignSpec,
  BlockingValidationError,
  type ChangeDecision,
  type RunMode,
  type RunTask,
} from '../core/runner.js';
import { loadState, type ProjectState } from '../core/state.js';
import { isSpecFileName } from '../core/scanner.js';
import { initProject, planInit } from '../core/init.js';
import { projectStatus } from '../core/status.js';

/**
 * CLI HelpAI. Usa le stesse funzioni e la stessa config della Web UI.
 *   helpai gencode                    Spec -> Code (alignSpec, task spec-to-code)
 *   helpai gendoc                     Code -> Spec (alignSpec, task code-to-spec)
 *   helpai config show                mostra rootPath e harness
 *   helpai config root <percorso>     imposta il rootPath (assoluto o relativo)
 *   helpai config harness <comando>   imposta il comando harness (azzera il test)
 *   helpai config harness-test        esegue il test dell'harness
 */

export const USAGE = `Uso:
  helpai gencode [--yolo] [--yes]     genera il codice della cartella corrente dalla sua spec
  helpai gendoc  [--yolo] [--yes]     genera la spec della cartella corrente dal codice
  helpai init [--ctrl] [--yes]        crea .helpai.md mancanti e li riempie dal codice (code→spec); --yes salta la conferma
  helpai config show                  mostra rootPath e harness
  helpai config root <percorso>       imposta il rootPath del progetto
  helpai config harness <comando>     imposta il comando harness (usa {prompt} per il prompt)
  helpai config harness-test          esegue il test dell'harness
  helpai check [--strict]             CI: exit 1 se una spec è stale/error o c'è un errore di validazione

Opzioni: --yolo applica senza conferma per ogni file (default CTRL);
         --yes non chiede conferma se codice o doc esistono già.
Config: stessa della Web UI, in HELPAI_DATA_DIR (default: <repo HelpAI>/data).`;

const HARNESS_TEST_PROMPT = 'Rispondi solo con la parola OK';

export type ParsedArgs =
  | { kind: 'help'; error?: string }
  | { kind: 'align'; task: RunTask; yolo: boolean; yes: boolean }
  | { kind: 'config-show' }
  | { kind: 'config-root'; value: string | undefined }
  | { kind: 'config-harness'; value: string | undefined }
  | { kind: 'config-harness-test' }
  | { kind: 'init'; mode: 'yolo' | 'ctrl'; yes: boolean }
  | { kind: 'check'; strict: boolean };

export function parseArgs(argv: string[]): ParsedArgs {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { kind: 'help' };
  }
  const [cmd, ...rest] = argv;
  if (cmd === 'config') return parseConfig(rest);
  if (cmd === 'check') {
    const bad = rest.find((a) => a !== '--strict');
    if (bad) return { kind: 'help', error: `opzione sconosciuta: ${bad}` };
    return { kind: 'check', strict: rest.includes('--strict') };
  }
  if (cmd === 'init') {
    const bad = rest.find((a) => !['--yolo', '--ctrl', '--yes', '-y'].includes(a));
    if (bad) return { kind: 'help', error: `opzione sconosciuta: ${bad}` };
    return { kind: 'init', mode: rest.includes('--ctrl') ? 'ctrl' : 'yolo', yes: rest.includes('--yes') || rest.includes('-y') };
  }
  if (cmd !== 'gencode' && cmd !== 'gendoc') return { kind: 'help', error: `comando sconosciuto: ${cmd}` };

  const known = new Set(['--yolo', '--yes', '-y']);
  const unknown = rest.find((a) => a.startsWith('-') && !known.has(a));
  if (unknown) return { kind: 'help', error: `opzione sconosciuta: ${unknown}` };
  const positional = rest.filter((a) => !a.startsWith('-'));
  if (positional.length > 0) return { kind: 'help', error: `argomento inatteso: ${positional[0]}` };
  return {
    kind: 'align',
    task: cmd === 'gencode' ? 'spec-to-code' : 'code-to-spec',
    yolo: rest.includes('--yolo'),
    yes: rest.includes('--yes') || rest.includes('-y'),
  };
}

function parseConfig(args: string[]): ParsedArgs {
  const [sub, ...values] = args;
  // Il comando harness può contenere spazi: si ricompone con gli argomenti rimanenti.
  const joined = values.length > 0 ? values.join(' ') : undefined;
  switch (sub) {
    case 'show':
      return { kind: 'config-show' };
    case 'root':
      return { kind: 'config-root', value: joined };
    case 'harness':
      return { kind: 'config-harness', value: joined };
    case 'harness-test':
      return { kind: 'config-harness-test' };
    default:
      return { kind: 'help', error: 'config: usa show, root <percorso>, harness <comando> o harness-test' };
  }
}

export interface CliDeps {
  cwd: string;
  dataDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Domanda sì/no. Usata per la conferma di sovrascrittura. */
  confirm: (question: string) => Promise<boolean>;
  /** Approvazione per file in modalità CTRL. */
  approve: (d: ChangeDecision) => Promise<boolean>;
  isTTY: boolean;
  /** Iniezione per i test: se presente sostituisce l'harness configurato. */
  harness?: CodingHarness;
}

/** Motivo per cui serve conferma prima di rigenerare, oppure null. */
export function overwriteReason(
  task: RunTask,
  state: ProjectState,
  specRel: string,
  specContent: string,
  folderFileCount: number,
): string | null {
  const last = state.specs[specRel]?.lastRun;
  if (task === 'spec-to-code') {
    if (last) return `il codice è già stato generato da HelpAI il ${last.at}`;
    if (folderFileCount > 0) return `la cartella contiene già ${folderFileCount} file (non spec)`;
    return null;
  }
  if (specContent.trim() !== '') {
    return `la doc ${specRel} esiste già${last ? ` (ultimo run ${last.at})` : ''}`;
  }
  return null;
}

async function runConfig(parsed: ParsedArgs, deps: CliDeps): Promise<number> {
  const store = new ConfigStore(path.join(deps.dataDir, 'config.json'));
  const cfg = await store.load();

  if (parsed.kind === 'config-show') {
    deps.out(`rootPath: ${cfg.rootPath ?? '(non configurato)'}`);
    deps.out(`harness: ${cfg.harnessCommand ?? '(non configurato)'}`);
    deps.out(`harness verificato: ${cfg.harnessTestedOk ? 'sì' : 'no'}`);
    return 0;
  }

  if (parsed.kind === 'config-root') {
    if (!parsed.value) {
      deps.err('uso: helpai config root <percorso>');
      return 2;
    }
    try {
      // Accetta anche percorsi relativi alla cartella corrente; validateRootPath vuole l'assoluto.
      const abs = await validateRootPath(path.resolve(deps.cwd, parsed.value));
      await store.save({ ...cfg, rootPath: abs });
      deps.out(`rootPath impostato: ${abs}`);
      return 0;
    } catch (err) {
      deps.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (parsed.kind === 'config-harness') {
    const command = (parsed.value ?? '').trim();
    if (command === '') {
      deps.err('uso: helpai config harness <comando>');
      return 2;
    }
    try {
      new CommandHarness({ command }); // valida le virgolette prima di salvare, come la Web UI
    } catch (err) {
      deps.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
    await store.save({ ...cfg, harnessCommand: command, harnessTestedOk: false });
    deps.out('harness impostato. Esegui: helpai config harness-test');
    return 0;
  }

  if (parsed.kind !== 'config-harness-test') return 2;
  if (!cfg.harnessCommand) {
    deps.err('harness non configurato: usa helpai config harness <comando>');
    return 1;
  }
  try {
    const res = await new CommandHarness({ command: cfg.harnessCommand }).run(HARNESS_TEST_PROMPT, {
      cwd: deps.cwd,
      timeoutMs: 120_000,
      onLog: (l) => deps.out(l),
    });
    const ok = res.exitCode === 0 && /\bOK\b/.test(res.output);
    await store.save({ ...cfg, harnessTestedOk: ok });
    deps.out(ok ? 'harness verificato: OK' : `harness NON verificato (exit ${res.exitCode})`);
    return ok ? 0 : 1;
  } catch (err) {
    await store.save({ ...cfg, harnessTestedOk: false });
    deps.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

async function runAlign(task: RunTask, yolo: boolean, yes: boolean, deps: CliDeps): Promise<number> {
  const cfg = await new ConfigStore(path.join(deps.dataDir, 'config.json')).load();
  if (!cfg.rootPath) {
    deps.err('rootPath non configurato: usa helpai config root <percorso>');
    return 1;
  }
  const root = path.resolve(cfg.rootPath);
  const folderRel = path.relative(root, deps.cwd);
  if (folderRel.startsWith('..') || path.isAbsolute(folderRel)) {
    deps.err(`la cartella corrente è fuori dal progetto ${root}`);
    return 1;
  }

  let harness: CodingHarness;
  if (deps.harness) {
    harness = deps.harness;
  } else {
    if (!cfg.harnessCommand || !cfg.harnessTestedOk) {
      deps.err('harness non verificato: usa helpai config harness <comando> poi helpai config harness-test');
      return 1;
    }
    harness = new CommandHarness({ command: cfg.harnessCommand });
  }

  const entries = await fs.readdir(deps.cwd, { withFileTypes: true });
  const specs = entries.filter((e) => e.isFile() && isSpecFileName(e.name)).map((e) => e.name);
  if (specs.length === 0) {
    deps.err(`nessun .helpai.md in ${deps.cwd}`);
    return 1;
  }
  if (specs.length > 1) {
    deps.err(`più di un .helpai.md in questa cartella: ${specs.join(', ')}`);
    return 1;
  }
  const specName = specs[0]!;
  const specRel = [folderRel, specName].filter((p) => p !== '').join('/').split(path.sep).join('/');
  const specContent = await fs.readFile(path.join(deps.cwd, specName), 'utf8');
  const folderFileCount = entries.filter((e) => e.isFile() && !isSpecFileName(e.name)).length;

  const state = await loadState(root);
  const reason = overwriteReason(task, state, specRel, specContent, folderFileCount);
  if (reason && !yes) {
    if (!deps.isTTY) {
      deps.err(`${reason}: usa --yes per procedere senza conferma`);
      return 1;
    }
    const ok = await deps.confirm(`Attenzione: ${reason}. Procedere? [s/N] `);
    if (!ok) {
      deps.out('annullato');
      return 0;
    }
  }

  const mode: RunMode = yolo ? 'yolo' : 'ctrl';
  deps.out(`[helpai] ${task === 'spec-to-code' ? 'gencode' : 'gendoc'} su ${specRel} (modalità ${mode})`);
  try {
    const result = await alignSpec(root, specRel, {
      task,
      mode,
      harness,
      contract: 'files',
      onLog: (line) => deps.out(line),
      approve: mode === 'ctrl' ? deps.approve : undefined,
    });
    deps.out(`applicati: ${result.applied.length}, annullati: ${result.reverted.length}`);
    for (const r of result.reverted) deps.out(`  annullato (${r.reason}): ${r.change.path}`);
    return result.harnessExitCode === 0 ? 0 : 1;
  } catch (err) {
    if (err instanceof BlockingValidationError) {
      deps.err(`${err.message}: ${err.errors.map((e) => e.code).join(', ')}`);
    } else {
      deps.err(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }
}

/**
 * `helpai check`: stato di ogni spec come nella Web UI (projectStatus).
 * Exit 1 se una spec è stale o error, o se ci sono errori di validazione.
 * Con --strict anche le spec "never" (mai allineate) falliscono.
 */
async function runCheck(strict: boolean, deps: CliDeps): Promise<number> {
  const cfg = await new ConfigStore(path.join(deps.dataDir, 'config.json')).load();
  if (!cfg.rootPath) {
    deps.err('rootPath non configurato: usa helpai config root <percorso>');
    return 1;
  }
  const st = await projectStatus(path.resolve(cfg.rootPath));
  for (const e of st.errors) deps.err(`[errore] ${e.code}: ${e.message}`);
  for (const s of st.specs) deps.out(`${s.status.padEnd(7)} ${s.specRel}`);
  deps.out(`totale ${st.counts.total}: sincronizzate ${st.counts.synced}, stale ${st.counts.stale}, errore ${st.counts.error}, mai allineate ${st.counts.never}`);
  const bad = st.counts.stale + st.counts.error + st.errors.length;
  const never = strict ? st.counts.never : 0;
  if (bad + never > 0) {
    deps.err(`check fallito: ${bad} spec non valide${never ? `, ${never} mai allineate` : ''}`);
    return 1;
  }
  deps.out('check ok');
  return 0;
}

async function runInit(mode: 'yolo' | 'ctrl', yes: boolean, deps: CliDeps): Promise<number> {
  const cfg = await new ConfigStore(path.join(deps.dataDir, 'config.json')).load();
  if (!cfg.rootPath) {
    deps.err('rootPath non configurato: usa helpai config root <percorso>');
    return 1;
  }
  const root = path.resolve(cfg.rootPath);
  let harness: CodingHarness;
  if (deps.harness) harness = deps.harness;
  else {
    if (!cfg.harnessCommand || !cfg.harnessTestedOk) {
      deps.err('harness non verificato: usa helpai config harness <comando> poi helpai config harness-test');
      return 1;
    }
    harness = new CommandHarness({ command: cfg.harnessCommand });
  }
  const plan = await planInit(root);
  if (plan.length === 0) {
    deps.out('nessuna cartella da inizializzare: tutte hanno già uno .helpai.md');
    return 0;
  }
  deps.out(`[helpai] init: ${plan.length} .helpai.md da creare (figli prima dei padri), modalità ${mode}`);
  for (const p of plan) deps.out(`  - ${p.specRel}`);
  if (!yes && !(await deps.confirm('Procedere? [s/N] '))) {
    deps.out('annullato');
    return 0;
  }
  try {
    const res = await initProject(root, {
      mode,
      harness,
      contract: 'files',
      onLog: (l) => deps.out(l),
      onProgress: (e, i, n) => deps.out(`[init] ${i + 1}/${n} ${e.specRel}`),
      approve: mode === 'ctrl' ? deps.approve : undefined,
    });
    deps.out(`[init] creati ${res.created.length} spec, documentate ${res.documented.length}`);
    return 0;
  } catch (err) {
    deps.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === 'help') {
    if (parsed.error) {
      deps.err(parsed.error);
      deps.err(USAGE);
      return 2;
    }
    deps.out(USAGE);
    return 0;
  }
  if (parsed.kind === 'align') return runAlign(parsed.task, parsed.yolo, parsed.yes, deps);
  if (parsed.kind === 'init') return runInit(parsed.mode, parsed.yes, deps);
  if (parsed.kind === 'check') return runCheck(parsed.strict, deps);
  return runConfig(parsed, deps);
}

/** Entrypoint reale: readline per le conferme, stdout/stderr, dataDir condiviso con la Web UI. */
async function main(): Promise<void> {
  const dataDir = path.resolve(
    process.env.HELPAI_DATA_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data'),
  );
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (q: string): Promise<boolean> => {
    if (!rl) return false;
    const a = (await rl.question(q)).trim().toLowerCase();
    return a === 's' || a === 'si' || a === 'sì' || a === 'y' || a === 'yes';
  };
  try {
    const code = await runCli(process.argv.slice(2), {
      cwd: process.cwd(),
      dataDir,
      out: (l) => console.log(l),
      err: (l) => console.error(l),
      isTTY: Boolean(rl),
      confirm: ask,
      approve: async (d) => {
        console.log(`\n--- ${d.change.path}\n${d.diff.split('\n').slice(0, 60).join('\n')}`);
        return ask('Approvi questa modifica? [s/N] ');
      },
    });
    process.exitCode = code;
  } finally {
    rl?.close();
  }
}

const isEntrypoint = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
