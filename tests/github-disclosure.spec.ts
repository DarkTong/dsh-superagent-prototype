import { expect, it } from 'vitest'
import { commentTrigger, issueTrigger, pullTrigger } from '../src/sources/github-trigger.ts'
import { automated, automatedBody, DISCLOSURE } from '../src/sources/disclosure.ts'

const person = { login: 'DarkTong', type: 'User' }
const marker = (text: string) => `${text}\n\n<!-- dsh-superagent:abc -->`

it('treats a person\'s comment on a shared account as human', () => {
  const trigger = commentTrigger({ id: 1, body: 'please fix this', user: person, created_at: '2026-11-11T00:00:00Z' },
    { number: 5, isPr: false }, 'conversation', 'DarkTong')
  expect(trigger.human).toBe(true)
  expect(trigger.actor.id).toBe('DarkTong')
})

it('treats the agent\'s own marked comment as not human', () => {
  const trigger = commentTrigger({ id: 2, body: marker('done'), user: person, created_at: '2026-11-11T00:00:00Z' },
    { number: 5, isPr: false }, 'conversation', 'DarkTong')
  expect(trigger.human).toBe(false)
})

it('treats a person\'s issue body without the disclosure line as human', () => {
  const trigger = issueTrigger({ number: 7, title: 'Bug', body: 'something is broken', user: person,
    created_at: '2026-11-11T00:00:00Z', html_url: '' }, 'DarkTong')
  expect(trigger.human).toBe(true)
})

it('treats the agent\'s own disclosed issue body as not human', () => {
  const trigger = issueTrigger({ number: 8, title: 'Bug', body: `${DISCLOSURE}\n\ninvestigation`, user: person,
    created_at: '2026-11-11T00:00:00Z', html_url: '' }, 'DarkTong')
  expect(trigger.human).toBe(false)
})

it('treats the agent\'s own disclosed PR body as not human', () => {
  const trigger = pullTrigger({ number: 9, title: 'fix', body: `${DISCLOSURE}\n\nfix`, user: person,
    created_at: '2026-11-11T00:00:00Z', html_url: '' }, 'DarkTong')
  expect(trigger.human).toBe(false)
  expect(trigger.meta.isPr).toBe(true)
})

it('recognizes the disclosure line and the trailing marker', () => {
  expect(automatedBody(`${DISCLOSURE}\n\nbody`)).toBe(true)
  expect(automatedBody('a person quoting later\n\n' + DISCLOSURE)).toBe(false)
  expect(automated(marker('text'))).toBe(true)
  expect(automated('plain text')).toBe(false)
})
