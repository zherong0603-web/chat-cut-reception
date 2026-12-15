// Only wrap inbox reads and connection management. A poll, submission or
// receipt check must never be abandoned or replayed on a timer.
export class InboxRecoveryRequired extends Error {}

export async function guardInboxStep(run, ms, reason) {
  if (!(ms > 0)) throw new InboxRecoveryRequired(reason);
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new InboxRecoveryRequired(reason)), ms);
    });
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
