import { useEffect, useState } from 'react';
import { Select, Button } from 'antd';
import { getAllModels } from '@/services/model';
import {
  type GenerationModels,
  type GenerationOperation,
  type ModelInfo,
  ModelType,
  LLMSource,
} from '@/types/model';
import useSpaceStore from '@/store/space-store';

export const generationLabels = {
  image: '图像生成',
  speech: '文字转语音',
} as const;

export function GenerationModelSelect({
  operation,
  value,
  onChange,
  disabled,
  label: customLabel,
  selectClassName,
}: {
  operation: GenerationOperation;
  value?: number;
  onChange: (id?: number) => void;
  disabled?: boolean;
  label?: string;
  selectClassName?: string;
}) {
  const [options, setOptions] = useState<ModelInfo[]>([]);
  const [revision, reload] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const spaceId = useSpaceStore(state => state.spaceId);
  const enterpriseId = useSpaceStore(state => state.enterpriseId);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setOptions([]);
    setError('');
    getAllModels(
      { type: ModelType.PERSONAL, filter: LLMSource.CUSTOM, operation },
      controller.signal
    )
      .then(rows => {
        if (!controller.signal.aborted)
          setOptions(
            rows.filter(row => row.enabled && row.operation === operation)
          );
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('模型列表加载失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [operation, spaceId, enterpriseId, revision]);
  const label = customLabel || generationLabels[operation] + '模型';
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="text-xs font-medium text-[#526580]">{label}</span>
      <Select
        className={selectClassName}
        aria-label={label}
        placeholder="选择模型"
        value={value}
        allowClear
        showSearch
        loading={loading}
        disabled={disabled || loading || Boolean(error)}
        optionFilterProp="label"
        notFoundContent="暂无可用模型，请先在模型管理中添加"
        options={options.map(row => ({ value: row.modelId, label: row.name }))}
        onChange={onChange}
      />
      {error && (
        <span
          role="alert"
          className="flex items-center gap-2 text-xs text-[#c93545]"
        >
          <span>{error}</span>
          <Button size="small" onClick={() => reload(n => n + 1)}>
            重试
          </Button>
        </span>
      )}
      {value &&
        !loading &&
        !error &&
        !options.some(row => row.modelId === value) && (
          <span role="alert" className="text-xs text-[#c93545]">
            已绑定模型不可用，请重新选择。
          </span>
        )}
    </div>
  );
}

export function GenerationBindings({
  value = {},
  onChange,
  disabled,
}: {
  value?: GenerationModels;
  onChange: (models: GenerationModels) => void;
  disabled?: boolean;
}) {
  return (
    <details className="agent-generation-bindings">
      <summary className="cursor-pointer py-1 text-sm font-medium">
        生成模型（选填）
      </summary>
      <div className="flex flex-col gap-3 pt-3">
        {(['image', 'speech'] as const).map(operation => (
          <GenerationModelSelect
            key={operation}
            operation={operation}
            value={value[operation]}
            disabled={disabled}
            onChange={id => onChange({ ...value, [operation]: id })}
          />
        ))}
      </div>
    </details>
  );
}
