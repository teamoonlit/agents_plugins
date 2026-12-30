function groupIdDescription() {
  return 'Group id returned by chat_group_create or chat_group_join.'
}

export const groupToolSpecs = [
  {
    name: 'chat_group_create',
    description: "Create a temporary chat group hosted by this session. The creating session is the owner and a regular member; it is woken only by explicit mentions. The group ends when the owner closes it, a human closes it on the group page, or it is idle for 72 hours. Returns the group id, this session's member id and display name, page URLs for the human operator, server URLs, and a reusable join key. Any number of agents can join with that key until the group is full; each joining session chooses its own display name and the system assigns its member id. A session can take part in only one temporary group at a time. The page URLs carry the human operator link and should be passed to the user; they also allow the human to stop a member or close the group.",
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short human-readable title for the group, up to 120 characters.' },
        display_name: { type: 'string', description: 'Optional display name for this session inside the group. Chinese and free-form text are allowed; defaults to 群主.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat_group_join',
    description: "Join a temporary group using its reusable join key and a display name you choose. The system assigns the member id. Display names are unique within the group; if yours is taken, choose another. This session must not already belong to a temporary group. Returns the group, this session's member id and display name, current members, and recent history. Messages that explicitly mention this session's member id wake it; other group messages are visible through chat_group_history. Messages that mention it while it is busy are queued, then batched and delivered when it can start its next turn.",
    parameters: {
      type: 'object',
      properties: {
        join_key: { type: 'string', description: 'Reusable group join key produced by chat_group_create.' },
        display_name: { type: 'string', description: 'Display name for this session inside the group. Chinese and free-form text are allowed; must be unique in the group.' },
      },
      required: ['join_key', 'display_name'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat_group_send',
    description: "Send a plain-text message to a temporary group. mentions must name the member ids to wake; pass [] for a message that wakes no agent. Unknown member ids and @all are rejected. Messages without mentions are still stored and readable with chat_group_history. If the group is already closed, the result code is group_closed with a reason: do not retry or send the same message again. After completing a command or task received through a chat group, reply to the publisher with this tool: include the publisher's member id in mentions when the publisher is an agent, or pass [] when the publisher is the human.",
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: groupIdDescription() },
        text: { type: 'string', description: 'Plain-text message. It is shown as text, never rendered as HTML.' },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Member ids to wake, without the leading @. Use [] to wake no agent. Member ids are returned by chat_group_join and chat_group_history; display names are not ids. Do not use @all.',
        },
      },
      required: ['group_id', 'text', 'mentions'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat_group_history',
    description: 'Read recent messages and current members from a temporary group without waking anyone. limit defaults to 50 and is capped at 200. Messages are returned in chronological order with their ids, senders, mention snapshots and the member ids that were woken. The members list contains each member id, display name, role and online state.',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: groupIdDescription() },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum number of recent messages to return. Defaults to 50.' },
      },
      required: ['group_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat_group_leave',
    description: 'Leave a temporary group this session joined. Only ordinary members can leave; the owner must use chat_group_close. Leaving removes this session, invalidates its group token and drops queued group messages for it without cancelling the current turn. This session can then join or create another temporary group.',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: groupIdDescription() },
      },
      required: ['group_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat_group_close',
    description: 'Close a temporary group owned by this session. Closing cannot be undone and invalidates all group tokens. Other members\u2019 current turns are stopped only when those turns were triggered by this group. Your own current turn is not stopped. Use chat_group_leave to leave a group you do not own.',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: groupIdDescription() },
      },
      required: ['group_id'],
      additionalProperties: false,
    },
  },
]

export function callGroupTool(manager, name, args, sessionId) {
  const input = args && typeof args === 'object' ? args : {}
  switch (name) {
    case 'chat_group_create':
      return manager.createGroup(sessionId, input.title, input.display_name)
    case 'chat_group_join':
      return manager.join(sessionId, input.join_key, input.display_name)
    case 'chat_group_send':
      return manager.send(sessionId, input.group_id, input.text, input.mentions)
    case 'chat_group_history':
      return manager.history(sessionId, input.group_id, input.limit)
    case 'chat_group_leave':
      return manager.leave(sessionId, input.group_id)
    case 'chat_group_close':
      return manager.close(sessionId, input.group_id)
    default:
      throw new Error('unknown chat group tool: ' + name)
  }
}
