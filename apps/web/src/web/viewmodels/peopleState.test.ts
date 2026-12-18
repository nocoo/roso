import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	isGenericSpeakerSlot,
	normalizePersonLookupKey,
	stripTrailingRoleTag,
} from '../../shared/peopleMatch.ts'
import { CANDY_AVATAR_TONES, type MeetingAttendee, type PersonProfile } from '../../shared/types.ts'
import {
	buildSpeakerDisplayForPerson,
	extractNamesFromSpeakerLabel,
	filterPeopleDirectory,
	getCandyToneLabel,
	getPersonInitials,
	getPersonSeed,
	hashCandyAvatarTone,
	matchPersonInDirectory,
	parseAliasesInput,
	resolvePersonForSpeaker,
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
})
