import { Button, Space } from 'antd';
import { useTranslation } from 'react-i18next';
import type { AuthoringTurn } from '@/services/workflow-authoring';

export default function ClarificationPreview({
  turn,
  disabled,
  onChoose,
}: {
  turn: AuthoringTurn;
  disabled: boolean;
  onChoose: (option: { value: string; label: string }) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="workflow-authoring-clarification" aria-live="polite">
      {!!turn.outline?.length && (
        <>
          <h3>{t('workflow.authoring.outline')}</h3>
          <ol>
            {turn.outline.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </>
      )}
      {turn.question && (
        <>
          <h3>{t('workflow.authoring.confirmation')}</h3>
          <p>{turn.question}</p>
        </>
      )}
      {!!turn.choices?.length && (
        <Space wrap>
          {turn.choices.map(option => (
            <Button
              key={option.value}
              disabled={disabled}
              onClick={() => onChoose(option)}
            >
              {option.label}
            </Button>
          ))}
        </Space>
      )}
    </section>
  );
}
