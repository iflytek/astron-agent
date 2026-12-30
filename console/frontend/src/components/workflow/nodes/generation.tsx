import { Segmented } from 'antd';
import { GenerationModelSelect } from '@/components/model-generation-select';
import { useNodeCommon } from '@/components/workflow/hooks/use-node-common';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import { FLowCollapse, FlowInput } from '@/components/workflow/ui';
import Inputs from './components/inputs';
import Outputs from './components/outputs';
import type { NodeComponentProps } from './types';

const IMAGE_SIZE_PRESETS = [
  { label: '默认', value: '' },
  { label: '1024x1024', value: '1024x1024' },
  { label: '1024x1792', value: '1024x1792' },
  { label: '1792x1024', value: '1792x1024' },
  { label: '2048x2048', value: '2048x2048' },
] as const;

export function GenerationDetail({ id, data }: NodeComponentProps) {
  const { handleChangeNodeParam } = useNodeCommon({ id, data });
  const disabled = useFlowsManager(state => state.canvasesDisabled);
  const image = id.startsWith('image-generation');
  const option = image ? 'size' : 'voice';
  const optionValue = String(data.nodeParam[option] || '');
  const audioFormat = data.nodeParam.format === 'wav' ? 'wav' : 'mp3';

  return (
    <div className="workflow-generation-detail">
      <FLowCollapse
        label={
          <div className="w-full flex items-center cursor-pointer gap-2">
            <div className="text-base font-medium">
              {image ? '模型与图像参数' : '模型与语音参数'}
            </div>
          </div>
        }
        content={
          <div className="workflow-generation-section">
            <GenerationModelSelect
              operation={image ? 'image' : 'speech'}
              value={data.nodeParam.modelId}
              disabled={disabled}
              label={image ? '图像生成模型' : '语音合成模型'}
              selectClassName="flow-select w-full"
              onChange={value =>
                handleChangeNodeParam(node => {
                  node.nodeParam.modelId = value;
                }, undefined)
              }
            />

            {image ? (
              <div className="workflow-generation-field">
                <span className="workflow-generation-label">
                  输出尺寸（选填）
                </span>
                <div className="workflow-size-presets">
                  {IMAGE_SIZE_PRESETS.map(preset => {
                    const active = optionValue.trim() === preset.value;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        disabled={disabled}
                        className={`workflow-size-preset-chip${
                          active ? ' workflow-size-preset-chip--active' : ''
                        }`}
                        onClick={() =>
                          handleChangeNodeParam((node, value) => {
                            node.nodeParam.size = value;
                          }, preset.value)
                        }
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
                <FlowInput
                  disabled={disabled}
                  aria-label="尺寸（选填）"
                  value={optionValue}
                  placeholder="自定义尺寸，例如 1024x1024"
                  onChange={event =>
                    handleChangeNodeParam((node, value) => {
                      node.nodeParam.size = value;
                    }, event.target.value)
                  }
                />
              </div>
            ) : (
              <div className="workflow-generation-tts-grid">
                <div className="workflow-generation-field">
                  <span className="workflow-generation-label">
                    音色（选填）
                  </span>
                  <FlowInput
                    disabled={disabled}
                    aria-label="音色（选填）"
                    value={optionValue}
                    placeholder="例如 alloy"
                    onChange={event =>
                      handleChangeNodeParam((node, value) => {
                        node.nodeParam.voice = value;
                      }, event.target.value)
                    }
                  />
                </div>
                <div className="workflow-generation-field">
                  <span className="workflow-generation-label">音频格式</span>
                  <Segmented
                    block
                    disabled={disabled}
                    value={audioFormat}
                    options={[
                      { label: 'MP3', value: 'mp3' },
                      { label: 'WAV', value: 'wav' },
                    ]}
                    onChange={value =>
                      handleChangeNodeParam((node, next) => {
                        node.nodeParam.format = next === 'wav' ? 'wav' : 'mp3';
                      }, String(value))
                    }
                  />
                </div>
              </div>
            )}
          </div>
        }
      />
      <Inputs id={id} data={data} />
      <Outputs id={id} data={data} />
    </div>
  );
}
