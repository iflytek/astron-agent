import Loading from '@/components/loading';
import { lazy, Suspense } from 'react';
import { createBrowserRouter, Navigate, useParams } from 'react-router-dom';
import Layout from '@/layouts/index';
import AgentWorkspace from '@/pages/agents/editor';

const AccountAccess = lazy(() => import('@/pages/account-access'));
const ResourceTools = lazy(
  () => import('@/pages/resource-management/resource-tools')
);
const OfficialModel = lazy(
  () => import('@/pages/model-management/official-model/official-model-home')
);
const PersonalModel = lazy(
  () => import('@/pages/model-management/personal-model/personal-model-home')
);
const ModelDetail = lazy(() => import('@/pages/model-management/model-detail'));
const ModelManagementLayout = lazy(() =>
  import('@/pages/model-management/context/model-context').then(module => ({
    default: module.ModelManagementLayout,
  }))
);
const ResourceManagement = lazy(() => import('@/pages/resource-management'));
const WorkFlow = lazy(() => import('@/pages/workflow'));
const WorkflowList = lazy(() => import('@/pages/workflow/list'));
function WorkflowToolRedirect({ panel }: { panel: 'analysis' | 'files' }) {
  const { id } = useParams();
  return <Navigate to={`/work_flow/${id}/arrange?panel=${panel}`} replace />;
}

const AgentList = lazy(() => import('@/pages/agents/list'));
const SuperAgentCatalog = lazy(() => import('@/pages/super-agents/catalog'));
const SuperAgentWorkspace = lazy(
  () => import('@/pages/super-agents/workspace')
);
const PersonalSpace = lazy(() => import('@/pages/space/personal'));
const SpaceInvitations = lazy(() => import('@/pages/space/invitations'));
const SpaceDetail = lazy(() => import('@/pages/space/space-detail'));
const EnterpriseSpace = lazy(() => import('@/pages/space/enterprise'));

const TeamCreate = lazy(() => import('@/pages/space/team-create'));
const ReleaseManagement = lazy(() => import('@/pages/publishing'));
const PublishedChat = lazy(() => import('@/pages/publishing/chat'));
const AgentMarket = lazy(() => import('@/pages/publishing/market'));
const WechatCallback = lazy(() => import('@/pages/channels/wechat-callback'));
const BotApi = lazy(() => import('@/pages/bot-api/api'));
const SharePage = lazy(() => import('@/pages/share-page'));
const AppListPage = lazy(() => import('@/pages/bot-api/app-list'));
const PlatformAccountManagement = lazy(
  () => import('@/pages/platform-account-management')
);

const routes = [
  {
    path: '/publish/wechat/callback',
    element: (
      <Suspense fallback={<Loading />}>
        <WechatCallback />
      </Suspense>
    ),
  },
  {
    path: '/published/:botId',
    element: (
      <Suspense fallback={<Loading />}>
        <PublishedChat />
      </Suspense>
    ),
  },
  {
    path: '/',
    element: (
      <Suspense fallback={<Loading />}>
        <Layout />
      </Suspense>
    ),
    children: [
      {
        path: '/store/agent',
        element: (
          <Suspense fallback={<Loading />}>
            <AgentMarket />
          </Suspense>
        ),
      },
      {
        path: '/space/workflows',
        element: (
          <Suspense fallback={<Loading />}>
            <WorkflowList />
          </Suspense>
        ),
      },
      {
        index: true,
        element: <Navigate to="/space/agent" replace />,
      },
      {
        path: '/home',
        element: (
          <Suspense fallback={<Loading />}>
            <Navigate to="/space/agent" replace />
          </Suspense>
        ),
      },
      {
        path: '/management/bot-api',
        element: (
          <Suspense fallback={<Loading />}>
            <BotApi />
            {/* <BotApiPublish /> */}
          </Suspense>
        ),
      },
      {
        path: '/management/release/*',
        element: (
          <Suspense fallback={<Loading />}>
            <ReleaseManagement />
          </Suspense>
        ),
      },
      {
        path: '/management/model',
        element: (
          <Suspense fallback={<Loading />}>
            <ModelManagementLayout />
          </Suspense>
        ),
        children: [
          {
            index: true,
            element: (
              <Suspense fallback={<Loading />}>
                <OfficialModel />
              </Suspense>
            ),
          },
          {
            path: 'personalModel',
            element: (
              <Suspense fallback={<Loading />}>
                <PersonalModel />
              </Suspense>
            ),
          },
          {
            path: 'detail/:id',
            element: (
              <Suspense fallback={<Loading />}>
                <ModelDetail />
              </Suspense>
            ),
          },
        ],
      },
      {
        path: '/resource/*',
        element: (
          <Suspense fallback={<Loading />}>
            <ResourceManagement />
          </Suspense>
        ),
      },
      {
        path: '/space/invitations',
        element: (
          <Suspense fallback={<Loading />}>
            <SpaceInvitations />
          </Suspense>
        ),
      },
      // 个人空间管理路由
      {
        path: '/space',
        element: (
          <Suspense fallback={<Loading />}>
            <PersonalSpace />
          </Suspense>
        ),
      },
      {
        path: '/space/space-detail/:spaceId',
        element: (
          <Suspense fallback={<Loading />}>
            <SpaceDetail />
          </Suspense>
        ),
      },
      // 企业空间管理路由
      {
        path: '/enterprise/:enterpriseId/*',
        element: (
          <Suspense fallback={<Loading />}>
            <EnterpriseSpace />
          </Suspense>
        ),
      },
      {
        path: '/management/app',
        element: (
          <Suspense fallback={<Loading />}>
            <AppListPage />
          </Suspense>
        ),
      },
      {
        path: '/management/platform-account',
        element: (
          <Suspense fallback={<Loading />}>
            <PlatformAccountManagement />
          </Suspense>
        ),
      },
    ],
  },
  {
    path: '/space',
    element: (
      <Suspense fallback={<Loading />}>
        <Layout showHeader={false} />
      </Suspense>
    ),
    children: [
      {
        path: '/space/super-agents',
        element: (
          <Suspense fallback={<Loading />}>
            <SuperAgentCatalog />
          </Suspense>
        ),
      },
      {
        path: '/space/agent',
        element: (
          <Suspense fallback={<Loading />}>
            <AgentList />
          </Suspense>
        ),
      },
    ],
  },
  {
    path: '/space/super-agents/:id/:mode',
    element: (
      <Suspense fallback={<Loading />}>
        <SuperAgentWorkspace />
      </Suspense>
    ),
  },
  { path: '/space/bot/:id/chat', element: <AgentWorkspace mode="chat" /> },
  { path: '/space/config/base', element: <AgentWorkspace /> },
  ...(['login', 'register', 'reset-password', 'account'] as const).map(
    path => ({
      path: `/${path}`,
      element: (
        <Suspense fallback={<Loading />}>
          <AccountAccess mode={path === 'reset-password' ? 'reset' : path} />
        </Suspense>
      ),
    })
  ),
  {
    path: '/team/create/:type',
    element: (
      <Suspense fallback={<Loading />}>
        <TeamCreate />
      </Suspense>
    ),
  },
  {
    path: '/store',
    element: (
      <Suspense fallback={<Loading />}>
        <Layout showHeader={false} />
      </Suspense>
    ),
    children: [
      {
        path: '/store/plugin',
        element: (
          <Suspense fallback={<Loading />}>
            <ResourceTools market />
          </Suspense>
        ),
      },
      {
        path: '/store/plugin/:id',
        element: (
          <Suspense fallback={<Loading />}>
            <Navigate to="/store/plugin" replace />
          </Suspense>
        ),
      },
    ],
  },
  {
    path: '/chat/:botId/:version?',
    element: (
      <Suspense fallback={<Loading />}>
        <AgentWorkspace mode="chat" />
      </Suspense>
    ),
  },
  // {
  //   path: '/share',
  //   element: (
  //     <Suspense fallback={<Loading />}>
  //       <SmartRedirect />
  //     </Suspense>
  //   ),
  // },
  {
    path: '/space',
    children: [
      {
        path: '/space/config/:id/base',
        element: <AgentWorkspace />,
      },
    ],
  },
  {
    path: '/work_flow/:id/arrange',
    element: (
      <Suspense fallback={<Loading />}>
        <WorkFlow />
      </Suspense>
    ),
  },
  {
    path: '/work_flow/:id/overview',
    element: (
      <Suspense fallback={<Loading />}>
        <WorkflowToolRedirect panel="analysis" />
      </Suspense>
    ),
  },
  {
    path: '/work_flow/:id/files',
    element: (
      <Suspense fallback={<Loading />}>
        <WorkflowToolRedirect panel="files" />
      </Suspense>
    ),
  },
  {
    path: '/sharepage',
    children: [
      {
        path: '/sharepage',
        element: (
          <Suspense fallback={<Loading />}>
            <SharePage />
          </Suspense>
        ),
      },
    ],
  },
];

const router: ReturnType<typeof createBrowserRouter> =
  createBrowserRouter(routes);

export default router;
