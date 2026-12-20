# Workspace 与 Studio 的职责

本规则同时适用于自托管版和托管版。修改入口、权限、MCP 或发布配置前先确定产品端，再确认实际运行的服务。

| 任务 | Workspace（项目团队） | Studio（需求提出者） |
| --- | --- | --- |
| 项目 | 创建、编辑、成员与权限、生成反馈链接 | 打开团队分享的反馈链接 |
| 代码 | 绑定仓库、管理个人授权、检查可读范围、代码分析 | 无仓库、密钥或代码证据入口 |
| 需求 | 处理反馈、维护规划、拟定和评审 PRD | 登录、对话、上传截图、确认诉求和验收条件、查看自己的进度 |
| 工程 | Agent 接入、MCP、交付跟踪和治理文档 | 无管理权限 |

## 从入口找到正确的实现

- 托管工作台入口为 `/workspace/#projects`。生产 Workspace 的应用源码、工作区账号与权限、企业 GitLab SSH 接入和部署模板归托管版仓库维护。开发托管功能前核对当前发布清单、仓库和分支。独立服务的发布不会更新工作台。
- 本仓库为 Community Core。自托管 Workspace 位于 `/workspace/`，使用 GitHub App 和 `/workspace/mcp`。GitHub OAuth 回调为 `/workspace/api/auth/callback`。此仓库包含 GitLab 分析与缓存模块，默认服务未注册托管版 GitLab 建项目接口。
- 自托管 Studio 位于 `/apps/studio/`，反馈链接形如 `/apps/studio/submit/<项目 ID>/<邀请 ID>`。会话、邮箱和第三方登录仅用于反馈。托管版使用独立的邀请标识。不同版本的链接、账号和令牌各自独立。
- 源码目录 `apps/studio/` 仍有共用前端资源。以 HTTP 路由、使用者和权限判断归属。自托管管理视图在 `src/pm.js`，反馈视图在 `src/submission.js`，服务边界在 `apps/server/src/server.js`。

## 验证

运行 `npm run check`。从 Workspace 经 MCP 创建项目，核对项目链接指向 Workspace，反馈链接指向 Studio。以提出者身份提交并确认反馈，再回到 Workspace 查看。直接访问 Studio 下的项目、管理登录、管理脚本和 MCP 应返回 404。反向代理需分别转发两个路径前缀，不能让通用页面路由兜底返回管理页面。
