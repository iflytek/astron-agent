import http from '@/utils/http';
import type { UserApp } from '@/types/common';

export interface CreateApplication {
  appName: string;
  appDescribe?: string;
  requestId: string;
}

export interface PublishedApiInfo {
  botId: number;
  botName: string;
  appId?: string;
  appName?: string;
  appKey?: string;
  appSecret?: string;
  serviceUrl: string;
  resourceKind: 'agent' | 'workflow' | 'super-agent';
  flowId: string;
  versionId: number;
  requestExample: Record<string, unknown>;
  inputs: {
    name: string;
    type: string;
    required: boolean;
    description: string;
  }[];
}

export const listApplications = (): Promise<UserApp[]> =>
  http.get('/publish-api/app-list');

export const createApplication = (
  values: CreateApplication
): Promise<{ appId: string; appName: string }> =>
  http.post('/publish-api/create-user-app', values);

export const publishedApiInfo = (
  botId: string | number,
  options: { appId?: string; metadataOnly?: boolean } = {}
): Promise<PublishedApiInfo | null> =>
  http.get('/publish-api/get-bot-api-info', { params: { botId, ...options } });

export interface ApiApplication {
  appId: string;
  appName: string;
  authorized: boolean;
  owned: boolean;
}

export interface ApiApplicationAccess {
  enabled: boolean;
  canManage: boolean;
  requiresApproval: boolean;
  pendingApproval: boolean;
  applications: ApiApplication[];
}

export const listApiApplications = (
  botId: string | number
): Promise<ApiApplicationAccess> =>
  http.get(`/publish/bots/${botId}/api-applications`);

export const updateApiApplication = (
  botId: string | number,
  appId: string,
  action: 'GRANT' | 'REVOKE'
): Promise<{ appId: string; authorized: boolean }> =>
  http.post(`/publish/bots/${botId}/api-applications`, { appId, action });
