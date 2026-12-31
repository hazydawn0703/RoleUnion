import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, ''));
}

function waitSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function replaceFileWithRetry(tempPath, filePath) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tempPath, filePath);
      return;
    } catch (e) {
      lastError = e;
      if (!['EACCES', 'EBUSY', 'EPERM'].includes(e.code) || attempt === 4) throw e;
      waitSync(25 * (attempt + 1));
    }
  }
  throw lastError;
}

export class FileStorage {
  constructor(baseDir = '.roleunion-data') {
    this.baseDir = baseDir;
  }

  workspaceDir(workspace_id) {
    if (!workspace_id) throw new Error('workspace_id is required');
    return join(this.baseDir, 'workspaces', workspace_id);
  }

  workspaces() {
    const file = join(this.baseDir, 'workspaces.json');
    return existsSync(file) ? readJsonFile(file) : [];
  }

  saveWorkspace(workspace) {
    const others = this.workspaces().filter(item => item.id !== workspace.id);
    this.atomicWrite(join(this.baseDir, 'workspaces.json'), [...others, workspace]);
  }

  projectsDir(workspace_id) {
    return join(this.workspaceDir(workspace_id), 'projects');
  }

  projectFile(workspace_id, project_id) {
    return join(this.projectsDir(workspace_id), `${project_id}.json`);
  }

  atomicWrite(filePath, data) {
    mkdirSync(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      writeFileSync(tempPath, JSON.stringify(data, null, 2));
      replaceFileWithRetry(tempPath, filePath);
    } catch (e) {
      try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch {}
      const err = new Error(e.message || 'Storage write failed');
      err.code = 'STORAGE_WRITE_FAILED';
      throw err;
    }
  }

  listProjects(workspace_id) {
    const dir = this.projectsDir(workspace_id);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        try { return readJsonFile(join(dir, name)); } catch (e) { const err = new Error('Storage object corrupted'); err.code = 'STORAGE_OBJECT_CORRUPTED'; throw err; }
      });
  }

  getProject(workspace_id, project_id) {
    const file = this.projectFile(workspace_id, project_id);
    if (!existsSync(file)) return null;
    try { return readJsonFile(file); } catch (e) { const err = new Error('Storage object corrupted'); err.code = 'STORAGE_OBJECT_CORRUPTED'; throw err; }
  }

  saveProject(workspace_id, project) {
    if (project.workspace_id !== workspace_id) throw new Error('workspace_id mismatch');
    this.atomicWrite(this.projectFile(workspace_id, project.id), project);
    return project;
  }

  numberLedger(scope) {
    const key = createHash('sha256').update(scope).digest('hex');
    const file = join(this.baseDir, 'requirement-numbers', key + '.json');
    const ledger = existsSync(file) ? readJsonFile(file) : { counters: {}, reservations: {} };
    return { file, ledger };
  }

  bindRequirementNumbers(scope, entries) {
    const { file, ledger } = this.numberLedger(scope);
    const taken = new Set(Object.values(ledger.reservations).map(r => r.month + '-' + r.serial));
    for (const { prdId, month, serial } of entries) {
      const previous = ledger.reservations[prdId];
      if (previous?.month === month && previous.serial === serial) continue;
      const key = month + '-' + serial;
      if (previous || taken.has(key)) return false;
      taken.add(key);
      ledger.reservations[prdId] = { month, serial };
      ledger.counters[month] = Math.max(ledger.counters[month] ?? 0, serial);
    }
    this.atomicWrite(file, ledger);
    return true;
  }

  // Single-instance storage. Reserve before saving the decision so a failed save can
  // reclaim the same serial on retry and deleting a project never frees a number.
  reserveRequirementNumber(scope, draftId, month, minimum) {
    const { file, ledger } = this.numberLedger(scope);
    if (Object.hasOwn(ledger.reservations, draftId)) return ledger.reservations[draftId];
    const serial = Math.max(ledger.counters[month] ?? 0, minimum) + 1;
    if (!Number.isSafeInteger(serial)) throw new RangeError('需求编号序列异常。');
    ledger.counters[month] = serial;
    ledger.reservations[draftId] = { month, serial };
    this.atomicWrite(file, ledger);
    return ledger.reservations[draftId];
  }
}
