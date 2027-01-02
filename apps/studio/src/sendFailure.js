export function sendFailure(error, sent) {
  if (sent) return { label: '等待刷新', message: '消息已发送，但未能加载回复。请刷新页面查看。' };
  if (error.code === 'OUT_OF_SCOPE') {
    return { label: '请调整提问', message: '该问题超出小鲸的回答范围，请调整提问内容。' };
  }
  if (error.code === 'NETWORK_ERROR') {
    return { label: '等待重试', message: '消息发送失败，请检查网络后重试。' };
  }
  if (error.status >= 500 || error instanceof SyntaxError) {
    return { label: '等待重试', message: '小鲸暂时无法响应，请稍后重试。' };
  }
  return { label: error.status === 401 ? '请重新登录' : '发送失败', message: error.message };
}
