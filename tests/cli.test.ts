import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { runCli, parseArgs, type CliDeps } from '../src/cli/main.js';
import type { CodingHarness, HarnessRunOptions, HarnessRunResult } from '../src/harness/adapters.js';

/** Harness di test per il contratto `files` (code→spec): applica l'edit e risponde con la proposta JSON. */
class JsonHarness implements CodingHarness {
  readonly name = 'json-mock';
  readonly prompts: string[] = [];
  constructor(private readonly edit: (cwd: string) => void) {}
  async run(prompt: string, opts: HarnessRunOptions): Promise<HarnessRunResult> {
    this.prompts.push(prompt);
    this.edit(opts.cwd);
    const specText = readFileSync(path.join(opts.cwd, '.helpai.md'), 'utf8');
    return { exitCode: 0, output: '```json\n' + JSON.stringify({ files: { '.helpai.md': specText } }) + '\n```' };
  }
}

function tmp(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function projectFixture(): string {
  const root = tmp('helpai-cli-proj-');
  const files: Record<string, string> = {
    'src/app/services/svc.ts': 'export const s = 1;\n',
    'src/app/pages/page.ts': 'export class P {}\n',
    'README.md': 'root\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  return root;
}

interface Harness {
  deps: CliDeps;
  out: string[];
  err: string[];
  dataDir: string;
  harness: CodingHarness;
  confirmAnswers: boolean[];
}

function makeDeps(opts: { cwd?: string; harness?: CodingHarness; confirm?: boolean } = {}): Harness {
  const dataDir = tmp('helpai-cli-data-');
  const out: string[] = [];
  const err: string[] = [];
  const confirmAnswers: boolean[] = [];
  const harness =
    opts.harness ??
    new JsonHarness((cwd) => {
      writeFileSync(path.join(cwd, '.helpai.md'), '# doc\n');
    });
  const deps: CliDeps = {
    cwd: opts.cwd ?? process.cwd(),
    dataDir,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    confirm: async () => {
      const a = opts.confirm ?? false;
      confirmAnswers.push(a);
      return a;
    },
    approve: async () => true,
    isTTY: false,
    harness,
  };
  return { deps, out, err, dataDir, harness, confirmAnswers };
}

describe('parseArgs', () => {
  it('riconosce init con opzioni', () => {
    expect(parseArgs(['init'])).toEqual({ kind: 'init', mode: 'yolo', yes: false });
    expect(parseArgs(['init', '--yes'])).toEqual({ kind: 'init', mode: 'yolo', yes: true });
    expect(parseArgs(['init', '--ctrl', '-y'])).toEqual({ kind: 'init', mode: 'ctrl', yes: true });
  });

  it('rifiuta opzioni sconosciute su init', () => {
    const r = parseArgs(['init', '--bogus']);
    expect(r.kind).toBe('help');
    if (r.kind === 'help') expect(r.error).toContain('--bogus');
  });

  it('senza argomenti mostra help senza errore', () => {
    const r = parseArgs([]);
    expect(r.kind).toBe('help');
    if (r.kind === 'help') expect(r.error).toBeUndefined();
  });
});

describe('CLI config', () => {
  let h: Harness;
  beforeEach(() => {
    h = makeDeps();
  });

  it('config show senza configurazione dice non configurato', async () => {
    const code = await runCli(['config', 'show'], h.deps);
    expect(code).toBe(0);
    expect(h.out.join('\n')).toMatch(/non configurato/i);
  });

  it('config root accetta un percorso esistente e lo salva assoluto', async () => {
    const proj = projectFixture();
    const code = await runCli(['config', 'root', proj], h.deps);
    expect(code).toBe(0);
    const saved = JSON.parse(readFileSync(path.join(h.dataDir, 'config.json'), 'utf8'));
    expect(saved.rootPath).toBe(path.resolve(proj));
  });

  it('config root rifiuta un percorso inesistente senza toccare la config', async () => {
    const code = await runCli(['config', 'root', '/questo/percorso/non/esiste/xyz'], h.deps);
    expect(code).not.toBe(0);
    expect(existsSync(path.join(h.dataDir, 'config.json'))).toBe(false);
  });

  it('config harness salva il comando e azzera il test precedente', async () => {
    await runCli(['config', 'harness', 'echo', '{prompt}'], h.deps);
    const saved = JSON.parse(readFileSync(path.join(h.dataDir, 'config.json'), 'utf8'));
    expect(saved.harnessCommand).toBe('echo {prompt}');
    expect(saved.harnessTestedOk).toBe(false);
  });
});

describe('CLI init', () => {
  it('senza rootPath configurato si ferma con errore', async () => {
    const h = makeDeps();
    const code = await runCli(['init', '--yes'], h.deps);
    expect(code).toBe(1);
    expect(h.err.join('\n')).toMatch(/rootPath/);
  });

  it('senza harness verificato si ferma con errore (nessun harness iniettato)', async () => {
    const h = makeDeps();
    const proj = projectFixture();
    await runCli(['config', 'root', proj], h.deps);
    // rimuovo l'harness iniettato per testare il gate reale
    const noHarness: CliDeps = { ...h.deps, harness: undefined };
    const code = await runCli(['init', '--yes'], noHarness);
    expect(code).toBe(1);
    expect(h.err.join('\n')).toMatch(/harness non verificato/);
  });

  it('con --yes documenta tutte le cartelle senza chiedere conferma', async () => {
    const h = makeDeps();
    const proj = projectFixture();
    await runCli(['config', 'root', proj], h.deps);
    const code = await runCli(['init', '--yes'], h.deps);
    expect(code).toBe(0);
    expect(h.confirmAnswers).toEqual([]);
    for (const rel of ['src/app/services/.helpai.md', 'src/app/pages/.helpai.md', '.helpai.md']) {
      expect(existsSync(path.join(proj, rel))).toBe(true);
    }
  });

  it('senza --yes chiede conferma e se il utente rifiuta non crea nulla', async () => {
    const h = makeDeps({ confirm: false });
    const proj = projectFixture();
    await runCli(['config', 'root', proj], h.deps);
    const code = await runCli(['init'], h.deps);
    expect(code).toBe(0);
    expect(h.confirmAnswers).toEqual([false]);
    expect(existsSync(path.join(proj, '.helpai.md'))).toBe(false);
    expect(h.out.join('\n')).toMatch(/annullato/);
  });

  it('se il progetto è già documentato non fa nulla e non chiede', async () => {
    const h = makeDeps();
    const proj = projectFixture();
    await runCli(['config', 'root', proj], h.deps);
    await runCli(['init', '--yes'], h.deps);
    const before = h.confirmAnswers.length;
    const code = await runCli(['init'], h.deps);
    expect(code).toBe(0);
    expect(h.confirmAnswers.length).toBe(before);
    expect(h.out.join('\n')).toMatch(/nessuna cartella/);
  });
});

describe('CLI check', () => {
  it('parseArgs riconosce check e --strict', () => {
    expect(parseArgs(['check'])).toEqual({ kind: 'check', strict: false });
    expect(parseArgs(['check', '--strict'])).toEqual({ kind: 'check', strict: true });
    expect(parseArgs(['check', '--bogus']).kind).toBe('help');
  });

  it('senza rootPath esce con 1', async () => {
    const h = makeDeps();
    expect(await runCli(['check'], h.deps)).toBe(1);
    expect(h.err.join('\n')).toMatch(/rootPath/);
  });

  it('spec mai allineate: ok senza --strict, fallisce con --strict', async () => {
    const h = makeDeps();
    const proj = projectFixture();
    mkdirSync(path.join(proj, 'src/app'), { recursive: true });
    writeFileSync(path.join(proj, 'src/app/.helpai.md'), '# app\n');
    await runCli(['config', 'root', proj], h.deps);
    expect(await runCli(['check'], h.deps)).toBe(0);
    expect(await runCli(['check', '--strict'], h.deps)).toBe(1);
    expect(h.out.join('\n')).toMatch(/never\s+src\/app\/\.helpai\.md/);
  });

  it('spec modificata dopo un run (stale) fa fallire check', async () => {
    const h = makeDeps();
    const proj = projectFixture();
    await runCli(['config', 'root', proj], h.deps);
    await runCli(['init', '--yes'], h.deps);
    // dopo init la stato registra i fingerprint: modifico il codice e check deve segnalare stale
    writeFileSync(path.join(proj, 'src/app/pages/page.ts'), 'export class P { x = 1 }\n');
    h.out.length = 0;
    expect(await runCli(['check'], h.deps)).toBe(1);
    expect(h.out.join('\n')).toMatch(/stale/);
  });
});
