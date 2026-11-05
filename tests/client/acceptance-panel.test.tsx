// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AcceptancePanel } from '../../client/AcceptancePanel.js';
import type { ChainAcceptanceView } from '../../client/workflow-model.js';

function acceptanceView(): ChainAcceptanceView {
  return {
    round: 1,
    candidateDigest: 'candidate-one',
    finalDTaskId: 'delivery-one',
    dtReviewTaskId: 'review-one',
    scenarios: [
      { ref: 'S-1', expected: 'First behavior', operation: 'Check first', mandatory: true, status: 'passed' },
      { ref: 'S-2', expected: 'Second behavior', operation: 'Check second', mandatory: true, status: 'failed' },
      { ref: 'S-3', expected: 'Third behavior', operation: 'Check third', mandatory: true, status: 'unverifiable' },
      { ref: 'S-4', expected: 'Fourth behavior', operation: 'Check fourth', mandatory: true, status: 'pending' },
    ],
    batches: [],
    draft: { notes: [], issues: [] },
    accepted: null,
  };
}

describe('AcceptancePanel', () => {
  it('restores same-candidate discussion and unsubmitted issue batch after remount', () => {
    const view = acceptanceView();
    view.draft = {
      notes: ['discussion saved'],
      issues: [{ ref: 'S-2', detail: 'The second behavior fails' }],
    };
    const { unmount } = render(<AcceptancePanel view={view} onSaveDraft={async () => {}} />);
    expect((screen.getByLabelText('讨论（只保存草稿，不算通过）') as HTMLTextAreaElement).value)
      .toBe('discussion saved');
    expect(screen.getByText('The second behavior fails')).toBeTruthy();
    unmount();
  });

  it('restores the per-scenario choices and preserves them when saving discussion', async () => {
    const onSaveDraft = vi.fn(async () => {});
    render(<AcceptancePanel view={acceptanceView()} onSaveDraft={onSaveDraft} />);

    expect((screen.getByLabelText('S-1') as HTMLSelectElement).value).toBe('passed');
    expect((screen.getByLabelText('S-2') as HTMLSelectElement).value).toBe('failed');
    expect((screen.getByLabelText('S-3') as HTMLSelectElement).value).toBe('unverifiable');
    expect((screen.getByLabelText('S-4') as HTMLSelectElement).value).toBe('pending');
    fireEvent.change(screen.getByLabelText('S-4'), { target: { value: 'passed' } });
    fireEvent.change(screen.getByLabelText('讨论（只保存草稿，不算通过）'), { target: { value: '需要进一步确认' } });
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith('需要进一步确认', [
      { ref: 'S-1', status: 'passed' },
      { ref: 'S-2', status: 'failed' },
      { ref: 'S-3', status: 'unverifiable' },
      { ref: 'S-4', status: 'passed' },
    ], []));
  });

  it('saves changed and unchanged scenario choices together, including deferred items', async () => {
    const onSaveDraft = vi.fn(async () => {});
    render(<AcceptancePanel view={acceptanceView()} onSaveDraft={onSaveDraft} />);

    fireEvent.change(screen.getByLabelText('S-2'), { target: { value: 'passed' } });
    fireEvent.change(screen.getByLabelText('S-3'), { target: { value: 'pending' } });
    fireEvent.change(screen.getByLabelText('S-4'), { target: { value: 'failed' } });
    fireEvent.click(screen.getByRole('button', { name: '保存逐项记录（只保存草稿，不算通过）' }));

    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith('', [
      { ref: 'S-1', status: 'passed' },
      { ref: 'S-2', status: 'passed' },
      { ref: 'S-3', status: 'pending' },
      { ref: 'S-4', status: 'failed' },
    ], []));
  });

  it('does not enable acceptance while a mandatory scenario is deferred or unverifiable', () => {
    const view = acceptanceView();
    view.scenarios = view.scenarios.map(scenario => ({ ...scenario, status: 'passed' }));
    const onAccept = vi.fn(async () => {});
    render(<AcceptancePanel view={view} onAccept={onAccept} />);

    for (const ref of ['S-1', 'S-2', 'S-3']) {
      fireEvent.change(screen.getByLabelText(ref), { target: { value: 'passed' } });
    }
    const accept = screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('S-4'), { target: { value: 'unverifiable' } });
    expect(accept.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('S-4'), { target: { value: 'pending' } });
    expect(accept.disabled).toBe(true);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('S-4'), { target: { value: 'passed' } });
    expect(accept.disabled).toBe(false);
  });

  it('submits restored passed choices only after the operator selects acceptance', async () => {
    const view = acceptanceView();
    view.scenarios = view.scenarios.map(scenario => ({ ...scenario, status: 'passed' }));
    const onAccept = vi.fn(async () => {});
    render(<AcceptancePanel view={view} onAccept={onAccept} />);

    const accept = screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement;
    expect(accept.disabled).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(accept);
    await waitFor(() => expect(onAccept).toHaveBeenCalledWith([
      { ref: 'S-1', status: 'passed' },
      { ref: 'S-2', status: 'passed' },
      { ref: 'S-3', status: 'passed' },
      { ref: 'S-4', status: 'passed' },
    ]));
  });

  it('submits choices made from initially pending scenarios when the operator accepts', async () => {
    const view = acceptanceView();
    view.scenarios = view.scenarios.map(scenario => ({ ...scenario, status: 'pending' }));
    const onAccept = vi.fn(async () => {});
    render(<AcceptancePanel view={view} onAccept={onAccept} />);

    const accept = screen.getByRole('button', { name: '全部必验通过' }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    for (const ref of ['S-1', 'S-2', 'S-3', 'S-4']) {
      fireEvent.change(screen.getByLabelText(ref), { target: { value: 'passed' } });
    }
    expect(accept.disabled).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(accept);
    await waitFor(() => expect(onAccept).toHaveBeenCalledWith([
      { ref: 'S-1', status: 'passed' },
      { ref: 'S-2', status: 'passed' },
      { ref: 'S-3', status: 'passed' },
      { ref: 'S-4', status: 'passed' },
    ]));
  });

  it('collects multiple issues before submitting a single batch', async () => {
    const onSubmitIssues = vi.fn(async () => {});
    render(<AcceptancePanel view={acceptanceView()} onSubmitIssues={onSubmitIssues} />);

    fireEvent.change(screen.getByLabelText('问题场景'), { target: { value: 'S-1' } });
    fireEvent.change(screen.getByLabelText('问题说明'), { target: { value: 'First issue' } });
    fireEvent.click(screen.getByRole('button', { name: '加入这一批' }));
    fireEvent.change(screen.getByLabelText('问题场景'), { target: { value: 'S-2' } });
    fireEvent.change(screen.getByLabelText('问题说明'), { target: { value: 'Second issue' } });
    fireEvent.click(screen.getByRole('button', { name: '加入这一批' }));

    expect(onSubmitIssues).not.toHaveBeenCalled();
    expect(screen.getByText(/这一批 2 个问题/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '提交这一批问题' }));
    await waitFor(() => expect(onSubmitIssues).toHaveBeenCalledTimes(1));
    expect(onSubmitIssues).toHaveBeenCalledWith([
      { ref: 'S-1', detail: 'First issue' },
      { ref: 'S-2', detail: 'Second issue' },
    ]);
  });

  it('does not carry unsaved choices or issues to a different candidate', () => {
    const first = acceptanceView();
    const { rerender } = render(<AcceptancePanel view={first} onSubmitIssues={async () => {}} />);
    fireEvent.change(screen.getByLabelText('S-4'), { target: { value: 'passed' } });
    fireEvent.change(screen.getByLabelText('问题场景'), { target: { value: 'S-1' } });
    fireEvent.change(screen.getByLabelText('问题说明'), { target: { value: 'Old candidate issue' } });
    fireEvent.click(screen.getByRole('button', { name: '加入这一批' }));

    const next: ChainAcceptanceView = {
      ...first,
      round: 2,
      candidateDigest: 'candidate-two',
      scenarios: first.scenarios.map(scenario => ({ ...scenario, status: 'pending' })),
    };
    rerender(<AcceptancePanel view={next} onSubmitIssues={async () => {}} />);

    expect((screen.getByLabelText('S-4') as HTMLSelectElement).value).toBe('pending');
    expect(screen.queryByText('Old candidate issue')).toBeNull();
  });
});
