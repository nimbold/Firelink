export const shouldApplySchedulerTriggerToRun = (
  action: 'start' | 'stop',
  key: string,
  runKey: string,
  activeRunKey: string | null,
  latestRunKey: string | null = activeRunKey,
  triggerSequence?: number,
  latestTriggerSequence?: number,
): boolean => {
  if (action === 'start') {
    if (key !== runKey) return false;
    if (activeRunKey === runKey) return true;
    if (
      typeof triggerSequence === 'number'
      && Number.isFinite(triggerSequence)
      && triggerSequence > 0
      && typeof latestTriggerSequence === 'number'
      && Number.isFinite(latestTriggerSequence)
    ) {
      return triggerSequence > latestTriggerSequence;
    }
    return (
      (activeRunKey !== null && runKey > activeRunKey)
      || (activeRunKey === null && (latestRunKey === null || runKey > latestRunKey))
    );
  }
  return runKey === activeRunKey;
};
