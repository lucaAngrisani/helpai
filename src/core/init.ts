import { promises as fs } from 'node:fs';
import path from 'node:path';
import { SPEC_SUFFIX } from './types.js';
import { DEFAULT_IGNORED_DIRS, isSpecFileName } from './scanner.js';
import { alignSpec, type RunOptions, type RunResult } from './runner.js';

/**
 * Init del progetto: crea un .helpai.md vuoto nelle cartelle che non ne hanno, poi lancia
 * Code -> Spec in ordine bottom-up (figli prima dei padri), così ogni spec può linkare
 * le spec dei figli già documentate. Stesse funzioni della Web UI (alignSpec, task code-to-spec).
 */

export interface InitPlanEntry {
  /** Cartella relativa alla root, posix. '' = radice. */
  folderRel: string;
  specRel: string;
  /** Sottocartelle immediate che hanno già o avranno una spec (link candidati). */
  childSpecs: string[];
}

/** Cartelle da documentare, dalla più profonda alla radice. Ignora le dir di build e i nodi senza file. */
export async function planInit(root: string, ignoredDirs: Iterable<string> = []): Promise<InitPlanEntry[]> {
  const absRoot = path.resolve(root);
  const ignored = new Set([...DEFAULT_IGNORED_DIRS, ...ignoredDirs]);
  const folders: string[] = [];

  async function walk(rel: string): Promise<boolean> {
    // Ritorna true se nel sottoalbero c'è almeno un file (esclusi .helpai.md).
    const abs = path.join(absRoot, rel);
    const entries = await fs.readdir(abs, { withFileTypes: true });
    let hasContent = false;
    for (const e of entries) {
      if (e.isDirectory()) {
        if (ignored.has(e.name) || e.name.startsWith('.')) continue;
        const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
        if (await walk(childRel)) hasContent = true;
      } else if (e.isFile() && !isSpecFileName(e.name)) {
        hasContent = true;
      }
    }
    if (hasContent) folders.push(rel);
    return hasContent;
  }

  await walk('');
  // walk aggiunge prima i figli (post-order): folders è già dal fondo verso la radice.
  const plan: InitPlanEntry[] = [];
  for (const folderRel of folders) {
    const abs = path.join(absRoot, folderRel);
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const hasSpec = entries.some((e) => e.isFile() && isSpecFileName(e.name));
    if (hasSpec) continue; // già inizializzata: non la tocchiamo
    const specRel = [folderRel, SPEC_SUFFIX].filter((p) => p !== '').join('/');
    const childSpecs = folders
      .filter((f) => f !== folderRel && path.posix.dirname(f) === (folderRel === '' ? '.' : folderRel))
      .sort();
    plan.push({ folderRel, specRel, childSpecs });
  }
  return plan;
}

/** Crea lo spec vuoto con un titolo, senza sovrascrivere uno spec esistente. */
export async function createEmptySpec(root: string, entry: InitPlanEntry): Promise<void> {
  const abs = path.join(path.resolve(root), ...entry.specRel.split('/'));
  const name = path.basename(entry.folderRel) || path.basename(path.resolve(root)) || 'progetto';
  // Link Markdown relativi: è il formato che il parser riconosce per le dipendenze tra spec.
  const childLines = entry.childSpecs.map((c) => {
    const rel = path.posix.relative(entry.folderRel || '.', c);
    return `- [${path.posix.basename(c)}](./${rel}/${SPEC_SUFFIX})`;
  });
  const body = [
    `# ${name}`,
    '',
    'Descrivi qui cosa fa questa cartella.',
    ...(childLines.length > 0 ? ['', 'Sottocartelle documentate:', ...childLines] : []),
    '',
  ].join('\n');
  await fs.writeFile(abs, body, { encoding: 'utf8', flag: 'wx' });
}

export interface InitOptions extends Omit<RunOptions, 'task' | 'mode'> {
  /** 'yolo' applica senza chiedere; 'ctrl' chiede approvazione per ogni file (default yolo per init). */
  mode?: 'yolo' | 'ctrl';
  onProgress?: (entry: InitPlanEntry, index: number, total: number) => void;
}

export interface InitResult {
  created: string[];
  documented: { specRel: string; result: RunResult }[];
}

/** Init completo: crea gli spec mancanti e li riempie con code-to-spec, figli prima dei padri. */
export async function initProject(root: string, opts: InitOptions): Promise<InitResult> {
  const absRoot = path.resolve(root);
  const plan = await planInit(absRoot, opts.ignoredDirs ?? []);
  const created: string[] = [];
  const documented: InitResult['documented'] = [];
  const mode = opts.mode ?? 'yolo';

  for (const entry of plan) {
    await createEmptySpec(absRoot, entry);
    created.push(entry.specRel);
  }
  for (let i = 0; i < plan.length; i++) {
    const entry = plan[i]!;
    opts.onProgress?.(entry, i, plan.length);
    const result = await alignSpec(absRoot, entry.specRel, {
      ...opts,
      task: 'code-to-spec',
      mode,
      contract: 'files',
    });
    documented.push({ specRel: entry.specRel, result });
  }
  return { created, documented };
}
