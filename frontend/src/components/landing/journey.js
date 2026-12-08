// An explanation of the order of events. It is decorative motion only; a real
// order's progress is shown under My Orders from what the server records.
import Icon from "@/components/icons";

const STEPS = [
  ["basket", "Choose Food", "Browse and select items"],
  ["clipboard", "Get Accepted", "The counter confirms"],
  ["card", "Pay Online", "After acceptance"],
  ["pot", "Preparing", "Your order is cooked"],
  ["bag", "Pick Up", "Collect when ready"],
];

export default function Journey() {
  return (
    <section className="journey" aria-labelledby="journey-title">
      <h2 id="journey-title">How it works</h2>
      <ol>
        {STEPS.map(([icon, title, text], i) => (
          <li key={title} style={{ "--step": i }}>
            <span className="journeyIcon"><Icon name={icon} size={22} /></span>
            <span className="journeyText">
              <strong>{title}</strong>
              <span>{text}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
