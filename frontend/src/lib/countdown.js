/** Whole seconds until the deadline, never negative. */
export const secondsLeft = (deadline, now) => Math.max(0, Math.ceil((new Date(deadline).getTime() - now) / 1000)) || 0;

export const minutesSeconds = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
