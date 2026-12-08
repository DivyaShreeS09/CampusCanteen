// A small line-icon set drawn on a 24px grid. Decorative by default.
const PATHS = {
  arrow: "M5 12h14M13 6l6 6-6 6",
  bag: "M6 8h12l1 12H5L6 8zM9 9V7a3 3 0 016 0v2",
  basket: "M4 10h16l-1.6 9H5.6L4 10zM8 10l3-6M16 10l-3-6M9 13v3M15 13v3",
  card: "M3 6h18v12H3zM3 10h18M7 15h3",
  cart: "M3 4h2l2.4 11h10.2L20 7H6.2M9 20h.01M17 20h.01",
  check: "M5 12.5l4.5 4.5L19 7",
  chevron: "M6 9l6 6 6-6",
  clipboard: "M9 4h6v3H9zM9 5H6v15h12V5h-3M9 13l2 2 4-4",
  clock: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2",
  close: "M6 6l12 12M18 6L6 18",
  leaf: "M5 19c0-8 6-13 14-13 0 8-5 13-13 13M6 18c2-4 5-6 8-7",
  minus: "M5 12h14",
  pause: "M9 5v14M15 5v14",
  play: "M8 5l11 7-11 7z",
  plate: "M3 17h18M5 17a7 7 0 0114 0M12 7v3M12 6.5h.01",
  plus: "M12 5v14M5 12h14",
  pot: "M5 11h14v5a4 4 0 01-4 4H9a4 4 0 01-4-4v-5zM3 11h18M9 4c-1 1.5 1 2.5 0 4M15 4c-1 1.5 1 2.5 0 4",
  search: "M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4",
  store: "M4 10v10h16V10M3 10l2-6h14l2 6M3 10h18M10 20v-5h4v5",
  user: "M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20a7.5 7.5 0 0115 0",
};

export default function Icon({ name, size = 20, stroke = 1.8, ...props }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...props}>
      <path d={PATHS[name]} />
    </svg>
  );
}
