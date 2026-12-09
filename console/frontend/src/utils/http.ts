/*
 * @Author: snoopyYang
 * @Date: 2025-09-23 10:07:18
 * @LastEditors: snoopyYang
 * @LastEditTime: 2025-09-23 10:07:29
 * @Description: http请求工具
 */
import axios from 'axios';
import { ensureCsrfToken } from './session';
import qs from 'qs';
import { message } from 'antd';
import packageJson from '../../package.json';
import { zh } from '@/locales/zh';
import { en } from '@/locales/en';
import i18n from '@/locales/i18n';
import eventBus from '@/utils/event-bus';
import useSpaceStore from '@/store/space-store';
import type {
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
  AxiosResponse,
  AxiosError,
} from 'axios';

declare module 'axios' {
  export interface AxiosRequestConfig {
    /**
     * Suppress global error toast for requests that render dedicated inline feedback.
     */
    suppressErrorToast?: boolean;
  }
}
import type { ResponseResult } from '@/types/global';
import { handleLoginRedirect } from './auth';

/**
 * 获取后端需要的语言代码
 * @returns 语言代码
 */
export const getLanguageCode = (): string => {
  const lang = i18n.language || 'zh';

  // 返回Accept-Language标准格式
  if (lang.toLowerCase().startsWith('zh')) {
    return 'zh-CN';
  } else if (lang.toLowerCase().startsWith('en')) {
    return 'en-US';
  }

  return lang;
};

const localeConfig: {
  [key: string]: Record<string, string>;
} = {
  zh: zh,
  en: en,
} as unknown as {
  [key: string]: Record<string, string>;
};

const switchPersonal = (): void => {
  useSpaceStore.setState({
    spaceId: '',
    spaceType: 'personal',
    spaceName: '',
    enterpriseId: '',
  });
};

/**
 * 带请求头的文件下载函数 -- a标签使用
 * @param url 下载地址
 * @param filename 文件名
 * @param extraHeaders 额外的请求头
 */
export const downloadFileWithHeaders = (
  url: string,
  filename: string,
  extraHeaders: Record<string, string> = {}
): void => {
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, true);

  // 添加space-id
  const spaceId = useSpaceStore.getState().spaceId;
  if (spaceId) {
    xhr.setRequestHeader('space-id', spaceId);
  }

  // 添加enterprise-id (如果是团队空间)
  const spaceType = useSpaceStore.getState().spaceType;
  if (spaceType === 'team') {
    const enterpriseId = useSpaceStore.getState().enterpriseId;
    if (enterpriseId) {
      xhr.setRequestHeader('enterprise-id', enterpriseId);
    }
  }

  // 添加额外请求头
  Object.entries(extraHeaders).forEach(([key, value]) => {
    xhr.setRequestHeader(key, value);
  });

  // 设置响应类型为blob
  xhr.responseType = 'blob';

  // 加载完成处理
  xhr.onload = function (): void {
    if (xhr.status === 200) {
      // 创建临时URL和a标签触发下载
      const blob = xhr.response;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();

      // 清理
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } else {
      message.error(`下载失败: ${xhr.statusText}`);
    }
  };

  // 错误处理
  xhr.onerror = function (): void {
    message.error(`网络错误: ${xhr.statusText}`);
  };

  // 发送请求
  xhr.send();
};

/**
 * 跳转到登录页
 */
export const jumpToLogin = (): void => {
  handleLoginRedirect();
  // eventBus.emit('openLoginModal');
};

/**
 * 初始化服务器返回错误信息
 * @param error 服务器返回错误信息
 * @returns 封装后错误信息
 */
export const initServerError = (
  error: AxiosError
): { code: number; message: string } => {
  const { response, request } = error;
  const currentLang = getLanguageCode();
  if (request?.status === 0) {
    return {
      code: 100,
      message:
        localeConfig?.[currentLang]?.serverWrong || '服务器开小差了~稍后再试',
    };
  }
  // 判断如果是401错误 直接跳转至登录页
  if (response?.status === 401) {
    jumpToLogin();
    return {
      code: 101,
      message: '尚未登录，请重新登录',
    };
  }
  const payload = response?.data as
    | { code?: number; message?: string }
    | undefined;
  return {
    code:
      typeof payload?.code === 'number'
        ? payload.code
        : response?.status || 100,
    message:
      typeof payload?.message === 'string' && payload.message
        ? payload.message
        : localeConfig?.[currentLang]?.serverWrong || '服务器开小差了~稍后再试',
  };
};
/**
 * 处理各种业务错误
 * @param response 响应对象
 * @param result 响应结果
 * @returns 返回结果
 */
export const initBusinessError = (
  response: AxiosResponse,
  result: ResponseResult
) => {
  const suppressErrorToast = Boolean(response.config?.suppressErrorToast);
  if (result?.code !== 0 && !suppressErrorToast) {
    message.error(result?.message || result?.desc);
  }
  // 添加套餐用量耗尽处理
  if ([11120].includes(result.code)) {
    eventBus.emit('showUsageExhausted', {
      message: result.message || result?.desc,
    });
  }
  if ([80000, 90000].includes(result.code)) {
    switchPersonal();
    // 登陆异常
    if (!specialRouter.includes(window.location.pathname)) {
      jumpToLogin();
    }
    if (
      response.config.url &&
      specialRequestUrl.includes(response.config.url)
    ) {
      jumpToLogin();
    }
  }
  if (
    [80001, 80004].includes(result.code) ||
    result.message === '空间不存在' ||
    result?.desc === '空间不存在'
  ) {
    message.error(result?.desc || '获取信息失败', 3, () => {
      if (result.code === 80004) {
        switchPersonal();
      }
      window.location.href = '/space/agent';
      return;
    });
  }
  // 星火注销
  if (result.code === 99900 && window.location.pathname !== '/spark') {
    window.location.href = '/spark';
  }
  // 永久封禁
  if (result.code === 10004 && window.location.pathname !== '/ban') {
    window.location.href = '/ban';
  }

  // 24小时封禁
  if (result.code === 10003) {
    message.error(result?.desc || '获取信息失败', 5, () => {
      window.location.href = '/spark';
    });
  }

  // ban页面中的特殊处理，业务上需要code码，直接返回result
  if (window.location.pathname === '/ban') {
    return result;
  }
  //这里要reject出去，不然直接返回result跟正常情况下返回的result.data不一致
  return Promise.reject(result);
};

/**
 * 获取cookie
 * @param cookieName  cookie名称
 * @returns cookie值
 */
export function getCookie(cookieName: string): string {
  const name = cookieName + '=';
  const decodedCookie: string = decodeURIComponent(document.cookie);
  const cookieArray: string[] = decodedCookie.split(';');
  for (let i = 0; i < cookieArray.length; i++) {
    let cookie: string = cookieArray[i] || '';
    while (cookie.charAt(0) === ' ') {
      cookie = cookie.substring(1);
    }
    if (cookie.indexOf(name) === 0) {
      return cookie.substring(name.length, cookie.length);
    }
  }

  return '';
}

/**
 * 获取请求key
 * @param config 请求配置
 * @returns 请求key
 * @returns
 */
const generateReqKey = (config: AxiosRequestConfig): string | undefined => {
  // Each mounted file preview owns its read and cancels it when unmounted.
  if (
    config.method === 'get' &&
    config.responseType === 'blob' &&
    config.signal
  )
    return undefined;
  const { method, url, params, data, headers } = config;
  return [
    method,
    url,
    headers?.['space-id'],
    headers?.['enterprise-id'],
    qs.stringify(params),
    qs.stringify(data),
  ].join('&');
};

/**
 * 添加请求
 * @param config 请求配置
 */
const addPendingRequest = (config: InternalAxiosRequestConfig): void => {
  const requestKey = generateReqKey(config);
  if (!requestKey) return;
  config.cancelToken =
    config.cancelToken ||
    new axios.CancelToken(cancel => {
      if (!pendingRequest.has(requestKey)) {
        pendingRequest.set(requestKey, cancel);
      }
    });
};

/**
 * 移除请求
 * @param config 请求配置
 */
const removePendingRequest = (config?: AxiosRequestConfig): void => {
  if (!config) {
    return;
  }
  const requestKey = generateReqKey(config);
  if (!requestKey) return;
  if (pendingRequest.has(requestKey)) {
    const cancelToken = pendingRequest.get(requestKey);
    cancelToken(requestKey);
    pendingRequest.delete(requestKey);
  }
};

// 超时时间30s
axios.defaults.timeout = 30000;
// Ajax请求
axios.defaults.headers.common['X-Requested-With'] = 'XMLHttpRequest';
axios.defaults.headers.common['Content-Type'] = 'application/json';
axios.defaults.headers.common['web-v'] = packageJson?.version ?? '0.0.1';

// 设置初始语言头部
axios.defaults.headers.common['Accept-Language'] = getLanguageCode();

// 监听语言变化，更新请求头
i18n.on('languageChanged', () => {
  axios.defaults.headers.common['Accept-Language'] = getLanguageCode();
});

const pendingRequest = new Map(); // 请求对象
const specialRouter = ['/home'];
const specialRequestUrl = [
  '/iflygpt-longcontext/document-operation/web/get-process',
  // NOTE: 首页需要唤起登录弹窗的接口
  '/u/chat-list/v1/create-chat-list',
  '/bot/favorite/create',
  '/agent/getShareKey',
];

// 请求拦截器
axios.interceptors.request.use(
  async (config: InternalAxiosRequestConfig) => {
    config.headers = config.headers || {};
    config.headers.clientType = '11'; //手动设置clientType getCookie("clientType")拿到的和星火一样
    config.headers.Channel = getCookie('channel');
    const scope = useSpaceStore.getState();
    config.headers['enterprise-id'] ??=
      scope.spaceType === 'team' ? scope.enterpriseId : '';
    config.headers['space-id'] ??= scope.spaceId;
    removePendingRequest(config); // 检查同一范围内的重复请求
    addPendingRequest(config);
    config.headers.clientType = '11'; //手动设置clientType
    config.headers.Channel = getCookie('channel');
    const csrfToken = await ensureCsrfToken();
    if (
      !['get', 'head', 'options'].includes(
        config.method?.toLowerCase() || 'get'
      )
    ) {
      config.headers['X-CSRFToken'] = csrfToken;
    }
    // 确保每个请求都使用最新的语言设置
    config.headers['Accept-Language'] = getLanguageCode();

    return config;
  },
  (error: AxiosError) => Promise.reject(error)
);

// 响应拦截器即异常处理
axios.interceptors.response.use(
  (response: AxiosResponse) => {
    removePendingRequest(response.config); // 从pendingRequest对象中移除请求
    const result: ResponseResult<typeof response.data.data> = response.data;
    if (response.config.responseType === 'blob') {
      return response;
    }
    if (result?.code !== 0) {
      return initBusinessError(response, result); //处理各种业务错误
    }
    return result.data;
  },
  (reason: unknown) => {
    if (axios.isCancel(reason)) {
      return Promise.reject(reason);
    }
    const err = reason as AxiosError;
    removePendingRequest(err.config); // 从pendingRequest对象中移除请求
    const error = initServerError(err);
    // HTTP failures follow the same global feedback path as business errors.
    // Authentication failures are handled by the login redirect above.
    if (
      err.response &&
      err.response.status !== 401 &&
      !err.config?.suppressErrorToast
    ) {
      message.error(error.message);
    }
    return Promise.reject(error);
  }
);

export const baseURL = '/console-api';
axios.defaults.baseURL = baseURL;
export default axios;
