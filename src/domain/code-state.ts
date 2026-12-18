import { canonicalDigest, type CodeState } from './execution-contract.js';

/**
 * Content digest of one repository code state. Both the execution adapter and
 * pure domain receivers use this exact formula, so persisted digests remain
 * comparable without importing a service module from the domain layer.
 */
export function codeStateInputDigest(state: Omit<CodeState, 'inputDigest'>): string {
  return canonicalDigest({
    repo: state.repo, worktreeDir: state.worktreeDir, branch: state.branch,
    inputs: state.inputs, inputCoverage: state.inputCoverage,
  });
}
