"use client";

import { canteensOf } from "@/lib/session";
import { counterName } from "@/lib/brand";

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export const dayNames = (days = []) => (days.length === 7 ? "Every day" : days.map((d) => DAY[d]).join(", ") || "None");

export function DayChecks({ legend, value, onChange, disabled }) {
  return (
    <fieldset className="checkRow dayChecks" disabled={disabled}>
      <legend>{legend}</legend>
      {ALL_DAYS.map((day) => (
        <label key={day}>
          <input type="checkbox" checked={value.includes(day)}
            onChange={() => onChange(value.includes(day) ? value.filter((d) => d !== day) : [...value, day].sort())} />
          {DAY[day]}
        </label>
      ))}
    </fieldset>
  );
}

export function CanteenSelect({ user, value, onChange, ...props }) {
  const mine = canteensOf(user);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} {...props}>
      {mine.length === 2 && <option value="ALL">All counters</option>}
      {mine.map((c) => <option key={c} value={c}>{counterName(c)}</option>)}
    </select>
  );
}
