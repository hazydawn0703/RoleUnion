# RoleUnion

RoleUnion 是面向软件产品团队的 AI 需求工作台。用户通过项目链接与访谈助手「小鲸」交流，说明自己想完成什么、遇到了什么困难。产品经理在 Studio 中对照产品规划和现有代码判断哪些问题值得做、需要改哪里，再把选定的改动整理成可评审的产品需求文档（PRD）。

评审草案时，团队可以回看用户原话、支持需求的规划引文，以及固定提交中反映当前行为的代码行。产品经理据此决定改动范围、验收条件和是否采纳。[进入 RoleUnion Studio](https://roleunion.com/apps/studio/)

## 从第一次反馈到一份 PRD

1. **建立项目并分享需求链接。** 用邮箱或 Google 登录 Studio。连接自己的 GitHub 账号或绑定企业 GitLab 的个人 SSH 公钥，再选择可写仓库并录入产品规划。系统初始化治理目录后创建项目。通过「复制需求链接」邀请用户。
2. **让用户确认问题。** 用户打开链接，用邮箱和密码、飞书或企业微信登录后与小鲸对话。每段对话可以附最多 5 张 PNG、JPEG 或 WebP 截图，每张最多 2 MiB。小鲸读取页面、控件和异常提示，请用户核实定位。例如，用户说「导出的订单金额对不上」，小鲸可以追问是哪张报表、在什么场景下对账、期望看到什么结果。小鲸整理出问题、场景和期望结果后，用户可以继续补充，也可以点击「确认并提交」。同一账号再次打开入口即可继续最近的对话。小鲸将独立事项逐条列出，确认后分别登记缺陷和需求，产品经理可在「缺陷」查看故障报告。
3. **对照规划决定是否接纳。** 在「用户需求」中，产品经理可以查看用户原话、规划引文和判断理由。系统标出符合规划或有明确排除依据的需求，依据不足的交给产品经理裁定。已接纳的需求在仓库接入后进入代码分析。
4. **根据实现确定要改的部分。** 接入仓库后，系统读取基准分支上固定提交的相关文件，区分已有行为、需要修改的部分和待核实事项。产品经理在「候选改动」中核对文件与行号，可以把多个用户反馈涉及的同一项改动合并，也可以把一项需求拆开处理。
5. **评审并导出。** 在「候选改动」中勾选同一产品目标下的改动，生成包含当前行为、目标行为、范围和验收条件的草案。在「PRD 草案」中可核对证据、编辑版本、采纳、退回修改或拒绝。采纳的版本可导出为 Markdown。

## 协作与仓库接入

反馈用户通过项目链接选择已启用的登录方式，可使用同一账号继续此前的访谈。项目负责人在「规划与仓库」按 Studio 账号 ID 邀请成员，受邀人可从 Studio 页眉复制自己的 ID。**产品协作者**可以管理规划、查看代码证据和评审 PRD，**仓库管理员**负责连接仓库。项目成员需用自己的仓库授权读取关联仓库。

Studio 的账号与仓库授权分别管理。Google 登录使用 Google 的账号标识。邮箱注册使用 RoleUnion 生成的账号标识。两种方式的邮箱相同也会建立各自的账号。GitHub 仓库通过 GitHub App 的用户授权访问，权限取决于个人账号和 App 共同拥有的权限。企业 GitLab 仓库使用个人 SSH 密钥。建项和重新关联都需要向默认分支提交 RoleUnion 治理文档。

GitHub 仓库授权保存在服务进程内存中，服务重启或令牌过期后需要重新连接。Studio 的账号和项目归属保存在数据目录中。此次账号重构使用新的项目空间，旧版 GitHub 登录身份和旧项目归属不会迁入。

登录 Studio 后点击页眉的「企业 GitLab SSH」，把显示的公钥添加到自己企业 GitLab 账号的 SSH Keys 设置。在项目创建或关联界面选择「企业 GitLab SSH」，粘贴仓库的 SSH 地址。基准分支留空时使用仓库默认分支。

Studio 用当前用户的密钥检查仓库读取权限。治理文档提交使用操作者的个人密钥，受账号的仓库角色和分支保护规则约束。反馈触发的后台分析和治理同步使用关联仓库的操作者所绑定的密钥。项目负责人或仓库管理员可以用自己的密钥更新后台同步授权。在 GitLab 删除个人公钥或撤销仓库权限会阻止后续对应操作。

项目负责人和仓库管理员可在项目列表或「规划与仓库」解除关联，输入仓库名称确认。解绑保留需求、PRD、评审、固定版本证据和关联历史，并停止后续代码分析与治理同步。访问包含历史 GitLab 证据的项目仍需相应仓库的读取权限。

项目负责人也可输入项目名永久删除项目。删除移除项目内全部记录，使用户提交链接失效；仓库和已提交文档保留。产品规划、产品需求与 PRD 草案统一同步到关联仓库默认分支的 `RoleUnion/projects/<项目 ID>/`，分别使用 `plans/`、`requirements/`、`prds/` 目录，Markdown 保存正文，JSON 保存来源、版本、证据与评审关系。

## 本地启动

准备 Node.js 22 或更高版本，在仓库根目录安装锁定的依赖。

```sh
npm ci
```

将 [.env.example](.env.example) 复制为 `.env`，完成以下配置。

| 配置 | 填写内容 |
| --- | --- |
| Google 登录 | 在 Google Cloud 创建 Web 应用 OAuth 客户端，设置 `ROLEUNION_GOOGLE_CLIENT_ID` 和 `ROLEUNION_GOOGLE_CLIENT_SECRET`。授权重定向 URI 为 `{ROLEUNION_ORIGIN}/apps/studio/api/auth/google/callback`。邮箱登录随 Studio 提供。 |
| GitHub 仓库授权 | 配置 GitHub App 的 App ID、slug、Client ID、Client secret 和私钥。回调地址为 `{ROLEUNION_ORIGIN}/apps/studio/api/auth/callback`。使用 Contents 读写权限和 Metadata 只读权限，关闭 Webhook。服务多个组织时允许 Any account 安装。 |
| 企业 GitLab SSH | 将 `ROLEUNION_GITLAB_SSH_HOST` 设为企业 GitLab 的 SSH 主机名，可带端口。将 `ROLEUNION_GITLAB_WEB_ORIGIN` 设为 GitLab 的 HTTPS 源地址。将 `ROLEUNION_GITLAB_KNOWN_HOSTS` 设为包含已核实主机公钥的 `known_hosts` 文件绝对路径。RoleUnion 服务需要能连到该主机的 SSH 端口，并安装 Git、OpenSSH 和 `ssh-keygen`。 |
| 反馈入口邮箱登录 | 先输入邮箱；已注册邮箱输入密码登录，未注册邮箱输入两次一致的密码创建账号。密码加盐哈希随账号记录保存在 `ROLEUNION_DATA_DIR/feedback-accounts`，请将其包含在数据备份中。 |
| 密码找回邮件 | 配置 `ROLEUNION_SMTP_HOST`、`ROLEUNION_SMTP_PORT`、`ROLEUNION_SMTP_USER`、`ROLEUNION_SMTP_PASSWORD` 和 `ROLEUNION_MAIL_FROM`。Gmail 使用 `smtp.gmail.com:465` 和应用专用密码。SMTP 强制 TLS。未配置时密码登录和注册仍可用，找回密码会明确提示邮件服务未配置。 |
| 飞书登录 | 设置 `ROLEUNION_FEISHU_APP_ID` 和 `ROLEUNION_FEISHU_APP_SECRET`。在飞书自建应用中启用网页登录，开通基本用户信息权限并发布应用，将 `{ROLEUNION_ORIGIN}/apps/studio/api/feedback/feishu/callback` 添加到重定向 URL。 |
| 企业微信登录 | 设置 `ROLEUNION_WECOM_CORP_ID`（企业 ID）、`ROLEUNION_WECOM_AGENT_ID` 和 `ROLEUNION_WECOM_SECRET`（自建应用的 AgentId 和 Secret）。配置企业微信授权登录的回调域、应用可信域名和服务器可信 IP，供应用可见范围内的成员登录。回调地址为 `{ROLEUNION_ORIGIN}/apps/studio/api/feedback/wecom/callback`。 |
| 会话密钥 | 将随机密钥写入 `ROLEUNION_SESSION_SECRET`。可用下方命令生成。 |
| 模型服务 | 设置 `ROLEUNION_LLM_BASE_URL`、`ROLEUNION_LLM_API_KEY` 和 `ROLEUNION_LLM_DEFAULT_MODEL`。服务需兼容 OpenAI 接口并支持 JSON object 响应和图片输入。上传的截图会发送给模型服务，本地会话保存截图观察摘要。原始反馈、相关规划和分析所需的代码片段会发给该服务。 |

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

GitHub App 的 PEM 私钥可放在双引号中，用字面量 `\n` 表示换行。配置完成后运行 `npm run dev`，打开[本地 Studio](http://localhost:8787/apps/studio/)。

## 自托管与验证

生产环境使用 `npm start`。将 `ROLEUNION_ORIGIN` 设为对外的 HTTPS 源地址，使用同一源下的 `/apps/studio/api/auth/callback` 作为 GitHub App 回调，并通过反向代理原样转发 `/apps/studio/`。健康检查路径为 `/apps/studio/api/health`。

忘记密码时，系统向注册邮箱发送 6 位验证码，有效期 10 分钟；每次最多尝试 5 次，每 60 秒可重发，同一邮箱每小时最多发送 5 次。验证码验证通过后，需在 5 分钟内设置并确认新密码。新验证码使旧凭证失效；重置成功后退出该账号的已有会话，并返回密码登录。验证码与重置凭证只保存带服务密钥的摘要，重启保留有效期和次数限制。

服务按单实例运行，项目、对话和评审记录保存在 `ROLEUNION_DATA_DIR`。为该目录配置持久存储和备份。企业 GitLab 个人私钥保存在 `gitlab-user-keys`，GitHub Deploy key 私钥保存在 `repository-keys`。限制这两个目录及其备份的读取权限。

访谈会收集用户给出的影响范围与发生频率，按固定五档规则计算 100 分制优先级。“需求追踪”展示需求、候选改动与 PRD 关系；“用户需求”可维护实现状态，默认隐藏已上线和已拒绝项。已授权的仓库自动同步治理记录。详见[评分、状态和治理目录说明](docs/requirements-governance.md)。

运行 `npm run check` 可执行开源边界检查和端到端集成测试。测试使用受控的 GitHub、GitLab 和模型响应，覆盖仓库权限、治理同步、规划裁定、代码证据、草案评审和重启恢复。

试用时可选一批已评审的历史需求，比较产品经理从阅读原话到完成评审的实际用时，并复核拒绝理由、合并范围以及 PRD 引用的证据。

本仓库提供采用 Apache-2.0 许可的 Community Core，包含 Studio、服务端和文件存储实现。[架构说明](ARCHITECTURE.md) · [开源与部署边界](docs/repository-boundary.md) · [许可证](LICENSE)
