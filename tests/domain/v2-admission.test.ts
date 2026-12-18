import { describe, expect, it } from 'vitest';
import { decideV2Admission } from '../../src/domain/execution-contract-version.js';
import {
  acceptanceAdmission,
  admissionContext,
  createV2AdmissionContext,
  readinessAdmission,
} from '../helpers/v2-admission-fixture.js';

describe('execution-contract-v2 new-chain admission', () => {
  it('defaults closed and rejects even a complete trusted acceptance fact', () => {
    expect(decideV2Admission(admissionContext({
      acceptance: acceptanceAdmission(),
      expectedRepoDir: '/repo',
      expectedPolicyDigest: 'a'.repeat(64),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
    }))).toEqual({
      ok: false,
      kind: 'technical-fault',
      code: 'execution-contract-v2-closed',
    });
  });

  it('acceptance admits only the exact owner, repo, request and artifact', () => {
    const context = admissionContext({
      mode: 'acceptance',
      acceptance: acceptanceAdmission(),
      expectedRepoDir: '/repo',
      expectedPolicyDigest: 'a'.repeat(64),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
    });
    expect(decideV2Admission(context)).toEqual({ ok: true, mode: 'acceptance' });

    for (const acceptance of [
      null,
      acceptanceAdmission({ sessionId: 'other-session' }),
      acceptanceAdmission({ repoDir: '/other' }),
      acceptanceAdmission({ policyDigest: 'c'.repeat(64) }),
      acceptanceAdmission({ approvalDigest: 'c'.repeat(64) }),
      acceptanceAdmission({ approvalDigest: 'short' }),
    ]) {
      expect(decideV2Admission(createV2AdmissionContext({ ...context, acceptance: acceptance as never })))
        .toMatchObject({ ok: false, kind: 'technical-fault' });
    }
  });

  it('accepts a repo inside the bound workspace and rejects an unrelated one', () => {
    const child = admissionContext({
      mode: 'acceptance',
      acceptance: acceptanceAdmission({ repoDir: '/ws/repo', workspaceDir: '/ws' }),
      expectedRepoDir: '/ws/repo',
      expectedPolicyDigest: 'a'.repeat(64),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
    });
    expect(decideV2Admission(child)).toEqual({ ok: true, mode: 'acceptance' });

    const unrelated = admissionContext({
      mode: 'acceptance',
      acceptance: acceptanceAdmission({ repoDir: '/ws/repo', workspaceDir: '/elsewhere' }),
      expectedRepoDir: '/ws/repo',
      expectedPolicyDigest: 'a'.repeat(64),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
    });
    expect(decideV2Admission(unrelated)).toMatchObject({ ok: false, kind: 'technical-fault' });
  });

  it('open admits only matching current artifact readiness with no missing capability', () => {
    const context = admissionContext({
      mode: 'open',
      readiness: readinessAdmission(),
      expectedPolicyDigest: 'a'.repeat(64),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
    });
    expect(decideV2Admission(context)).toEqual({ ok: true, mode: 'open' });

    for (const readiness of [
      null,
      readinessAdmission({ currentArtifactDigest: 'd'.repeat(64) }),
      readinessAdmission({ complete: false }),
      readinessAdmission({ missingCapabilities: ['publication'] }),
    ]) {
      expect(decideV2Admission(createV2AdmissionContext({ ...context, readiness: readiness as never })))
        .toMatchObject({ ok: false, kind: 'technical-fault' });
    }
  });

  it('rejects unknown modes instead of falling back to legacy', () => {
    expect(() => createV2AdmissionContext(admissionContext({ mode: 'auto' as never })))
      .toThrow(/unsupported execution-contract-v2 admission mode/);
  });
});
