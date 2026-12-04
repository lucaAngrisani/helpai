import path from 'node:path';
import { analyzeProject, defaultReadSpec } from './analyze.js';
import { buildContext } from './context.js';
import { defaultResolver } from './resolver.js';
import { computeFingerprint, loadState, statusOf, type ProjectState } from './state.js';
import type { SpecStatus } from './state.js';
import type { AnalysisResult, ValidationError } from './types.js';

export interface SpecStatusEntry {
  /** Percorso relativo alla root, con '/' come separatore. */
  specRel: string;
  status: SpecStatus;
}

export interface ProjectStatus {
  analysis: AnalysisResult;
  state: ProjectState;
  specs: SpecStatusEntry[];
  counts: Record<SpecStatus, number> & { total: number };
  errors: ValidationError[];
}

/**
 * Stato di ogni spec del progetto, calcolato come nella Web UI (GET /api/project).
 * Fonte unica: il server e `helpai check` usano questa funzione.
 */
export async function projectStatus(rootPath: string): Promise<ProjectStatus> {
  const readSpec = defaultReadSpec(defaultResolver);
  const analysis = await analyzeProject(rootPath, { readSpec });
  const state = await loadState(rootPath);
  const specs: SpecStatusEntry[] = [];
  for (const s of analysis.specs) {
    const specPath = s.specPath;
    const ctx = await buildContext(rootPath, analysis.graph, specPath, readSpec);
    const blocking = analysis.errors.some((e) => e.paths.includes(specPath));
    const specRel = path.relative(rootPath, specPath).split(path.sep).join('/');
    specs.push({
      specRel,
      status: statusOf(state, specRel, computeFingerprint(ctx), blocking),
    });
  }
  const counts = { total: specs.length, synced: 0, stale: 0, error: 0, never: 0 };
  for (const s of specs) counts[s.status]++;
  return { analysis, state, specs, counts, errors: analysis.errors };
}
