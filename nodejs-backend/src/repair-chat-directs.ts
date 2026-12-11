/**
 * repair-chat-directs.ts — merge duplicate 1:1 conversations.
 *
 *   npm run repair-chat-directs -- [--dry-run] [--apply --yes] [--user <id>]
 *
 * getOrCreateDirect used to race (findFirst + create): concurrent requests made
 * several direct chats for the same two people. chat.service.ts now serializes
 * the pair, this script cleans up what the race already created.
 *
 * For each pair of users with more than one direct conversation, the one with the
 * most messages (oldest on a tie) is kept:
 *   - every message of the others is moved into it (attachments/reactions follow),
 *   - each participant's last_read_at becomes the newest of all duplicates,
 *   - its last_message_at becomes the newest message time,
 *   - only then are the empty leftovers deleted.
 * Dry run is the default. --apply is refused unless --yes is given too.
 */
import 'dotenv/config';
import prisma from './prisma';

const argv = process.argv.slice(2);
const has = (n: string) => argv.includes(n);
const value = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const usage = 'usage: npm run repair-chat-directs -- [--dry-run] [--apply --yes] [--user <id>]';

function dbTarget(): string {
  try { const u = new URL(process.env.DATABASE_URL ?? ''); return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`; }
  catch { return '(DATABASE_URL missing or unreadable)'; }
}

async function main(): Promise<number> {
  const apply = has('--apply');
  const unknown = argv.filter((a, i) => a.startsWith('--') ? !['--dry-run', '--apply', '--yes', '--user'].includes(a) : argv[i - 1] !== '--user');
  if (unknown.length || (has('--user') && !value('--user')) || (apply && has('--dry-run'))) {
    console.error(`${usage}\nunknown or conflicting arguments: ${unknown.join(' ') || '(see usage)'}`);
    return 2;
  }
  console.log(`Database: ${dbTarget()}\nMode:     ${apply ? 'APPLY' : 'dry run (nothing is changed)'}`);
  if (apply && !has('--yes')) {
    console.error('Refusing to change anything: --apply also needs --yes, once you have checked the database host above.');
    return 2;
  }

  const userId = value('--user');
  const conversations = await prisma.chatConversation.findMany({
    where: {
      conversation_type: 'direct',
      ...(userId ? { participants: { some: { user_id: userId } } } : {}),
    },
    select: {
      id: true,
      created_at: true,
      last_message_at: true,
      participants: { select: { user_id: true, is_active: true, last_read_at: true } },
      _count: { select: { messages: true } },
    },
    orderBy: { created_at: 'asc' },
  });

  const pairs = new Map<string, typeof conversations>();
  for (const c of conversations) {
    const key = c.participants.map((p) => p.user_id).sort().join(':');
    const list = pairs.get(key);
    if (list) list.push(c); else pairs.set(key, [c]);
  }

  const names = new Map(
    (await prisma.user.findMany({ where: { id: { in: [...new Set(conversations.flatMap((c) => c.participants.map((p) => p.user_id)))] } }, select: { id: true, name: true } }))
      .map((u) => [u.id, u.name] as const),
  );

  let mergedPairs = 0;
  let removed = 0;
  let moved = 0;
  for (const [key, list] of pairs) {
    if (list.length < 2) continue;
    const dupes = [...list].sort((x, y) =>
      y._count.messages - x._count.messages || x.created_at.getTime() - y.created_at.getTime());
    const keep = dupes[0];
    const drop = dupes.slice(1);
    const label = key.split(':').map((id) => names.get(id) ?? id).join(' <-> ');
    console.log(`\n${label}: ${list.length} direct conversations -> keep ${keep.id} (${keep._count.messages} messages)`);

    for (const d of drop) {
      console.log(`  ${apply ? 'merge' : 'would merge'} ${d.id} (${d._count.messages} messages) into ${keep.id}`);
      moved += d._count.messages;
    }
    removed += drop.length;
    mergedPairs++;

    if (!apply) continue;
    await prisma.$transaction(async (tx) => {
      const keepParts = await tx.chatParticipant.findMany({ where: { conversation_id: keep.id } });
      for (const d of drop) {
        await tx.chatMessage.updateMany({ where: { conversation_id: d.id }, data: { conversation_id: keep.id } });
        for (const p of d.participants) {
          const existing = keepParts.find((k) => k.user_id === p.user_id);
          if (!existing) {
            await tx.chatParticipant.create({
              data: { conversation_id: keep.id, user_id: p.user_id, last_read_at: p.last_read_at, is_active: p.is_active },
            });
          } else if (p.last_read_at > existing.last_read_at || (p.is_active && !existing.is_active)) {
            await tx.chatParticipant.updateMany({
              where: { conversation_id: keep.id, user_id: p.user_id },
              data: {
                last_read_at: p.last_read_at > existing.last_read_at ? p.last_read_at : existing.last_read_at,
                is_active: existing.is_active || p.is_active,
              },
            });
          }
        }
        await tx.chatConversation.delete({ where: { id: d.id } });
      }
      const newest = await tx.chatMessage.findFirst({
        where: { conversation_id: keep.id }, orderBy: { created_at: 'desc' }, select: { created_at: true },
      });
      const newestAt = [keep.last_message_at, newest?.created_at, ...list.map((c) => c.last_message_at)]
        .filter((d): d is Date => !!d).reduce((m, d) => (d > m ? d : m));
      await tx.chatConversation.update({ where: { id: keep.id }, data: { last_message_at: newestAt } });
    });
  }

  console.log(`\n${mergedPairs} duplicate pair(s), ${removed} conversation(s) ${apply ? 'removed' : 'to remove'}, ${moved} message(s) ${apply ? 'moved' : 'to move'}.`);
  if (!mergedPairs) console.log('Nothing to do.');
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
