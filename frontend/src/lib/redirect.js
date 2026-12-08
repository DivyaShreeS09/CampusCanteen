/** Only same-site absolute paths are honoured; anything else falls back. */
export function safeNext(next, fallback = "/menu") {
  if (typeof next !== "string" || next.length > 200) return fallback;
  if (!next.startsWith("/") || next.startsWith("//") || /[\\\u0000-\u001f]/.test(next)) return fallback;
  return next.startsWith("/login") ? fallback : next;
}

export function homeFor(user) {
  if (user?.role === "admin") return "/admin";
  if (user?.role === "staff") return "/staff/orders";
  return "/menu";
}
