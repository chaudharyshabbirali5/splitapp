import { Pencil } from 'lucide-react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';

import { toPaise } from '@/lib/balances';
import { formatPaise } from '@/lib/money';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/** Stable per-person tint, hashed from the name. Mirrors the rest of the app. */
const TINTS = [
  'bg-tint-teal',
  'bg-tint-coral',
  'bg-tint-sand',
  'bg-tint-olive',
  'bg-tint-slate',
  'bg-tint-mauve',
] as const;

function tintFor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 997;
  return TINTS[h % TINTS.length];
}

function initial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || '?';
}

/**
 * share_type vocabulary is equal | exact | percentage. A custom split stores
 * `exact` — "custom" is a UI word and never reaches the column.
 */
const SPLIT_MODE: Record<string, string> = {
  equal: 'equally',
  exact: 'by exact amounts',
  percentage: 'by percentage',
};

type FriendPosition = {
  group_id: string;
  my_member_id: string;
  counterparty_member_id: string;
  counterparty_user_id: string | null;
  name: string;
};

/**
 * One expense on a friend tab, read-only.
 *
 * RECOMPUTES NOTHING. It reads expense_splits.share_minor exactly as
 * create_expense / update_expense stored it, in member order — the order the
 * +1-paise remainder was handed out in. Re-deriving here would be a second,
 * competing source of truth for money already settled.
 *
 * The tab is resolved through my_friend_positions rather than a groups read, so
 * three guards collapse into one: the group must be kind='friend', the caller
 * must be a member, and the id must be one of their own tabs. An id outside that
 * set 404s without the page confirming whether some other group exists.
 */
export default async function FriendExpenseDetailPage({
  params,
}: {
  params: Promise<{ id: string; expenseId: string }>;
}) {
  const { id, expenseId } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    redirect(`/login?next=${encodeURIComponent(`/friends/${id}/expenses/${expenseId}`)}`);
  }

  const [positionsRes, expenseRes] = await Promise.all([
    supabase.rpc('my_friend_positions'),
    // group_id is in the filter AND the column list: the filter stops a crafted
    // id from another group matching, and reading it back lets the guard below
    // assert the row really belongs to this tab.
    supabase
      .from('expenses')
      .select('id, group_id, paid_by, amount_minor, description, created_at, is_deleted')
      .eq('id', expenseId)
      .eq('group_id', id)
      .maybeSingle(),
  ]);

  if (positionsRes.error) {
    console.error(`friend expense ${expenseId} tab read failed:`, positionsRes.error.message);
  }

  const tab = ((positionsRes.data ?? []) as FriendPosition[]).find((p) => p.group_id === id);
  const expense = expenseRes.data;

  // Every guard together: the tab must be one of the caller's friend tabs, the
  // expense must exist, must not be soft-deleted, and must belong to this tab.
  if (!tab || !expense || expense.is_deleted || expense.group_id !== id) notFound();

  // This page reads expenses, not groups, so the archived state needs its own
  // check rather than falling out of the group query.
  const { data: liveGroup } = await supabase
    .from('groups')
    .select('id')
    .eq('id', id)
    .is('archived_at', null)
    .maybeSingle();
  if (!liveGroup) notFound();

  const [{ data: members, error: membersError }, { data: splits, error: splitsError }] =
    await Promise.all([
      supabase
        .from('group_members')
        .select('id, user_id, display_name, upi_id')
        .eq('group_id', id)
        .order('joined_at', { ascending: true }),
      supabase
        .from('expense_splits')
        .select('id, member_id, share_minor, share_type')
        .eq('expense_id', expenseId),
    ]);

  const readError = membersError || splitsError;
  if (readError) {
    console.error(`friend expense ${expenseId} read failed:`, readError.message);
  }

  const byId = new Map((members ?? []).map((m) => [m.id, m]));

  // Member order — the order the split was computed in. Not a re-sort; this
  // ordering carries information about where the remainder paise went.
  const order = new Map((members ?? []).map((m, i) => [m.id, i]));
  const rows = [...(splits ?? [])].sort(
    (a, b) => (order.get(a.member_id) ?? 0) - (order.get(b.member_id) ?? 0),
  );

  // Fail-closed: toPaise throws rather than rounding, and a figure we cannot
  // trust is not rendered at all.
  let total = 0n;
  let sharesTotal = 0n;
  const shareByRow = new Map<string, bigint>();
  let moneyError = false;
  try {
    total = toPaise(expense.amount_minor);
    for (const s of rows) {
      const share = toPaise(s.share_minor);
      shareByRow.set(s.id, share);
      sharesTotal += share;
    }
  } catch (e) {
    console.error(`friend expense ${expenseId} money conversion failed:`, (e as Error).message);
    moneyError = true;
  }

  const failed = !!readError || moneyError;

  const payer = byId.get(expense.paid_by);
  const payerIsMe = expense.paid_by === tab.my_member_id;
  const payerName = payerIsMe ? 'You' : (payer?.display_name ?? 'Unknown');
  const payerIsPlaceholder = payer ? payer.user_id === null : false;

  const shareType = rows[0]?.share_type ?? 'equal';
  const modeLabel = SPLIT_MODE[shareType] ?? shareType;

  return (
    <main
      className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-5 py-6"
      style={{ paddingInline: 'var(--gutter)' }}
    >
      {/* Friend chrome: the back-link names the tab, not a group. No group name
          and no member list — a friend tab has exactly two people and the
          counterparty is already the title of the screen behind this one. */}
      <header className="min-w-0">
        <Link href={`/friends/${id}`} className="link-back">
          &larr; {tab.name}
        </Link>
        <h1 className="page-title truncate pt-1">{expense.description || 'Expense'}</h1>
        <p className="figure mt-1 text-sm text-ink-soft">
          {payerName} paid &middot;{' '}
          {new Date(expense.created_at).toLocaleDateString('en-IN', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          })}
        </p>
      </header>

      {failed ? (
        <p className="notice-error" role="alert">
          We couldn&rsquo;t load this expense. Refresh, or sign in again if this keeps
          happening.
        </p>
      ) : (
        <>
          <div className="card card-brand">
            <p className="khata-label text-brand">Amount</p>
            <p className="figure display-title mt-1">{formatPaise(total)}</p>
          </div>

          {/* The payer is up this money and gets it back through the split, so
              credit here is literal rather than decorative. */}
          <section className="flex flex-col gap-2">
            <h2 className="khata-label">Paid by</h2>
            <div className="card card-flush">
              <ul className="ledger border-t-0 border-b-0">
                <li className="ledger-row">
                  <span className="flex min-w-0 items-center gap-3">
                    <span
                      aria-hidden="true"
                      className={`avatar size-8 shrink-0 text-xs ${
                        payerIsPlaceholder
                          ? 'avatar-placeholder'
                          : tintFor(payer?.display_name ?? 'you')
                      }`}
                    >
                      {initial(payer?.display_name ?? '?')}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{payerName}</span>
                      <span className="figure block truncate text-xs text-ink-faint">
                        {payerIsPlaceholder
                          ? 'Not on SplitApp'
                          : (payer?.upi_id ?? 'No UPI ID')}
                      </span>
                    </span>
                  </span>
                  <span className="figure shrink-0 text-sm font-medium text-credit">
                    +{formatPaise(total)}
                  </span>
                </li>
              </ul>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <h2 className="khata-label">
                Split {rows.length} {rows.length === 1 ? 'way' : 'ways'}, {modeLabel}
              </h2>
              <span className="chip chip-quiet shrink-0">{shareType}</span>
            </div>

            <div className="card card-flush">
              <ul className="ledger border-t-0 border-b-0">
                {rows.map((s) => {
                  const m = byId.get(s.member_id);
                  const isMe = s.member_id === tab.my_member_id;
                  const name = isMe ? 'You' : (m?.display_name ?? 'Unknown');
                  const isPlaceholder = m?.user_id === null;
                  const share = shareByRow.get(s.id) ?? 0n;
                  return (
                    <li key={s.id} className="ledger-row">
                      <span className="flex min-w-0 items-center gap-3">
                        <span
                          aria-hidden="true"
                          className={`avatar size-8 shrink-0 text-xs ${
                            isPlaceholder
                              ? 'avatar-placeholder'
                              : tintFor(m?.display_name ?? 'you')
                          }`}
                        >
                          {initial(m?.display_name ?? '?')}
                        </span>
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="min-w-0 truncate text-sm">{name}</span>
                          {isPlaceholder && (
                            <span className="chip chip-pending w-fit">not joined</span>
                          )}
                        </span>
                      </span>

                      <span className="flex shrink-0 items-center gap-2">
                        {s.member_id === expense.paid_by && (
                          <span className="chip chip-quiet">paid</span>
                        )}
                        {/* Debit only on YOUR share: that is the money you owe
                            on this entry. The other person's share is not your
                            debt, so it stays plain ink. */}
                        <span
                          className={`figure text-sm font-medium ${isMe ? 'text-debit' : ''}`}
                        >
                          {formatPaise(share)}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>

              {/* Kept even though the RPCs assert the sum server-side: if stored
                  data ever disagrees, the screen says so rather than hiding it. */}
              <div className={`ledger-total ${sharesTotal === total ? '' : 'ledger-total-bad'}`}>
                <span className="khata-label">Shares add up to</span>
                <span
                  className={`figure text-sm font-medium ${
                    sharesTotal === total ? '' : 'text-debit'
                  }`}
                >
                  {formatPaise(sharesTotal)}
                  {sharesTotal !== total && ` (expected ${formatPaise(total)})`}
                </span>
              </div>
            </div>

            {rows.length > 1 && (
              <p className="hint">
                Shares always add up to the exact amount. Any leftover paise from an
                uneven split went to the people at the top of this list.
              </p>
            )}
          </section>

          {/* Delete lives on the edit screen, matching Groups. Either person on
              the tab may edit: expenses_update is is_group_member(group_id), so
              no role gating is invented here. */}
          <Link
            href={`/friends/${id}/expenses/${expenseId}/edit`}
            className="btn btn-quiet btn-block"
          >
            <Pencil size={16} strokeWidth={1.5} aria-hidden="true" />
            Edit expense
          </Link>
        </>
      )}
    </main>
  );
}
