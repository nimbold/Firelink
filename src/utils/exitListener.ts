// initDownloadListener returns one reference-counted subscription per caller.
// A cancelled attempt must release its own subscription even if another
// attempt has already finished acquiring the shared listener.
export async function retainExitListener(
  pending: Promise<() => void>,
  isCurrent: () => boolean,
  retain: (release: () => void) => void,
): Promise<void> {
  const release = await pending;
  if (isCurrent()) retain(release);
  else release();
}
