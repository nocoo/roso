import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	isGenericSpeakerSlot,
	normalizePersonLookupKey,
	stripTrailingRoleTag,
} from '../../shared/peopleMatch.ts'
import {
	CANDY_AVATAR_TONES,
	type MeetingAttendee,
	type PersonProfile,
	type WorkspaceEntity,
} from '../../shared/types.ts'
import {
	buildSpeakerDisplayForPerson,
	extractNamesFromSpeakerLabel,
	filterPeopleDirectory,
	formatPersonAvatarLabel,
	getCandyToneLabel,
	getPersonInitials,
	getPersonSeed,
	hashCandyAvatarTone,
	matchPersonInDirectory,
	parseAliasesInput,
	resolvePersonForEntity,
	resolvePersonForSpeaker,
	resolveSpeakerDisplay,
	searchPeopleDirectory,
	toResolvedPersonCard,
} from './peopleState.ts'

describe('peopleState pure ViewModel helpers', () => {
	it('hashes person identities deterministically into candy tones and respects explicit overrides', () => {
		const tone1 = hashCandyAvatarTone('scott@example.com')
		const tone2 = hashCandyAvatarTone('SCOTT@EXAMPLE.COM ')
		assert.equal(tone1, tone2)
		assert.ok((CANDY_AVATAR_TONES as readonly string[]).includes(tone1))
		assert.equal(hashCandyAvatarTone('', null), 'berry')
		assert.equal(hashCandyAvatarTone('alice', 'mint'), 'mint')

		// Spread across multiple distinct names produces varied candy colors
		const distinct = new Set(
			[
				'Alice',
				'Bob',
				'Charlie',
				'David',
				'Eva',
				'Frank',
				'Grace',
				'Henry',
				'Gebi Liang',
				'Shuo Wang',
				'Hill Zhang',
				'Jiatong Wang',
			].map((name) => hashCandyAvatarTone(name)),
		)
		assert.ok(distinct.size >= 4)

		assert.equal(getCandyToneLabel('mint', 'zh'), '薄荷青')
		assert.equal(getCandyToneLabel('mint', 'en'), 'Mint')
	})

	it('computes person seeds, initials, speaker label extraction, and display bindings', () => {
		assert.equal(getPersonSeed({ personId: 'per-1', email: 'a@b.c', name: 'Alice' }), 'per-1')
		assert.equal(getPersonSeed({ id: 'per-2', email: 'a@b.c', name: 'Alice' }), 'per-2')
		assert.equal(getPersonSeed({ email: 'a@b.c', name: 'Alice' }), 'a@b.c')
		assert.equal(getPersonSeed({ name: 'Alice' }), 'Alice')

		assert.equal(getPersonInitials(''), '?')
		assert.equal(getPersonInitials('张伟'), '张伟')
		assert.equal(getPersonInitials('欧阳明'), '阳明')
		assert.equal(getPersonInitials('Scott Wei'), 'SW')
		assert.equal(getPersonInitials('Suki'), 'SU')

		// Size-aware casing & CJK single-char rules
		assert.deepEqual(formatPersonAvatarLabel('Scott Wei', 'xs'), { text: 'S', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('Scott Wei', 'sm'), { text: 'Sw', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('Scott Wei', 'md'), { text: 'SW', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('Scott Wei', 'lg'), { text: 'SW', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('Suki (PM)', 'sm'), { text: 'Su', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('Jan Steberl (ALLYIS INC)', 'md'), {
			text: 'JS',
			script: 'latin',
		})
		assert.deepEqual(formatPersonAvatarLabel('nocoo', 'xs'), { text: 'N', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('nocoo', 'sm'), { text: 'No', script: 'latin' })
		assert.deepEqual(formatPersonAvatarLabel('nocoo', 'md'), { text: 'NO', script: 'latin' })

		// Tiny/small CJK avatars collapse to 1 clear leading glyph; md+ keep 2 glyphs
		assert.deepEqual(formatPersonAvatarLabel('团队', 'xs'), { text: '团', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('团队', 'sm'), { text: '团', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('团队', 'md'), { text: '团队', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('张伟', 'xs'), { text: '张', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('张伟', 'sm'), { text: '张', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('张伟', 'md'), { text: '张伟', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('欧阳明', 'xs'), { text: '欧', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('欧阳明', 'sm'), { text: '欧', script: 'cjk' })
		assert.deepEqual(formatPersonAvatarLabel('我', 'md'), { text: '我', script: 'cjk' })

		// Mixed CJK+Latin phrases never leak trailing lowercase fragments like "am", "rs", "Is"
		assert.deepEqual(formatPersonAvatarLabel('各 Scrum team', 'md'), {
			text: 'ST',
			script: 'latin',
		})
		assert.deepEqual(formatPersonAvatarLabel('各 feature team managers', 'sm'), {
			text: 'Ft',
			script: 'latin',
		})
		assert.deepEqual(formatPersonAvatarLabel('各服务团队 DRIs', 'md'), {
			text: '团队',
			script: 'cjk',
		})
		assert.deepEqual(formatPersonAvatarLabel('各服务团队 DRIs', 'xs'), {
			text: '各',
			script: 'cjk',
		})
		assert.deepEqual(formatPersonAvatarLabel('远端-1 (Shuo Wang)', 'sm'), {
			text: 'Sw',
			script: 'latin',
		})
		assert.deepEqual(formatPersonAvatarLabel('---', 'md'), { text: '?', script: 'latin' })

		assert.deepEqual(extractNamesFromSpeakerLabel('远端-1 (Shuo Wang)'), [
			'Shuo Wang',
			'远端-1 (Shuo Wang)',
		])
		assert.deepEqual(extractNamesFromSpeakerLabel('远端-2'), [])
		assert.deepEqual(extractNamesFromSpeakerLabel(''), [])
		assert.deepEqual(extractNamesFromSpeakerLabel('Shuo Wang'), ['Shuo Wang'])

		assert.equal(buildSpeakerDisplayForPerson('远端-1', 'Shuo Wang'), '远端-1 (Shuo Wang)')
		assert.equal(buildSpeakerDisplayForPerson('远端-1 (Old)', 'Shuo Wang'), '远端-1 (Shuo Wang)')
		assert.equal(buildSpeakerDisplayForPerson('我', 'Zheng Li'), '我 (Zheng Li)')
		assert.equal(buildSpeakerDisplayForPerson('Unknown', 'Shuo Wang'), 'Shuo Wang')
		assert.equal(buildSpeakerDisplayForPerson('远端-1', '  '), '远端-1')
	})

	it('resolves speakers against meeting attendees and global directory including aliases', () => {
		const dir: PersonProfile[] = [
			{
				id: 'per-1',
				name: 'Qihong Wang',
				aliases: ['Pag Wang'],
				title: 'PM',
				background: 'STCA',
				email: 'pag@example.com',
				avatar: '/api/people/per-1/avatar',
				color: 'sky',
				meetingCount: 5,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-2',
				name: 'Shuo Wang',
				aliases: [],
				title: 'Principal Applied Scientist',
				background: 'Same org',
				meetingCount: 2,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
		]
		const attendees: MeetingAttendee[] = [
			{
				personId: 'per-1',
				name: 'Qihong Wang',
				background: 'Host for Friday AMA',
			},
			{
				name: 'Guest Speaker',
				title: 'External Advisor',
			},
		]

		// Resolves via linked attendee alias and backfills avatar/color from directory
		const byAlias = resolvePersonForSpeaker('远端-2 (Pag Wang)', attendees, dir)
		assert.equal(byAlias?.personId, 'per-1')
		assert.equal(byAlias?.avatar, '/api/people/per-1/avatar')
		assert.equal(byAlias?.color, 'sky')
		assert.equal(byAlias?.background, 'Host for Friday AMA')
		assert.equal(byAlias?.fromDirectory, true)

		// Resolves unlinked meeting-only attendee with deterministic candy tone
		const guest = resolvePersonForSpeaker('Guest Speaker', attendees, dir)
		assert.equal(guest?.name, 'Guest Speaker')
		assert.equal(guest?.title, 'External Advisor')
		assert.equal(guest?.fromDirectory, false)
		assert.equal(guest?.color, hashCandyAvatarTone('Guest Speaker'))

		// Resolves directly from global directory when not listed in meeting attendees
		const globalHit = resolvePersonForSpeaker('远端-3 (Shuo Wang)', attendees, dir)
		assert.equal(globalHit?.personId, 'per-2')
		assert.equal(globalHit?.title, 'Principal Applied Scientist')

		// Unlabeled generic speaker returns null
		assert.equal(resolvePersonForSpeaker('远端-1', attendees, dir), null)

		// Direct profile conversion
		const direct = toResolvedPersonCard(dir[0] as PersonProfile)
		assert.equal(direct.color, 'sky')
		assert.equal(direct.meetingCount, 5)
	})

	it('filters and sorts people directory and parses alias input strings', () => {
		const people: PersonProfile[] = [
			{
				id: 'per-a',
				name: 'Alice',
				aliases: ['Ali'],
				title: 'Staff Engineer',
				background: 'Infra',
				email: 'alice@example.com',
				meetingCount: 1,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-b',
				name: 'Bob',
				aliases: [],
				title: 'VP Engineering',
				meetingCount: 4,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
		]

		const all = filterPeopleDirectory(people, '')
		assert.deepEqual(
			all.map((p) => p.id),
			['per-b', 'per-a'],
		)
		assert.deepEqual(
			filterPeopleDirectory(people, 'ali').map((p) => p.id),
			['per-a'],
		)
		assert.deepEqual(
			filterPeopleDirectory(people, 'vp').map((p) => p.id),
			['per-b'],
		)
		assert.deepEqual(parseAliasesInput('Pag Wang, pag wang，Qihong;\n  '), ['Pag Wang', 'Qihong'])
	})

	it('auto-matches speakers unambiguously via normalization, role-tag stripping, first-token, and attendee priority', () => {
		assert.equal(normalizePersonLookupKey('  Ramesh  R.  '), 'ramesh r')
		assert.equal(stripTrailingRoleTag('Alex Yuan (PM)'), 'Alex Yuan')
		assert.equal(isGenericSpeakerSlot('远端-2'), true)
		assert.equal(isGenericSpeakerSlot('远端'), true)
		assert.equal(isGenericSpeakerSlot('我'), false)
		assert.deepEqual(extractNamesFromSpeakerLabel('远端-2 (远端-2)'), [])
		assert.deepEqual(extractNamesFromSpeakerLabel('远端 (Ramesh R.)'), [
			'Ramesh R.',
			'远端 (Ramesh R.)',
		])
		assert.deepEqual(extractNamesFromSpeakerLabel('我'), ['我'])
		assert.equal(buildSpeakerDisplayForPerson('远端 (Ramesh R.)', 'Ramesh R'), '远端 (Ramesh R)')
		assert.equal(buildSpeakerDisplayForPerson('远端-1', '我'), '我')
		assert.equal(buildSpeakerDisplayForPerson('远端-2', '远端-2'), '远端-2')

		const dir: PersonProfile[] = [
			{
				id: 'per-ramesh',
				name: 'Ramesh R',
				aliases: [],
				title: 'Partner Director',
				meetingCount: 3,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-alex',
				name: 'Alex Yuan (PM)',
				aliases: [],
				title: 'Principal PM',
				meetingCount: 1,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-fei-c',
				name: 'Fei Chen',
				aliases: [],
				title: 'Senior SWE',
				meetingCount: 2,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-fei-z',
				name: 'Fei Zuo',
				aliases: [],
				title: 'Principal PM',
				meetingCount: 1,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-xukai',
				name: 'Xukai Wu',
				aliases: [],
				title: 'Senior SWE',
				meetingCount: 1,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-zheng',
				name: 'Zheng Li',
				aliases: ['我', 'Me'],
				title: 'EM',
				meetingCount: 5,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
		]

		// Trailing dot normalization
		assert.equal(matchPersonInDirectory('远端-1 (Ramesh R.)', dir)?.id, 'per-ramesh')
		// Role tag stripping
		assert.equal(matchPersonInDirectory('Alex Yuan', dir)?.id, 'per-alex')
		// Unique first-token match
		assert.equal(matchPersonInDirectory('远端-1 (Xukai)', dir)?.id, 'per-xukai')
		// Ambiguous first-token returns null when neither is preferred attendee
		assert.equal(matchPersonInDirectory('Fei', dir), null)
		// Preferred meeting attendee disambiguates first-token match
		assert.equal(
			matchPersonInDirectory('Fei', dir, [{ personId: 'per-fei-z', name: 'Fei Zuo' }])?.id,
			'per-fei-z',
		)
		// Self alias resolves "我" to Zheng Li
		assert.equal(matchPersonInDirectory('我', dir)?.id, 'per-zheng')
		assert.equal(resolvePersonForSpeaker('我', [], dir)?.personId, 'per-zheng')
		// Generic slots & empty lists return null
		assert.equal(matchPersonInDirectory('远端-1', dir), null)
		assert.equal(matchPersonInDirectory('Xukai', []), null)

		// Multi-token ranked keyword search prioritizes exact > prefix > token > attendee boost
		const ranked = searchPeopleDirectory(dir, 'fei', new Set(['per-fei-z']))
		assert.deepEqual(
			ranked.map((p) => p.id),
			['per-fei-z', 'per-fei-c'],
		)
		const multiTok = searchPeopleDirectory(dir, 'principal pm')
		assert.deepEqual(
			multiTok.map((p) => p.id),
			['per-alex', 'per-fei-z'],
		)
		const tokenHit = searchPeopleDirectory(dir, 'wu')
		assert.equal(tokenHit[0]?.id, 'per-xukai')
	})

	it('strips generic remote prefixes once identified and resolves avatars & cards for speakers and person entities', () => {
		const dir: PersonProfile[] = [
			{
				id: 'per-ramesh',
				name: 'Ramesh R',
				aliases: ['Ramesh'],
				title: 'Partner Director',
				background: 'Leads SOX org',
				avatar: '/api/people/per-ramesh/avatar?v=1',
				color: 'cobalt',
				meetingCount: 4,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
			{
				id: 'per-zheng',
				name: 'Zheng Li',
				aliases: ['我', 'Me'],
				title: 'EM',
				color: 'sky',
				meetingCount: 3,
				createdAt: '2026-12-18T00:00:00Z',
				updatedAt: '2026-12-18T00:00:00Z',
			},
		]
		const entities: WorkspaceEntity[] = [
			{
				id: 'ent-1',
				name: 'Mitchell Hashimoto',
				kind: 'person',
				aliases: ['Mitchell', '远端-2'],
				speakerLabel: '远端-2',
				relation: 'HashiCorp co-founder',
			},
			{
				id: 'ent-2',
				name: 'Ramesh R',
				kind: 'person',
				aliases: ['RR'],
				speakerLabel: '远端-1',
				relation: 'Keynote speaker',
			},
			{
				id: 'ent-3',
				name: '远端-3',
				kind: 'person',
				aliases: [],
				speakerLabel: '远端-3',
				relation: '',
			},
			{
				id: 'ent-4',
				name: 'Silvermoon',
				kind: 'project',
				aliases: [],
				relation: 'AI initiative',
			},
		]

		// 1. Empty & unidentified generic slots keep raw slot with no avatar
		assert.deepEqual(resolveSpeakerDisplay('  ', [], dir, entities), {
			displayName: '',
			person: null,
			isIdentified: false,
		})
		const generic = resolveSpeakerDisplay('远端-3', [], dir, entities)
		assert.equal(generic.displayName, '远端-3')
		assert.equal(generic.person, null)
		assert.equal(generic.isIdentified, false)

		// 2. Directory-matched speaker drops "远端-1" prefix and merges entity aliases
		const dirMatch = resolveSpeakerDisplay('远端-1 (Ramesh R.)', [], dir, entities)
		assert.equal(dirMatch.displayName, 'Ramesh R')
		assert.equal(dirMatch.isIdentified, true)
		assert.equal(dirMatch.person?.personId, 'per-ramesh')
		assert.equal(dirMatch.person?.avatar, '/api/people/per-ramesh/avatar?v=1')
		assert.ok(dirMatch.person?.aliases.includes('RR'))

		// 3. Raw generic slot "远端-2" matched via person entity resolves to clean name + synthesized candy card
		const viaEntity = resolveSpeakerDisplay('远端-2', [], dir, entities)
		assert.equal(viaEntity.displayName, 'Mitchell Hashimoto')
		assert.equal(viaEntity.isIdentified, true)
		assert.equal(viaEntity.person?.fromDirectory, false)
		assert.equal(viaEntity.person?.background, 'HashiCorp co-founder')
		assert.deepEqual(viaEntity.person?.aliases, ['Mitchell'])

		// 4. Custom non-directory "远端-4 (刘伟)" strips "远端-4" and synthesizes avatar + card
		const custom = resolveSpeakerDisplay('远端-4 (刘伟)', [], [], [])
		assert.equal(custom.displayName, '刘伟')
		assert.equal(custom.isIdentified, true)
		assert.equal(custom.person?.name, '刘伟')
		assert.equal(custom.person?.fromDirectory, false)

		// 5. Self label "我" resolves to directory profile when aliased, stays raw "我" otherwise
		assert.equal(resolveSpeakerDisplay('我', [], dir, entities).displayName, 'Zheng Li')
		const unmappedSelf = resolveSpeakerDisplay('我', [], [], [])
		assert.equal(unmappedSelf.displayName, '我')
		assert.equal(unmappedSelf.person, null)
		assert.equal(unmappedSelf.isIdentified, false)

		// 6. resolvePersonForEntity returns avatars for identified persons and null for projects / unnamed slots
		assert.equal(resolvePersonForEntity(entities[3] as WorkspaceEntity, [], dir), null)
		assert.equal(resolvePersonForEntity(entities[2] as WorkspaceEntity, [], dir), null)
		const rameshEnt = resolvePersonForEntity(entities[1] as WorkspaceEntity, [], dir)
		assert.equal(rameshEnt?.personId, 'per-ramesh')
		assert.equal(rameshEnt?.fromDirectory, true)
		const mitchellEnt = resolvePersonForEntity(entities[0] as WorkspaceEntity, [], dir)
		assert.equal(mitchellEnt?.name, 'Mitchell Hashimoto')
		assert.equal(mitchellEnt?.background, 'HashiCorp co-founder')
		assert.equal(mitchellEnt?.fromDirectory, false)
	})

	it('sanitizes legacy @eN diarizer epoch suffixes everywhere without creating fake e1 avatars', () => {
		const dir: PersonProfile[] = [
			{
				id: 'per-shuo',
				name: 'Shuo Wang',
				aliases: [],
				title: 'Principal Applied Scientist',
				background: '',
				color: 'sky',
				meetingCount: 3,
				createdAt: '2026-12-20T00:00:00Z',
				updatedAt: '2026-12-20T00:00:00Z',
			},
		]
		assert.equal(isGenericSpeakerSlot('远端-1@e1'), true)
		assert.equal(isGenericSpeakerSlot('参会者-2@e3'), true)
		assert.equal(getPersonInitials('远端-1@e1'), '1')
		assert.equal(getPersonInitials('远端-12@e2'), '12')
		assert.equal(buildSpeakerDisplayForPerson('远端-1@e1', 'Shuo Wang'), '远端-1 (Shuo Wang)')

		const rawLegacy = resolveSpeakerDisplay('远端-1@e1', [], dir, [])
		assert.equal(rawLegacy.displayName, '远端-1')
		assert.equal(rawLegacy.isIdentified, false)
		assert.equal(rawLegacy.person, null)

		const linkedLegacy = resolveSpeakerDisplay('远端-1@e1 (Shuo Wang)', [], dir, [])
		assert.equal(linkedLegacy.displayName, 'Shuo Wang')
		assert.equal(linkedLegacy.isIdentified, true)
		assert.equal(linkedLegacy.person?.personId, 'per-shuo')
	})
})
