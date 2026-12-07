import { Button } from 'antd';
import type { ReactElement } from 'react';
import { v4 as uuid } from 'uuid';
import { useNodeCommon } from '../hooks/use-node-common';
import useFlowsManager from '../store/use-flows-manager';
import type { NodeComponentProps } from './types';
import { isImagePort } from './model-ports';

export function AddMediaInputs({
  id,
  data,
}: NodeComponentProps): ReactElement | null {
  const { handleChangeNodeParam, model } = useNodeCommon({ id, data });
  const disabled = useFlowsManager(state => state.canvasesDisabled);
  if (disabled) return null;
  return (
    <div className="flex flex-wrap gap-2 px-[18px] pb-3">
      {(['image', 'audio'] as const).map(kind => {
        const image = kind === 'image';
        const exists = data.inputs.some(port =>
          image ? isImagePort(port) : port.name === 'SYSTEM_AUDIO'
        );
        const unavailable =
          id.startsWith('spark-llm') &&
          (model?.capabilities?.[image ? 'imageInput' : 'audioInput'] ===
            'unsupported' ||
            (!image &&
              (model?.provider ?? data.nodeParam.source) === 'anthropic'));
        if (exists || unavailable) return null;
        return (
          <Button
            size="small"
            key={kind}
            onClick={() =>
              handleChangeNodeParam(node => {
                node.inputs.push({
                  id: uuid(),
                  name: image ? 'SYSTEM_IMAGE' : 'SYSTEM_AUDIO',
                  fileType: kind,
                  schema: {
                    type: 'string',
                    value: { type: 'ref', content: {} },
                  },
                });
              }, undefined)
            }
          >
            添加{image ? '图片' : '音频'}输入
          </Button>
        );
      })}
    </div>
  );
}
