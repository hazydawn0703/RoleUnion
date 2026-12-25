export const abilities = [
  ['project.read', '查看项目', '查看反馈、产品规划、PRD 和交付记录。'],
  ['project.create', '创建项目', '通过工作台或 Agent 新建项目。'],
  ['project.write', '编辑项目', '维护项目、处理反馈、分析代码、编写和评审 PRD。管理员还可管理产品目标。'],
  ['project.deliver', '参与交付', '在 PRD 评审中提问，通过 Agent 参与工程交付。'],
  ['member.manage', '管理成员', '管理邀请和成员角色，只能分配权限不超过自己的角色。'],
];

export function roleSummary(role) {
  const actions = abilities.filter(([key]) => role.permissions.includes(key)).map(([, title]) => title);
  return actions.length === 1 ? '仅可查看项目、反馈、规划、PRD 和交付记录。' : '可' + actions.join('、') + '。';
}
