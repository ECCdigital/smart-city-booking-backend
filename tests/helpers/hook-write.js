/**
 * The conditional writes of `BookingManager.storeBookingIfStatus` that name
 * a hook, over a row in memory: what the fakes of the booking store share.
 * The database's own form is tested in `tests/booking-hook-write.test.js`.
 */

const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * Whether a stored row carries the hook `expectHook` names: of its type
 * by its id, or none of the type where the id is `null`.
 */
function carriesHook(row, { type, id }) {
  const hooks = (row.hooks || []).filter((hook) => hook.type === type);
  return id === null
    ? hooks.length === 0
    : hooks.some((hook) => hook.id === id);
}

/**
 * The hooks of a row after the write of one hook: `push` adds it where none
 * of its type is there, `pull` removes it where it is still there, `replace`
 * puts it in place of every hook of its type, `add` beside them. `null`
 * where it does not fit.
 */
function hooksAfter(row, { push, pull, replace, add }) {
  const hooks = row.hooks || [];
  if (add) return [...hooks, { ...add }];
  if (push) {
    return hooks.some((hook) => hook.type === push.type)
      ? null
      : [...hooks, { ...push }];
  }
  if (pull) {
    return hooks.some((hook) => hook.id === pull.id)
      ? hooks.filter((hook) => hook.id !== pull.id)
      : null;
  }
  return [
    ...hooks.filter((hook) => hook.type !== replace.type),
    { ...replace },
  ];
}

/**
 * Ends a request written with `add` at a row (`BookingManager._endRequest`):
 * takes it out, or puts it in place of the older ones of its type where it
 * is `settled`. A cancellation that may still be taken back has it noted.
 *
 * @returns {boolean} Whether the row carried it
 */
function endRequest(row, hook, { settled }) {
  const hooks = row?.hooks || [];
  const at = hooks.findIndex(({ id }) => id === hook.id);
  if (at < 0) {
    const audit = row?.cancellationRefund;
    if (audit?.pendingRun) {
      audit.endedRequests = [
        ...(audit.endedRequests || []),
        { id: hook.id, settled },
      ];
    }
    return false;
  }
  row.hooks = settled
    ? hooks
        .filter(({ type }, index) => index >= at || type !== hook.type)
        .map((stored) => (stored.id === hook.id ? clone({ ...hook }) : stored))
    : hooks.filter(({ id }) => id !== hook.id);
  return true;
}

/** Settles the cancellation of a run at a row (`settleCancellation`). */
function settleCancellation(row, run) {
  if (row?.cancellationRefund?.pendingRun !== run) return;
  delete row.cancellationRefund.pendingRun;
  delete row.cancellationRefund.endedRequests;
}

/** The fields a cancellation writes, which go back with it. */
const CANCELLATION_FIELDS = new Set([
  "status",
  "isCommitted",
  "isPayed",
  "isRejected",
  "rejectionReason",
  "cancellationRefund",
  "hooks",
]);

/**
 * The row after a cancellation is taken back (`takeBackCancellation`): its
 * own fields as before, any other one changed since it was written as it is
 * by now. `null` where the row does not carry the cancellation as written
 * any more; where it is still that one, it is settled.
 */
function cancellationTakenBack(row, previous, written, run) {
  const audit = row?.cancellationRefund;
  const { refundState, paymentState } = written.cancellationRefund;
  if (
    row?.status !== written.status ||
    audit?.pendingRun !== run ||
    audit.refundState !== refundState ||
    audit.paymentState !== paymentState
  ) {
    settleCancellation(row, run);
    return null;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const back = clone(previous);
  for (const [field, value] of Object.entries(row)) {
    if (!CANCELLATION_FIELDS.has(field) && !same(value, written[field])) {
      back[field] = value;
    }
  }
  for (const { id, settled } of audit.endedRequests || []) {
    const request = clone(previous.hooks.find((hook) => hook.id === id));
    if (settled) delete request.payload.pending;
    endRequest(back, request, { settled });
  }
  return back;
}

/**
 * The row before a write as the store answers it: without its hooks where
 * the write left them alone.
 */
function snapshotOf(row, { hook, writeHooks = false }) {
  const snapshot = clone(row);
  if (!hook && !writeHooks) delete snapshot.hooks;
  return snapshot;
}

/** The row after a snapshot is put back: without hooks in it those of now. */
function restored(row, snapshot) {
  return clone(
    snapshot.hooks ? snapshot : { ...snapshot, hooks: row?.hooks ?? [] },
  );
}

module.exports = {
  carriesHook,
  hooksAfter,
  endRequest,
  settleCancellation,
  cancellationTakenBack,
  snapshotOf,
  restored,
};
