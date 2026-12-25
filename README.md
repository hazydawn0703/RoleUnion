# RoleUnion

**RoleUnion 帮助软件团队围绕产品目标做出有证据可查、上线后能验证的决策。** 团队可以从一项投入追溯到用户当时遇到的困难、支持它的规划原文和现有代码，也可以在交付后核对业务指标和用户回访，决定下一步做什么。

[进入 Workspace](https://roleunion.com/workspace/) · [本地启动](#本地启动) · [Workspace 与 Studio 的职责](docs/workspace-and-studio.md) · [需求治理](docs/requirements-governance.md)

## 一次交付，两个不同的结果

假设你负责一家电商平台的新客户体验。有人说「能不能把后台全部翻译成中文？」团队怎样确定先做哪一部分，又怎样知道改动有效？

1. **定义成功。** 负责人在 Workspace 启用「让新客户独立完成首次配置」。目标包含两条标准，首次配置完成率从 45% 提升到至少 75%，非技术管理员遇到报错时能独立修正。团队还希望降低客服成本，计划让配置类工单减少 30%。
2. **从原话判断范围。** 用户通过 Studio 告诉小鲸「我看不懂英文报错，每次都要请工程师帮忙」。小鲸追问发生场景、影响范围和频率，请用户确认期望结果与验收条件。其他页面的翻译诉求如果符合长期方向但缺少当前目标依据，会保留在机会池。
3. **比较方案。** AI 关联有依据的目标和相似反馈。团队核对固定提交中的实现，比较翻译整个后台与改进配置向导的范围，选择先让向导解释错误和修正方法，在 PRD 中留下投入理由与验收条件。
4. **共享交付。** 智能配置向导以独立配置为主目标，关联降低客服成本。两个目标页打开同一份 PRD，团队只交付一次。代码合并后，团队按需求登记上线凭据。
5. **分别复盘。** 团队登记完成率为 78%，但工单只减少了 8%。小鲸的站内回访还发现部分管理员需要工程师协助。完成率达标，工单降幅没有达标，独立操作仍有反例。负责人可以决定继续改善异常引导，并记录下一次要验证的结果。

以上为演示数据。指标变化和用户反馈提供判断依据，单凭上线时间无法确定因果关系。

## 团队如何分工

| 使用者 | 工作位置 | 可以做什么 |
| --- | --- | --- |
| 需求提出者 | Studio | 通过邀请链接与小鲸对话，上传截图、确认需求和验收条件，查看本人进度并回答站内回访 |
| 项目负责人 | Workspace | 制定目标和成功标准，决定是否提取机会评估，选择方案，确认复盘结论及后续投入 |
| 产品协作者 | Workspace | 维护规划，核对 AI 依据，修正目标关联，比较候选改动、评审 PRD、登记指标和上线状态 |
| 仓库管理员与工程团队 | Workspace、MCP、代码仓库 | 管理授权，在完整治理模式下通过规格、PR 和检查结果跟踪工程交付 |

**AI 的权限有明确边界。** 规划明确支持才接纳，明确矛盾且复核通过才自动拒绝，依据不足由人裁定。AI 把反馈与具体成功标准关联，团队可以纠正或暂停自动关联。AI 可以提出复盘建议，目标变更、PRD 采纳和最终成效判断由人确认。

## 从空项目到第一次复盘

1. 按下方接入说明连接仓库，准备长期方向和明确的产品边界。在「产品规划」的目标区填写希望改善的结果、复盘日和至少一条量化或定性标准。在同一页面管理产品战略和机会池。系统先核对战略原文，再按目标成功标准关联需求。
2. 复制需求链接给用户。每段访谈最多上传 5 张 PNG、JPEG 或 WebP 截图，每张最多 2 MiB。用户确认后，独立需求和缺陷分别登记。
3. 在「用户需求」核对原话、规划和目标匹配依据，按需要关联或拆开同类反馈。没有主目标的已接纳需求进入「机会池」，默认暂停正式代码分析。负责人可单独提取评估。进入 PRD 前要先确定主目标。
4. 在「候选改动」查看已有行为、建议改动与待核实项，按需拆分或合并。选择改动并写明理由，跨目标时指定统一主目标。在「PRD 草案」核对证据，编辑、退回、拒绝或采纳。采纳后可导出 Markdown。
5. 需求上线后登记 HTTPS 发布或部署验证链接。原提出者下次打开 Studio 可回答小鲸的回访。团队在目标页登记指标、统计区间和来源，结合站内提示生成 AI 复盘建议。负责人在重要变化发生时和观察期结束时确认下一步。

当前版本采用人工登记业务指标与站内回访。回访无需外发邮件，打开或刷新 Workspace 可查看待复盘事项。未回复和未试用均不能算作已解决。

## 协作与仓库接入

反馈用户通过项目链接选择已启用的登录方式。使用同一方式和账号登录可继续此前的访谈。邮箱、飞书和企业微信各自保存会话归属。项目负责人可在「项目设置」按 GitHub 用户名邀请成员。**产品协作者**可以管理规划、查看代码证据和评审 PRD，**仓库管理员**负责连接仓库。受邀人登录 Workspace 后，在「我的项目」接受邀请。

在 Workspace 打开「创建项目」，签发个人令牌并复制 MCP 地址。在 Codex 的 MCP 设置或 WorkBuddy 的自定义连接器中选择 Streamable HTTP，设置 `Authorization: Bearer <令牌>`。令牌随当前 GitHub 会话到期，可在 Workspace 撤销。打开仓库后对 Agent 说“通过 RoleUnion MCP 接入当前仓库，先检查产品规划和已有规格，再让我选择治理方式”。也可以在对话中给出 `owner/repo`。

- **需求治理**接入要求用户有仓库写权限，GitHub App 有 Contents 读取权限。项目可立即收集反馈，产品规划和评审记录保存在 RoleUnion。受保护的默认分支支持接入。
- **完整治理**使用 GitHub App 打开接管草稿 PR，需要 Contents 和 Pull requests 读写权限，核验工程变更需要 Checks 读取权限。合并接管 PR 后，团队在原仓库评审规格、实现和测试，并从 Workspace 或 MCP 查看交付状态。[规格治理流程](docs/requirements-governance.md#仓库规格)

项目负责人和仓库管理员可在项目列表或「项目设置」解除关联，历史需求、PRD、评审与证据仍可查询。项目负责人可永久删除项目，删除后反馈链接失效，仓库中的提交属于 Git 历史。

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
| 模型服务 | 设置 `ROLEUNION_LLM_BASE_URL`、`ROLEUNION_LLM_API_KEY` 和 `ROLEUNION_LLM_DEFAULT_MODEL`。服务需兼容 OpenAI 接口并支持 JSON object 响应和图片输入。截图会发送给模型服务，本地会话只保存截图观察摘要。分析按任务发送用户反馈、规划、目标标准和相关代码片段。生成复盘建议时还会发送指标、来源说明和回访内容。 |

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

GitHub App 的 PEM 私钥可放在双引号中，用字面量 `\n` 表示换行。配置完成后运行 `npm run dev`，打开[本地 Workspace](http://localhost:8787/workspace/)。

## 自托管与验证

生产环境使用 `npm start`。将 `ROLEUNION_ORIGIN` 设为对外的 HTTPS 源地址，使用同一源下的 `/workspace/api/auth/callback` 作为 GitHub App 回调，并通过反向代理原样转发 `/workspace/` 和 `/apps/studio/`。健康检查路径为 `/workspace/api/health`。

忘记密码时，系统向注册邮箱发送 6 位验证码，有效期 10 分钟；每次最多尝试 5 次，每 60 秒可重发，同一邮箱每小时最多发送 5 次。验证码验证通过后，需在 5 分钟内设置并确认新密码。新验证码使旧凭证失效；重置成功后退出该账号的已有会话，并返回密码登录。验证码与重置凭证只保存带服务密钥的摘要，重启保留有效期和次数限制。

服务按单实例运行，项目、对话和评审记录保存在 `ROLEUNION_DATA_DIR`。为该目录配置持久存储和备份。使用 Deploy key 时，目录中的 `repository-keys` 还包含仓库访问私钥。


运行 `npm run check` 可执行开源边界检查和端到端集成测试。测试使用受控的 GitHub 和模型响应，覆盖 MCP 接入、规格接管、工程变更核验、需求确认、规划裁定、代码证据、草案评审和重启恢复。

试用时可选同一批历史需求，对比人工处理时间、目标误关联和漏关联、正式代码分析次数与重复交付。抽查留在机会池的反馈，复核是否错过重要需求。复盘时检查到期目标是否有可查的证据、负责人结论和明确下一步。

此版本调整了项目存储结构。自托管试用请使用新的 `ROLEUNION_DATA_DIR`，保留旧目录备份。仓库不提供旧项目数据迁移脚本。

本仓库提供采用 Apache-2.0 许可的 Community Core，包含 Workspace、Studio、服务端和文件存储实现。[架构说明](ARCHITECTURE.md) · [开源与部署边界](docs/repository-boundary.md) · [许可证](LICENSE)
