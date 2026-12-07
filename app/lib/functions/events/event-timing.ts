// True when the event has already started, so a "starts soon" or "tomorrow"
// email would arrive late. A missing or unparseable start counts as not started.
export function hasEventStarted(
    startDatetime: string | Date | null | undefined,
    now: Date = new Date(),
): boolean {
    if (!startDatetime) return false;
    const start = startDatetime instanceof Date ? startDatetime : new Date(startDatetime);
    if (Number.isNaN(start.getTime())) return false;
    return now.getTime() > start.getTime();
}
