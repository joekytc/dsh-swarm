import type { DecisionView } from './workflow-model.js';

/** One aggregated decision block: facts, existing options, suggestion and consequence. */
export function DecisionSummary(props: {
  decision: DecisionView;
  showDiagnostic?: boolean;
}) {
  const { decision } = props;
  const diagnostic = props.showDiagnostic && decision.diagnostic && decision.diagnostic !== decision.fact
    ? decision.diagnostic : null;
  return (
    <div className="dsh-kb-decision" role="note" aria-label="待你决定">
      <strong className="dsh-kb-decision__title">{decision.title}</strong>
      <p className="dsh-kb-decision__fact">事实：{decision.fact}</p>
      {decision.options.length > 0 ? (
        <div className="dsh-kb-decision__options">
          <span>现有选项：</span>
          <ul>
            {decision.options.map(option => <li key={option}>{option}</li>)}
          </ul>
        </div>
      ) : null}
      {decision.suggestion ? <p className="dsh-kb-decision__suggestion">建议：{decision.suggestion}</p> : null}
      <p className="dsh-kb-decision__consequence">不处理的后果：{decision.consequence}</p>
      {decision.deadline ? <p className="dsh-kb-decision__deadline">截止时间：{decision.deadline}</p> : null}
      {diagnostic ? <p className="dsh-kb-decision__diagnostic">诊断：{diagnostic}</p> : null}
    </div>
  );
}
