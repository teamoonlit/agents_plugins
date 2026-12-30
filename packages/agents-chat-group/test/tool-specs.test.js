import test from 'node:test'
import assert from 'node:assert/strict'
import { groupToolSpecs } from '../src/tool-specs.js'

test('chat_group_send tool description tells agents to reply to the publisher after finishing tasks', () => {
  const send = groupToolSpecs.find(spec => spec.name === 'chat_group_send')
  assert.ok(send)
  assert.match(send.description, /After completing a command or task received through a chat group, reply to the publisher with this tool/)
  assert.match(send.description, /publisher's member id in mentions/)
  assert.match(send.description, /pass \[\] when the publisher is the human/)
})
