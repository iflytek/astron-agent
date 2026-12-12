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

export type MediaInputKind = 'image' | 'audio';

export function modelMediaKind(
  port: WorkflowInput
): MediaInputKind | undefined {
  if (
    port.customParameterType === 'audio_input' ||
    port.name === 'SYSTEM_AUDIO'
  )
    return 'audio';
  if (
    port.customParameterType === 'image_understanding' ||
    port.name === 'SYSTEM_IMAGE'
  )
    return 'image';
  return undefined;
}

export function newNodeInput(
  inputs: WorkflowInput[],
  kind?: MediaInputKind
): WorkflowInput {
  const input: WorkflowInput = {
    id: uuid(),
    name: '',
    schema: { type: 'string', value: { type: 'ref', content: {} } },
  };
  if (kind) {
    const names = new Set(inputs.map(port => port.name));
    let name: string = kind;
    for (let index = 2; names.has(name); index++) name = `${kind}_${index}`;
    input.name = name;
    input.fileType = kind;
    input.customParameterType =
      kind === 'image' ? 'image_understanding' : 'audio_input';
  }
  return input;
}

// Old graphs can store a model's reserved or generated file input as an object.
export function debugInputType(
  nodeId: string,
  input: WorkflowInput
): {
  fileType?: string;
  type: string;
} {
  const type = input.schema.type;
  let fileType = input.fileType;
  if (!nodeId.startsWith('spark-llm::') && !nodeId.startsWith('agent::'))
    return { fileType, type };
  const value = input.schema.value;
  fileType = modelMediaKind(input) ?? fileType;
  if (
    !['image', 'audio', 'video'].includes(fileType ?? '') &&
    value.type === 'ref' &&
    value.content.name === 'file'
  ) {
    const producer = value.content.nodeId?.split('::')[0];
    if (producer === 'image-generation') fileType = 'image';
    if (producer === 'speech-generation') fileType = 'audio';
  }
  if (fileType === 'audio' || fileType === 'image' || fileType === 'video') {
    return {
      fileType,
      type: type.startsWith('array') ? 'array-string' : 'string',
    };
  }
  return { fileType, type };
}

export const isImagePort = (port: WorkflowInput): boolean =>
  modelMediaKind(port) === 'image';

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
