import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const specificationPath = /^RoleUnion\/specs\/[a-z0-9][a-z0-9-]*\.md$/;

export function validateSpecification(markdown) {
  if (!/^#\s+\S/m.test(markdown) || !/^##\s+行为\s*$/m.test(markdown) || !/^##\s+验收场景\s*$/m.test(markdown)) {
    throw new Error('规格需要标题、行为和验收场景。');
  }
  for (const section of ['行为', '验收场景']) {
    const content = markdown.split(new RegExp('^##\\s+' + section + '\\s*$', 'm'))[1].split(/^#{1,2} /m)[0];
    if (!content.trim()) throw new Error('规格章节缺少正文。');
  }
}

export function validateChange(change) {
  if (!change || typeof change !== 'object' || !Array.isArray(change.specs) || !change.specs.length
    || change.specs.some(path => typeof path !== 'string' || !specificationPath.test(path))
    || !Array.isArray(change.tasks) || !change.tasks.length
    || change.tasks.some(task => typeof task?.description !== 'string' || !task.description.trim() || task.done !== true)
    || typeof change.design !== 'string' || !change.design.trim()
    || typeof change.approvedAcceptance !== 'string' || !change.approvedAcceptance.trim()
    || typeof change.approvedAcceptanceEvidence !== 'string' || !change.approvedAcceptanceEvidence.trim()
    || !Array.isArray(change.scenarios) || !change.scenarios.length
    || !Array.isArray(change.acceptance) || change.acceptance.length !== change.scenarios.length
    || change.acceptance.some((item, index) => typeof item?.scenario !== 'string' || !item.scenario.trim()
      || item.scenario !== change.scenarios[index]?.scenario || item.expectedResult !== change.scenarios[index]?.expectedResult
      || typeof item.expectedResult !== 'string' || !item.expectedResult.trim()
      || typeof item.evidence !== 'string' || !item.evidence.trim())) {
    throw new Error('工程变更需要规格、设计、已完成任务和逐项验收证据。');
  }
  const seenPaths = new Set();
  for (const path of change.specs) {
    if (seenPaths.has(path)) throw new Error('规格路径重复：' + path);
    seenPaths.add(path);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const file = process.argv[2];
  if (!file) throw new Error('用法：node RoleUnion/validate.mjs RoleUnion/changes/<变更 ID>/change.json');
  const change = JSON.parse(readFileSync(file, 'utf8'));
  validateChange(change);
  for (const path of change.specs) validateSpecification(readFileSync(path, 'utf8'));
  console.log('RoleUnion 规格与变更校验通过');
}
