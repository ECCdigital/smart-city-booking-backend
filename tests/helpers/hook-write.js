/**
 * The conditional writes of `BookingManager.storeBookingIfStatus` that name
 * a hook, over a row in memory: what the fakes of the booking store share.
 * The database's own form is tested in `tests/booking-hook-write.test.js`.
 */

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
 * puts it in place of every hook of its type. `null` where it does not fit.
 */
function hooksAfter(row, { push, pull, replace }) {
  const hooks = row.hooks || [];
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
 * The hooks of a row after a hook is taken back (`BookingManager.takeBackHook`):
 * those of its type from the previous row in its place. `null` where the row
 * does not carry it any more.
 */
function hooksAfterTakingBack(row, previous, taken) {
  const hooks = row?.hooks || [];
  if (!hooks.some((hook) => hook.id === taken.id)) return null;
  return [
    ...hooks.filter((hook) => hook.type !== taken.type),
    ...(previous.hooks || []).filter((hook) => hook.type === taken.type),
  ];
}

/**
 * The row before a write as the store answers it: without its hooks where
 * the write left them alone.
 */
function snapshotOf(row, { hook, writeHooks = false }) {
  const snapshot = JSON.parse(JSON.stringify(row));
  if (!hook && !writeHooks) delete snapshot.hooks;
  return snapshot;
}

/** The row after a snapshot is put back: without hooks in it those of now. */
function restored(row, snapshot) {
  return JSON.parse(
    JSON.stringify(
      snapshot.hooks ? snapshot : { ...snapshot, hooks: row?.hooks ?? [] },
    ),
  );
}

module.exports = {
  carriesHook,
  hooksAfter,
  hooksAfterTakingBack,
  snapshotOf,
  restored,
};
