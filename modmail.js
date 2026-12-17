// Modmail bot for cloud hosting.
// A member DMs the bot, the bot opens a thread in the modmail channel.
// Staff reply inside the thread and the bot sends that reply to the member.
// Staff type !close to close the thread.
//
// Environment variables:
//   DISCORD_TOKEN        bot token
//   MODMAIL_CHANNEL_ID   the private #modmail channel
//   GUILD_ID             the server id (used to recover open threads after a restart)

import { createRequire } from 'node:module';
import http from 'node:http';

// Render's free web service needs a port and some traffic, or it sleeps.
const PORT = process.env.PORT;
if (PORT) {
  http
    .createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('modmail is up');
    })
    .listen(PORT, () => console.log(`health page on port ${PORT}`));
}

const require = createRequire(import.meta.url);
const { Client, GatewayIntentBits, Partials } = require('discord.js');

const API = 'https://discord.com/api/v10';
const token = (process.env.DISCORD_TOKEN || '').trim();
const CHANNEL_ID = (process.env.MODMAIL_CHANNEL_ID || '').trim();
const GUILD_ID = (process.env.GUILD_ID || '').trim();

if (!token || !CHANNEL_ID) {
  console.error('Missing DISCORD_TOKEN or MODMAIL_CHANNEL_ID.');
  process.exit(1);
}

const headers = { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' };

const state = { users: {}, threads: {} };

const api = async (method, route, body) => {
  const res = await fetch(`${API}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return { ok: true, status: 204, data: null };
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
};

const cleanName = (name) =>
  String(name || 'member')
    .replace(/[^A-Za-z0-9 _.-]/g, '')
    .trim()
    .slice(0, 80) || 'member';

const attachmentText = (attachments) =>
  attachments && attachments.length ? attachments.map((a) => a.url).join('\n') : '';

const openDM = async (userId) => {
  const res = await api('POST', '/users/@me/channels', { recipient_id: userId });
  return res.ok && res.data ? res.data.id : null;
};

const dmUser = async (userId, payload) => {
  const channelId = await openDM(userId);
  if (!channelId) return false;
  const res = await api('POST', `/channels/${channelId}/messages`, payload);
  return res.ok;
};

const getThread = async (threadId) => {
  const res = await api('GET', `/channels/${threadId}`);
  return res.ok ? res.data : null;
};

const avatarUrl = (user) =>
  user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64` : undefined;

const openOrCreateThread = async (author, username) => {
  let threadId = state.users[author.id];
  if (threadId) {
    const thread = await getThread(threadId);
    if (thread && !thread.thread_metadata?.locked) {
      if (thread.thread_metadata?.archived) {
        await api('PATCH', `/channels/${threadId}`, { archived: false });
      }
      return { threadId, isNew: false };
    }
    delete state.users[author.id];
    delete state.threads[threadId];
  }

  const created = await api('POST', `/channels/${CHANNEL_ID}/threads`, {
    name: cleanName(username),
    type: 11,
    auto_archive_duration: 10080,
    invitable: false,
  });
  if (!created.ok) {
    console.log(`could not create thread (${created.status}): ${JSON.stringify(created.data).slice(0, 200)}`);
    return null;
  }
  threadId = created.data.id;
  state.users[author.id] = threadId;
  state.threads[threadId] = author.id;
  return { threadId, isNew: true };
};

const handleDM = async (full) => {
  const author = full.author;
  const username = author.global_name || author.username;
  const opened = await openOrCreateThread(author, username);
  if (!opened) return;
  const { threadId, isNew } = opened;

  const content = (full.content || '').trim();
  const files = attachmentText(full.attachments);

  await api('POST', `/channels/${threadId}/messages`, {
    embeds: [
      {
        author: { name: username, icon_url: avatarUrl(author) },
        description: (content || (files ? '(attachment)' : '(no text)')).slice(0, 4000),
        color: 0x5865f2,
        timestamp: new Date(full.timestamp).toISOString(),
        // The member id stays in the footer so open threads can be found again after a restart.
        footer: { text: `${isNew ? 'Reply in this thread to answer | ' : ''}Member ID: ${author.id}` },
      },
    ],
    content: files || undefined,
    allowed_mentions: { parse: [] },
  });

  if (isNew) {
    await dmUser(author.id, {
      content: 'Your message went to staff. Reply here to add more.',
      allowed_mentions: { parse: [] },
    });
  }
  console.log(`DM from ${username} -> thread ${threadId}${isNew ? ' (new)' : ''}`);
};

const closeTicket = async (threadId, userId) => {
  await api('PATCH', `/channels/${threadId}`, { archived: true, locked: true });
  delete state.threads[threadId];
  if (state.users[userId] === threadId) delete state.users[userId];
  await dmUser(userId, {
    content: 'Staff closed this request. DM the bot again if you need help.',
    allowed_mentions: { parse: [] },
  });
  console.log(`closed thread ${threadId} for ${userId}`);
};

const handleStaffReply = async (full, threadId) => {
  const userId = state.threads[threadId];
  if (!userId) return;
  const staff = full.author;
  const staffName = staff.global_name || staff.username;
  const content = (full.content || '').trim();

  if (content.toLowerCase() === '!close') {
    await closeTicket(threadId, userId);
    return;
  }

  const files = attachmentText(full.attachments);
  const ok = await dmUser(userId, {
    embeds: [
      {
        author: { name: `Staff: ${staffName}`, icon_url: avatarUrl(staff) },
        description: (content || (files ? '(attachment)' : '(no text)')).slice(0, 4000),
        color: 0x2ecc71,
      },
    ],
    content: files || undefined,
    allowed_mentions: { parse: [] },
  });

  if (!ok) {
    await api('POST', `/channels/${threadId}/messages`, {
      content: `Could not DM <@${userId}>. They may have DMs closed or blocked the bot.`,
      allowed_mentions: { parse: [] },
    });
  } else {
    console.log(`reply by ${staffName} in ${threadId} sent to ${userId}`);
  }
};

// Find open threads in the modmail channel and read the member id from the first message.
const recoverThreads = async () => {
  if (!GUILD_ID) return;
  const res = await api('GET', `/guilds/${GUILD_ID}/threads/active`);
  if (!res.ok || !res.data?.threads) return;
  const threads = res.data.threads.filter((t) => t.parent_id === CHANNEL_ID);
  for (const thread of threads) {
    if (thread.thread_metadata?.locked) continue;
    const msgs = await api('GET', `/channels/${thread.id}/messages?limit=100`);
    if (!msgs.ok || !Array.isArray(msgs.data) || !msgs.data.length) continue;
    const starter = msgs.data[msgs.data.length - 1];
    const footer = starter.embeds?.[0]?.footer?.text || '';
    const match = footer.match(/Member ID: (\d+)/);
    if (!match) continue;
    state.threads[thread.id] = match[1];
    state.users[match[1]] = thread.id;
  }
  console.log(`Recovered ${Object.keys(state.threads).length} open threads.`);
};

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages],
  partials: [Partials.Channel],
});

client.on('messageCreate', async (message) => {
  try {
    if (!message.author || message.author.bot) return;
    if (message.author.id === client.user?.id) return;

    const isDM = !message.guildId;
    const inThread = Boolean(state.threads[message.channelId]);
    if (!isDM && !inThread) return;

    // Without the message content permission, read the full text with REST.
    const res = await api('GET', `/channels/${message.channelId}/messages/${message.id}`);
    if (!res.ok || !res.data) return;
    const full = res.data;
    if (!full.author || full.author.bot) return;

    if (isDM) await handleDM(full);
    else await handleStaffReply(full, message.channelId);
  } catch (error) {
    console.log(`error: ${error.message}`);
  }
});

const announce = async () => {
  client.user.setPresence({
    activities: [{ name: 'Custom Status', type: 4, state: 'DM me to reach staff' }],
    status: 'online',
  });
  console.log(`Modmail running as ${client.user.tag}`);
  await recoverThreads().catch((error) => console.log(`recover failed: ${error.message}`));
};
client.once('ready', announce);
client.once('clientReady', announce);
client.on('error', (error) => console.log(`client error: ${error.message}`));

client.login(token).catch((error) => {
  console.log(`login failed: ${error.message}`);
  process.exitCode = 1;
});
