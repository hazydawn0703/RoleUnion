// This version-level check is shared by the decision gate and the Workspace.
// A past result says nothing about current model availability.
export function boundaryStatus(review) {
  const scope = review?.scope;
  if (review && (!Array.isArray(review.blockers) || !review.blockers.every(item => typeof item === 'string' && item.trim()))) return 'invalid';
  if (scope == null) return 'missing';
  const { round, open, closed, changes, decisions, suggestions, followUps } = scope;
  const { blockers, recommendations } = review;
  const nonempty = value => typeof value === 'string' && !!value.trim();
  if (!Number.isSafeInteger(round) || round < 1 ||
      ![open, closed, changes, decisions, suggestions, followUps, blockers, recommendations].every(Array.isArray) ||
      ![scope.added,scope.reopened,scope.resolved].every(n => Number.isSafeInteger(n) && n >= 0) ||
      open.length !== blockers.length || recommendations.length !== blockers.length ||
      !changes.every(nonempty)) return 'invalid';
  const issues = [...open,...closed];
  const ids = new Set(issues.map(item => item?.id));
  if (ids.size !== issues.length || issues.some((item, i) => !ids.has('R' + (i + 1)) || !nonempty(item?.problem)) ||
      !open.every((item,i) => item.problem === blockers[i] && Number.isSafeInteger(item.rounds) && item.rounds > 0 &&
        nonempty(item.reason) && nonempty(recommendations[i]?.recommendation) && typeof recommendations[i].decision === 'string') ||
      ![...closed,...suggestions,...followUps].every(item => nonempty(item?.problem) && nonempty(item.reason)) ||
      !decisions.every(d => ids.has(d?.id) && nonempty(d.problem) && nonempty(d.answer)) ||
      new Set(decisions.map(d => d.id)).size !== decisions.length) return 'invalid';
  return 'verified';
}
