import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindResumeDetail, matchesResumeDetail } from '../lib/lib/resume-detail-identity.js'
import { LiepinSearchEvidence } from '../lib/lib/platforms/liepin/search-evidence.js'
const text='陈先生 Java开发 工作经历：负责订单系统研发及数据库优化。'.repeat(8)
const candidate={key:'candidate',name:'陈先生',resumeText:text,sourceUrl:'https://lpt.liepin.com/recommend'}
const page=()=>({tabId:1,snapshotId:'old',documentId:'doc',url:candidate.sourceUrl,items:[{ref:'dialog',role:'dialog',name:'推荐职位： Java开发',states:[]},{ref:'identity',role:'text',name:'陈先生',dialogRef:'dialog'},{ref:'send',role:'button',name:'立即沟通',dialogRef:'dialog'},{ref:'outside',role:'button',name:'立即沟通'}],dialogs:[{ref:'dialog',text:'推荐职位：\nJava开发\n'+text}]})

test('the saved full resume binds fresh refs in the same foreground document without requiring list summary equality',()=>{
 const p=page(),binding=bindResumeDetail(p,candidate)
 assert.ok(binding)
 const fresh=structuredClone(p);fresh.snapshotId='fresh';fresh.items[2].ref='new-send'
 assert.equal(matchesResumeDetail(binding,fresh,candidate.key,['new-send','identity']),true)
 const parentOwned=structuredClone(fresh);delete parentOwned.items[2].dialogRef;parentOwned.items[2].parentRef='dialog'
 assert.equal(matchesResumeDetail(binding,parentOwned,candidate.key,['new-send','identity']),true)
})
test('a saved resume never authorizes another document, person, background button or conflicting foreground',()=>{
 const p=page(),binding=bindResumeDetail(p,candidate)
 assert.equal(matchesResumeDetail(binding,p,candidate.key,['outside','identity']),false)
 for(const change of [q=>{q.documentId='other'},q=>{q.tabId=2},q=>{q.dialogs[0].text='陈先生 其他人的不同工作项目'.repeat(20)},q=>{q.dialogs.push({ref:'other',text})},q=>{q.items[0].states=['hidden']}]){
  const next=structuredClone(p);change(next);assert.equal(matchesResumeDetail(binding,next,candidate.key,['send','identity']),false)
 }
 assert.equal(matchesResumeDetail(undefined,p,candidate.key,['send']),false)
 assert.equal(matchesResumeDetail(binding,p,'other-candidate',['send']),false)
 assert.equal(bindResumeDetail(p,{...candidate,resumeText:'陈先生'}),undefined)
})
test('the current foreground source binds separately from accumulated sections, and only the activity hint is ignored',()=>{
 const p=page(),saved={...candidate,resumeText:p.dialogs[0].text+'\n项目经历：另行读取的订单迁移、上线及维护职责。'}
 assert.equal(bindResumeDetail(p,saved),undefined,'accumulated text cannot silently become a foreground grant')
 const binding=bindResumeDetail(p,saved,p.dialogs[0].text)
 assert.ok(binding)
 const fresh=structuredClone(p)
 fresh.dialogs[0].text=fresh.dialogs[0].text.replace('Java开发','Java开发\nTa在线，回复更快～')
 assert.equal(matchesResumeDetail(binding,fresh,candidate.key,['send','identity']),true)
 fresh.dialogs[0].text=fresh.dialogs[0].text.replace('数据库优化','市场推广')
 assert.equal(matchesResumeDetail(binding,fresh,candidate.key,['send','identity']),false)
 const other=page();other.dialogs[0].text='陈先生 工作经历：另一家公司的不同项目。'.repeat(20)
 assert.equal(bindResumeDetail(other,saved,p.dialogs[0].text),undefined)
 const blockedParent=structuredClone(p)
 blockedParent.items.push({ref:'hidden-parent',role:'group',parentRef:'dialog',states:['hidden']})
 delete blockedParent.items[2].dialogRef;blockedParent.items[2].parentRef='hidden-parent'
 assert.equal(matchesResumeDetail(binding,blockedParent,candidate.key,['send']),false)
})
test('foreground recommended-job header is evidence; a resume job mention or same-name association ambiguity is not',()=>{
 const evidence=new LiepinSearchEvidence({getInspection:()=>undefined}),p=page()
 const job={jobId:'host-job',jobName:'Java开发',platformJobs:[{id:'linked-job',name:'Java开发'}]}
 assert.equal(evidence.position(p,job,{ref:'dialog'}).ok,true)
 assert.equal(evidence.position(p,{...job,jobName:'产品',platformJobs:[{id:'product',name:'产品'}]},{ref:'dialog'}).ok,false)
 assert.equal(evidence.position(p,{...job,platformJobs:[...job.platformJobs,{id:'other-linked-job',name:'Java开发'}]},{ref:'dialog'}).ok,false)
 assert.equal(evidence.position({...p,dialogs:[{ref:'dialog',text:'工作经历：推荐职位：Java开发'}]},job,{ref:'dialog'}),undefined)
 assert.throws(()=>evidence.position({...p,items:p.items.map(i=>i.ref==='dialog'?{...i,states:['blocked_by_dialog']}:i)},job,{ref:'dialog'}),/UNREADABLE/)
})
test('standalone detail tab without dialogs binds and verifies refs in the same detail document',()=>{
 const tabCandidate={key:'tab-candidate',name:'辛女士',resumeText:text.replaceAll('陈先生','辛女士'),sourceUrl:'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&jobId=159966116'}
 const tabPage=()=>({tabId:9,snapshotId:'s1',documentId:'tab-doc',url:tabCandidate.sourceUrl,text:'人才ID:669471715\n'+tabCandidate.resumeText,dialogs:[],items:[{ref:'id1',role:'div',name:'辛女士',states:['enabled']},{ref:'hi',role:'div',name:'立即Hi聊',states:['enabled']}]})
 const p=tabPage(),binding=bindResumeDetail(p,tabCandidate)
 assert.ok(binding)
 assert.equal(matchesResumeDetail(binding,p,tabCandidate.key,['hi','id1']),true)
 const wrongTab=structuredClone(p);wrongTab.tabId=10
 assert.equal(matchesResumeDetail(binding,wrongTab,tabCandidate.key,['hi','id1']),false)
 const hiddenBtn=structuredClone(p);hiddenBtn.items[1].states=['hidden']
 assert.equal(matchesResumeDetail(binding,hiddenBtn,tabCandidate.key,['hi','id1']),false)
})
test('standalone detail tab tolerates async UI mutations between read, record and greet while rejecting different resumes',()=>{
 const cachedResume=[
  '人才ID:648764142 活跃时间:2026.12.07',
  '王先生',
  '24小时内活跃',
  '26岁 4年经验 本科 现居·青岛',
  '求职意向：hris专员 北京 全职 1.5-1.8万/月',
  '工作经历：负责HRIS系统实施与薪酬考勤模块配置优化',
  '项目经历：主导集团人事数字化平台上线与主数据治理',
  '教育经历：长春工业大学 信息管理与信息系统 本科',
  '证书：项目管理专业人员资格认证 PMP',
 ].join('\n')
 const tabCandidate={key:'job51-candidate',name:'王先生',resumeText:cachedResume,sourceUrl:'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=648764142&jobId=159966116'}
 const recordPage={
  tabId:9,snapshotId:'s-record',documentId:'tab-doc',url:tabCandidate.sourceUrl,dialogs:[],
  text:cachedResume.replace('24小时内活跃','24小时内活跃\n近期有企业电话沟通过\n立即Hi聊')+'\n相似人才推荐：李女士',
  items:[{ref:'id1',role:'div',name:'王先生',states:['enabled']},{ref:'hi',role:'button',name:'立即Hi聊',states:['enabled']}],
 }
 const binding=bindResumeDetail(recordPage,tabCandidate,cachedResume)
 assert.ok(binding,'cached read text should bind even when async UI elements appear before record')
 const greetPage=structuredClone(recordPage)
 greetPage.snapshotId='s-greet'
 greetPage.text=cachedResume.replace('电话沟通','').replace('求职意向：','热门标签\n求职意向：')
 assert.equal(matchesResumeDetail(binding,greetPage,tabCandidate.key,['hi','id1']),true)
 const otherPerson=structuredClone(greetPage)
 otherPerson.text='王先生\n工作经历：完全不同的电商直播运营与供应链管理经验，负责千万级GMV增长。'.repeat(4)
 assert.equal(matchesResumeDetail(binding,otherPerson,tabCandidate.key,['hi','id1']),false)
})
