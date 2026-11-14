'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';

import { parseRupeesToPaise } from '@/lib/money';
import { createClient } from '@/lib/supabase/server';

export type ExpenseFormState = { error?: string };

/**
 * Reads the form the way ExpenseForm actually writes it.
 *
 * THE SHARES FIELD IS ALREADY INTEGER PAISE, not a rupee string. ExpenseForm
 * emits hidden inputs whose value is `cellToPaise(...)` — so a ₹250 share
 * arrives as "25000". Running those through parseRupeesToPaise (which expects
 * rupees) read 25000 as twenty-five thousand rupees and multiplied every custom
 * share by 100; and because that helper rejects anything <= 0, a legitimate
 * zero share came back null and failed validation outright. Both bugs were mine,
 * in the first draft of these friend actions. This mirrors the Groups readShares
 * exactly: digits only, zero allowed, length must match the participants.
 *
 * Absent entirely on an equal split — the hidden inputs only render in custom
 * mode — which is what makes the RPC take its own equal-division path.
 */
function readShares(sharesRaw: string[], participantCount: number): number[] | null {
  if (sharesRaw.length === 0) return null;
  if (sharesRaw.length !== participantCount) return null;
  const parsed: number[] = [];
  for (const raw of sharesRaw) {
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    parsed.push(n);
  }
  return parsed;
}

/** Shared by the add and edit actions, so the two cannot drift apart. */
function readExpenseForm(formData: FormData) {
  return {
    amountRaw: String(formData.get('amount') ?? ''),
    description: String(formData.get('description') ?? '').trim(),
    paidBy: String(formData.get('paid_by') ?? ''),
    participants: formData.getAll('participants').map(String).filter(Boolean),
    sharesRaw: formData
      .getAll('shares')
      .map(String)
      .filter((v) => v !== ''),
  };
}

/**
 * Adds an expense to a FRIEND tab.
 *
 * Why this exists rather than reusing createExpense from the groups tree: that
 * action ends with `redirect('/groups/<id>')`, which would land the user on the
 * Groups section after adding to a friend tab. The destination is the only
 * difference — the RPC, the arguments and the split arithmetic are identical, and
 * create_expense does not care whether the group is kind='friend'.
 *
 * The form component itself IS reused unchanged: ExpenseForm takes its action as
 * a prop, so the custom-split mode, the sum rule and the AmountCell behaviour all
 * come along for free.
 */
export async function createFriendExpense(
  groupId: string,
  _prev: ExpenseFormState,
  formData: FormData,
): Promise<ExpenseFormState> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/friends/${groupId}`)}`);

  const { amountRaw, description, paidBy, participants, sharesRaw } =
    readExpenseForm(formData);

  const amountMinor = parseRupeesToPaise(amountRaw);
  if (amountMinor === null) return { error: 'Enter a valid amount, like 100 or 100.50.' };
  if (!paidBy) return { error: 'Choose who paid.' };
  if (participants.length === 0) return { error: 'Pick at least one person to split with.' };

  // Description is deliberately NOT required, matching create_expense, which
  // stores nullif(btrim(coalesce(...)),'') — an empty one becomes NULL and the
  // ledger falls back to the title "Expense".
  const { error } = await supabase.rpc('create_expense', {
    p_group_id: groupId,
    p_paid_by: paidBy,
    p_amount_minor: amountMinor,
    p_description: description,
    p_participants: participants,
    // null on an equal split, so the RPC divides and distributes the remainder.
    p_shares: readShares(sharesRaw, participants.length),
  });

  if (error) {
    // The groups-tree action returns error.message straight to the screen, which
    // leaks the database's own text. Not repeated here: the real message goes to
    // the log and the user gets a sentence.
    console.error('createFriendExpense failed:', error.message);
    return { error: 'We could not add that expense. Check the amount and try again.' };
  }

  revalidatePath(`/friends/${groupId}`);
  revalidatePath('/friends');
  redirect(`/friends/${groupId}`);
}

/**
 * Saves an edit to an expense on a friend tab.
 *
 * Same RPC and same arguments as the Groups updateExpense; the difference is
 * where the user lands afterwards. That action ends with redirect('/groups/<id>'),
 * which would drop someone out of Friends entirely after editing a friend-tab
 * entry.
 *
 * Who may edit is NOT decided here. expenses_update is is_group_member(group_id),
 * so any member of the tab may edit any of its expenses — on a real+real tab that
 * means either person, and update_expense re-checks it server-side regardless.
 * No role gating is invented on top.
 */
export async function updateFriendExpense(
  groupId: string,
  expenseId: string,
  _prev: ExpenseFormState,
  formData: FormData,
): Promise<ExpenseFormState> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/friends/${groupId}`)}`);

  const { amountRaw, description, paidBy, participants, sharesRaw } =
    readExpenseForm(formData);

  const amountMinor = parseRupeesToPaise(amountRaw);
  if (amountMinor === null) return { error: 'Enter a valid amount, like 100 or 100.50.' };
  if (!paidBy) return { error: 'Choose who paid.' };
  if (participants.length === 0) return { error: 'Pick at least one person to split with.' };

  // Same rule as create: an empty description is allowed and stored as NULL.
  const { error } = await supabase.rpc('update_expense', {
    p_expense_id: expenseId,
    p_paid_by: paidBy,
    p_amount_minor: amountMinor,
    p_description: description,
    p_participants: participants,
    p_shares: readShares(sharesRaw, participants.length),
  });

  if (error) {
    console.error('updateFriendExpense failed:', error.message);
    return { error: 'We could not save those changes. Try again.' };
  }

  revalidatePath(`/friends/${groupId}`);
  revalidatePath('/friends');
  redirect(`/friends/${groupId}`);
}

/**
 * Soft-deletes an expense on a friend tab.
 *
 * is_deleted = true, not a DELETE: the row stays and every balance function
 * already filters it out (group_balances, my_group_positions,
 * my_friend_positions all carry `where e.is_deleted = false`), so the entry stops
 * affecting money without its history being destroyed.
 *
 * Unlike the Groups version, which rethrows error.message into an error boundary,
 * the real message is logged and a clean sentence is thrown. A raw RLS string must
 * not reach the screen on a money path.
 */
export async function softDeleteFriendExpense(
  groupId: string,
  expenseId: string,
): Promise<void> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/friends/${groupId}`)}`);

  // Scoped to the tab as well as the expense: without the group_id term a
  // crafted expense id from another group would be matched by id alone, and RLS
  // would be the only thing standing between the caller and someone else's row.
  const { error } = await supabase
    .from('expenses')
    .update({ is_deleted: true })
    .eq('id', expenseId)
    .eq('group_id', groupId);

  if (error) {
    console.error('softDeleteFriendExpense failed:', error.message);
    throw new Error('We could not delete that expense. Try again.');
  }

  revalidatePath(`/friends/${groupId}`);
  revalidatePath('/friends');
  redirect(`/friends/${groupId}`);
}
