import type { PlatformDefinition } from '../types.js'

/** 前程无忧（51job 企业版 ehire）：入口路径、招呼按钮文案、沟通列表语义与收到简历列表规则。
 *  这里只保留纯元数据和纯页面判断，组件选择器与驱动逻辑放在独立模块。 */
export const job51Definition: PlatformDefinition = {
  sourcingEntry: 'https://ehire.51job.com/Revision/talent/search-recommend',
  sourcingSearchEntry: 'https://ehire.51job.com/Revision/talent/search',
  receivedEntry: 'https://ehire.51job.com/Revision/chat',
  listPaths: ['/Revision/talent/search-recommend', '/Revision/talent/search', '/Revision/chat', '/Revision/talent/management'],
  receivedTab: '已投递',
  greetingLabels: new Set(['立即Hi聊', '立即HI聊', 'Hi聊', '立即沟通', '打招呼', '聊一聊']),
  communication: {
    entries: ['https://ehire.51job.com/Revision/chat'],
    filters: { all: ['全部'], greeted: ['新招呼', '沟通中'], resume_received: ['已投递'] },
    filterTriggers: ['更多'],
    apiOrigins: ['https://ehirej.51job.com', 'https://ehireim.51job.com', 'https://im.51job.com', 'https://chat.51job.com', 'https://weapi.51job.com'],
    scope: page => {
      const url = new URL(page.url)
      const path = url.pathname.replace(/\/$/, '')
      if (path === '/Revision/chat') return 'chat'
      if (path === '/Revision/talent/management') return 'received_list'
    },
    identity: node => {
      const attrs = node?.attributes ?? {}
      const tokens: string[] = []
      for (const key of ['data-resume-id', 'data-resumeid', 'data-id']) {
        const value = String(attrs[key] ?? '').trim()
        if (/^[1-9]\d{4,18}$/.test(value)) tokens.push(`resume:${value}`)
      }
      return tokens
    },
  },
  greeting: { requireDirectButton: true },
  receivedResumes: {
    receivedPath: '/Revision/chat',
    guidance: '前程无忧（51job）优先从「人才沟通（/Revision/chat）」处理已收简历：先点击顶部筛选栏最右侧的「更多」按钮，在弹出面板的「人才标记」下选中「已投递」，筛选出所有已投递/已发送附件简历的人才（会话卡片带「已投」标记）。如提供了 platformJobName，可从顶部「全部职位」右侧选择对应职位，否则保持「全部职位」。选好「已投递」后请在当前页面连续处理候选人：点击左侧带「已投」标记的候选人 → 点击右侧「附件简历」打开预览 → 对底部「下载」链接（<a>下载</a>）调用 task_import_attachment 入库。采完一位候选人后，不要刷新页面、不要重新导航回 /Revision/chat、也不要重复点「更多 → 已投递」；若全屏附件预览层仍盖在列表上，先关闭预览层（点击关闭图标或按 Escape）再直接点击左侧下一位未处理的「已投」候选人。',
  },
}
