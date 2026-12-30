import { Select } from 'antd';
import type { ReactElement } from 'react';
import type { AgentDefinition, AgentResourceOptions } from '@/services/agents';

type Props = {
  modelId: AgentDefinition['modelId'];
  modelName: AgentDefinition['model'];
  models?: AgentResourceOptions['models'];
  busy: boolean;
  loading: boolean;
  onChange: (modelId: number) => void;
};

export default function AgentModelPicker({
  modelId,
  modelName,
  models,
  busy,
  loading,
  onChange,
}: Props): ReactElement {
  const retained = !!modelId && !models?.some(model => model.id === modelId);
  const options = (models ?? []).map(model => ({
    value: model.id,
    label: model.provider ? model.name + ' · ' + model.provider : model.name,
  }));
  return (
    <>
      <label className="agent-model-field">
        模型
        <Select
          aria-label="模型"
          className="agent-model-picker"
          disabled={busy || !models}
          loading={loading}
          value={modelId || undefined}
          placeholder="请选择模型"
          onChange={onChange}
          options={
            retained
              ? [
                  {
                    value: modelId,
                    label: modelName || '当前模型 #' + modelId,
                    disabled: true,
                  },
                  ...options,
                ]
              : options
          }
        />
      </label>
      {retained && models && (
        <div className="agents-error" role="alert">
          原模型已不可用，请重新选择模型。
        </div>
      )}
    </>
  );
}
