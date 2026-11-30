import type { ReactElement } from 'react';
import MarkdownRender from '@/components/markdown-render';
import type { RoutingMessage } from '@/services/super-agents';
import styles from './index.module.scss';

export default function SuperAgentAnswers({
  messages,
  answer,
  isSending,
}: {
  messages?: RoutingMessage[];
  answer: string;
  isSending: boolean;
}): ReactElement | null {
  if (!messages?.length) {
    return answer ? (
      <MarkdownRender content={answer} isSending={isSending} />
    ) : null;
  }

  return (
    <div className={styles.answers}>
      <div aria-live="polite" aria-relevant="additions">
        {messages.map(message => (
          <section key={message.id} className={styles.reply}>
            <h4>阶段答复</h4>
            <MarkdownRender content={message.content} isSending={false} />
          </section>
        ))}
      </div>
      {answer && (
        <section className={styles.reply}>
          <h4>最终答复</h4>
          <MarkdownRender content={answer} isSending={isSending} />
        </section>
      )}
    </div>
  );
}
