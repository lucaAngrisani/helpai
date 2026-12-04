import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { planInit, createEmptySpec, initProject } from '../src/core/init.js';
import type { CodingHarness, HarnessRunOptions, HarnessRunResult } from '../src/harness/adapters.js';

/** Harness di test: esegue l'edit sul filesystem e risponde con la proposta JSON attesa dal contratto `files`. */
class JsonHarness implements CodingHarness {
  readonly name = 'json-mock';
  readonly prompts: string[] = [];
  constructor(private readonly edit: (cwd: string) => void) {}
  async run(prompt: string, opts: HarnessRunOptions): Promise<HarnessRunResult> {
    this.prompts.push(prompt);
    this.edit(opts.cwd);
    // Il runner passa la root come cwd: lo spec target si ricava dal prompt.
    const m = prompt.match(/Spec da riscrivere: (\S+)/);
    const specRel = m ? m[1]! : '.helpai.md';
    const specText = readFileSync(path.join(opts.cwd, specRel), 'utf8');
    return { exitCode: 0, output: '```json\n' + JSON.stringify({ files: { '.helpai.md': specText } }) + '\n```' };
  }
}
import { extractSpecLinks } from '../src/core/parser.js';

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'helpai-init-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

// Struttura modello (come project-test, non esaustiva)
const tree = {
  'src/app/models/song/song.model.ts': 'export interface Song {}\n',
  'src/app/pages/songs/songs.page.ts': 'export class P {}\n',
  'src/app/services/svc.ts': 'export const s = 1;\n',
  'README.md': 'root\n',
  'node_modules/pkg/index.js': 'ignored\n',
  'dist/out.js': 'ignored\n',
};

describe('planInit', () => {
  it('elenca solo le cartelle con file, figli prima dei padri, radice per ultima', async () => {
    const root = fixture(tree);
    const plan = await planInit(root);
    const order = plan.map((p) => p.folderRel);
    expect(order).toEqual([
      'src/app/models/song',
      'src/app/models',
      'src/app/pages/songs',
      'src/app/pages',
      'src/app/services',
      'src/app',
      'src',
      '',
    ]);
  });

  it('ignora node_modules, dist e le cartelle nascoste', async () => {
    const root = fixture({ ...tree, '.git/HEAD': 'x\n', '.helpai/state.json': '{}\n' });
    const plan = await planInit(root);
    expect(plan.some((p) => p.folderRel.includes('node_modules'))).toBe(false);
    expect(plan.some((p) => p.folderRel === 'dist' || p.folderRel.startsWith('.'))).toBe(false);
  });

  it('salta le cartelle che hanno già uno spec', async () => {
    const root = fixture({
      ...tree,
      'src/app/services/.helpai.md': '# già documentata\n',
    });
    const plan = await planInit(root);
    expect(plan.map((p) => p.folderRel)).not.toContain('src/app/services');
  });

  it('per ogni cartella elenca come figli solo le sottocartelle con contenuto', async () => {
    const root = fixture(tree);
    const plan = await planInit(root);
    const app = plan.find((p) => p.folderRel === 'src/app')!;
    expect(app.childSpecs).toEqual(['src/app/models', 'src/app/pages', 'src/app/services']);
    const root0 = plan.find((p) => p.folderRel === '')!;
    expect(root0.childSpecs).toEqual(['src']);
  });

  it('restituisce piano vuoto se tutte le cartelle hanno uno spec', async () => {
    const root = fixture({ 'a/a.ts': 'x\n', 'a/.helpai.md': '# a\n', '.helpai.md': '# radice\n' });
    expect(await planInit(root)).toEqual([]);
  });
});

describe('createEmptySpec', () => {
  it('crea uno spec con link Markdown relativi ai figli, parsabili dal parser', async () => {
    const root = fixture(tree);
    const plan = await planInit(root);
    const pages = plan.find((p) => p.folderRel === 'src/app/pages')!;
    // pages/.helpai.md non esiste: lo creiamo come farebbe initProject
    await createEmptySpec(root, pages);
    const text = readFileSync(path.join(root, 'src/app/pages/.helpai.md'), 'utf8');
    const links = extractSpecLinks(text).map((l) => l.target);
    expect(links).toEqual(['./songs/.helpai.md']);
    expect(text).toContain('[songs](./songs/.helpai.md)');
  });

  it('non sovrascrive uno spec già esistente', async () => {
    const root = fixture({ 'a/a.ts': 'x\n', 'a/.helpai.md': 'ORIGINALE\n' });
    await expect(
      createEmptySpec(root, { folderRel: 'a', specRel: 'a/.helpai.md', childSpecs: [] }),
    ).rejects.toThrow();
    expect(readFileSync(path.join(root, 'a/.helpai.md'), 'utf8')).toBe('ORIGINALE\n');
  });
});

describe('initProject', () => {
  it('crea tutti gli spec e li documenta in ordine figli→padri', async () => {
    const root = fixture(tree);
    const seen: string[] = [];
    // Il runner passa la root come cwd: la cartella target si ricava dallo spec nel prompt.
    const harness: JsonHarness = new JsonHarness(() => {
      const prompt = harness.prompts[harness.prompts.length - 1]!;
      const m = prompt.match(/Spec da riscrivere: (\S+)/);
      const specRel = m ? m[1]! : '';
      const folder = path.posix.dirname(specRel);
      const rel = folder === '.' ? '' : folder;
      seen.push(rel || '.');
      // Un harness reale riscrive il documento mantenendo i link ai figli già presenti.
      const current = readFileSync(path.join(root, specRel), 'utf8');
      writeFileSync(path.join(root, specRel), `${current.trimEnd()}\n\nDoc.\n`);
    });
    const res = await initProject(root, { mode: 'yolo', harness, contract: 'files' });
    expect(res.created.length).toBe(8);
    expect(res.documented.length).toBe(8);
    // ordine: ogni cartella arriva dopo i suoi figli
    const idx = (p: string) => seen.indexOf(p);
    expect(idx('src/app/models/song')).toBeLessThan(idx('src/app/models'));
    expect(idx('src/app/models')).toBeLessThan(idx('src/app'));
    expect(idx('src/app')).toBeLessThan(idx('src'));
    expect(idx('src')).toBeLessThan(idx('.'));
    for (const rel of res.created) expect(existsSync(path.join(root, rel))).toBe(true);
  });

  it('riesegue senza creare nulla se il progetto è già inizializzato', async () => {
    const root = fixture(tree);
    const harness = new JsonHarness((cwd) => {
      writeFileSync(path.join(cwd, '.helpai.md'), '# doc\n');
    });
    await initProject(root, { mode: 'yolo', harness, contract: 'files' });
    const second = await initProject(root, { mode: 'yolo', harness, contract: 'files' });
    expect(second.created).toEqual([]);
    expect(second.documented).toEqual([]);
  });

  it('notifica il progresso per ogni cartella', async () => {
    const root = fixture({ 'a/a.ts': 'x\n', 'b.ts': 'y\n' });
    const progress: string[] = [];
    const harness = new JsonHarness((cwd) => {
      writeFileSync(path.join(cwd, '.helpai.md'), '# doc\n');
    });
    await initProject(root, {
      mode: 'yolo',
      harness,
      contract: 'files',
      onProgress: (e, i, n) => progress.push(`${i + 1}/${n} ${e.specRel}`),
    });
    expect(progress).toEqual(['1/2 a/.helpai.md', '2/2 .helpai.md']);
  });
});
