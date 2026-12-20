# RoleUnion 开发入口

先阅读 [Workspace 与 Studio 的职责](docs/workspace-and-studio.md)。项目创建、仓库授权、代码分析、PRD、MCP 和工程交付属于 Workspace。Studio 只用于需求提出者的交互。

这里是公开的 Community Core。处理托管工作台时，先确认部署清单与托管版代码仓库，不能仅凭 `apps/studio` 目录名判断产品归属。不要将私有部署代码、企业仓库地址或凭据提交到公开仓库。

变更后运行 `npm run check`。GitHub 操作使用 Codex GitHub 连接器，不使用 gh。
