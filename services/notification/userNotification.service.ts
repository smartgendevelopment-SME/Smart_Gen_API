import { prisma } from "@/db/prisma";
import { AdminError } from "@/utils/adminErrors";

/**
 * BE-14 per-user notifications. Rows are created by database events (prisma/sql/dashboard.sql:
 * registration requests, low/out of stock, overdue jobs); RLS lets a user read and mark only their own.
 */

type Row = {
  id: string;
  type: string;
  title: string;
  body: string | null;
  entityType: string | null;
  entityId: string | null;
  branchId: string | null;
  readAt: Date | null;
  createdAt: Date;
};

const SELECT = { id: true, type: true, title: true, body: true, entityType: true, entityId: true, branchId: true, readAt: true, createdAt: true } as const;

const json = (n: Row) => ({
  id: n.id,
  type: n.type,
  title: n.title,
  body: n.body,
  entity: n.entityType ? { type: n.entityType, id: n.entityId } : null,
  branch_id: n.branchId,
  read: n.readAt !== null,
  read_at: n.readAt?.toISOString() ?? null,
  created_at: n.createdAt.toISOString(),
});

/** Newest first. `before` is the created_at of the last item of the previous page. */
export async function listNotifications(userId: string, q: { unread?: boolean; limit: number; before?: string }) {
  const where = {
    userId,
    ...(q.unread === true ? { readAt: null } : q.unread === false ? { readAt: { not: null } } : {}),
    ...(q.before ? { createdAt: { lt: new Date(q.before) } } : {}),
  };
  const [rows, unreadCount] = await Promise.all([
    prisma.userNotification.findMany({ where, select: SELECT, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: q.limit + 1 }),
    prisma.userNotification.count({ where: { userId, readAt: null } }),
  ]);
  const page = rows.slice(0, q.limit);
  return {
    items: page.map(json),
    unread_count: unreadCount,
    next_cursor: rows.length > q.limit ? page[page.length - 1].createdAt.toISOString() : null,
  };
}

export async function markRead(userId: string, id: string) {
  // RLS: another user's notification is invisible, so it is simply not found.
  const n = await prisma.userNotification.findFirst({ where: { id, userId }, select: SELECT });
  if (!n) throw new AdminError("NOTIFICATION_NOT_FOUND");
  if (n.readAt) return json(n);
  const updated = await prisma.userNotification.update({ where: { id }, data: { readAt: new Date() }, select: SELECT });
  return json(updated);
}

export async function markAllRead(userId: string) {
  const { count } = await prisma.userNotification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
  return { updated: count, unread_count: 0 };
}
