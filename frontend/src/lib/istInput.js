/** A datetime-local value is read as India time, whatever the device is set to. */
export const fromIstInput = (value) => new Date(`${value}:00+05:30`).toISOString();
