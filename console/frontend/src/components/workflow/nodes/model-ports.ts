import { v4 as uuid } from 'uuid';
import type {
  WorkflowInput,
  WorkflowOutput,
  WorkflowModel,
  WorkflowNodeData,
} from '../types/domain';

export function selectedWorkflowModel(
  models: WorkflowModel[],
  modelId?: number
): WorkflowModel | undefined {
  if (!modelId) return undefined;
  return models.find(model => String(model.id) === String(modelId));
}

export const isImagePort = (port: WorkflowInput): boolean =>
  port.customParameterType === 'image_understanding' ||
  port.name === 'SYSTEM_IMAGE';

export const isReasoningPort = (port: WorkflowOutput): boolean =>
  port.customParameterType === 'deepseekr1' ||
  port.name === 'REASONING_CONTENT';

export function applyModelPorts(
  data: WorkflowNodeData,
  model: WorkflowModel,
  reasoningLabel: string
): void {
  // Existing IDs are referenced in downstream expressions and in published graph data.
  if (
    (model.capabilities?.reasoning === 'supported' || model.isThink === true) &&
    !data.outputs.some(isReasoningPort)
  ) {
    data.outputs.unshift({
      id: uuid(),
      name: 'REASONING_CONTENT',
      customParameterType: 'deepseekr1',
      required: false,
      schema: { type: 'string', default: reasoningLabel },
    });
  }
  if (
    (model.capabilities?.imageInput === 'supported' ||
      model.multiMode === true) &&
    !data.inputs.some(isImagePort)
  ) {
    data.inputs.unshift({
      id: uuid(),
      name: 'SYSTEM_IMAGE',
      customParameterType: 'image_understanding',
      fileType: 'image',
      schema: { type: 'string', value: { type: 'ref', content: {} } },
    });
  }
}
