# 模型与AI功能 FAQ

## 模型下拉框为空，无法添加模型？

1. 平台配置: 在 Astron Console 的“模型管理”中添加模型。
2. 网络连通性: 确保容器能访问外部模型 API (如星火、DeepSeek、OpenAI)。

## 如何配置 DeepSeek 或其他 OpenAI 兼容模型？

1. 在“模型管理”中选择新建模型。
2. 接口地址: 填对应的 API 地址。
3. API 密钥: 填对应的 Key。

## 显示“消耗 0 token”调试成功的情况？

通过open ai 的sdk调用，有的模型确实不返回token消耗，如下所示，usage为null。

![](assets/p5_img1_e97eef93a5.png)
![](assets/p5_img2_58f50e49c3.png)

## 如何配置本地服务（如本地部署的大模型）给 Agent 调用？

1. 网络互通：确保 Docker 容器内的服务能访问到宿主机或局域网内的服务。
- 不要使用 localhost  或 127.0.0.1 ，因为这会指向容器自身。
- 使用宿主机的局域网 IP（如 192.168.x.x ）或 Docker 的特殊 DNS
host.docker.internal （视 Docker 版本和系统而定）。

2. 在模型管理中添加服务地址和模型 ID。OpenAI 兼容服务未启用认证时，选择“无需鉴权”。旧部署入口创建的记录随升级删除，如仍在使用对应的推理服务，请重新添加并在 Agent 或工作流中选用新记录。

## 本地模型在宿主机上能调用，在 Astron Agent 中却连接失败？

先在模型服务端确认实际监听地址、端口、模型 ID 和鉴权方式。Docker 部署时，容器里的 `localhost` 指向容器本身。请使用部署环境可达的服务名或地址，并仅向需要访问模型的服务开放相应端口。

在模型管理中使用服务实际支持的 OpenAI 兼容地址测试连接。出现 401 或 403 时核对密钥和模型权限；出现 404 时核对 API 路径与模型 ID。连接测试通过后，在原工作流里重新选择保存的模型并运行一次，确认执行环境也能访问该地址。

下面的 `TOOL_BUSINESS_NETWORKS` 设置用于 HTTP 工具和 MCP 服务。模型连接应从模型管理及推理服务配置排查。

## 如何让 Agent 和工作流调用局域网的 HTTP 工具和 MCP 服务？

部署时将承载业务工具的独立网段填入 Compose 的 `TOOL_BUSINESS_NETWORKS` 或 Helm 的 `coreLink.env.toolBusinessNetworks`，例如 `192.168.50.0/24`。填写实际路由可达的业务子网，并将平台控制面和管理服务放在该网段之外。多个网段用逗号分隔。

有登记权限的成员在工具管理中填写业务 IP 或内部域名，保存后可以直接调试，并在 Agent 或工作流中选择该工具。域名由 Link 容器解析。HTTP 工具的路径、MCP 的服务发现和调用共用部署网段配置。普通模型的地址由模型执行服务访问。

## 图片理解/OCR 插件报错？

1. 在 .env 中配置讯飞开放平台的 PLATFORM_APP_ID, PLATFORM_API_KEY, PLATFORM_API_SECRET。
2. 确保该 APPID 已在讯飞开放平台开通了对应的图像识别/OCR 能力权限。

## 如何获取和使用星火知识库资源？

若需要使用星火知识库，官方提供了创建星火知识库 并获取知识库数据集的工具：
1. 去讯飞开放平台开通知识库的能力：https://console.xfyun.cn/services/aidoc
2. 创建星火知识库，获取XINGHUO_DATASET_ID
3. 获取到数据集ID后，请将数据集ID更新到环境变量XINGHUO_DATASET_ID中
4. 使用 xinghuo_rag_tool 获取XINGHUO_DATASET_ID（需要浏览器打开 html）
```
# 从项目中打开
cd astron-agent/docs/
open xinghuo_rag_tool.html
# 下载 xinghuo_rag_tool -方式 1
wget https://raw.githubusercontent.com/iflytek/astron-agent/refs/heads/main/docs/xinghuo_rag_tool.html
# 直接从进入github下载 -方式 2
https://github.com/iflytek/astron-agent/blob/main/docs/xinghuo_rag_tool.html
```

## 网页版（agent.xfyun.cn）的会员或 Token 额度能和私有化部署共用吗？

不能共用，二者是相互独立的两套体系。

1. 会员只在网页版生效，私有化部署没有会员概念。
2. 私有化部署所需的模型额度需自行获取：去 https://www.xfyun.cn 领取（新用户通常有较多免费额度），或使用 https://maas.xfyun.cn 的套餐。

## 知识库配置星火大模型不生效或报错？

RAGFlow 是第三方组件，其内部并未兼容星火大模型（包括 embedding 模型），因此在 RAGFlow 中直接选用星火模型可能不生效。

1. 可以不安装 RAGFlow，改用其它 embedding 模型实现 RAG 功能。
2. Astron Agent 自身内部是可以使用星火大模型的；通过标准 OpenAI 协议调用星火大模型也没有问题。

## 怎么配置大模型？有哪几种方式？

两种方式，可以并存：

1. **使用星火系列模型**：将 Astron Agent 与你的讯飞开放平台应用进行绑定（参考部署文档），领取对应模型的额度后即可直接使用。
2. **接入任意 OpenAI 协议兼容的第三方 / 私有化模型**：在「模型管理 → 新建模型」中添加。

![模型管理中添加 OpenAI 协议模型](assets/model_management_add_openai.png)

填写要点：

- `model`：必须填三方接口中真实的模型名称，不可随意填写。
- 接口地址、API 密钥：填三方模型的接口地址与密钥。
- 模型名称、模型描述：仅用于展示，可自定义。

## 使用 deepseek-reasoner 等长思考模型时超时或显示异常怎么办？

思考过程过长可能导致请求超时。

- 临时方案：切换为不带长思考过程的模型（如 `deepseek-chat`）。
- 也可关注并尝试调整 `CODE_EXEC_TIMEOUT_SEC` 配置，但核心侧的超时机制较难直接修改。

## 如何试用豆包 Seedream 等第三方生图模型？

在「模型管理」中添加 OpenAI 兼容连接，用途选择「图像生成」，填写网关提供的 API 地址、模型 ID 和密钥。打开模型详情，输入图片描述并点击生成，结果会直接显示在试用区域。对于 Seedream，平台请求返回图片数据，可直接保存和预览。Agent 配置中绑定该模型后，可在对话中描述希望生成的图片。视频生成需要另外的服务接口。
