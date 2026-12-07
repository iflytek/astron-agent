import { Input } from 'antd';
import { GenerationModelSelect } from '@/components/model-generation-select';
import { useNodeCommon } from '@/components/workflow/hooks/use-node-common';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import Inputs from './components/inputs';
import Outputs from './components/outputs';
import type { NodeComponentProps } from './types';

export function GenerationDetail({ id, data }: NodeComponentProps) {
  const { handleChangeNodeParam } = useNodeCommon({ id, data });
  const disabled = useFlowsManager(state => state.canvasesDisabled);
  const image = id.startsWith('image-generation');
  const option = image ? 'size' : 'voice';
  return (
    <div className="p-[14px] flex flex-col gap-3">
      <GenerationModelSelect
        operation={image ? 'image' : 'speech'}
        value={data.nodeParam.modelId}
        disabled={disabled}
        onChange={value =>
          handleChangeNodeParam(node => {
            node.nodeParam.modelId = value;
          }, undefined)
        }
      />
      <label className="text-sm">
        {image ? '尺寸（选填）' : '音色（选填）'}
        <Input
          disabled={disabled}
          value={data.nodeParam[option] || ''}
          placeholder={image ? '例如 1024x1024' : '例如 alloy'}
          onChange={event =>
            handleChangeNodeParam((node, value) => {
              node.nodeParam[option] = value;
            }, event.target.value)
          }
        />
      </label>
      {!image && (
        <label className="text-sm">
          音频格式
          <select
            disabled={disabled}
            value={data.nodeParam.format || 'mp3'}
            onChange={event =>
              handleChangeNodeParam((node, value) => {
                node.nodeParam.format = value === 'wav' ? 'wav' : 'mp3';
              }, event.target.value)
            }
          >
            <option value="mp3">MP3</option>
            <option value="wav">WAV</option>
          </select>
        </label>
      )}
      <Inputs id={id} data={data} />
      <Outputs id={id} data={data} />
    </div>
  );
}
