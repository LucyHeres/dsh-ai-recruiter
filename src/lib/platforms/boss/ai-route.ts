/** BOSS 推荐寻聘与简历入库的 AI 操作路径。平台页面差异只在本文件维护：
 *  通用提示词按猎聘式「姓名链接 → 在线简历」写成，BOSS 的实际路径是
 *  「推荐牛人 → 职位下拉 → 列表初筛 → 打开简历详情 → 读取正文 → 评估 → 打招呼」。 */

const SOURCING = `BOSS 直聘推荐寻聘路径（本节优先于通用推荐页步骤，冲突时以本节为准）：
入口与页面：从 https://www.zhipin.com/web/chat/recommend 进入；左侧导航点「推荐牛人」。推荐列表可能位于同源 iframe https://www.zhipin.com/web/frame/recommend/?jobid=...；用 browser_list_frames 找到该帧，再用 browser_snapshot(tabId, frameId, format=dom) 读取原页面内的推荐列表，后续刷新保留 frameId。禁止用 browser_navigate、browser_open_tab 或点击链接将 iframe 文档单独打开到顶层，也不要拼接 jobid 导航切换职位。只有 frameInteraction=same-origin 的快照可用于帧内操作；旧扩展不支持时停止并提示更新薪招扩展。BOSS 没有可用的主动人才搜索入口，不要在推荐页寻找关键词搜索或人才搜索。
初始状态：开始列表初筛前，宿主会检查并关闭上次任务残留的简历弹窗；关闭后必须重新观察推荐列表与职位。旧的 /web/frame/c-resume/ 不能直接归属本轮新选人选，也不能读取后保存为新候选人的简历。只有本轮从已初筛卡片打开且已绑定身份的详情才能交给 sourcing_collect 继续；Canvas 帧使用 DOM 快照定位，不调用不支持帧的 browser_accessibility。
弹窗与遮罩层：BOSS 开屏或操作中常在顶层页面（frameId=0）或推荐 iframe 内弹出大型活动/权益/引导弹窗和遮罩层。一旦遇到 ELEMENT_OCCLUDED 或页面被遮挡，第一步立即检查并关闭弹窗（若当前在 iframe 内未看到关闭按钮，立刻调用 browser_snapshot(tabId, frameId=0, format=dom) 检查外层页面）；优先找「×」「关闭」「我知道了」「暂不需要」「以后再说」「跳过」或对无文字关闭图标先 browser_inspect_element 再点击，也可尝试 browser_press_key(Escape)。关闭确认后再切回原推荐 iframe，切勿反复点击被遮挡元素或连续只调 browser_snapshot。
职位选择：顶部右侧显示「职位名 _ 城市 薪资」并带下拉箭头的控件是招聘职位下拉，不是静态标题。点击它打开职位列表，按 platformJobs 的名称/业务 ID 选择目标职位；若下拉中存在同名但不同城市的职位，可结合目标职位的工作地点（城市）与薪资唯一区分，仍无法唯一确定或业务 ID 冲突时停止，不能猜。选中后核对顶部显示的目标职位和当前列表，再读取候选人。URL jobid 只用于复核仍是同一推荐文档，不能代替下拉选择；下拉不可用或选择结果无法核验时才停止并说明。
页面筛选：若固定流程因 boss_filters_not_applied 交回，说明页面筛选控件未自动命中（如页面改版或弹窗结构变化）。请自主观察当前页面找到筛选入口，按 searchFilters 勾选对应的工作经验（覆盖目标区间）与学历（最低学历及以上）并点击确认使列表刷新；若页面无对应筛选项或受权限限制则关闭筛选面板。完成后调用 sourcing_confirm_search(mode=position) 核验当前职位即可自动交回宿主继续高效初筛。
列表初筛：列表项是 li.card-item > .candidate-card-wrap > .card-inner。左列薪资/头像；中列 span.name（姓名，不是链接）、活跃度、年龄/经验/学历、期望、优势、标签；右列工作/教育时间线；最右是该卡的单人「打招呼/立即沟通/立即打招呼/聊一聊」按钮。该按钮的 context.text 只用于列表初筛，不能代替简历正文。
打开与读取详情：初筛通过后，检查同一候选人姓名节点的祖先，点击唯一的 .card-inner 卡片主体打开实际简历。姓名是 span，不能仅凭姓名文本猜链接。点击后必须重新观察；完整正文可能位于 /web/frame/c-resume/ 同源 iframe 的 Canvas 中，用 sourcing_collect 交给宿主逐段捕获、识别并核对图片姓名。右侧「经历概览」仍是摘要，不能作为详细评估依据。个别详情图片未完整识别时，调用 sourcing_skip_candidate 放弃本位，关闭本轮已绑定的详情后继续寻聘；连续多位识别失败时宿主会停止并说明。姓名不符、模型不支持图片或无法确认详情归属时停止，不能保存列表摘要、不能计入人数。
返回与招呼：读取完整详情、评估达标且宿主返回 needsGreeting 后，用已检查属于 lib-standard-resume 的 close-btn 关闭简历，回到原推荐列表，核对当前职位与同一候选人，再点该卡唯一的招呼按钮。未保存该人选或未返回 needsGreeting 时不要直接点招呼。
推进与停止：用「下一页」或滚动推进；若页面出现「没有更多/暂无数据/暂无牛人/已到底」或改版后的同类到底/空列表提示（含固定流程因 boss_list_no_progress 或 boss_card_structure_changed 交回时），先检查顶部「推荐 → 精选 → 最新」是否还有未浏览的 tab，有则切到下一个 tab 并核对职位后交回 sourcing_collect 继续；只有所有可用 tab 均确认到底时，才用真实底部证据调用 sourcing_finish(status=completed) 完成。连续两次推进后卡片 sourceId 集合不变就停止，不要空转。开屏引导、权益、付费、认证弹窗按自身关闭控件处理；付费、会员限制、认证阻碍或页面不支持时调用 sourcing_finish(status=stopped, reason=具体阻碍) 结束，不购买、不索要联系方式、不下载。一次只做一个需要观察结果的动作；同一点击没有产生任何可观察变化时不要重试。`

/** 入库任务从「沟通 → 已获取简历」读取，和猎聘的「人才管理 → 收到简历」
 *  是不同页面；不要再把 BOSS 当作推荐页或人才管理页。 */
export const BOSS_RESUME_IMPORT_ROUTE = `BOSS 直聘简历入库路径（本节优先于通用已收简历步骤）：
从左侧导航「沟通」进入 https://www.zhipin.com/web/chat/index，在「已获取简历」tab 下核对候选人（不在「人才管理」，也不在「推荐牛人」）。页面若显示「全部沟通/我发起的/有简历/已获取简历」等视图，先切到能证明已收到简历的视图；必须看到具体候选人和其附件入口，才建立当前候选人。
按姓名和页面证据选择当前候选人；同名时必须用平台身份、聊天记录或附件上下文区分，不能只按姓名合并。打开该候选人的简历或聊天详情，找到与本人关联的真实附件下载控件，用 task_import_attachment 提交；附件区块、预览区、简历容器都不是下载按钮，不能用列表摘要代替附件。
需要按职位筛选时只操作当前页面真实存在的筛选控件，并在选择后核对当前选中值；不能假设存在「全部职位」或猎聘式的 rc-select。列表用滚动或下一页推进；没有更多已收简历时用 task_finish 说明。登录、认证、付费或附件不可读时停止并说明，不购买、不索要联系方式。`

export const BOSS_SOURCING_ROUTE = SOURCING
