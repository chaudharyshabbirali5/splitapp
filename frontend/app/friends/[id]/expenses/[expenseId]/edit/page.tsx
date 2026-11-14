import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';

import { toPaise } from '@/lib/balances';
import { formatPaise, paiseToRupeeInput } from '@/lib/money';
import { createClient } from '@/lib/supabase/server';

import {
  DeleteExpense,
  type DeleteSummary,
} from '../../../../../groups/[id]/expenses/[expenseId]/edit/delete-expense';
import { ExpenseForm, type MemberOption } from '../../../../../groups/[id]/expenses/expense-form';
import { softDeleteFriendExpense, updateFriendExpense } from '../../../expense-actions';

export const dynamic = 'force-dynamic';

type FriendPosition = { group_id: string; my_member_id: string; name: string };

/**
 * Edit one expense on a friend tab.
 *
 * BOTH shared components are imported unchanged and needed no new props:
 * ExpenseForm already takes its action and its `initial` prefill as props, and
 * DeleteExpense already takes `action` and `summary`. So the Groups screens are
 * untouched by this route existing — the only thing that differs is which action
 * is bound, because the Groups ones redirect to /groups/<id>.
 *
 * The prefill is identical to the Groups edit page, including the detail that
 * makes an exact split reopen as itself: share_minor and share_type are read, and
 * only an exact split prefills its cells. Reading member_id alone is what once
 * let a no-op re-save silently re-divide an authored split.
 */
export default async function EditFriendExpensePage({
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
    redirect(`/login?next=${encodeURIComponent(`/friends/${id}/expenses/${expenseId}/edit`)}`);
  }

  const [positionsRes, expenseRes] = await Promise.all([
    supabase.rpc('my_friend_positions'),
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

  // Same guard set as the detail route: one of the caller's friend tabs, the
  // expense exists, is not soft-deleted, and belongs to this tab.
  if (!tab || !expense || expense.is_deleted || expense.group_id !== id) notFound();

  // Reads expenses rather than groups, so the archived state needs its own
  // check. The database refuses the write too, via the archived-group trigger.
  const { data: liveGroup } = await supabase
    .from('groups')
    .select('id')
    .eq('id', id)
    .is('archived_at', null)
    .maybeSingle();
  if (!liveGroup) notFound();

  const [{ data: members }, { data: splits }] = await Promise.all([
    supabase
      .from('group_members')
      .select('id, user_id, display_name')
      .eq('group_id', id)
      .order('joined_at', { ascending: true }),
    supabase
      .from('expense_splits')
      .select('member_id, share_minor, share_type')
      .eq('expense_id', expenseId),
  ]);

  const options: MemberOption[] = (members ?? []).map((m) => ({
    id: m.id,
    display_name: m.display_name,
    isPlaceholder: m.user_id === null,
  }));

  // Every row of one expense carries the same share_type, so read it off the
  // data rather than inferring a mode from the numbers.
  const splitMode: 'equal' | 'exact' =
    (splits ?? [])[0]?.share_type === 'exact' ? 'exact' : 'equal';

  // Only an exact split prefills. An equal split's shares are derived rather
  // than authored, and GAPS_SPEC section 5 says not to prefill them.
  const initialShares: Record<string, string> | undefined =
    splitMode === 'exact'
      ? Object.fromEntries(
          (splits ?? []).map((s) => [
            s.member_id,
            paiseToRupeeInput(Number(toPaise(s.share_minor))),
          ]),
        )
      : undefined;

  const payer = (members ?? []).find((m) => m.id === expense.paid_by);

  const summary: DeleteSummary = {
    description: expense.description || 'Expense',
    payerName: payer?.display_name ?? 'Unknown',
    payerIsPlaceholder: payer ? payer.user_id === null : false,
    ways: (splits ?? []).length,
    dateLabel: new Date(expense.created_at).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }),
    amountLabel: formatPaise(toPaise(expense.amount_minor)),
  };

  return (
    <main
      className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-5 py-6"
      style={{ paddingInline: 'var(--gutter)' }}
    >
      <header className="min-w-0">
        <Link href={`/friends/${id}/expenses/${expenseId}`} className="link-back">
          &larr; Back to expense
        </Link>
        <h1 className="page-title pt-1">Edit expense</h1>
        <p className="mt-1 text-sm text-ink-soft">
          Changing an expense recalculates this tab&rsquo;s balance.
        </p>
      </header>

      <ExpenseForm
        groupId={id}
        members={options}
        action={updateFriendExpense.bind(null, id, expenseId)}
        submitLabel="Save changes"
        initial={{
          amount: paiseToRupeeInput(Number(expense.amount_minor)),
          description: expense.description ?? '',
          paidBy: expense.paid_by,
          participantIds: (splits ?? []).map((s) => s.member_id),
          shares: initialShares,
          splitMode,
        }}
      />

      <div className="border-t border-rule pt-5">
        {/* Two optional props, both defaulted to the Groups behaviour so that
            screen is byte-identical: scopeLabel because "removes X from the
            group" is untrue on a tab, and canRestore=false because there is no
            restore UI anywhere and a friend tab has no visible admin — the
            sentence promised a route the user cannot take. */}
        <DeleteExpense
          action={softDeleteFriendExpense.bind(null, id, expenseId)}
          summary={summary}
          scopeLabel="this tab"
          canRestore={false}
        />
      </div>
    </main>
  );
}
