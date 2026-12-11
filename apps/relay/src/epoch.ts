export function nextEpoch(current: number | undefined): number {
  const epoch = (current ?? 0) + 1;
  if (!Number.isSafeInteger(epoch) || epoch <= 0) {
    throw new RangeError('Daemon epoch exhausted');
  }
  return epoch;
}

export function isCurrentEpoch(
  messageDaemonId: string,
  messageEpoch: number,
  daemonId: string,
  currentEpoch: number,
): boolean {
  return messageDaemonId === daemonId && currentEpoch > 0 && messageEpoch === currentEpoch;
}
