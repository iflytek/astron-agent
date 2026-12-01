import type { ReactElement } from 'react';
import MarkdownRender from '@/components/markdown-render';
import type { RoutingMessage } from '@/services/super-agents';
import styles from './index.module.scss';

export interface SuperAgentAnswersProps {
  readonly messages?: RoutingMessage[];
  readonly answer: string;
  readonly isSending: boolean;
}

export default function SuperAgentAnswers({
  messages,
  answer,
  isSending,
}: SuperAgentAnswersProps): ReactElement | null {
  if (!messages?.length) {
    return answer ? (
      <MarkdownRender content={answer} isSending={isSending} />
    ) : null;
  }

  return (
    <div className={styles.answers}>
      <div
        className={styles.phaseList}
        aria-live="polite"
        aria-relevant="additions"
      >
        {messages.map((message, index) => (
          <section key={message.id} className={styles.phaseCard}>
            <div className={styles.phaseHeader}>
              <span className={styles.phaseBadge}>阶段答复</span>
              {messages.length > 1 && (
                <span className={styles.phaseIndex}>#{index + 1}</span>
              )}
            </div>
            <MarkdownRender content={message.content} isSending={false} />
          </section>
        ))}
      </div>
      {answer && (
        <section className={styles.finalReply}>
          <h4 className={styles.finalHeader}>
            <span className={styles.finalDot} aria-hidden="true" />
            最终答复
          </h4>
          <MarkdownRender content={answer} isSending={isSending} />
        </section>
      )}
    </div>
  );
}
