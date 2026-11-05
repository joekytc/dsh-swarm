// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AcceptancePanel } from '../../client/AcceptancePanel.js';
import type { ChainAcceptanceView } from '../../client/workflow-model.js';

function view(): ChainAcceptanceView {
  return {
    round: 1,
    candidateDigest: 'candidate-one',
    finalDTaskId: 'delivery-one',
    dtReviewTaskId: 'review-one',
    scenarios: [
      { ref: 'S-1', expected: 'First behavior', operation: 'Check first', mandatory: true, status: 'passed' },
      { ref: 'S-2', expected: 'Second behavior', operation: 'Check second', mandatory: false, status: 'passed' },
    ],
    batches: [],
    draft: { notes: [], issues: [] },
    accepted: null,
  };
}

function enterIssue(ref: string, detail: string): void {
  fireEvent.change(screen.getByLabelText('问题场景'), { target: { value: ref } });
  fireEvent.change(screen.getByLabelText('问题说明'), { target: { value: detail } });
}

describe('AcceptancePanel issue guards', () => {
  it('prevents accepting while a collected issue is unresolved', () => {
    const onAccept = vi.fn(async () => {});
    render(<AcceptancePanel view={view()} onAccept={onAccept} onSubmitIssues={async () => {}} />);

    const accept = screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement;
    expect(accept.disabled).toBe(false);
    enterIssue('S-1', 'Observed wrong result');
    fireEvent.click(screen.getByRole('button', { name: '加入这一批' }));

    expect(accept.disabled).toBe(true);
    fireEvent.click(accept);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '移除' }));
    expect(accept.disabled).toBe(false);
  });

  it('prevents accepting a failed optional scenario', () => {
    const candidate = view();
    candidate.scenarios[1]!.status = 'failed';
    render(<AcceptancePanel view={candidate} onAccept={async () => {}} />);

    expect((screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('S-2'), { target: { value: 'pending' } });
    expect((screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('waits for the issue being edited before submitting the whole batch', async () => {
    const onSubmitIssues = vi.fn(async () => {});
    render(<AcceptancePanel view={view()} onAccept={async () => {}} onSubmitIssues={onSubmitIssues} />);

    enterIssue('S-1', 'First issue');
    fireEvent.click(screen.getByRole('button', { name: '加入这一批' }));
    enterIssue('S-2', 'Second issue');
    const submit = screen.getByRole('button', { name: '提交这一批问题' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(onSubmitIssues).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '加入这一批' }));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(onSubmitIssues).toHaveBeenCalledWith([
      { ref: 'S-1', detail: 'First issue' },
      { ref: 'S-2', detail: 'Second issue' },
    ]));
  });

  it('prevents accepting while an issue is being entered', () => {
    render(<AcceptancePanel view={view()} onAccept={async () => {}} onSubmitIssues={async () => {}} />);

    enterIssue('S-1', 'Draft issue');
    expect((screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    { round: 1, candidateDigest: 'candidate-two' },
    { round: 2, candidateDigest: 'candidate-old' },
  ])('does not apply an acceptance from another candidate: %o', (accepted) => {
    const candidate = view();
    candidate.round = 2;
    candidate.candidateDigest = 'candidate-two';
    candidate.accepted = { ...accepted, acceptedAt: 123 };
    render(<AcceptancePanel view={candidate} onAccept={async () => {}} />);

    expect(screen.queryByText(/已接受（候选/)).toBeNull();
    expect((screen.getByLabelText('S-1') as HTMLSelectElement).value).toBe('pending');
    expect((screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
