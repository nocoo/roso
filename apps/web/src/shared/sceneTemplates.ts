import type { MeetingScene } from './types.ts'

export interface SceneTemplate {
	overviewTitle: string
	overviewEmpty: string
	showDecisions: boolean
	decisionsTitle: string
	decisionsEmpty: string
	showActions: boolean
	actionsTitle: string
	actionsEmpty: string
	entitiesTitle: string
	risksTitle: string
	promptGuidance: string
}

const DEFAULT_TEMPLATE: SceneTemplate = {
	overviewTitle: '全局总览',
	overviewEmpty: '正在监听双轨转录，AI 将随讨论演进自动提炼总览、关键决策与待办事项…',
	showDecisions: true,
	decisionsTitle: '关键决策',
	decisionsEmpty: '等待识别明确结论…',
	showActions: true,
	actionsTitle: 'Action Items',
	actionsEmpty: '暂无待办项',
	entitiesTitle: '人物与名称',
	risksTitle: '风险与待确认',
	promptGuidance:
		'Standard team/engineering meeting: synthesize overview, explicit decisions, and concrete action items with owners.',
}

const SCENE_TEMPLATES: Partial<Record<MeetingScene, SceneTemplate>> = {
	学习课程: {
		overviewTitle: '课程摘要',
		overviewEmpty: '正在监听课程内容，AI 将自动提炼知识脉络与核心概念…',
		showDecisions: true,
		decisionsTitle: '核心知识点',
		decisionsEmpty: '等待提炼核心概念与要点…',
		showActions: false,
		actionsTitle: '课后练习',
		actionsEmpty: '暂无练习事项',
		entitiesTitle: '关键概念与人物',
		risksTitle: '易错点与待查',
		promptGuidance:
			'Course/study session: extract core concepts, definitions, frameworks, and key takeaways into decisions and structured timeline blocks. Do NOT fabricate Action Items unless explicit assignments or homework are stated.',
	},
	讲座: {
		overviewTitle: '讲座摘要',
		overviewEmpty: '正在监听讲座内容，AI 将自动梳理讲者观点与论据…',
		showDecisions: true,
		decisionsTitle: '核心观点',
		decisionsEmpty: '等待提炼讲者核心观点…',
		showActions: false,
		actionsTitle: '延伸阅读',
		actionsEmpty: '暂无延伸事项',
		entitiesTitle: '嘉宾与核心概念',
		risksTitle: '争议与待核实',
		promptGuidance:
			'Talk/lecture session: capture speaker theses, insights, evidence, and notable examples in decisions and structured timeline blocks. Do NOT fabricate Action Items.',
	},
	医疗问诊: {
		overviewTitle: '问诊摘要',
		overviewEmpty: '正在监听问诊对话，AI 将自动整理症状描述、诊断判断与医嘱…',
		showDecisions: true,
		decisionsTitle: '诊断与医嘱要点',
		decisionsEmpty: '等待记录医生判断与说明…',
		showActions: true,
		actionsTitle: '用药与复查事项',
		actionsEmpty: '暂无医嘱待办',
		entitiesTitle: '症状、药物与医生',
		risksTitle: '注意事项与风险',
		promptGuidance:
			'Medical consultation: accurately record symptoms, clinical assessment, medication dosage/frequency, precautions, and follow-up timing.',
	},
	家庭讨论: {
		overviewTitle: '讨论摘要',
		overviewEmpty: '正在监听讨论对话，AI 将自动归纳共识与家庭安排…',
		showDecisions: true,
		decisionsTitle: '达成的共识',
		decisionsEmpty: '等待记录讨论共识…',
		showActions: true,
		actionsTitle: '分工与待办',
		actionsEmpty: '暂无安排事项',
		entitiesTitle: '成员与事项',
		risksTitle: '待确认事项',
		promptGuidance:
			'Family discussion: capture shared plans, preferences, and practical arrangements in concise, warm Chinese.',
	},
	'1v1': {
		overviewTitle: '沟通摘要',
		overviewEmpty: '正在监听 1v1 对话，AI 将自动提炼相互反馈与跟进事项…',
		showDecisions: true,
		decisionsTitle: '共识与反馈',
		decisionsEmpty: '等待记录沟通要点…',
		showActions: true,
		actionsTitle: '跟进事项',
		actionsEmpty: '暂无跟进项',
		entitiesTitle: '涉及人员与项目',
		risksTitle: '待跟进风险',
		promptGuidance:
			'1v1 conversation: focus on mutual feedback, blockers, growth goals, and concrete next steps.',
	},
	客户交流: {
		overviewTitle: '交流摘要',
		overviewEmpty: '正在监听客户沟通，AI 将自动提炼核心诉求、异议与交付承诺…',
		showDecisions: true,
		decisionsTitle: '客户诉求与结论',
		decisionsEmpty: '等待提炼客户核心诉求…',
		showActions: true,
		actionsTitle: '跟进与交付项',
		actionsEmpty: '暂无跟进项',
		entitiesTitle: '客户方与产品',
		risksTitle: '异议与风险',
		promptGuidance:
			'Customer call: capture customer pain points, requirements, objections, commitments, and concrete follow-ups.',
	},
}

export function getSceneTemplate(scene?: MeetingScene | string): SceneTemplate {
	if (scene && scene in SCENE_TEMPLATES) {
		return SCENE_TEMPLATES[scene as MeetingScene] ?? DEFAULT_TEMPLATE
	}
	return DEFAULT_TEMPLATE
}
