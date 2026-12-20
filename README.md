# RoleUnion

[Workspace 与 Studio 的产品职责和部署边界](docs/workspace-and-studio.md)

RoleUnion 是面向软件产品团队的 AI 需求工作台。用户通过项目链接与访谈助手「小鲸」交流，说明自己想完成什么、遇到了什么困难。产品经理在 Workspace 中对照产品规划和现有代码判断哪些问题值得做、需要改哪里，再把选定的改动整理成可评审的产品需求文档（PRD）。

评审草案时，团队可以回看用户原话、支持需求的规划引文，以及固定提交中反映当前行为的代码行。产品经理据此决定改动范围、验收条件和是否采纳。[进入 RoleUnion Workspace](https://roleunion.com/workspace/)

## 从第一次反馈到一份 PRD

1. **建立项目并分享需求链接。** 项目负责人用 GitHub 登录 Workspace 获取个人 MCP 令牌，然后在 Codex 或 WorkBuddy 里让 Agent 勘察并接入仓库。接入完成后，Agent 返回项目链接和反馈链接。
2. **让用户确认问题。** 用户打开链接，用邮箱和密码、飞书或企业微信登录后与小鲸对话。每段对话可以附最多 5 张 PNG、JPEG 或 WebP 截图，每张最多 2 MiB。小鲸读取页面、控件和异常提示，请用户核实定位。例如，用户说「导出的订单金额对不上」，小鲸可以追问是哪张报表、在什么场景下对账、期望看到什么结果。小鲸整理出问题、场景和期望结果后，用户可以继续补充，也可以点击「确认并提交」。同一账号再次打开入口即可继续最近的对话。小鲸将独立事项逐条列出，确认后分别登记缺陷和需求，产品经理可在「缺陷」查看故障报告。
3. **对照规划决定是否接纳。** 在「用户需求」中，产品经理可以查看用户原话、规划引文和判断理由。系统标出符合规划或有明确排除依据的需求，依据不足的交给产品经理裁定。已接纳的需求在仓库接入后进入代码分析。
4. **根据实现确定要改的部分。** 接入仓库后，系统读取基准分支上固定提交的相关文件，区分已有行为、需要修改的部分和待核实事项。产品经理在「候选改动」中核对文件与行号，可以把多个用户反馈涉及的同一项改动合并，也可以把一项需求拆开处理。
5. **评审并导出。** 在「候选改动」中勾选同一产品目标下的改动，生成包含当前行为、目标行为、范围和验收条件的草案。在「PRD 草案」中可核对证据、编辑版本、采纳、退回修改或拒绝。采纳的版本可导出为 Markdown。

## 协作与仓库接入

反馈用户通过项目链接选择已启用的登录方式。使用同一方式和账号登录可继续此前的访谈。邮箱、飞书和企业微信各自保存会话归属。项目负责人可在「规划与仓库」按 GitHub 用户名邀请成员。**产品协作者**可以管理规划、查看代码证据和评审 PRD，**仓库管理员**负责连接仓库。受邀人登录 Workspace 后，在「我的项目」接受邀请。

在 Workspace 打开「创建项目」，签发个人令牌并复制 MCP 地址。在 Codex 的 MCP 设置或 WorkBuddy 的自定义连接器中选择 Streamable HTTP，设置 `Authorization: Bearer <令牌>`。令牌随当前 GitHub 会话到期，可在 Workspace 撤销。打开仓库后对 Agent 说“通过 RoleUnion MCP 接入当前仓库，先检查产品规划和已有规格，再让我选择治理方式”。也可以在对话中给出 `owner/repo`。

- **需求治理**接入要求用户有仓库写权限，GitHub App 有 Contents 读取权限。项目可立即收集反馈，产品规划和评审记录保存在 RoleUnion。受保护的默认分支支持接入。
- **完整治理**使用 GitHub App 打开接管草稿 PR，需要 Contents 和 Pull requests 读写权限，核验工程变更需要 Checks 读取权限。合并接管 PR 后，团队在原仓库评审规格、实现和测试，并从 Workspace 或 MCP 查看交付状态。[规格治理流程](docs/requirements-governance.md#仓库规格)

项目负责人和仓库管理员可在项目列表或「规划与仓库」解除关联，历史需求、PRD、评审与证据仍可查询。项目负责人可永久删除项目，删除后反馈链接失效，仓库中的提交属于 Git 历史。

## 本地启动

准备 Node.js 22 或更高版本，在仓库根目录安装锁定的依赖。

```sh
npm ci
```

将 [.env.example](.env.example) 复制为 `.env`，完成以下配置。

| 配置 | 填写内容 |
| --- | --- |
| GitHub App | 每个服务实例配置一个 App，填写 App ID、slug、Client ID、Client secret 和私钥。回调地址设为 `http://localhost:8787/workspace/api/auth/callback`。需求治理使用 Contents 读取权限和 Metadata 只读权限。完整治理还需要 Contents 和 Pull requests 读写权限以及 Checks 读取权限。关闭 Webhook。服务多个组织时允许 Any account 安装。 |
| 反馈入口邮箱登录 | 先输入邮箱；已注册邮箱输入密码登录，未注册邮箱输入两次一致的密码创建账号。密码加盐哈希随账号记录保存在 `ROLEUNION_DATA_DIR/feedback-accounts`，请将其包含在数据备份中。 |
| 密码找回邮件 | 配置 `ROLEUNION_SMTP_HOST`、`ROLEUNION_SMTP_PORT`、`ROLEUNION_SMTP_USER`、`ROLEUNION_SMTP_PASSWORD` 和 `ROLEUNION_MAIL_FROM`。Gmail 使用 `smtp.gmail.com:465` 和应用专用密码。SMTP 强制 TLS。未配置时密码登录和注册仍可用，找回密码会明确提示邮件服务未配置。 |
| 飞书登录 | 设置 `ROLEUNION_FEISHU_APP_ID` 和 `ROLEUNION_FEISHU_APP_SECRET`。在飞书自建应用中启用网页登录，开通基本用户信息权限并发布应用，将 `{ROLEUNION_ORIGIN}/apps/studio/api/feedback/feishu/callback` 添加到重定向 URL。 |
| 企业微信登录 | 设置 `ROLEUNION_WECOM_CORP_ID`（企业 ID）、`ROLEUNION_WECOM_AGENT_ID` 和 `ROLEUNION_WECOM_SECRET`（自建应用的 AgentId 和 Secret）。配置企业微信授权登录的回调域、应用可信域名和服务器可信 IP，供应用可见范围内的成员登录。回调地址为 `{ROLEUNION_ORIGIN}/apps/studio/api/feedback/wecom/callback`。 |
| 会话密钥 | 将随机密钥写入 `ROLEUNION_SESSION_SECRET`。可用下方命令生成。 |
| 模型服务 | 设置 `ROLEUNION_LLM_BASE_URL`、`ROLEUNION_LLM_API_KEY` 和 `ROLEUNION_LLM_DEFAULT_MODEL`。服务需兼容 OpenAI 接口并支持 JSON object 响应和图片输入。上传的截图会发送给模型服务，本地会话保存截图观察摘要。原始反馈、相关规划和分析所需的代码片段会发给该服务。 |

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

GitHub App 的 PEM 私钥可放在双引号中，用字面量 `\n` 表示换行。配置完成后运行 `npm run dev`，打开[本地 Workspace](http://localhost:8787/workspace/)。

## 自托管与验证

生产环境使用 `npm start`。将 `ROLEUNION_ORIGIN` 设为对外的 HTTPS 源地址，使用同一源下的 `/workspace/api/auth/callback` 作为 GitHub App 回调，并通过反向代理原样转发 `/workspace/` 和 `/apps/studio/`。健康检查路径为 `/workspace/api/health`。

忘记密码时，系统向注册邮箱发送 6 位验证码，有效期 10 分钟；每次最多尝试 5 次，每 60 秒可重发，同一邮箱每小时最多发送 5 次。验证码验证通过后，需在 5 分钟内设置并确认新密码。新验证码使旧凭证失效；重置成功后退出该账号的已有会话，并返回密码登录。验证码与重置凭证只保存带服务密钥的摘要，重启保留有效期和次数限制。

服务按单实例运行，项目、对话和评审记录保存在 `ROLEUNION_DATA_DIR`。为该目录配置持久存储和备份。使用 Deploy key 时，目录中的 `repository-keys` 还包含仓库访问私钥。


运行 `npm run check` 可执行开源边界检查和端到端集成测试。测试使用受控的 GitHub 和模型响应，覆盖 MCP 接入、规格接管、工程变更核验、需求确认、规划裁定、代码证据、草案评审和重启恢复。

试用时可选一批已评审的历史需求，比较产品经理从阅读原话到完成评审的实际用时，并复核拒绝理由、合并范围以及 PRD 引用的证据。

本仓库提供采用 Apache-2.0 许可的 Community Core，包含 Workspace、Studio、服务端和文件存储实现。[架构说明](ARCHITECTURE.md) · [开源与部署边界](docs/repository-boundary.md) · [许可证](LICENSE)
