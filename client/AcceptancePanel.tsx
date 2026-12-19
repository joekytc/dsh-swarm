import { useState } from 'react';
import type { ChainAcceptanceView } from './workflow-model.js';

const STATUS_LABEL: Record<ChainAcceptanceView['scenarios'][number]['status'], string> = {
  pending: '待验',
  passed: '通过',
  failed: '问题',
  unverifiable: '暂无法验证',
};

/**
 * Task 8A: the chain-level human acceptance step.
 *
 * It sits between DT and W3. The panel shows the candidate version, the
 * round, the per-scenario result and the submitted issue batches. Drafts and
 * discussion text never appear as a result, and the panel never presents the
 * step as a blocked DT or as a new AI role.
 */
type AcceptancePanelProps = {
  view: ChainAcceptanceView;
  /** Save the discussion notes and the per-scenario judgement as a draft. */
  onSaveDraft?(notes: string, results: { ref: string; status: string }[], issues: { ref: string; detail: string }[]): Promise<void>;
  /** Submit one explicit batch of problems (creates one rework card set). */
  onSubmitIssues?(issues: { ref: string; detail: string }[]): Promise<void>;
  /** Submit the displayed per-scenario choices for acceptance. */
  onAccept?(results: { ref: string; status: string }[]): Promise<void>;
};

export function AcceptancePanel(props: AcceptancePanelProps) {
  const key = JSON.stringify([props.view.round, props.view.candidateDigest]);
  return <AcceptancePanelRound key={key} {...props} />;
}

function AcceptancePanelRound(props: AcceptancePanelProps) {
  const { view } = props;
  const staleAcceptance = view.accepted !== null
    && (view.accepted.round !== view.round || view.accepted.candidateDigest !== view.candidateDigest);
  const [notes, setNotes] = useState(view.draft.notes.join('\n'));
  const [issueRef, setIssueRef] = useState('');
  const [issueDetail, setIssueDetail] = useState('');
  // The issues are collected first and submitted as one explicit batch: a
  // batch creates exactly one rework D card and one DT re-review card.
  const [collected, setCollected] = useState<{ ref: string; detail: string }[]>(view.draft.issues);
  // Local changes to the projected choices for this candidate.
  const [judgement, setJudgement] = useState<Record<string, string>>({});
  const draftResults = view.scenarios.map(scenario => ({
    ref: scenario.ref,
    status: judgement[scenario.ref] ?? (staleAcceptance ? 'pending' : scenario.status),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  // Keep acceptance disabled while a mandatory scenario is not passed.
  const allJudgedPassed = view.scenarios.every(
    scenario => !scenario.mandatory
      || (judgement[scenario.ref] ?? (staleAcceptance ? 'pending' : scenario.status)) === 'passed',
  );
  const hasUncollectedIssue = Boolean(issueRef.trim() || issueDetail.trim());
  const hasFailedScenario = draftResults.some(result => result.status === 'failed');
  const accepted = view.accepted !== null && !staleAcceptance;

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    setOk(false);
    try {
      await action();
      setOk(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dsh-kb-acceptance" aria-label="待人工验收">
      <header className="dsh-kb-acceptance-head">
        <strong>待人工验收 · 需要你决定</strong>
        <span className="dsh-kb-acceptance-meta">
          候选 {view.candidateDigest.slice(0, 12)} · 第 {view.round} 轮
        </span>
      </header>
      <ul className="dsh-kb-acceptance-scenarios">
        {view.scenarios.map((scenario) => (
          <li key={scenario.ref} className="dsh-kb-acceptance-scenario">
            <span className="dsh-kb-acceptance-ref">{scenario.ref}</span>
            <span className="dsh-kb-acceptance-expected">{scenario.expected}</span>
            <span className="dsh-kb-acceptance-operation">{scenario.operation}</span>
            <span
              className={'dsh-kb-acceptance-status dsh-kb-acceptance-status-' + (staleAcceptance ? 'pending' : scenario.status)}
              data-status={staleAcceptance ? 'pending' : scenario.status}
            >
              {STATUS_LABEL[staleAcceptance ? 'pending' : scenario.status]}
            </span>
            {scenario.mandatory ? <span className="dsh-kb-acceptance-required">必验</span> : null}
          </li>
        ))}
      </ul>
      {view.batches.length > 0 ? (
        <div className="dsh-kb-acceptance-batches">
          <span className="dsh-kb-acceptance-batches-label">问题批次</span>
          <ul>
            {view.batches.map((batch) => (
              <li key={batch.batchId}>
                第 {batch.round} 轮 · {batch.issues.length} 个问题 · 这一批生成一张返工卡
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!accepted ? (
        <div className="dsh-kb-acceptance-actions">
          <label className="dsh-kb-acceptance-field">
            讨论（只保存草稿，不算通过）
            <textarea
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              rows={2}
            />
          </label>
          <button
            type="button"
            disabled={busy || !notes.trim() || !props.onSaveDraft}
            onClick={() => void run(async () => { await props.onSaveDraft?.(notes.trim(), draftResults, collected); })}
          >
            保存草稿
          </button>
          <label className="dsh-kb-acceptance-field">
            问题场景
            <input
              value={issueRef}
              onChange={(event) => setIssueRef(event.target.value)}
              placeholder="S-1"
            />
          </label>
          <label className="dsh-kb-acceptance-field">
            问题说明
            <input
              value={issueDetail}
              onChange={(event) => setIssueDetail(event.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={busy || !issueRef.trim() || !issueDetail.trim() || !props.onSubmitIssues}
            onClick={() => {
              setCollected(current => [...current, { ref: issueRef.trim(), detail: issueDetail.trim() }]);
              setIssueRef('');
              setIssueDetail('');
            }}
          >
            加入这一批
          </button>
          {collected.length > 0 ? (
            <div className="dsh-kb-acceptance-collected">
              <span>这一批 {collected.length} 个问题（提交后生成一张返工卡）</span>
              <ul>
                {collected.map((issue, index) => (
                  <li key={issue.ref + ':' + index}>
                    <span>{issue.ref}</span>
                    <span>{issue.detail}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setCollected(current => current.filter((_, position) => position !== index))}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                disabled={busy || !props.onSubmitIssues || hasUncollectedIssue}
                onClick={() => void run(async () => {
                  await props.onSubmitIssues?.(collected);
                  setCollected([]);
                })}
              >
                提交这一批问题
              </button>
            </div>
          ) : null}
          <div className="dsh-kb-acceptance-judgement">
            <span>逐项记录（待验和暂缓都不算通过）</span>
            {view.scenarios.map(scenario => (
              <label key={scenario.ref} className="dsh-kb-acceptance-judgement-row">
                <span>{scenario.ref}</span>
                <select
                  value={judgement[scenario.ref] ?? (staleAcceptance ? 'pending' : scenario.status)}
                  disabled={busy}
                  onChange={(event) => setJudgement(current => ({ ...current, [scenario.ref]: event.target.value }))}
                >
                  <option value="pending">待验 / 暂缓</option>
                  <option value="passed">通过</option>
                  <option value="failed">问题</option>
                  <option value="unverifiable">暂无法验证</option>
                </select>
              </label>
            ))}
            <button
              type="button"
              disabled={busy || !props.onSaveDraft}
              onClick={() => void run(async () => {
                await props.onSaveDraft?.(notes.trim(), draftResults, collected);
              })}
            >
              保存逐项记录（只保存草稿，不算通过）
            </button>
          </div>
          <button
            type="button"
            disabled={busy || !props.onAccept || !allJudgedPassed || hasFailedScenario
              || collected.length > 0 || hasUncollectedIssue}
            onClick={() => void run(async () => {
              // Submit the same choices the panel displays.
              await props.onAccept?.(draftResults);
            })}
          >
            全部必验通过
          </button>
        </div>
      ) : (
        <p className="dsh-kb-acceptance-accepted">已接受（候选 {view.accepted!.candidateDigest.slice(0, 12)}）</p>
      )}
      {error ? <p className="dsh-kb-acceptance-error">{error}</p> : null}
      {ok && !error ? <p className="dsh-kb-acceptance-ok">已记录</p> : null}
    </section>
  );
}

