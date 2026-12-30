import {
  defaultModelAvatar,
  getEndpointModelAvatar,
} from '@/pages/model-management/utils/model-avatar';
import type { WorkflowModel } from '@/components/workflow/types/domain';

/** Match model management branding using only the server-approved public origin. */
export function workflowModelAvatar(model: WorkflowModel | undefined): string {
  if (!model) return defaultModelAvatar;
  if (model.llmSource === 0)
    return getEndpointModelAvatar(model.avatarEndpoint);
  return model.icon || defaultModelAvatar;
}
